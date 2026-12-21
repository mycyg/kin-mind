"""A memory set right where it is kept (her `correct_memory` tool, and the owner's 记错了 on her page).

The correction joins the memory itself, under its words, so wherever it is recalled from then on it
comes with its correction; what was made from it (an event's digest) is made again (lifecycle). The
words that said it was wrong are a source already -- the owner's message, or what the owner wrote on
her page, taken in as the owner's own words -- and her next review takes them in like any other: it
sets right what else rests on the old version (appraisal SYSTEM, 事实更正必须优先于先前的推测).
"""
import json

from eventmem.core.db import Conflict
from eventmem.core.models import RevisionInput

from .erasure import pages

LIMIT = 2000


def _mark_impressions_dirty(mind, conn, *, record=None, node=None, evidence_ids=()):
    from . import person_impressions
    from .companions import is_person, person_a

    scope = mind.scope.key()
    if not person_impressions.is_enabled(conn, scope):
        return
    affected = set()
    ref_ids = [i for i in evidence_ids if isinstance(i, str) and i]
    if isinstance(record, dict):
        if isinstance(record.get("id"), str):
            ref_ids.append(record["id"])
        ref_ids.extend(s for s in (record.get("source_ids") or ()) if isinstance(s, str))
        attrs = record.get("attributes") or {}
        for key in ("speaker_person_id", "recipient_person_id", "person_id", "actor"):
            if is_person(attrs.get(key)):
                affected.add(attrs[key])
        for key in ("subject_ids", "audience_person_ids"):
            for val in attrs.get(key) or ():
                if is_person(val):
                    affected.add(val)
    if isinstance(node, dict):
        ref_ids.extend(s for s in (node.get("source_ids") or ()) if isinstance(s, str))
        ref_ids.extend(r for r in (node.get("record_ids") or ()) if isinstance(r, str))
    # Also inspect sources' metadata for person attribution
    src_ids = sorted({i for i in ref_ids if i.startswith("src_")})
    for page in pages(conn, src_ids, reserved=1):
        marks = ",".join("?" * len(page))
        for (raw,) in conn.execute(f"SELECT data FROM sources WHERE scope=? AND id IN ({marks})", (scope, *page)).fetchall():
            try:
                meta = (json.loads(raw) or {}).get("metadata") or {}
            except ValueError:
                continue
            for key in ("speaker_person_id", "recipient_person_id", "person_id"):
                if is_person(meta.get(key)):
                    affected.add(meta[key])
            for key in ("subject_ids", "audience_person_ids"):
                for val in meta.get(key) or ():
                    if is_person(val):
                        affected.add(val)
    # Also include any person whose active impression item cites any of ref_ids
    if ref_ids and person_impressions.installed(conn):
        from .erasure import cites, mentions
        for row in mentions(conn, "mind_person_impression_items", set(ref_ids), "person_id,data"):
            try:
                idata = json.loads(row["data"]) if row["data"] else {}
            except ValueError:
                continue
            if isinstance(idata, dict) and cites(idata, set(ref_ids)) and is_person(row["person_id"]):
                affected.add(row["person_id"])
    if not affected:
        affected.add(person_a)
    now_ts = person_impressions._now(mind)
    for pid in sorted(affected):
        person_impressions.mark_dirty(conn, scope, pid, immediate=True, now=now_ts, reason="correction")


def correct(mind, memory_id, correction, evidence_id):
    if not isinstance(correction, str) or not correction.strip() or len(correction) > LIMIT:
        raise ValueError(f"A correction is 1..{LIMIT} characters")
    if not isinstance(memory_id, str) or not memory_id.startswith(("mem_", "graph_")):
        raise ValueError("memory_id is a mem_ or graph_ id from recall")
    engine, line = mind.engine, "\n更正：" + correction.strip()
    command = f"correction:{evidence_id}:{memory_id}"
    if memory_id.startswith("mem_"):
        # Link the evidence under the same lock as the revision. A delete sees both or neither.
        with engine.db.connect(write=True) as conn:
            refs = mind._evidence(conn, [evidence_id])
            if not mind._fresh(conn, refs):
                raise ValueError("evidence_id is not a current source")
            record = engine._get(conn, memory_id)
            revised = engine.revise(memory_id, RevisionInput(
                expected_revision=record["revision"], command_id=command, action="correct",
                content=record["content"] + line, reason="更正"), conn=conn)
            before = conn.execute("SELECT data FROM revisions WHERE record_id=? AND revision=?",
                                  (memory_id, revised["revision"] - 1)).fetchone()
            if not before or revised["id"] != memory_id or revised["content"] != json.loads(before[0])["content"] + line:
                raise Conflict("Correction event already used with different parameters")
            if revised["revision"] > record["revision"]:
                for ref in refs:
                    if ref["record_id"] != memory_id:
                        conn.execute("INSERT OR IGNORE INTO dependencies VALUES(?,?)", (memory_id, ref["record_id"]))
                _mark_impressions_dirty(mind, conn, record=record, evidence_ids=[evidence_id])
        return {"state": "corrected", "memory_id": memory_id, "revision": revised["revision"]}
    from .graph import EventGraph
    graph = EventGraph(mind)
    with engine.db.connect() as conn:
        if not mind._fresh(conn, mind._evidence(conn, [evidence_id])):
            raise ValueError("evidence_id is not a current source")
        node = graph.get(conn, memory_id, follow=True)
        # A host event's node keeps no words of its own: recall shows its message, which the correction joins.
        words = node.get("text") or "\n".join(engine._get(conn, rid)["content"] for rid in node.get("record_ids", [])[:1]) or node["title"]
    # It rests on what it was made of and on what corrected it: recall still says whose words it was.
    applied = graph.revise({"command_id": command, "id": node["id"], "expected_revision": node["revision"], "action": "correct",
                  "changes": {"text": words + line}, "evidence_ids": [*node.get("source_ids", []), evidence_id], "reason": "更正"})
    with engine.db.connect(write=True) as conn:
        revision = applied["after_revisions"].get(node["id"])
        saved = conn.execute("SELECT data FROM mind_graph_revisions WHERE id=? AND revision=?",
                             (node["id"], revision)).fetchone()
        before = applied["before"].get(node["id"], {})
        original = before.get("text") or "\n".join(
            engine._get(conn, rid)["content"] for rid in before.get("record_ids", [])[:1]) or before.get("title", "")
        if not saved or json.loads(saved[0]).get("text") != original + line:
            raise Conflict("Correction event already used with different parameters")
        if revision > node["revision"]:
            _mark_impressions_dirty(mind, conn, node=node, evidence_ids=[evidence_id])
    return {"state": "corrected", "memory_id": node["id"], "revision": revision}
