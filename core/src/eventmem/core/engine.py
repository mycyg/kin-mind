from __future__ import annotations

import json
import threading
import time
import uuid
from contextlib import nullcontext
from pathlib import Path

from .db import Conflict, Database, Deleted, Missing, digest, dumps, tokenize
from .envelopes import current_message
from .models import RecordInput, RevisionInput, Scope, SourceInput, now


def uid(prefix: str) -> str:
    return f"{prefix}_{uuid.uuid4().hex}"


def root_id(sid: str) -> str:
    """The record a source's own text is stored as."""
    return "mem_" + digest([sid, "root"])[:32]


def derived_source(conn, rid):
    """The derived source -- stored with `derived_from` -- whose own root record `rid` is, else
    None. Only that record holds the derived words: a note or a summary that cites a derived
    source among its evidence is an ordinary record written from it, not the source (CL6-MM-01)."""
    for (sid,) in conn.execute("SELECT e.source_id FROM evidence e JOIN sources s ON s.id=e.source_id"
                               " WHERE e.record_id=? AND json_extract(s.data,'$.derived_from') IS NOT NULL", (rid,)):
        if rid == root_id(sid):
            return sid
    return None


# A derived source whose inputs were deleted or changed before it was stored: the writer keeps its
# facts and withholds the words (CR5-MM-02). A cross-scope citation is an error, not one of these.
DERIVED_CONFLICTS = frozenset({"derived-from-deleted", "derived-from-changed"})


