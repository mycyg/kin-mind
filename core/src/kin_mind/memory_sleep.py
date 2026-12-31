"""Memory sleep: tidy what is redundant, propose what could be said once, lose nothing silently.

Three layers, cheapest first. Layer 1 needs neither model nor vectors: expired temporary items
and exact duplicates. Layer 2 merges near-duplicates by cosine similarity. Layer 3 hands related
items to an optional `synthesize_fn` and only proposes the result.

When archiving live items (`records` or `mind_memory_nodes`), the sleep run transactionally marks
them archived in the live store, updates graph projections, invalidates retrieval caches, and
records source tracking metadata in `mind_sleep_archive` so active recall genuinely excludes them
and `restore_sleep_archive` can restore them safely within the retention window. Members of a
synthesis are kept, never archived.

Functions that write are atomic. They commit only when the caller has no transaction open;
inside a caller's transaction the commit stays with the caller.
"""

from __future__ import annotations

import json
import logging
import math
import sqlite3
import time
import unicodedata
import uuid
from collections import defaultdict
from collections.abc import Callable, Iterable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

_DEFAULT_SCOPE_KEY = '{"project":"personal","persona":"default","collection":"default","world":"real"}'

_SCHEMA = (
    """CREATE TABLE IF NOT EXISTS mind_sleep_archive(
 archive_id TEXT PRIMARY KEY, original_id TEXT NOT NULL, content TEXT NOT NULL,
 source_ids_json TEXT NOT NULL, reason TEXT NOT NULL, merged_into TEXT,
 archived_at TEXT NOT NULL, expires_at TEXT NOT NULL, restored_at TEXT,
 scope TEXT, source_table TEXT, original_revision INT, original_status TEXT,
 archived_revision INT)""",
    "CREATE INDEX IF NOT EXISTS mind_sleep_archive_original ON mind_sleep_archive(original_id)",
    """CREATE TABLE IF NOT EXISTS mind_sleep_runs(
 run_id TEXT PRIMARY KEY, mode TEXT NOT NULL, examined INT, archived INT, synthesized INT,
 started_at TEXT NOT NULL, finished_at TEXT NOT NULL,
 scope TEXT, skipped INT DEFAULT 0, conflicts INT DEFAULT 0)""",
)

_ARCHIVE_MIGRATIONS = (
    ("scope", "TEXT"),
    ("source_table", "TEXT"),
    ("original_revision", "INT"),
    ("original_status", "TEXT"),
    ("archived_revision", "INT"),
)

_RUN_MIGRATIONS = (
    ("scope", "TEXT"),
    ("skipped", "INT DEFAULT 0"),
    ("conflicts", "INT DEFAULT 0"),
)

_POST_MIGRATION_INDEXES = (
    "CREATE INDEX IF NOT EXISTS mind_sleep_archive_scope ON mind_sleep_archive(scope, original_id, restored_at)",
    "CREATE INDEX IF NOT EXISTS mind_sleep_runs_scope ON mind_sleep_runs(scope, started_at DESC, run_id DESC)",
)

log = logging.getLogger(__name__)

SynthesizeFn = Callable[[list[dict]], dict | None]


@contextmanager
def _atomic(conn: sqlite3.Connection) -> Iterator[None]:
    # An outermost savepoint commits on RELEASE; a nested one leaves that to the caller.
    conn.execute("SAVEPOINT kin_sleep")
    try:
        yield
        conn.execute("RELEASE kin_sleep")
    except BaseException:
        if conn.in_transaction:
            conn.execute("ROLLBACK TO kin_sleep")
            conn.execute("RELEASE kin_sleep")
        raise


def _fetch(conn: sqlite3.Connection, sql: str, params: tuple | dict = ()) -> list[tuple]:
    cursor = conn.cursor()
    cursor.row_factory = None  # plain tuples, whatever row factory the connection carries
    return cursor.execute(sql, params).fetchall()


