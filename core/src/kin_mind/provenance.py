"""Small, read-only excerpts of the store items that a turn actually used."""

import json
import re

from eventmem.core.engine import root_id
from eventmem.core.envelopes import current_message
from eventmem.core.read_policy import host_envelope

from . import diary, dreams, erasure
from .companions import is_person

IDENTIFIER = re.compile(r"(mem|src|graph)_[A-Za-z0-9_-]+")
CHANNELS = {"app", "console", "desktop", "wechat", "feishu", "web", "telegram", "voice"}
BASIS = {"explicit", "inferred", "imagined", "internal_thought", "observed", "documented"}


def excerpt(text, kind, limit=320):
    from .wechat_archive.models import sanitize_platform_ids

    if not isinstance(text, str) or erasure.ERASED in text:
        return ""
    text = current_message(text).strip()
    if kind == "diary":
        text = diary._thought(text)
    elif kind == "dream":
        text = dreams.strip_dream_prefix(text)
    # Operational sources may store a serialized receipt instead of a sentence.
    if host_envelope(text) or text.lstrip().startswith(("{", "[")):
        return ""
    text = re.sub(r"(?<![A-Za-z0-9_])(?:ou|om|oc|on)_[A-Za-z0-9_-]+", "[已隐藏]", text)
    return sanitize_platform_ids(text).strip()[:limit]


def erased(value, gone):
    return (erasure.cites(value, gone) or erasure.scrub(value, gone) is not value
            or any(ref.get("erased") for ref in value.get("evidence") or [] if isinstance(ref, dict)))


def resolve(conn, scope, ids):
    if not isinstance(ids, list) or any(not isinstance(i, str) or not IDENTIFIER.fullmatch(i) for i in ids[:32]):
        raise ValueError("Expected internal memory, graph or source identifiers")
    wanted = list(dict.fromkeys(ids[:32]))
    tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    gone = erasure.erased_ids(conn)

    def rows(table, keys, columns, key="id"):
        if table in tables:
            for page in erasure.pages(conn, list(keys), reserved=1):
                yield from conn.execute(f"SELECT {columns} FROM {table} WHERE scope=? AND {key} IN ("
                                        + ",".join("?" * len(page)) + ")", (scope, *page))

    graphs = {i: (at, json.loads(raw)) for i, at, state, raw in rows(
        "mind_graph_nodes", wanted, "id,occurred_at,state,data") if state == "active"}
    sids = {i for i in wanted if i.startswith("src_")}
    rids = {i for i in wanted if i.startswith("mem_")}
    for _, node in graphs.values():
        refs = node.get("evidence") or []
        for key in ("source_id", "record_id"):
            if not node.get(key + "s"):
                node[key + "s"] = [ref[key] for ref in refs if ref.get(key)]
        rids.update(node["record_ids"])
        sids.update(node["source_ids"])
    rids.update(root_id(sid) for sid in sids)
    records = {}
    for i, at, deleted, raw in rows("records", rids, "id,valid_from,deleted,data"):
        data = json.loads(raw)
        if deleted or i in gone or erased(data, gone):
            gone = gone | {i}
            continue
        records[i] = (at, data)
        sids.update(data.get("source_ids") or [])
    sources = {}
    for i, ns, at, deleted, raw in rows("sources", sids, "id,namespace,occurred_at,deleted,data"):
        data = json.loads(raw)
        meta = data.get("metadata") or {}
        if (deleted or i in gone or root_id(i) in gone or erased(meta, gone)
                or erased({"evidence": data.get("derived_from") or []}, gone)):
            continue
        sources[i] = (ns, at, meta)
    gone = gone | (sids - sources.keys())
    keys = set(wanted) | rids | sids
    quiet = {r[0] for r in rows("mind_recall_quiet", keys, "item_id", "item_id")}
    memorable = {i for i, pinned, tier, raw in rows(
        "mind_memory_temperature", keys, "identifier,protected,tier,data", "identifier")
        if pinned or tier == "memorable" or json.loads(raw).get("memorable") is True}

    def item(identifier):
        if identifier in gone:
            return None
        at, node = graphs.get(identifier, (None, {}))
        if identifier.startswith("graph_"):
            if not node or erased(node, gone):
                return None
            rid = next(iter(node.get("record_ids") or []), None)
        elif identifier.startswith("src_"):
            rid = root_id(identifier)
        else:
            rid = identifier
        record_at, record = records.get(rid, (None, {}))
        if (identifier.startswith("mem_") and not record) or erased(record, gone):
            return None
        sid = identifier if identifier.startswith("src_") else next(iter(
            node.get("source_ids") or record.get("source_ids") or []), None)
        if sid and (sid not in sources or not sid.startswith("src_") or not IDENTIFIER.fullmatch(sid)):
            return None
        ns, source_at, meta = sources.get(sid, (None, None, {}))
        if not record or not rid.startswith("mem_") or not IDENTIFIER.fullmatch(rid):
            rid = None
        kind = "memory"
        if node:
            kind = "impression" if node.get("kind") == "impression" else "event"
        elif sid and (not rid or rid == root_id(sid)):
            kind = {diary.REFLECTIONS: "diary", dreams.NAMESPACE: "dream", "kin-owner-input": "dialogue",
                    "kin-assistant-output": "dialogue", "kin-private-note": "note"}.get(ns, kind)
            if meta.get("host_event") == "message":
                kind = "dialogue"
        speaker = meta.get("speaker_person_id") or node.get("speaker_person_id")
        channel = meta.get("channel") or node.get("channel")
        basis = node.get("basis") or meta.get("basis") or record.get("confirmation")
        flags = {identifier} if node else {identifier, rid, sid}
        text = node.get("text") or record.get("content") or node.get("title")
        if meta.get("sensitive") or node.get("sensitive") or (record.get("attributes") or {}).get("sensitive"):
            text = None
        return {"id": identifier, "record_id": rid, "source_id": sid, "kind": kind,
                "text": excerpt(text, kind),
                "speaker_person_id": speaker if is_person(speaker) else None,
                "channel": channel if channel in CHANNELS else None,
                "at": at or record_at or source_at, "basis": basis if basis in BASIS else None,
                "quiet": bool(flags & quiet), "memorable": bool(flags & memorable),
                "can_correct": bool(node or rid), "can_quiet": bool(node or rid), "can_delete": bool(rid or sid)}

    items = [entry for i in wanted if (entry := item(i))]
    present = {entry["id"] for entry in items}
    return {"items": items, "redacted_ids": [i for i in wanted if i not in present]}