class Engine:
    """All authoritative writes, including host adapters, pass through this class.

    A successful receipt is durable. Model calls and derived indexes are never part
    of that receipt transaction. Write transactions use SQLite's cross-process lock.
    """

    def __init__(self, root: str | Path):
        self.db = Database(root)
        from .retrieval import pin_encoding_cache

        # The tokenizer's encoding lives with the store unless the process chose a place.
        pin_encoding_cache(self.db.root / "cache" / "tiktoken")
        self.cache: dict = {}
        self.cache_lock = threading.RLock()
        self.interactive_until = 0.0

    def command(self, conn, key, payload, run, stamp=None):
        """A stable command id names its durable receipt. First effects validate in `run`;
        retries return that receipt without interpreting a new payload as another command.
        The legacy digest column and optional stamp remain call/schema compatible only."""
        row = conn.execute("SELECT result FROM commands WHERE id=?", (key,)).fetchone()
        if row:
            return json.loads(row["result"])
        result = run()
        conn.execute("INSERT INTO commands VALUES(?,?,?)", (key, "", dumps(result)))
        return result

    def _derivable(self, conn, derived_from, scope, shown=()):
        """What a derived source rests on, checked in the transaction that stores it: nothing of it
        deleted, and nothing changed since it was read where a read version is given. Refs as the
        mind keeps them (source_id, record_id, revision) or bare ids. `derived_from` is what
        the new source cites: in its own scope, and its records become the root record's
        dependencies (a bare source id stands for its root record, or for the records parsed from
        it). `shown` is what its writer was only shown: checked the same way, and not kept.
        Returns the refs to keep with the source and the records its root depends on."""
        kept, records = [], set()
        for item, cited in [*((item, True) for item in derived_from), *((item, False) for item in shown)]:
            if isinstance(item, str):
                item = {"source_id": item} if item.startswith("src_") else {"record_id": item}
            if not isinstance(item, dict):
                continue
            sid, rid = item.get("source_id"), item.get("record_id")
            root = "mem_" + digest([sid, "root"])[:32] if isinstance(sid, str) and sid and not rid else None
            named = [key for key in (sid, rid, root) if isinstance(key, str) and key]
            if not named:
                continue
            if conn.execute("SELECT 1 FROM tombstones WHERE key IN (" + ",".join("?" * len(named)) + ") LIMIT 1",
                            named).fetchone():
                raise Deleted("What this was written from has been deleted", code="derived-from-deleted", target=named[0])
            if sid:
                row = conn.execute("SELECT deleted,scope FROM sources WHERE id=?", (sid,)).fetchone()
                if not row or row["deleted"]:
                    raise Deleted("What this was written from has been deleted", code="derived-from-deleted", target=sid)
                if cited and row["scope"] != scope.key():
                    raise Conflict("A derived source rests on another scope", code="derived-from-scope", target=sid)
            if rid:
                row = conn.execute("SELECT revision,deleted,scope FROM records WHERE id=?", (rid,)).fetchone()
                if not row or row["deleted"]:
                    raise Deleted("What this was written from has been deleted", code="derived-from-deleted", target=rid)
                if cited and row["scope"] != scope.key():
                    raise Conflict("A derived source rests on another scope", code="derived-from-scope", target=rid)
                if item.get("revision") is not None and item["revision"] != row["revision"]:
                    raise Conflict("What this was written from has changed", code="derived-from-changed", target=rid,
                                   expected=item["revision"], actual=row["revision"])
                rests = [rid]
            else:
                # A source is its root record, or, for an attachment, what was parsed from it.
                rests = [root] if conn.execute("SELECT 1 FROM records WHERE id=? AND deleted=0", (root,)).fetchone() else [
                    r[0] for r in conn.execute("SELECT e.record_id FROM evidence e JOIN records r ON r.id=e.record_id"
                                               " WHERE e.source_id=? AND r.deleted=0", (sid,))]
            if cited:
                kept.append({key: value for key, value in (("source_id", sid), ("record_id", rid),
                                                           ("revision", item.get("revision"))) if value is not None})
                records.update(rests)
        return kept, sorted(records)

    def receive(self, source: SourceInput, attachment: bytes | None = None, *, derived_from=None, shown=None) -> dict:
        """Store a source. `derived_from` makes it a derived one: text written from other sources
        and records -- a reflection, a creation's summary, an exploration's report. What it names
        is checked in the same transaction that stores it, so a delete cannot come in between, and
        becomes its root record's dependencies, so deleting any of it later takes the derived
        source with it (`maintenance.erase_set`). `shown` is what the writer read besides -- recent
        dialogue, earlier results: checked with it, not kept as dependencies (CR5-MM-02)."""
        identity = [source.namespace, source.key, source.version, source.scope.key()]
        raw = attachment if attachment is not None else source.text.encode()
        record_text = source.text
        if (
            source.namespace.startswith("host:")
            and source.metadata.get("host_event") == "message"
            and source.metadata.get("role") == "user"
        ):
            record_text = current_message(record_text)
        # Cheap read-only pre-check before touching disk or acquiring BEGIN IMMEDIATE.
        with self.db.connect() as rconn:
            previous = rconn.execute(
                "SELECT * FROM sources WHERE namespace=? AND source_key=? AND version=? AND scope=?", identity
            ).fetchone()
            sid = previous["id"] if previous else "src_" + digest(identity)[:32]
            if rconn.execute("SELECT 1 FROM tombstones WHERE key=?", (sid,)).fetchone():
                raise Deleted("This source was explicitly deleted")
            if previous:
                return self._source(previous)
        if derived_from is not None or shown:
            if attachment is not None or not source.text or len(source.text) > 1_000_000:
                raise ValueError("A derived source is inline text")
        # Write and fsync the blob file outside SQLite BEGIN IMMEDIATE so disk sync
        # never holds the database write lock.
        blob = self.db.blob(raw)
        committed_blob = False
        try:
            with self.db.connect(write=True) as conn:
                previous = conn.execute(
                    "SELECT * FROM sources WHERE namespace=? AND source_key=? AND version=? AND scope=?", identity
                ).fetchone()
                sid = previous["id"] if previous else "src_" + digest(identity)[:32]
                if conn.execute("SELECT 1 FROM tombstones WHERE key=?", (sid,)).fetchone():
                    raise Deleted("This source was explicitly deleted")
                if previous:
                    return self._source(previous)
                rests_on = []
                if derived_from is not None or shown:
                    kept, rests_on = self._derivable(conn, derived_from or (), source.scope, shown or ())
                    derived_from = kept if derived_from is not None else None
                stamp = now()
                data = source.model_dump(exclude={"text"})
                data["byte_length"] = len(raw)
                if derived_from is not None:
                    data["derived_from"] = derived_from
                conn.execute(
                    "INSERT INTO sources(id,namespace,source_key,version,scope,session,received_at,occurred_at,hash,blob,data,model) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
                    (
                        sid,
                        source.namespace,
                        source.key,
                        source.version,
                        source.scope.key(),
                        source.session,
                        stamp,
                        source.occurred_at,
                        "",
                        blob,
                        dumps(data),
                        "pending"
                        if source.extract
                        or (
                            attachment is not None
                            and source.media_type.startswith(("image/", "audio/", "video/"))
                        )
                        else "not_requested",
                    ),
                )
                # What a source is gets decided once, as it arrives. Its row and the root record's
                # stamp belong to the first revision, so no stored record is rewritten to mark it.
                from .read_policy import STAMP, classify_receipt, indexed

                found = classify_receipt(self, conn, sid, source, record_text)
                origin = (found.label or found.kind) if found else None
                # Deterministic text imports can be committed with the receipt.
                if attachment is None and source.text and len(source.text) <= 1_000_000:
                    confirmation = {
                        "explicit": "explicit",
                        "operation": "observed",
                        "document": "documented",
                        "model": "inferred",
                    }[source.authority]
                    record = RecordInput(
                        id="mem_" + digest([sid, "root"])[:32],
                        kind=source.kind,
                        title=source.title,
                        content=record_text,
                        scope=source.scope,
                        source_ids=[sid],
                        valid_from=source.occurred_at,
                        confirmation=confirmation,
                        generated=source.authority == "model",
                        evidence_ids=rests_on,
                        # The stamp is the engine's word: a caller cannot supply one it did not earn.
                        attributes={k: v for k, v in source.metadata.items() if k != STAMP}
                        | ({STAMP: origin} if origin else {}),
                    )
                    # The host's own bookkeeping is kept and classified, and never offered as a
                    # recall candidate: it stays out of the text index and the organise queue.
                    self._insert(conn, record, index=indexed(found))
                    self.supersede_source_versions(conn, sid)
                    conn.execute(
                        "UPDATE sources SET mechanical='complete' WHERE id=?", (sid,)
                    )
                else:
                    self.enqueue("parse", {"source_id": sid}, f"parse:{sid}", conn=conn)
                if source.extract:
                    dependencies = (
                        ["job_" + digest(f"parse:{sid}")[:32]]
                        if attachment is not None
                        or not source.text
                        or len(source.text) > 1_000_000
                        else []
                    )
                    self.enqueue(
                        "extract",
                        {"source_id": sid},
                        f"extract:{sid}",
                        dependencies,
                        conn=conn,
                    )
                self.db.bump(conn)
                result = self._source(
                    conn.execute("SELECT * FROM sources WHERE id=?", (sid,)).fetchone()
                )
            committed_blob = True
            return result
        finally:
            if not committed_blob:
                (self.db.blobs / blob).unlink(missing_ok=True)

    def supersede_source_versions(self, conn, sid):
        source = conn.execute("SELECT * FROM sources WHERE id=?", (sid,)).fetchone()
        metadata = json.loads(source["data"])
        checkpoint = metadata.get("kind") == "checkpoint"
        # Checkpoints replace only the same session's state. Document versions
        # follow their declared effective time, independent of delivery order.
        rows = conn.execute(
            "SELECT r.id,s.id source_id,s.occurred_at,s.received_at FROM records r JOIN evidence e ON e.record_id=r.id JOIN sources s ON s.id=e.source_id WHERE s.namespace=? AND s.scope=? AND r.status='active' AND "
            + ("s.session=? AND r.kind='checkpoint'" if checkpoint else "s.source_key=? AND r.kind!='checkpoint'"),
            (
                source["namespace"],
                source["scope"],
                source["session"] if checkpoint else source["source_key"],
            ),
        ).fetchall()
        if not rows:
            return
        newest = max(rows, key=lambda r: (r["occurred_at"], r["received_at"]))[
            "source_id"
        ]
        for row in rows:
            if row["source_id"] != newest:
                data = self._get(conn, row["id"])
                if data["status"] != "active":
                    continue
                if len(data["source_ids"]) > 1:
                    if not data["generated"]:
                        continue
                    data["status"] = "unverified"
                else:
                    data["status"] = "superseded"
                data["attributes"]["new_source_id"] = newest
                self._save_revision(
                    conn,
                    data,
                    "checkpoint" if checkpoint else "document_version",
                    "Updated current source",
                )
                self._invalidate_dependents(conn, data["id"], "Updated current source")

    @staticmethod
    def _derived_root(conn, rid):
        """Whether `rid` is the root record of a derived source (stored with `derived_from`) -- not
        whether it cites one (CL6-MM-01)."""
        return derived_source(conn, rid) is not None

    def _invalidate_dependents(self, conn, rid, reason):
        # Invalidate generated conclusions, never silently promote a stale summary. A derived
        # source -- a reflection, a report, a creation's event -- depends on what it was written
        # from only so that deleting that takes it along: an archive, a correction, a replacement
        # or a newer version of an input leaves its root record, and what was built on it, as it
        # was. A note or a summary that only cites a derived source is an ordinary generated
        # record: its other inputs changing marks it unverified as before (CL6-MM-01).
        pending = [rid]
        visited = {rid}
        while pending:
            parent = pending.pop()
            for dep in conn.execute(
                "SELECT record_id FROM dependencies WHERE evidence_id=?",
                (parent,),
            ).fetchall():
                if dep[0] in visited:
                    continue
                visited.add(dep[0])
                if self._derived_root(conn, dep[0]):
                    continue
                pending.append(dep[0])
                child = self._get(conn, dep[0])
                if child["generated"] and child["status"] == "active":
                    child["status"] = "unverified"
                    child["attributes"]["stale_evidence"] = rid
                    self._save_revision(
                        conn, child, "evidence_changed", reason
                    )

    @staticmethod
    def _source(row):
        value = json.loads(row["data"])
        value.update(
            {
                k: row[k]
                for k in ("id", "received_at", "mechanical", "model", "deleted")
            }
        )
        value.update(
            status="deleted" if row["deleted"] else "received",
            revision=1,
            source_ids=[row["id"]],
            read_url=f"/v1/sources/{row['id']}",
            attachment_url=f"/v1/sources/{row['id']}/content",
        )
        return value

    def source(self, sid, *, content=False, cursor="", limit=100):
        with self.db.connect() as conn:
            row = conn.execute(
                "SELECT * FROM sources WHERE id=? AND deleted=0", (sid,)
            ).fetchone()
            if not row:
                raise Missing(sid)
            if content:
                return self.db.blobs / row["blob"]
            result = self._source(row)
            # A provenance read says what kind of evidence this is, so a configuration is not
            # taken for the owner's observed word. Only labelled sources gain keys.
            from .read_policy import ReadPolicy

            policy = ReadPolicy.load(self, Scope.model_validate_json(row["scope"]), "audit", conn=conn)
            if policy.enabled:
                root = conn.execute(
                    "SELECT data FROM records WHERE id=? AND deleted=0",
                    ("mem_" + digest([sid, "root"])[:32],),
                ).fetchone()
                policy.present_source(result, json.loads(root[0])["content"] if root else None)
            rows = [
                r[0]
                for r in conn.execute(
                    "SELECT e.record_id FROM evidence e JOIN records r ON r.id=e.record_id WHERE e.source_id=? AND r.deleted=0 AND r.id>? ORDER BY r.id LIMIT ?",
                    (sid, cursor, limit + 1),
                )
            ]
            result["record_ids"] = rows[:limit]
            result["cursor"] = rows[limit - 1] if len(rows) > limit else None
            return result

    def _insert(self, conn, record: RecordInput, *, index=True):
        rid = record.id or uid("mem")
        if conn.execute("SELECT 1 FROM tombstones WHERE key=?", (rid,)).fetchone():
            raise Deleted(rid, code="tombstoned")
        existing = conn.execute(
            "SELECT data FROM records WHERE id=?", (rid,)
        ).fetchone()
        if existing:
            stored = json.loads(existing[0])
            if (
                stored["content"] != record.content
                or stored["scope"] != record.scope.model_dump()
                or stored["kind"] != record.kind
            ):
                raise Conflict("Record id already belongs to different content", target=rid)
            return stored
        for sid in set(record.source_ids):
            row = conn.execute(
                "SELECT scope FROM sources WHERE id=? AND deleted=0", (sid,)
            ).fetchone()
            if not row:
                raise Missing(f"Source {sid}")
            if row[0] != record.scope.key():
                raise Conflict("Source and record scopes differ")
        for evidence in set(
            record.evidence_ids + ([record.parent_id] if record.parent_id else [])
        ):
            row = self._get(conn, evidence)
            if row["scope"] != record.scope.model_dump():
                raise Conflict("Evidence and record scopes differ")
        stamp = now()
        data = record.model_dump()
        if not record.source_ids:
            data["attributes"]["source_completeness"] = "missing"
        data.update(
            id=rid,
            revision=1,
            received_at=stamp,
            updated_at=stamp,
            source_ids=sorted(set(record.source_ids)),
            evidence_ids=sorted(set(record.evidence_ids)),
            read_url=f"/v1/memories/{rid}",
            instruction_authority="data",
        )
        conn.execute(
            "INSERT INTO records VALUES(?,?,?,?,?,?,?,?,?,?,?,?,0)",
            (
                rid,
                record.kind,
                record.scope.key(),
                record.status,
                record.valid_from,
                record.valid_until,
                stamp,
                stamp,
                1,
                record.importance,
                record.parent_id,
                dumps(data),
            ),
        )
        # Revision 1 lives in `records.data` until the record is revised to rev 2;
        # `_save_revision` snapshots rev 1 into `revisions` before writing rev 2.
        # Standalone blob-locator records without a backing `sources` row still record
        # rev 1 so backup `_referenced_blobs` retains historical blob references even
        # across direct row updates.
        if data.get("locator", {}).get("blob") and not data.get("source_ids"):
            conn.execute(
                "INSERT INTO revisions VALUES(?,?,?,?,?,?)",
                (rid, 1, stamp, "create", "", dumps(data)),
            )
        for sid in data["source_ids"]:
            conn.execute("INSERT INTO evidence VALUES(?,?)", (rid, sid))
        for evidence in data["evidence_ids"]:
            conn.execute("INSERT INTO dependencies VALUES(?,?)", (rid, evidence))
        if record.parent_id:
            self._relation(
                conn, rid, "part_of", record.parent_id, {"basis": "document structure"}
            )
        if index and self._indexable(conn, data):
            self._index_text(conn, data)
            self._dirty(conn, data)
        return data

    def add_record(self, record: RecordInput, command_id: str) -> dict:
        with self.db.connect(write=True) as conn:

            def run():
                result = self._insert(conn, record)
                self.db.bump(conn)
                return result

            return self.command(conn, f"record:{command_id}", record.model_dump(), run)

    def _dirty(self, conn, data):
        from kin_mind.procedures import invalidate_source
        invalidate_source(self, conn, data)
        from kin_mind.traits import invalidate_source as trait_source_changed
        trait_source_changed(conn, data)
        from kin_mind.lifecycle import record_changed
        record_changed(conn, data)
        from kin_mind.judgment_cache import invalidate
        # A revised record ends every judgment that rested on its earlier revision.
        invalidate(conn, [data["id"]])
        if data.get("status") != "active":
            # Organising and embedding operate on active records only; non-active records
            # (unverified, archived, superseded, retracted) must not accumulate in dirty or embed.
            conn.execute("DELETE FROM dirty WHERE record_id=?", (data["id"],))
            return
        conn.execute(
            "INSERT INTO dirty VALUES(?,?) ON CONFLICT(record_id) DO UPDATE SET revision=excluded.revision",
            (data["id"], data["revision"]),
        )
        self.enqueue(
            "embed",
            {"record_id": data["id"], "revision": data["revision"]},
            f"embed:{data['id']}:{data['revision']}",
            conn=conn,
        )
        if data.get("locator", {}).get("type") in {"image", "keyframe"}:
            self.enqueue(
                "visual_embed",
                {"record_id": data["id"], "revision": data["revision"]},
                f"visual-embed:{data['id']}:{data['revision']}",
                conn=conn,
            )

    @staticmethod
    def _index_text(conn, data):
        rowid = conn.execute(
            "SELECT rowid FROM records WHERE id=?", (data["id"],)
        ).fetchone()[0]
        conn.execute("DELETE FROM search WHERE rowid=?", (rowid,))
        conn.execute(
            "INSERT INTO search(rowid,id,tokens) VALUES(?,?,?)",
            (rowid, data["id"], tokenize(data["title"] + " " + data["content"])),
        )

    @staticmethod
    def _get(conn, rid, at=None, known_at=None):
        current = conn.execute(
            "SELECT * FROM records WHERE id=? AND deleted=0", (rid,)
        ).fetchone()
        if not current:
            raise Missing(rid)
        if known_at:
            row = conn.execute(
                "SELECT data FROM revisions WHERE record_id=? AND changed_at<=? ORDER BY revision DESC LIMIT 1",
                (rid, known_at),
            ).fetchone()
            if row:
                return json.loads(row[0])
            if current["revision"] == 1 and current["received_at"] <= known_at:
                return json.loads(current["data"])
            raise Missing(rid)
        return json.loads(current["data"])

    def get(self, rid, at=None, known_at=None):
        with self.db.connect() as conn:
            data = self._get(conn, rid, at, known_at)
            if at:
                data["valid_at_query"] = data["valid_from"] <= at and (
                    not data["valid_until"] or data["valid_until"] > at
                )
            data["independent_sources"] = conn.execute(
                "SELECT COUNT(*) FROM (SELECT DISTINCT s.namespace,s.source_key,s.scope FROM evidence e JOIN sources s ON s.id=e.source_id WHERE e.record_id=? AND s.deleted=0)",
                (rid,),
            ).fetchone()[0]
            return data

    def history(self, rid, cursor=2147483647, limit=50):
        with self.db.connect() as conn:
            record_row = conn.execute(
                "SELECT received_at,revision,data FROM records WHERE id=? AND deleted=0",
                (rid,),
            ).fetchone()
            if not record_row:
                raise Missing(rid)
            current = json.loads(record_row["data"])
            rows = [
                dict(r) | {"data": json.loads(r["data"])}
                for r in conn.execute(
                    "SELECT * FROM revisions WHERE record_id=? AND revision<? ORDER BY revision DESC LIMIT ?",
                    (rid, cursor, limit),
                )
            ]
            if (
                record_row["revision"] == 1
                and 1 < cursor
                and len(rows) < limit
                and not any(r["revision"] == 1 for r in rows)
            ):
                rows.append(
                    {
                        "record_id": rid,
                        "revision": 1,
                        "changed_at": record_row["received_at"],
                        "action": "create",
                        "reason": "",
                        "data": json.loads(record_row["data"]),
                    }
                )
            # Reading the versions of a record is an audit read: every revision is there, and
            # what is not experience says so instead of showing the stored confirmation.
            from .read_policy import ReadPolicy

            policy = ReadPolicy.load(
                self, Scope(**current["scope"]), "audit", conn=conn
            )
            if policy.enabled:
                for row in rows:
                    policy.present(row["data"], row["data"])
        return rows

    def _save_revision(self, conn, data, action, reason):
        prior = conn.execute(
            "SELECT received_at,revision,data FROM records WHERE id=?",
            (data["id"],),
        ).fetchone()
        if prior and prior["revision"] == 1:
            # Persist the initial rev-1 snapshot into `revisions` before moving to rev 2.
            conn.execute(
                "INSERT OR IGNORE INTO revisions VALUES(?,?,?,?,?,?)",
                (data["id"], 1, prior["received_at"], "create", "", prior["data"]),
            )
        data["revision"] += 1
        data["updated_at"] = now()
        checked = RecordInput.model_validate(
            {k: v for k, v in data.items() if k in RecordInput.model_fields}
        )
        data.update(checked.model_dump())
        conn.execute(
            "UPDATE records SET kind=?,scope=?,status=?,valid_from=?,valid_until=?,updated_at=?,revision=?,importance=?,data=? WHERE id=?",
            (
                data["kind"],
                checked.scope.key(),
                data["status"],
                data["valid_from"],
                data["valid_until"],
                data["updated_at"],
                data["revision"],
                data["importance"],
                dumps(data),
                data["id"],
            ),
        )
        conn.execute(
            "INSERT INTO revisions VALUES(?,?,?,?,?,?)",
            (
                data["id"],
                data["revision"],
                data["updated_at"],
                action,
                reason,
                dumps(data),
            ),
        )
        if self._indexable(conn, data):
            self._index_text(conn, data)
            self._dirty(conn, data)
            if data["status"] != "active":
                # Organising reads active records only: a row for one that left active use
                # would stay in the queue for ever (DB1-08).
                conn.execute("DELETE FROM dirty WHERE record_id=?", (data["id"],))
        else:
            rowid = conn.execute("SELECT rowid FROM records WHERE id=?", (data["id"],)).fetchone()[0]
            conn.execute("DELETE FROM search WHERE rowid=?", (rowid,))

    @staticmethod
    def _indexable(conn, data):
        """Whether a record belongs in the text index: not when every source behind it is
        classified as an origin nothing reads as memory (the host's own bookkeeping)."""
        from .read_policy import UNINDEXED_ORIGINS, origin_of_rule

        ids = sorted(set(data.get("source_ids") or ()))
        if not ids:
            return True
        from kin_mind.erasure import pages
        for page in pages(conn, ids, 400):
            marks = ",".join("?" for _ in page)
            unindexed = {row[0] for row in conn.execute(
                f"SELECT source_id,rule FROM source_evidence_class WHERE source_id IN ({marks})", page)
                if origin_of_rule(row[1]) in UNINDEXED_ORIGINS}
            if not unindexed.issuperset(page):
                return True
        return False

    def revise(self, rid, change: RevisionInput, *, conn=None):
        with (self.db.connect(write=True) if conn is None else nullcontext(conn)) as conn:

            def run():
                data = self._get(conn, rid)
                if data["revision"] != change.expected_revision:
                    # A formatted message is never a static literal, so this one
                    # carries its classification and its versions as keywords.
                    raise Conflict(
                        f"Revision changed; current revision is {data['revision']}",
                        kind="runtime", code="record-revision-changed", target=rid,
                        expected=change.expected_revision, actual=data["revision"],
                    )
                statuses = {
                    "confirm": "active",
                    "retract": "retracted",
                    "replace": "superseded",
                    "refute": "refuted",
                    "archive": "archived",
                    "restore": "active",
                }
                if change.action == "rollback":
                    old = conn.execute(
                        "SELECT data FROM revisions WHERE record_id=? AND revision=?",
                        (rid, change.target_revision),
                    ).fetchone()
                    if old:
                        restored = json.loads(old[0])
                    elif change.target_revision == 1 and data["revision"] == 1:
                        restored = dict(data)
                    else:
                        raise Missing("Revision")
                    for key in (
                        "content",
                        "status",
                        "attributes",
                        "valid_from",
                        "valid_until",
                        "confirmation",
                    ):
                        data[key] = restored[key]
                elif change.action in statuses:
                    data["status"] = statuses[change.action]
                if change.action in ("confirm", "correct"):
                    data["confirmation"] = "verified"
                    data["status"] = "active"
                if (
                    change.action == "correct"
                    and change.content is None
                    and change.attributes is None
                ):
                    raise ValueError("Correction requires content or attributes")
                if change.content is not None:
                    if not change.content.strip():
                        raise ValueError("Content cannot be empty")
                    data["content"] = change.content
                if change.attributes is not None:
                    data["attributes"] = data["attributes"] | change.attributes
                if change.action == "replace":
                    other = self._get(conn, change.replacement_id)
                    if (
                        other["scope"] != data["scope"]
                        or other["id"] == rid
                        or other["status"] != "active"
                    ):
                        raise Conflict(
                            "Replacement must be another active record in the same scope"
                        )
                    data["attributes"]["superseded_by"] = other["id"]
                    self._relation(
                        conn,
                        rid,
                        "superseded_by",
                        other["id"],
                        {"reason": change.reason},
                    )
                self._save_revision(conn, data, change.action, change.reason)
                self._invalidate_dependents(conn, rid, change.reason)
                if data["status"] != "active" or data["attributes"].get("completed"):
                    # The scheduler's one cancel rule: a delivery whose request may be
                    # on the network is never called canceled.
                    from .scheduler import withdraw

                    withdraw(
                        conn,
                        "schedule_id IN (SELECT id FROM schedules WHERE record_id=?)",
                        (rid,),
                    )
                    conn.execute(
                        "UPDATE schedules SET state='canceled',revision=revision+1,data=json_set(data,'$.generation',COALESCE(json_extract(data,'$.generation'),0)+1) WHERE record_id=?",
                        (rid,),
                    )
                else:
                    # A dispatched delivery keeps its frozen body, so a retry repeats
                    # the same bytes. One still waiting takes the new text, and a claim
                    # on it is released so that it is frozen again from this revision.
                    conn.execute(
                        "UPDATE outbox SET lease_until=CASE WHEN lease_until=json_extract(data,'$.claim.lease_until') THEN NULL ELSE lease_until END,"
                        "data=json_remove(json_set(data,'$.text',?,'$.record_revision',?),'$.claim') "
                        "WHERE schedule_id IN (SELECT id FROM schedules WHERE record_id=?) AND state IN ('suggested','ready','retry') AND json_extract(data,'$.dispatch.body') IS NULL",
                        (data["content"], data["revision"], rid),
                    )
                self.db.bump(conn)
                return data

            return self.command(
                conn, f"revision:{change.command_id}", [rid, change.model_dump()], run
            )

    def _relation(self, conn, subject, predicate, object_, attributes):
        left, right = self._get(conn, subject), self._get(conn, object_)
        if left["scope"] != right["scope"]:
            raise Conflict("Cross-scope relations are not allowed")
        rid = "rel_" + digest([subject, predicate, object_])[:32]
        scope = Scope(**left["scope"]).key()
        conn.execute(
            "INSERT INTO relations VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data",
            (rid, subject, predicate, object_, scope, dumps(attributes)),
        )
        return {
            "id": rid,
            "subject": subject,
            "predicate": predicate,
            "object": object_,
            "attributes": attributes,
        }

    def relate(self, subject, predicate, object_, attributes=None):
        if predicate not in {
            "coexists",
            "refutes",
            "supports",
            "superseded_by",
            "part_of",
            "follows",
            "about",
            "verifies",
            "counterexample",
            "related",
        }:
            raise ValueError("Unknown relationship")
        with self.db.connect(write=True) as conn:
            result = self._relation(conn, subject, predicate, object_, attributes or {})
            self.db.bump(conn)
            return result

    def list_records(
        self,
        scope: Scope,
        kind=None,
        status=None,
        cursor=None,
        limit=50,
        group=None,
        query=None,
    ):
        clauses = ["scope=?", "deleted=0"]
        values = [scope.key()]
        if query:
            words = list(dict.fromkeys(tokenize(query).split()))[:40]
            if not words:
                return {"items": [], "cursor": None}
            clauses.append("id IN (SELECT id FROM search WHERE search MATCH ?)")
            values.append(" AND ".join('"' + w.replace('"', '""') + '"' for w in words))
        if kind:
            clauses.append("kind=?")
            values.append(kind)
        groups = {
            "diary": ["diary", "summary", "portrait", "self_narrative", "prediction"],
            "timeline": [
                "episode",
                "checkpoint",
                "relationship",
                "commitment",
                "reminder",
                "state",
            ],
        }
        if group in groups:
            clauses.append("kind IN (" + ",".join("?" for _ in groups[group]) + ")")
            values.extend(groups[group])
        if status:
            clauses.append("status=?")
            values.append(status)
        if cursor:
            clauses.append("id>?")
            values.append(cursor)
        limit = max(1, min(200, limit))
        with self.db.connect() as conn:
            rows = conn.execute(
                "SELECT id,data FROM records WHERE "
                + " AND ".join(clauses)
                + " ORDER BY id LIMIT ?",
                values + [limit + 1],
            ).fetchall()
            from .read_policy import ReadPolicy

            # A listing is an audit read: everything is there, and what is not experience says
            # so. Classified before the attributes are blanked, because the rules read them.
            policy = ReadPolicy.load(self, scope, "audit", conn=conn)
        items = []
        for row in rows[:limit]:
            data = json.loads(row["data"])
            policy.present(data, data)
            data.update(content_length=len(data["content"]), preview=True)
            data["content"] = data["content"][:2000]
            data["attributes"] = {}
            data["locator"] = {
                key: value
                for key, value in data.get("locator", {}).items()
                if key
                in {
                    "type",
                    "page",
                    "row",
                    "start_seconds",
                    "end_seconds",
                    "char_start",
                    "char_end",
                }
            }
            data["source_count"] = len(data["source_ids"])
            data["source_ids"] = data["source_ids"][:20]
            data["evidence_ids"] = data.get("evidence_ids", [])[:20]
            items.append(data)
        return {
            "items": items,
            "cursor": rows[limit - 1]["id"] if len(rows) > limit else None,
        }

    def delete(self, rid):
        """Erase source-backed records and derived conclusions, retaining only tombstones.

        Corrections/retractions use revisions. Explicit deletion removes historical text.
        An explicitly reimported new source must have a new source identity/version.

        What goes is `maintenance.erase_set`, the same set the preview shows. Everything else is
        touched only where it names what goes: stored command results, sessions, prefetch rows,
        metrics and jobs are found by the identifiers in them, not cleared wholesale, and the
        mind's own layers — graph, state, wishes, plans, caches, and every revision of the state
        — lose the words through `kin_mind.erasure`, the history in batches by a job.
        """
        from kin_mind.erasure import erase as erase_derived, mentions, queue_history
        from kin_mind.lifecycle import record_deleted

        from .maintenance import erase_set

        with self.db.connect(write=True) as conn:
            stamp = now()
            deleted, source_ids = erase_set(conn, rid)
            blobs_to_remove, record_ids, removed_sources, tombstoned_sources = set(), set(), set(), set()
            for current in deleted:
                row = conn.execute(
                    "SELECT rowid FROM records WHERE id=?", (current,)
                ).fetchone()
                if row:
                    conn.execute("DELETE FROM search WHERE rowid=?", (row[0],))
                    old_data = self._get(conn, current)
                    record_deleted(conn, old_data, stamp)
                    blobs_to_remove.update(r[0] for r in conn.execute(
                        "SELECT json_extract(data,'$.locator.blob') FROM revisions WHERE record_id=?", (current,)
                    ) if r[0])
                    if old_data["locator"].get("blob"):
                        blobs_to_remove.add(old_data["locator"]["blob"])
                family_ids = [
                    r[0]
                    for r in conn.execute(
                        "SELECT family_id FROM members WHERE record_id=?", (current,)
                    )
                ]
                for family_id in family_ids:
                    conn.execute(
                        "DELETE FROM family_revisions WHERE id=?", (family_id,)
                    )
                    conn.execute("DELETE FROM families WHERE id=?", (family_id,))
                    conn.execute("DELETE FROM members WHERE family_id=?", (family_id,))
                conn.execute(
                    "INSERT OR IGNORE INTO tombstones VALUES(?,?)", (current, stamp)
                )
                if conn.execute("DELETE FROM records WHERE id=?", (current,)).rowcount:
                    record_ids.add(current)
                conn.execute("DELETE FROM revisions WHERE record_id=?", (current,))
                conn.execute("DELETE FROM evidence WHERE record_id=?", (current,))
                conn.execute(
                    "DELETE FROM dependencies WHERE record_id=? OR evidence_id=?",
                    (current, current),
                )
                conn.execute(
                    "DELETE FROM relations WHERE subject=? OR object=?",
                    (current, current),
                )
                conn.execute("DELETE FROM members WHERE record_id=?", (current,))
                conn.execute("DELETE FROM dirty WHERE record_id=?", (current,))
                conn.execute("DELETE FROM feedback WHERE record_id=?", (current,))
                conn.execute("DELETE FROM prefetch WHERE record_id=?", (current,))
                conn.execute(
                    "DELETE FROM outbox WHERE schedule_id IN (SELECT id FROM schedules WHERE record_id=?)",
                    (current,),
                )
                conn.execute("DELETE FROM schedules WHERE record_id=?", (current,))
            for sid in source_ids:
                if not conn.execute(
                    "SELECT 1 FROM evidence WHERE source_id=? LIMIT 1", (sid,)
                ).fetchone():
                    conn.execute(
                        "INSERT OR IGNORE INTO tombstones VALUES(?,?)", (sid, stamp)
                    )
                    tombstoned_sources.add(sid)
                    row = conn.execute("DELETE FROM sources WHERE id=? RETURNING blob", (sid,)).fetchone()
                    if row:
                        removed_sources.add(sid)
                        if row[0]:
                            blobs_to_remove.add(row[0])
                    conn.execute(
                        "DELETE FROM source_evidence_class WHERE source_id=?", (sid,)
                    )
            source_ids = removed_sources
            erased = frozenset(record_ids) | tombstoned_sources
            # A settled exploration that names any of it kept copies in its working directory that
            # no row of the store reaches: they lose their words once this commits (OPS-03).
            from kin_mind.workdirs import erased_runs
            workdirs = erased_runs(conn, erased)
            # Stored command results and session sets name what they returned; the ones that
            # name something erased may hold its text. The rest are other people's receipts.
            for table, column in (("commands", "result"), ("sessions", "data"), ("metrics", "data")):
                for row in mentions(conn, table, erased, "rowid AS key", column=column):
                    conn.execute(f"DELETE FROM {table} WHERE rowid=?", (row["key"],))
            # The mind's own layers, inside this transaction; its state history by a job. The
            # compressed context that names what was erased goes whatever the scope's sweep
            # setting; a scope that opted into the sweep still loses the whole cache as before.
            erase_derived(conn, record_ids, tombstoned_sources, stamp)
            from kin_mind.maintenance import purge_context_cache_on_erase
            purge_context_cache_on_erase(conn)
            history_job = queue_history(self, conn, erased, blobs=blobs_to_remove, workdirs=workdirs)
            # A job about something erased keeps its row and loses its payload; one still to
            # run is canceled. Found by the identifiers in the payload, not by reading them all.
            # Cleanup jobs intentionally carry the IDs they still owe work for.
            for job in mentions(conn, "jobs", erased, "id,kind,state,payload", column="payload"):
                if job["kind"] in ("erase_history", "purge_vectors"):
                    continue
                try:
                    payload = json.loads(job["payload"])
                except ValueError:
                    payload = {}
                if not isinstance(payload, dict):
                    continue
                hit = payload.get("record_id") in deleted or payload.get("source_id") in source_ids
                if not hit:
                    for list_key in ("ids", "record_ids", "source_ids"):
                        vals = payload.get(list_key)
                        if isinstance(vals, list) and any(isinstance(v, str) and v in erased for v in vals):
                            hit = True
                            break
                if not hit:
                    continue
                conn.execute(
                    "UPDATE job_recovery SET target='[deleted]',prev_error=NULL WHERE job_id=?",
                    (job["id"],),
                )
                conn.execute(
                    "UPDATE jobs SET payload='{}',error=NULL,"
                    "state=CASE WHEN state IN ('complete','failed','canceled') THEN state ELSE 'canceled' END"
                    " WHERE id=?",
                    (job["id"],),
                )
            purge_job = self.enqueue("purge_vectors", {"ids": sorted(erased)}, f"purge:{uuid.uuid4().hex}", conn=conn)
            self.db.bump(conn)
        with self.cache_lock:
            self.cache.clear()
        if history_job and (blobs_to_remove or workdirs):
            self.clean_files(history_job, immediate=True)
        return {
            "id": rid,
            "status": "deleted",
            "deleted_count": len(deleted),
            "revision": 0,
            "source_ids": sorted(source_ids),
            "record_ids": sorted(record_ids),
            "history_job": history_job,
            "job_ids": [job for job in (history_job, purge_job) if job],
        }

    @staticmethod
    def _blob_used(conn, blob):
        return any(conn.execute(sql, (blob,)).fetchone() for sql in (
            "SELECT 1 FROM sources WHERE deleted=0 AND blob=? LIMIT 1",
            "SELECT 1 FROM records WHERE deleted=0 AND json_extract(data,'$.locator.blob')=? LIMIT 1",
            "SELECT 1 FROM revisions v JOIN records r ON r.id=v.record_id WHERE r.deleted=0 "
            "AND json_extract(v.data,'$.locator.blob')=? LIMIT 1",
        ))

    def clean_files(self, job_id, *, immediate=False):
        """Retire each item only after its filesystem operation has succeeded."""
        from kin_mind.workdirs import sweep_erased
        with self.db.connect() as conn:
            payload = json.loads(conn.execute("SELECT payload FROM jobs WHERE id=?", (job_id,)).fetchone()[0])
        for key in ("blobs", "workdirs"):
            for item in payload.get(key, ()):
                try:
                    with self.db.connect(write=True) as conn:
                        pending = json.loads(conn.execute("SELECT payload FROM jobs WHERE id=?", (job_id,)).fetchone()[0])
                        if item not in pending.get(key, ()):
                            continue
                        if key == "blobs":
                            if Path(item).name == item and item not in (".", "..") and not self._blob_used(conn, item):
                                (self.db.blobs / item).unlink(missing_ok=True)
                        else:
                            directory = Path(item["path"])
                            if directory.name != item["run_id"]:
                                raise OSError("Exploration directory does not match run")
                            sweep_erased({str(directory): item["state"]})
                        pending[key].remove(item)
                        if not pending[key]:
                            del pending[key]
                        conn.execute("UPDATE jobs SET payload=? WHERE id=?", (dumps(pending), job_id))
                except OSError as exc:
                    if not immediate:
                        raise
                    with self.db.connect(write=True) as conn:
                        conn.execute("UPDATE jobs SET error=? WHERE id=? AND state='pending'",
                                     (type(exc).__name__, job_id))

    def gc_blobs(self):
        # Perform the filesystem walk outside SQLite BEGIN IMMEDIATE so scanning thousands
        # of blob files never blocks writers. Recent orphan blobs (<60s) stay untouched
        # because blob creation intentionally precedes the receipt transaction.
        cutoff = time.time() - 60
        with self.db.connect() as conn:
            used = {
                r[0] for r in conn.execute("SELECT blob FROM sources WHERE deleted=0 AND blob IS NOT NULL")
            }
            used.update(
                r[0]
                for r in conn.execute(
                    "SELECT json_extract(data,'$.locator.blob') FROM records WHERE deleted=0 AND json_extract(data,'$.locator.blob') IS NOT NULL"
                )
            )
            used.update(
                r[0]
                for r in conn.execute(
                    "SELECT json_extract(v.data,'$.locator.blob') FROM revisions v JOIN records r ON r.id=v.record_id "
                    "WHERE r.deleted=0 AND json_extract(v.data,'$.locator.blob') IS NOT NULL"
                )
            )
        candidates = []
        for path in self.db.blobs.iterdir():
            if path.name in used:
                continue
            try:
                if path.stat().st_mtime < cutoff:
                    candidates.append(path)
            except OSError:
                continue
        if not candidates:
            return
        # Re-verify only the few stale candidate names via indexed lookups before unlinking.
        for path in candidates:
            with self.db.connect(write=True) as conn:
                if not self._blob_used(conn, path.name):
                    path.unlink(missing_ok=True)

    def enqueue(self, kind, payload, key, dependencies=(), *, conn=None, priority=100):
        if conn is None:
            with self.db.connect(write=True) as transaction:
                return self.enqueue(kind, payload, key, dependencies, conn=transaction, priority=priority)
        jid = "job_" + digest(key)[:32]
        existing = conn.execute(
            "SELECT kind,payload FROM jobs WHERE id=?", (jid,)
        ).fetchone()
        if existing and (
            existing["kind"] != kind or existing["payload"] != dumps(payload)
        ):
            raise Conflict("Job key reused with a different task")
        stamp = now()
        conn.execute(
            "INSERT OR IGNORE INTO jobs(id,kind,unique_key,payload,state,available,created_at,updated_at,priority) VALUES(?,?,?,?,'pending',?,?,?,?)",
            (jid, kind, key, dumps(payload), time.time(), stamp, stamp, priority),
        )
        for dependency in dependencies:
            conn.execute(
                "INSERT OR IGNORE INTO job_dependencies VALUES(?,?)", (jid, dependency)
            )
        return jid

    def settings(self, key, value=None):
        if key == "maintenance" and value is not None:
            if not isinstance(value, dict):
                raise ValueError("Maintenance settings must be an object")
            interval = value.get("interval_seconds", 60)
            batch = value.get("organize_batch", 20)
            if type(interval) not in (int, float) or not 30 <= interval <= 86400:
                raise ValueError("Maintenance interval must be between 30 and 86400 seconds")
            if type(batch) is not int or batch < 2:
                raise ValueError("Organize batch must be an integer of at least 2")
            if type(value.get("narratives", False)) is not bool:
                raise ValueError("Narratives must be a boolean")
        with self.db.connect(write=value is not None) as conn:
            if value is not None:
                conn.execute(
                    "INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET data=excluded.data",
                    (key, dumps(value)),
                )
                self.db.bump(conn)
                # Changing a model cannot repair a broken library or enable a lifecycle feature.
                if key == "models":
                    conn.execute(
                        "UPDATE jobs SET state='pending',error=NULL,available=? WHERE state='waiting_config' AND "
                        "(error LIKE 'Configure model role: %' OR error LIKE 'Set environment variable for role: %' "
                        "OR error LIKE 'Embedding requires %')",
                        (time.time(),),
                    )
            row = conn.execute(
                "SELECT data FROM settings WHERE key=?", (key,)
            ).fetchone()
            return json.loads(row[0]) if row else {}

    def recall(self, request, **options):
        from .retrieval import recall

        return recall(self, request, **options)

    def overview(self):
        with self.db.connect() as conn:
            counts = {
                table: conn.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]
                for table in ("sources", "records", "families", "schedules")
            }
            counts["jobs"] = {
                r[0]: r[1]
                for r in conn.execute("SELECT state,COUNT(*) FROM jobs GROUP BY state")
            }
            counts["job_details"] = [
                {"state": row[0], "kind": row[1], "error": row[2], "count": row[3]}
                for row in conn.execute(
                    "SELECT state,kind,error,COUNT(*) FROM jobs "
                    "WHERE state IN ('failed','retry','waiting_config') "
                    "GROUP BY state,kind,error ORDER BY COUNT(*) DESC LIMIT 50"
                )
            ]
            counts["statistics_scope"] = "store"
            counts["kinds"] = {
                r[0]: r[1]
                for r in conn.execute(
                    "SELECT kind,COUNT(*) FROM records WHERE deleted=0 GROUP BY kind"
                )
            }
            counts["generation"] = self.db.generation(conn)
            counts["dirty"] = conn.execute("SELECT COUNT(*) FROM dirty").fetchone()[0]
            counts["indexes"] = [
                json.loads(r[0])
                for r in conn.execute("SELECT data FROM vector_indexes")
            ]
            from kin_mind.maintenance import STATS_NAMES, STATS_WINDOW, ring_enabled

            if ring_enabled(conn):
                # The window was the newest 2,000 rows of the whole table, so a name
                # that fires rarely left this answer long before it left the table:
                # with a model call writing three rows, a store that had been busy for
                # a day could not say what its own recall latency was. Each of the
                # three names this reads now brings its own newest 2,000 samples,
                # which is the same window applied where the ring now is.
                metrics = [
                    row
                    for name in STATS_NAMES
                    for row in conn.execute(
                        "SELECT name,value,data FROM metrics WHERE name=? ORDER BY id DESC LIMIT ?",
                        (name, STATS_WINDOW),
                    )
                ]
            else:
                metrics = conn.execute(
                    "SELECT name,value,data FROM metrics ORDER BY id DESC LIMIT 2000"
                ).fetchall()
        times = sorted(r["value"] for r in metrics if r["name"] == "recall_ms")
        counts["latency"] = {
            "samples": len(times),
            "p95_ms": times[min(len(times) - 1, int(len(times) * 0.95))]
            if times
            else None,
        }
        counts["model_cost"] = sum(
            r["value"] for r in metrics if r["name"] == "model_cost"
        )
        counts["model_tokens"] = sum(
            r["value"] for r in metrics if r["name"] == "model_tokens"
        )
        return counts