def _has_table(conn: sqlite3.Connection, name: str) -> bool:
    return bool(_fetch(conn, "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (name,)))


def _table_columns(conn: sqlite3.Connection, name: str) -> set[str]:
    return {row[1] for row in _fetch(conn, f"PRAGMA table_info({name})")}


def ensure_sleep_schema(conn: sqlite3.Connection) -> None:
    with _atomic(conn):
        for statement in _SCHEMA:
            conn.execute(statement)
        archive_cols = _table_columns(conn, "mind_sleep_archive")
        for col, col_type in _ARCHIVE_MIGRATIONS:
            if col not in archive_cols:
                conn.execute(f"ALTER TABLE mind_sleep_archive ADD COLUMN {col} {col_type}")
        run_cols = _table_columns(conn, "mind_sleep_runs")
        for col, col_type in _RUN_MIGRATIONS:
            if col not in run_cols:
                conn.execute(f"ALTER TABLE mind_sleep_runs ADD COLUMN {col} {col_type}")
        for statement in _POST_MIGRATION_INDEXES:
            conn.execute(statement)


def archived_ids(conn: sqlite3.Connection, scope: str | None = None) -> set[str]:
    """Ids currently sleep-archived (`restored_at IS NULL`, independent of `expires_at`).

    Restore-window expiry only affects restorability; it must never re-admit archived items.
    """
    if not _has_table(conn, "mind_sleep_archive"):
        return set()
    cols = _table_columns(conn, "mind_sleep_archive")
    # Legacy rows were snapshots only. They never changed a live record and cannot be restored into one.
    if scope is not None and "source_table" not in cols:
        return set()
    if scope is None:
        rows = _fetch(conn, "SELECT original_id FROM mind_sleep_archive WHERE restored_at IS NULL")
    else:
        rows = _fetch(
            conn,
            "SELECT original_id FROM mind_sleep_archive WHERE restored_at IS NULL AND scope=? AND source_table IS NOT NULL",
            (scope,),
        )
    return {row[0] for row in rows}


@dataclass(slots=True)
class _Memory:
    item: dict
    id: str
    content: str
    source_ids: list[str]
    text: str  # normalized content
    anchor: str | None  # the day it was said
    permanent: bool
    expires_at: datetime | None
    rank: tuple[float, int, str]
    unit: list[float] | None = None  # computed only for layer 1 survivors


def _moment(value: object) -> datetime | None:
    """An aware datetime (UTC when no offset is given), or None when it cannot be read."""
    try:
        parsed = datetime.fromisoformat(value)
    except (TypeError, ValueError):
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


def _anchor(sent_at: str | None) -> str | None:
    if sent_at is None:
        return None
    sent = _moment(sent_at)
    # An unreadable date is still not "no date": it only matches itself.
    return sent.date().isoformat() if sent else f"unreadable:{sent_at}"


def _unit(embedding: Iterable[float] | None) -> list[float] | None:
    try:
        vector = [float(value) for value in embedding]
    except (TypeError, ValueError, OverflowError):
        return None
    length = math.hypot(*vector)
    return [value / length for value in vector] if math.isfinite(length) and length > 0 else None


def _cosine(a: _Memory, b: _Memory) -> float | None:
    """None when the two cannot be compared: a vector is missing or their dimensions differ."""
    if a.unit is None or b.unit is None or len(a.unit) != len(b.unit):
        return None
    # Rounded so that float noise does not decide which side of a threshold a pair is on.
    return round(math.sumprod(a.unit, b.unit), 12)


def _memory(item: dict) -> _Memory:
    item_id, content, sources = item.get("id"), item.get("content"), item.get("source_ids")
    if not isinstance(item_id, str) or not isinstance(content, str):
        raise ValueError("every item needs a text id and content")  # noqa: TRY004
    if not isinstance(sources, (list, tuple, set, frozenset)) or not all(isinstance(s, str) for s in sources):
        raise ValueError(f"source_ids of {item_id!r} must be a list of ids")
    permanent = item.get("durability") != "temporary"
    return _Memory(
        item=item,
        id=item_id,
        content=content,
        source_ids=list(sources),
        text=" ".join(unicodedata.normalize("NFC", content).lower().split()),
        anchor=_anchor(item.get("sent_at")),
        permanent=permanent,
        expires_at=None if permanent else _moment(item.get("expires_at")),
        rank=(item.get("importance") or 0.0, item.get("access_count") or 0, item_id),
    )


def _synthesize(
    ranked: list[_Memory], synthesize_fn: SynthesizeFn, low: float, high: float, batch_size: int
) -> list[dict]:
    """Proposals for groups related to a common memory with cosine in `[low, high)`.

    `synthesize_fn` receives whole items, `sent_at` included, because related memories may come
    from different days. A group it declines or fails on is skipped.
    """
    proposals = []
    waiting = ranked
    while waiting:
        lead, *waiting = waiting
        related = []
        for memory in waiting:
            cosine = _cosine(lead, memory)
            if cosine is not None and low <= cosine < high:
                related.append(memory)
                if len(related) == batch_size - 1:
                    break
        if not related:
            continue
        cluster = [lead, *related]
        member_ids = [memory.id for memory in cluster]
        waiting = [memory for memory in waiting if memory.id not in member_ids]
        try:
            draft = synthesize_fn([dict(memory.item) for memory in cluster])
        except Exception as exc:  # noqa: BLE001 - one bad answer must not cost the whole cycle
            log.warning("synthesis of %d memories failed: %s", len(cluster), type(exc).__name__)
            continue
        content = draft.get("content") if isinstance(draft, dict) else None
        if not isinstance(content, str) or not content.strip():
            continue
        durability = draft.get("durability")
        if durability not in ("permanent", "temporary"):
            durability = "permanent" if any(memory.permanent for memory in cluster) else "temporary"
        proposals.append({
            "content": content,
            "durability": durability,
            # Taken from the members, never from the model: evidence is neither lost nor invented.
            "source_ids": list(dict.fromkeys(s for memory in cluster for s in memory.source_ids)),
            "member_ids": member_ids,
        })
    return proposals


def _plan(
    items: Iterable[dict],
    now: datetime,
    similarity_threshold: float,
    llm_low: float,
    llm_batch_size: int,
    synthesize_fn: SynthesizeFn | None,
) -> tuple[dict, dict[str, dict]]:
    if not 0 < similarity_threshold <= 1:
        raise ValueError("similarity_threshold must be in (0, 1]")
    if llm_batch_size < 2:
        raise ValueError("llm_batch_size must be at least 2")
    memories = [_memory(item) for item in items]
    if len({memory.id for memory in memories}) != len(memories):
        raise ValueError("item ids must be unique")  # or an item could be archived into itself

    archive: dict[str, tuple[str, str | None]] = {}
    exact = {}
    for memory in sorted(memories, key=lambda m: m.rank, reverse=True):
        if memory.expires_at is not None and memory.expires_at <= now:
            archive[memory.id] = ("expired", None)
            continue
        survivor = exact.setdefault((memory.anchor, memory.text), memory)
        if survivor is not memory:
            archive[memory.id] = ("exact_duplicate", survivor.id)

    # Only compare against higher-ranked survivors, never through a chain of neighbours.
    groups = defaultdict(list)
    ranked = []
    for memory in exact.values():
        memory.unit = _unit(memory.item.get("embedding"))
        if memory.unit is None:
            continue
        group = groups[memory.anchor, len(memory.unit)]
        for survivor in group:
            if _cosine(survivor, memory) >= similarity_threshold:
                archive[memory.id] = ("near_duplicate", survivor.id)
                break
        else:
            group.append(memory)
            ranked.append(memory)
    # A layer 1 survivor may itself be merged in layer 2: point at the memory that is really kept.
    for memory_id, (reason, target) in archive.items():
        while target in archive:
            target = archive[target][1]
        archive[memory_id] = (reason, target)

    by_id = {memory.id: memory.item for memory in memories}
    plan = {
        "examined": len(memories),
        "archive_proposed": [
            {
                "original_id": memory.id,
                "content": memory.content,
                "source_ids": memory.source_ids,
                "reason": archive[memory.id][0],
                "merged_into": archive[memory.id][1],
            }
            for memory in memories if memory.id in archive
        ],
        "synthesis_proposed": (
            _synthesize(ranked, synthesize_fn, llm_low, similarity_threshold, llm_batch_size)
            if synthesize_fn else []
        ),
        "kept_ids": [memory.id for memory in memories if memory.id not in archive],
    }
    return plan, by_id


def _now(now_iso: str | None) -> datetime:
    if now_iso is None:
        return datetime.now(timezone.utc)
    now = _moment(now_iso)
    if now is None:
        raise ValueError(f"now_iso must be an ISO 8601 timestamp, got {now_iso!r}")
    return now.astimezone(timezone.utc)


def _is_tombstoned(conn: sqlite3.Connection, ids: Iterable[str]) -> bool:
    check = [i for i in dict.fromkeys(ids) if isinstance(i, str) and i]
    if not check or not _has_table(conn, "tombstones"):
        return False
    marks = ",".join("?" for _ in check)
    return bool(_fetch(conn, f"SELECT 1 FROM tombstones WHERE key IN ({marks}) LIMIT 1", tuple(check)))


def _sources_live(conn: sqlite3.Connection, source_ids: list[str], scope: str | None) -> bool:
    if not source_ids or not _has_table(conn, "sources"):
        return True
    unique = list(dict.fromkeys(s for s in source_ids if isinstance(s, str) and s))
    if not unique:
        return True
    marks = ",".join("?" for _ in unique)
    if scope is not None:
        rows = _fetch(
            conn,
            f"SELECT id FROM sources WHERE id IN ({marks}) AND scope=? AND deleted=0",
            (*unique, scope),
        )
    else:
        rows = _fetch(conn, f"SELECT id FROM sources WHERE id IN ({marks}) AND deleted=0", tuple(unique))
    return len(rows) == len(unique)


def _bump_generation(conn: sqlite3.Connection) -> None:
    if _has_table(conn, "meta"):
        conn.execute("UPDATE meta SET value=value+1 WHERE key='generation'")


def _invalidate_caches(conn: sqlite3.Connection, scope: str | None, item_id: str) -> None:
    if _has_table(conn, "mind_context_cache"):
        if scope is not None:
            conn.execute(
                "DELETE FROM mind_context_cache WHERE scope=? AND instr(data,?)>0",
                (scope, item_id),
            )
        else:
            conn.execute("DELETE FROM mind_context_cache WHERE instr(data,?)>0", (item_id,))
    if _has_table(conn, "mind_semantic_cache"):
        conn.execute("DELETE FROM mind_semantic_cache")
    if _has_table(conn, "mind_judgment_cache"):
        from .judgment_cache import invalidate
        invalidate(conn, [item_id])
    if _has_table(conn, "mind_recall_vectors"):
        if scope is not None:
            conn.execute("DELETE FROM mind_recall_vectors WHERE scope=? AND item_id=?", (scope, item_id))
        else:
            conn.execute("DELETE FROM mind_recall_vectors WHERE item_id=?", (item_id,))
    _bump_generation(conn)


def _sync_graph_archive(
    conn: sqlite3.Connection,
    scope: str | None,
    item_id: str,
    *,
    archived: bool,
    now_text: str,
    new_ref_rev: int | None = None,
    original_rev: int | None = None,
    target_status: str = "active",
) -> None:
    """Keep graph projections and record evidence revisions in sync across sleep archive/restore."""
    if not scope or not _has_table(conn, "mind_graph_nodes"):
        return
    from eventmem.core.db import dumps
    from .graph import index_node as index_graph_node

    rows = _fetch(
        conn,
        "SELECT revision, state, data FROM mind_graph_nodes WHERE scope=? AND id=?",
        (scope, item_id),
    )
    if rows:
        rev, state, raw = rows[0]
        try:
            node = json.loads(raw)
        except ValueError:
            node = None
        if isinstance(node, dict):
            if archived and state == "active":
                next_rev = int(rev) + 1
                node["sleep_previous_graph_state"] = state
                node["state"] = "archived"
                node["revision"] = next_rev
                node["updated_at"] = now_text
                if new_ref_rev is not None:
                    node["reference_revision"] = new_ref_rev
                if item_id.startswith("mem_"):
                    node["reference_status"] = "archived"
                conn.execute(
                    "UPDATE mind_graph_nodes SET revision=?, updated_at=?, state=?, data=? WHERE scope=? AND id=?",
                    (next_rev, now_text, "archived", dumps(node), scope, item_id),
                )
                if _has_table(conn, "mind_graph_revisions"):
                    conn.execute(
                        "INSERT OR REPLACE INTO mind_graph_revisions VALUES(?,?,?,?)",
                        (item_id, next_rev, "node", dumps(node)),
                    )
                if _has_table(conn, "mind_graph_search"):
                    index_graph_node(conn, node)
            elif not archived and state == "archived":
                next_rev = int(rev) + 1
                prev_state = node.pop("sleep_previous_graph_state", "active")
                restored_state = prev_state if isinstance(prev_state, str) and prev_state else "active"
                node["state"] = restored_state
                node["revision"] = next_rev
                node["updated_at"] = now_text
                if new_ref_rev is not None:
                    node["reference_revision"] = new_ref_rev
                if item_id.startswith("mem_"):
                    node["reference_status"] = target_status
                    if original_rev is not None and new_ref_rev is not None and isinstance(node.get("evidence"), list):
                        for ref in node["evidence"]:
                            if isinstance(ref, dict) and ref.get("record_id") == item_id and ref.get("revision") == original_rev:
                                ref["revision"] = new_ref_rev
                conn.execute(
                    "UPDATE mind_graph_nodes SET revision=?, updated_at=?, state=?, data=? WHERE scope=? AND id=?",
                    (next_rev, now_text, restored_state, dumps(node), scope, item_id),
                )
                if _has_table(conn, "mind_graph_revisions"):
                    conn.execute(
                        "INSERT OR REPLACE INTO mind_graph_revisions VALUES(?,?,?,?)",
                        (item_id, next_rev, "node", dumps(node)),
                    )
                if _has_table(conn, "mind_graph_search"):
                    index_graph_node(conn, node)

    # On restore of an unmodified record, refresh evidence revisions on graph nodes/edges that
    # cited the pre-archive revision so they regain freshness without requiring manual re-appraisal.
    if not archived and item_id.startswith("mem_") and original_rev is not None and new_ref_rev is not None:
        node_ids: list[str] = []
        if _has_table(conn, "mind_graph_record_refs"):
            node_ids = [
                r[0] for r in _fetch(
                    conn,
                    "SELECT node_id FROM mind_graph_record_refs WHERE scope=? AND record_id=?",
                    (scope, item_id),
                )
            ]
        else:
            node_ids = [
                r[0] for r in _fetch(
                    conn,
                    "SELECT id FROM mind_graph_nodes WHERE scope=? AND instr(data,?)>0",
                    (scope, item_id),
                )
            ]
        for nid in dict.fromkeys(node_ids):
            if nid == item_id:
                continue
            nrows = _fetch(conn, "SELECT data FROM mind_graph_nodes WHERE scope=? AND id=?", (scope, nid))
            if not nrows:
                continue
            try:
                ndata = json.loads(nrows[0][0])
            except ValueError:
                continue
            evidence = ndata.get("evidence")
            if not isinstance(evidence, list):
                continue
            changed = False
            for ref in evidence:
                if isinstance(ref, dict) and ref.get("record_id") == item_id and ref.get("revision") == original_rev:
                    ref["revision"] = new_ref_rev
                    changed = True
            if changed:
                conn.execute(
                    "UPDATE mind_graph_nodes SET data=? WHERE scope=? AND id=?",
                    (dumps(ndata), scope, nid),
                )
        if _has_table(conn, "mind_graph_edges"):
            for eid, eraw in _fetch(
                conn,
                "SELECT id, data FROM mind_graph_edges WHERE scope=? AND instr(data,?)>0",
                (scope, item_id),
            ):
                try:
                    edata = json.loads(eraw)
                except ValueError:
                    continue
                evidence = edata.get("evidence")
                if not isinstance(evidence, list):
                    continue
                changed = False
                for ref in evidence:
                    if isinstance(ref, dict) and ref.get("record_id") == item_id and ref.get("revision") == original_rev:
                        ref["revision"] = new_ref_rev
                        changed = True
                if changed:
                    conn.execute(
                        "UPDATE mind_graph_edges SET data=? WHERE scope=? AND id=?",
                        (dumps(edata), scope, eid),
                    )


def _detect_source_table(conn: sqlite3.Connection, item_id: str, scope: str | None) -> tuple[str | None, str | None]:
    if _has_table(conn, "records"):
        if scope is not None:
            rows = _fetch(conn, "SELECT scope FROM records WHERE id=? AND scope=? AND deleted=0", (item_id, scope))
        else:
            rows = _fetch(conn, "SELECT scope FROM records WHERE id=? AND deleted=0", (item_id,))
        if rows:
            return "records", rows[0][0]
    if _has_table(conn, "mind_memory_nodes"):
        if scope is not None:
            rows = _fetch(conn, "SELECT scope FROM mind_memory_nodes WHERE id=? AND scope=?", (item_id, scope))
        else:
            rows = _fetch(conn, "SELECT scope FROM mind_memory_nodes WHERE id=?", (item_id,))
        if rows:
            return "mind_memory_nodes", rows[0][0]
    return None, scope


def _update_record_status_sql(
    conn: sqlite3.Connection,
    item_id: str,
    *,
    target_status: str,
    action: str,
    reason: str,
    now_text: str,
) -> int:
    from eventmem.core.db import dumps, tokenize

    [(rowid, received_at, live_rev, raw)] = _fetch(
        conn, "SELECT rowid, received_at, revision, data FROM records WHERE id=?", (item_id,)
    )
    data = json.loads(raw)
    if live_rev == 1 and _has_table(conn, "revisions"):
        conn.execute(
            "INSERT OR IGNORE INTO revisions VALUES(?,?,?,?,?,?)",
            (item_id, 1, received_at, "create", "", raw),
        )
    new_rev = int(live_rev) + 1
    data["status"] = target_status
    data["revision"] = new_rev
    data["updated_at"] = now_text
    encoded = dumps(data)
    conn.execute(
        "UPDATE records SET status=?, updated_at=?, revision=?, data=? WHERE id=?",
        (target_status, now_text, new_rev, encoded, item_id),
    )
    if _has_table(conn, "revisions"):
        conn.execute(
            "INSERT INTO revisions VALUES(?,?,?,?,?,?)",
            (item_id, new_rev, now_text, action, reason, encoded),
        )
    if _has_table(conn, "dirty"):
        if target_status != "active":
            conn.execute("DELETE FROM dirty WHERE record_id=?", (item_id,))
        else:
            conn.execute(
                "INSERT INTO dirty VALUES(?,?) ON CONFLICT(record_id) DO UPDATE SET revision=excluded.revision",
                (item_id, new_rev),
            )
    if _has_table(conn, "search") and target_status == "active":
        conn.execute("DELETE FROM search WHERE rowid=?", (rowid,))
        conn.execute(
            "INSERT INTO search(rowid,id,tokens) VALUES(?,?,?)",
            (rowid, item_id, tokenize(str(data.get("title", "")) + " " + str(data.get("content", "")))),
        )
    return new_rev


def _archive_live_item(
    conn: sqlite3.Connection,
    *,
    archive_id: str,
    item_id: str,
    source_ids: list[str],
    reason: str,
    source_table: str | None,
    scope: str | None,
    expected_rev: int | None,
    now_text: str,
    engine=None,
) -> tuple[str, str | None, int | None, str | None, int | None]:
    """Archive a live record or memory node inside the caller's atomic savepoint.

    Returns `(outcome, resolved_scope, original_revision, original_status, archived_revision)`
    where `outcome` is `'ok'`, `'skipped'`, or `'conflict'`.
    """
    if source_table is None:
        return ("ok", scope, expected_rev, None, None)

    if _is_tombstoned(conn, [item_id, *source_ids]):
        return ("skipped", scope, None, None, None)

    if source_table == "records":
        if not _has_table(conn, "records"):
            return ("skipped", scope, None, None, None)
        if scope is not None:
            rows = _fetch(
                conn,
                "SELECT scope, revision, status, deleted FROM records WHERE id=? AND scope=?",
                (item_id, scope),
            )
        else:
            rows = _fetch(conn, "SELECT scope, revision, status, deleted FROM records WHERE id=?", (item_id,))
        if not rows:
            return ("skipped", scope, None, None, None)
        row_scope, live_rev, live_status, deleted = rows[0]
        if deleted:
            return ("skipped", row_scope, None, None, None)
        if live_status != "active":
            return ("conflict", row_scope, None, None, None)
        if expected_rev is not None and live_rev != expected_rev:
            return ("conflict", row_scope, None, None, None)
        if engine is not None:
            from eventmem.core.models import RevisionInput
            revised = engine.revise(
                item_id,
                RevisionInput(
                    expected_revision=live_rev,
                    command_id=f"sleep-archive:{archive_id}",
                    action="archive",
                    reason=f"memory-sleep:{reason}",
                ),
                conn=conn,
            )
            archived_rev = int(revised["revision"])
        else:
            archived_rev = _update_record_status_sql(
                conn,
                item_id,
                target_status="archived",
                action="archive",
                reason=f"memory-sleep:{reason}",
                now_text=now_text,
            )
        _sync_graph_archive(
            conn, row_scope, item_id, archived=True, now_text=now_text, new_ref_rev=archived_rev
        )
        _invalidate_caches(conn, row_scope, item_id)
        return ("ok", row_scope, int(live_rev), str(live_status), archived_rev)

    if source_table == "mind_memory_nodes":
        if not _has_table(conn, "mind_memory_nodes"):
            return ("skipped", scope, None, None, None)
        if scope is not None:
            rows = _fetch(
                conn,
                "SELECT rowid, scope, revision, data FROM mind_memory_nodes WHERE id=? AND scope=?",
                (item_id, scope),
            )
        else:
            rows = _fetch(
                conn,
                "SELECT rowid, scope, revision, data FROM mind_memory_nodes WHERE id=?",
                (item_id,),
            )
        if not rows:
            return ("skipped", scope, None, None, None)
        rowid, row_scope, live_rev, raw = rows[0]
        try:
            data = json.loads(raw)
        except ValueError:
            return ("skipped", row_scope, None, None, None)
        if not isinstance(data, dict) or data.get("state") == "deleted":
            return ("skipped", row_scope, None, None, None)
        if data.get("state") == "archived":
            return ("conflict", row_scope, None, None, None)
        if expected_rev is not None and live_rev != expected_rev:
            return ("conflict", row_scope, None, None, None)
        from eventmem.core.db import dumps
        prev_state = data.get("state")
        orig_status = prev_state if isinstance(prev_state, str) and prev_state else "active"
        new_rev = int(live_rev) + 1
        data["sleep_previous_state"] = prev_state
        data["sleep_archived"] = True
        data["state"] = "archived"
        data["revision"] = new_rev
        data["updated_at"] = now_text
        encoded = dumps(data)
        conn.execute(
            "UPDATE mind_memory_nodes SET revision=?, updated_at=?, data=? WHERE rowid=?",
            (new_rev, now_text, encoded, rowid),
        )
        if _has_table(conn, "mind_memory_revisions"):
            conn.execute(
                "INSERT OR REPLACE INTO mind_memory_revisions VALUES(?,?,?)",
                (item_id, new_rev, encoded),
            )
        if _has_table(conn, "mind_memory_search"):
            from .memory import index_node
            index_node(conn, rowid, data)
        _sync_graph_archive(
            conn, row_scope, item_id, archived=True, now_text=now_text, new_ref_rev=new_rev
        )
        _invalidate_caches(conn, row_scope, item_id)
        return ("ok", row_scope, int(live_rev), orig_status, new_rev)

    return ("skipped", scope, None, None, None)


def preview_page(plan, *, offset=0, limit=None, max_content_chars=None, include_kept_ids=True):
    offset = max(0, int(offset))
    if limit is not None:
        limit = max(1, min(200, int(limit)))
    entries = plan["archive_proposed"]
    page = entries[offset:None if limit is None else offset + limit]
    if max_content_chars is not None:
        size = max(80, min(2000, int(max_content_chars)))
        page = [{**e, "content": e["content"][:size-1].rstrip() + "…", "truncated": True}
                if len(e["content"]) > size else e for e in page]
    return {**plan, "archive_proposed": page, "archive_total": len(entries),
            "synthesis_total": len(plan["synthesis_proposed"]), "kept_count": len(plan["kept_ids"]),
            "kept_ids": plan["kept_ids"] if include_kept_ids else [], "offset": offset,
            "limit": limit, "has_more": offset + len(page) < len(entries)}


def preview_sleep_cycle(
    conn: sqlite3.Connection,
    items: Iterable[dict],
    *,
    now_iso: str | None = None,
    similarity_threshold: float = 0.95,
    llm_low: float = 0.75,
    llm_batch_size: int = 20,
    synthesize_fn: SynthesizeFn | None = None,
) -> dict:
    """What `run_sleep_cycle` would do with these items. `conn` is not used, so nothing is written."""
    plan, _ = _plan(items, _now(now_iso), similarity_threshold, llm_low, llm_batch_size, synthesize_fn)
    return plan


def run_sleep_cycle(
    conn: sqlite3.Connection,
    items: Iterable[dict],
    *,
    now_iso: str | None = None,
    retention_days: int = 30,
    similarity_threshold: float = 0.95,
    llm_low: float = 0.75,
    llm_batch_size: int = 20,
    synthesize_fn: SynthesizeFn | None = None,
    scope: str | None = None,
    engine=None,
) -> dict:
    """Archive what the plan proposes and log the run, together or not at all.

    Returns the preview's keys plus `run_id`, the counts `archived`, `synthesized`, `skipped`,
    `conflicts`, and an `archive_id` on every archived entry. An identical, still-restorable
    archive is reused. No transaction of ours is open while `synthesize_fn` runs.
    """
    if retention_days < 0:
        raise ValueError("retention_days cannot be negative")
    now = _now(now_iso)
    started = time.monotonic()
    plan, items_by_id = _plan(items, now, similarity_threshold, llm_low, llm_batch_size, synthesize_fn)
    now_text, expires_text = now.isoformat(), (now + timedelta(days=retention_days)).isoformat()
    run_id = "sleep_" + uuid.uuid4().hex
    archived, synthesized, skipped, conflicts = 0, len(plan["synthesis_proposed"]), 0, 0
    still_restorable = (
        "original_id=? AND content=? AND source_ids_json=? AND reason=? AND merged_into IS ?"
        " AND restored_at IS NULL AND expires_at>? AND scope IS ? AND source_table IS ?"
    )
    applied_entries: list[dict] = []
    with _atomic(conn):
        for entry in plan["archive_proposed"]:
            source_item = items_by_id.get(entry["original_id"], {})
            item_scope = source_item.get("scope") if isinstance(source_item.get("scope"), str) else scope
            source_table = source_item.get("source_table")
            if source_table is None:
                source_table, item_scope = _detect_source_table(conn, entry["original_id"], item_scope)
            expected_rev = source_item.get("revision") if isinstance(source_item.get("revision"), int) else None

            payload = (
                entry["original_id"], entry["content"], json.dumps(entry["source_ids"]),
                entry["reason"], entry["merged_into"],
            )
            copy = (*payload, now_text, item_scope, source_table)
            existing = _fetch(
                conn, f"SELECT archive_id FROM mind_sleep_archive WHERE {still_restorable} LIMIT 1", copy
            )
            if existing:
                entry["archive_id"] = existing[0][0]
                applied_entries.append(entry)
                continue

            archive_id = "archive_" + uuid.uuid4().hex
            outcome, resolved_scope, orig_rev, orig_status, archived_rev = _archive_live_item(
                conn,
                archive_id=archive_id,
                item_id=entry["original_id"],
                source_ids=entry["source_ids"],
                reason=entry["reason"],
                source_table=source_table,
                scope=item_scope,
                expected_rev=expected_rev,
                now_text=now_text,
                engine=engine,
            )
            if outcome == "skipped":
                skipped += 1
                continue
            if outcome == "conflict":
                conflicts += 1
                continue

            entry["archive_id"] = archive_id
            added = conn.execute(
                "INSERT INTO mind_sleep_archive("
                "archive_id,original_id,content,source_ids_json,reason,merged_into,"
                "archived_at,expires_at,scope,source_table,original_revision,original_status,archived_revision)"
                " VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (
                    archive_id, *payload, now_text, expires_text,
                    resolved_scope, source_table, orig_rev, orig_status, archived_rev,
                ),
            ).rowcount
            if added != 1:
                raise RuntimeError("Sleep archive entry was not saved")
            archived += added
            applied_entries.append(entry)

        plan["archive_proposed"] = applied_entries
        finished = now + timedelta(seconds=time.monotonic() - started)
        conn.execute(
            "INSERT INTO mind_sleep_runs("
            "run_id,mode,examined,archived,synthesized,started_at,finished_at,scope,skipped,conflicts)"
            " VALUES(?,?,?,?,?,?,?,?,?,?)",
            (run_id, "run", plan["examined"], archived, synthesized, now_text, finished.isoformat(),
             scope, skipped, conflicts),
        )
    return {
        "run_id": run_id,
        **plan,
        "archived": archived,
        "synthesized": synthesized,
        "skipped": skipped,
        "conflicts": conflicts,
    }


def restore_sleep_archive(
    conn: sqlite3.Connection,
    archive_id: str,
    *,
    scope: str | None = None,
    engine=None,
    now_iso: str | None = None,
    require_source: bool = False,
) -> dict | None:
    """Transactionally restore an unexpired, non-erased archive back into active recall once.

    Returns the restored entry dict, or `None` cleanly if missing, already restored, expired,
    erased/tombstoned, cross-scope, naturally expired, or lacking confirmed source metadata.
    """
    if not isinstance(archive_id, str) or not archive_id.strip():
        return None
    if not _has_table(conn, "mind_sleep_archive"):
        return None
    now = _now(now_iso)
    now_text = now.isoformat()
    cols = _table_columns(conn, "mind_sleep_archive")
    has_tracking = {"scope", "source_table", "original_revision", "original_status", "archived_revision"} <= cols

    with _atomic(conn):
        if has_tracking:
            rows = _fetch(
                conn,
                "SELECT original_id,content,source_ids_json,reason,merged_into,archived_at,expires_at,restored_at,"
                "scope,source_table,original_revision,original_status,archived_revision"
                " FROM mind_sleep_archive WHERE archive_id=?",
                (archive_id,),
            )
        else:
            rows = _fetch(
                conn,
                "SELECT original_id,content,source_ids_json,reason,merged_into,archived_at,expires_at,restored_at"
                " FROM mind_sleep_archive WHERE archive_id=?",
                (archive_id,),
            )
        if not rows:
            return None
        if has_tracking:
            (original_id, content, source_ids_raw, reason, merged_into, archived_at, expires_at,
             restored_at, row_scope, source_table, original_revision, original_status, archived_revision) = rows[0]
        else:
            (original_id, content, source_ids_raw, reason, merged_into, archived_at, expires_at,
             restored_at) = rows[0]
            row_scope = source_table = original_revision = original_status = archived_revision = None

        if restored_at is not None:
            return None
        exp_dt = _moment(expires_at)
        if exp_dt is None or exp_dt <= now:
            return None
        if scope is not None and row_scope is not None and row_scope != scope:
            return None
        if require_source and (row_scope is None or source_table is None):
            return None

        source_ids = json.loads(source_ids_raw)
        if _is_tombstoned(conn, [original_id, *source_ids]):
            return None

        effective_scope = row_scope or scope
        restored_rev: int | None = None

        if source_table == "records":
            if not _has_table(conn, "records") or not _sources_live(conn, source_ids, effective_scope):
                return None
            if effective_scope is not None:
                live_rows = _fetch(
                    conn,
                    "SELECT scope, revision, status, deleted, valid_until FROM records WHERE id=? AND scope=?",
                    (original_id, effective_scope),
                )
            else:
                live_rows = _fetch(
                    conn,
                    "SELECT scope, revision, status, deleted, valid_until FROM records WHERE id=?",
                    (original_id,),
                )
            if not live_rows:
                return None
            live_scope, live_rev, live_status, deleted, valid_until = live_rows[0]
            if deleted or live_status != "archived":
                return None
            if archived_revision is not None and live_rev != archived_revision:
                return None
            if valid_until:
                vu_dt = _moment(valid_until)
                if vu_dt is not None and vu_dt <= now:
                    return None
            target_status = original_status if original_status in {"active", "unverified"} else "active"
            if engine is not None and target_status == "active":
                from eventmem.core.models import RevisionInput
                revised = engine.revise(
                    original_id,
                    RevisionInput(
                        expected_revision=live_rev,
                        command_id=f"sleep-restore:{archive_id}",
                        action="restore",
                        reason="memory-sleep:restore",
                    ),
                    conn=conn,
                )
                restored_rev = int(revised["revision"])
            else:
                restored_rev = _update_record_status_sql(
                    conn,
                    original_id,
                    target_status=target_status,
                    action="restore",
                    reason="memory-sleep:restore",
                    now_text=now_text,
                )
            _sync_graph_archive(
                conn,
                live_scope,
                original_id,
                archived=False,
                now_text=now_text,
                new_ref_rev=restored_rev,
                original_rev=original_revision,
                target_status=target_status,
            )
            _invalidate_caches(conn, live_scope, original_id)
        elif source_table == "mind_memory_nodes":
            if not _has_table(conn, "mind_memory_nodes") or not _sources_live(conn, source_ids, effective_scope):
                return None
            if effective_scope is not None:
                live_rows = _fetch(
                    conn,
                    "SELECT rowid, scope, revision, data FROM mind_memory_nodes WHERE id=? AND scope=?",
                    (original_id, effective_scope),
                )
            else:
                live_rows = _fetch(
                    conn,
                    "SELECT rowid, scope, revision, data FROM mind_memory_nodes WHERE id=?",
                    (original_id,),
                )
            if not live_rows:
                return None
            rowid, live_scope, live_rev, raw = live_rows[0]
            try:
                data = json.loads(raw)
            except ValueError:
                return None
            if not isinstance(data, dict) or data.get("state") != "archived":
                return None
            if archived_revision is not None and live_rev != archived_revision:
                return None
            node_exp = data.get("valid_until") or data.get("expires_at")
            if node_exp:
                exp_node_dt = _moment(node_exp)
                if exp_node_dt is not None and exp_node_dt <= now:
                    return None
            from eventmem.core.db import dumps
            if "sleep_previous_state" in data:
                prev_state = data.pop("sleep_previous_state")
                if prev_state is None:
                    data.pop("state", None)
                else:
                    data["state"] = prev_state
            elif original_status and original_status != "active":
                data["state"] = original_status
            else:
                data["state"] = "active"
            data.pop("sleep_archived", None)
            restored_rev = int(live_rev) + 1
            data["revision"] = restored_rev
            data["updated_at"] = now_text
            encoded = dumps(data)
            conn.execute(
                "UPDATE mind_memory_nodes SET revision=?, updated_at=?, data=? WHERE rowid=?",
                (restored_rev, now_text, encoded, rowid),
            )
            if _has_table(conn, "mind_memory_revisions"):
                conn.execute(
                    "INSERT OR REPLACE INTO mind_memory_revisions VALUES(?,?,?)",
                    (original_id, restored_rev, encoded),
                )
            if _has_table(conn, "mind_memory_search"):
                from .memory import index_node
                index_node(conn, rowid, data)
            _sync_graph_archive(
                conn, live_scope, original_id, archived=False, now_text=now_text, new_ref_rev=restored_rev
            )
            _invalidate_caches(conn, live_scope, original_id)
        elif source_table is not None:
            return None

        updated = conn.execute(
            "UPDATE mind_sleep_archive SET restored_at=? WHERE archive_id=? AND restored_at IS NULL",
            (now_text, archive_id),
        ).rowcount
        if updated != 1:
            raise RuntimeError("Sleep restore was not recorded")

    return {
        "archive_id": archive_id,
        "id": original_id,
        "content": content,
        "source_ids": source_ids,
        "reason": reason,
        "merged_into": merged_into,
        "archived_at": archived_at,
        "restored_at": now_text,
        **({"scope": row_scope} if row_scope is not None else {}),
        **({"source_table": source_table} if source_table is not None else {}),
        **({"restored_revision": restored_rev} if restored_rev is not None else {}),
    }


# Backward-compatible alias for existing callers and tests.
restore_archived = restore_sleep_archive


def last_sleep_run(conn: sqlite3.Connection, *, scope: str | None = None) -> dict | None:
    """Return the latest sleep run for `scope` (or overall when `scope` is None), or None."""
    if not _has_table(conn, "mind_sleep_runs"):
        return None
    cols = _table_columns(conn, "mind_sleep_runs")
    has_extra = {"scope", "skipped", "conflicts"} <= cols
    if "scope" not in cols and scope not in (None, _DEFAULT_SCOPE_KEY):
        return None
    select_cols = (
        "run_id,mode,examined,archived,synthesized,started_at,finished_at,scope,skipped,conflicts"
        if has_extra else
        "run_id,mode,examined,archived,synthesized,started_at,finished_at"
    )
    where = ""
    params: tuple = ()
    if scope is not None and "scope" in cols:
        if scope == _DEFAULT_SCOPE_KEY:
            where = " WHERE scope=? OR scope IS NULL"
        else:
            where = " WHERE scope=?"
        params = (scope,)
    rows = _fetch(
        conn,
        f"SELECT {select_cols} FROM mind_sleep_runs{where} ORDER BY started_at DESC, rowid DESC LIMIT 1",
        params,
    )
    if not rows:
        return None
    row = rows[0]
    if has_extra:
        run_id, mode, examined, archived, synthesized, started_at, finished_at, row_scope, skipped, conflicts = row
    else:
        run_id, mode, examined, archived, synthesized, started_at, finished_at = row
        row_scope, skipped, conflicts = None, 0, 0
    return {
        "run_id": run_id,
        "mode": mode,
        "examined": examined or 0,
        "archived": archived or 0,
        "synthesized": synthesized or 0,
        "skipped": skipped or 0,
        "conflicts": conflicts or 0,
        "started_at": started_at,
        "finished_at": finished_at,
        "scope": row_scope,
    }


def _entry_restorable(
    conn: sqlite3.Connection,
    *,
    original_id: str,
    source_ids: list[str],
    expires_at: str,
    restored_at: str | None,
    row_scope: str | None,
    source_table: str | None,
    archived_revision: int | None,
    now: datetime,
    has_live_store: bool,
) -> bool:
    if restored_at is not None:
        return False
    exp_dt = _moment(expires_at)
    if exp_dt is None or exp_dt <= now:
        return False
    if _is_tombstoned(conn, [original_id, *source_ids]):
        return False
    if source_table is None:
        return not has_live_store
    if row_scope is None:
        return False
    if source_table == "records":
        if not _has_table(conn, "records") or not _sources_live(conn, source_ids, row_scope):
            return False
        rows = _fetch(
            conn,
            "SELECT revision, status, deleted, valid_until FROM records WHERE id=? AND scope=?",
            (original_id, row_scope),
        )
        if not rows:
            return False
        live_rev, live_status, deleted, valid_until = rows[0]
        if deleted or live_status != "archived":
            return False
        if archived_revision is not None and live_rev != archived_revision:
            return False
        if valid_until:
            vu_dt = _moment(valid_until)
            if vu_dt is not None and vu_dt <= now:
                return False
        return True
    if source_table == "mind_memory_nodes":
        if not _has_table(conn, "mind_memory_nodes") or not _sources_live(conn, source_ids, row_scope):
            return False
        rows = _fetch(
            conn,
            "SELECT revision, data FROM mind_memory_nodes WHERE id=? AND scope=?",
            (original_id, row_scope),
        )
        if not rows:
            return False
        live_rev, raw = rows[0]
        try:
            data = json.loads(raw)
        except ValueError:
            return False
        if not isinstance(data, dict) or data.get("state") != "archived":
            return False
        if archived_revision is not None and live_rev != archived_revision:
            return False
        node_exp = data.get("valid_until") or data.get("expires_at")
        if node_exp:
            exp_node_dt = _moment(node_exp)
            if exp_node_dt is not None and exp_node_dt <= now:
                return False
        return True
    return False


def list_sleep_archive(
    conn: sqlite3.Connection,
    *,
    scope: str | None = None,
    now_iso: str | None = None,
    limit: int = 50,
    offset: int = 0,
    include_expired: bool = False,
    include_restored: bool = False,
) -> dict:
    """List cross-device sleep archive entries for `scope`, newest first."""
    limit = max(1, min(200, int(limit)))
    offset = max(0, int(offset))
    if not _has_table(conn, "mind_sleep_archive"):
        return {"items": [], "total": 0}
    now = _now(now_iso)
    cols = _table_columns(conn, "mind_sleep_archive")
    if "scope" not in cols and scope not in (None, _DEFAULT_SCOPE_KEY):
        return {"items": [], "total": 0}
    has_tracking = {"scope", "source_table", "original_revision", "original_status", "archived_revision"} <= cols
    select_cols = (
        "archive_id,original_id,content,source_ids_json,reason,merged_into,archived_at,expires_at,restored_at,"
        "scope,source_table,original_revision,original_status,archived_revision"
        if has_tracking else
        "archive_id,original_id,content,source_ids_json,reason,merged_into,archived_at,expires_at,restored_at"
    )
    clauses: list[str] = []
    params: list = []
    if scope is not None and "scope" in cols:
        if scope == _DEFAULT_SCOPE_KEY:
            clauses.append("(scope=? OR scope IS NULL)")
        else:
            clauses.append("scope=?")
        params.append(scope)
    if not include_restored:
        clauses.append("restored_at IS NULL")
    where = (" WHERE " + " AND ".join(clauses)) if clauses else ""
    rows = _fetch(
        conn,
        f"SELECT {select_cols} FROM mind_sleep_archive{where} ORDER BY archived_at DESC, archive_id DESC",
        tuple(params),
    )
    has_live_store = _has_table(conn, "records") or _has_table(conn, "mind_memory_nodes")
    matched = []
    for row in rows:
        if has_tracking:
            (archive_id, original_id, content, source_ids_raw, reason, merged_into, archived_at,
             expires_at, restored_at, row_scope, source_table, original_revision, original_status,
             archived_revision) = row
        else:
            (archive_id, original_id, content, source_ids_raw, reason, merged_into, archived_at,
             expires_at, restored_at) = row
            row_scope = source_table = original_revision = original_status = archived_revision = None
        exp_dt = _moment(expires_at)
        if not include_expired and (exp_dt is None or exp_dt <= now):
            continue
        source_ids = json.loads(source_ids_raw)
        restorable = _entry_restorable(
            conn,
            original_id=original_id,
            source_ids=source_ids,
            expires_at=expires_at,
            restored_at=restored_at,
            row_scope=row_scope,
            source_table=source_table,
            archived_revision=archived_revision,
            now=now,
            has_live_store=has_live_store,
        )
        matched.append({
            "archive_id": archive_id,
            "original_id": original_id,
            "content": content,
            "source_ids": source_ids,
            "reason": reason,
            "merged_into": merged_into,
            "archived_at": archived_at,
            "expires_at": expires_at,
            "restored_at": restored_at,
            "scope": row_scope,
            "source_table": source_table,
            "original_revision": original_revision,
            "original_status": original_status,
            "restorable": restorable,
        })
    return {"items": matched[offset:offset + limit], "total": len(matched)}


def erase_sleep_records(conn: sqlite3.Connection, source_ids: Iterable[str]) -> int:
    """Permanently delete every archive copy of, or derived from, these ids, restored or not."""
    if isinstance(source_ids, str):  # would be read as single characters and erase nothing
        raise TypeError("source_ids must be a collection of ids, not one string")
    with _atomic(conn):
        return conn.execute(
            "DELETE FROM mind_sleep_archive WHERE original_id IN (SELECT value FROM json_each(:erased))"
            " OR EXISTS (SELECT 1 FROM json_each(source_ids_json)"
            " WHERE value IN (SELECT value FROM json_each(:erased)))",
            {"erased": json.dumps(list(source_ids))},
        ).rowcount
