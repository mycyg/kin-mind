"""Read-time attribution and dates, kept separate from remembered prose."""
import json
import re
from datetime import datetime
from weakref import WeakKeyDictionary

from eventmem.core.db import digest

_MEDIA_PATH_RE = re.compile(r"\[(?:图片|文件|视频|语音)(?:[：:][^\]]*)?\]\s*(/[^\n\r]+)")
_RECEIPT_SUFFIX_RE = re.compile(r"（(?:平台已接收|发送失败|未确认送达)[^）]*）\s*$")
_MEDIA_HOST_EVENTS = frozenset({"message", "assistant-result", "delivery", "artifact-created", "artifact-observed"})
_TRACKED_TABLES = frozenset({"mind_companion_sources", "mind_runtime_events", "records"})
_CHUNK = 400
_TABLE_CACHE: WeakKeyDictionary = WeakKeyDictionary()


def _present_tables(conn):
    """Return confirmed presence of tracked tables, caching True per connection."""
    cached = None
    try:
        cached = _TABLE_CACHE.get(conn)
        if cached is None:
            cached = set()
            _TABLE_CACHE[conn] = cached
    except TypeError:
        cached = None
    missing = _TRACKED_TABLES - cached if cached is not None else _TRACKED_TABLES
    if missing:
        marks = ",".join("?" for _ in missing)
        found = {
            row[0]
            for row in conn.execute(
                f"SELECT name FROM sqlite_master WHERE name IN ({marks})",
                tuple(missing),
            ).fetchall()
        }
        if cached is not None:
            cached.update(found)
            present = cached
        else:
            present = found
    else:
        present = cached
    return (
        "mind_companion_sources" in present,
        "mind_runtime_events" in present,
        "records" in present,
    )


def _extract_record_paths(content):
    found = []
    for raw_path in _MEDIA_PATH_RE.findall(content):
        clean = _RECEIPT_SUFFIX_RE.sub("", raw_path).strip()
        if clean:
            found.append(clean)
    if content.startswith("{") and "path" in content:
        try:
            parsed = json.loads(content)
            apath = (parsed.get("artifact") or {}).get("path") if isinstance(parsed, dict) else None
            if isinstance(apath, str) and apath.strip():
                found.append(apath.strip())
        except ValueError:
            pass
    return found


def elapsed_hours(at, now):
    if not at:
        return None
    try:
        start = datetime.fromisoformat(at.replace("Z", "+00:00"))
        end = datetime.fromisoformat(now.replace("Z", "+00:00"))
        if start.tzinfo is None or end.tzinfo is None:
            return None
        return round((end - start).total_seconds() / 3600, 1)
    except (ValueError, TypeError):
        return None


def source_facts(conn, scope, source_ids, now):
    """Only explicit identity fields; source time does not date a story inside it."""
    if not source_ids:
        return {}
    unique_ids = list(dict.fromkeys(source_ids))
    order = {sid: idx for idx, sid in enumerate(unique_ids)}
    annotated, has_runtime, has_records = _present_tables(conn)

    # Batch-fetch source headers instead of per-ID N+1 queries.
    # For small sets (<=4), pull metadata directly to save a follow-up query.
    small = len(unique_ids) <= 4
    rows = []  # list of (sid, eff_at, received_at, runtime_event_id, host_event, metadata_or_none)
    for start in range(0, len(unique_ids), _CHUNK):
        page = unique_ids[start:start + _CHUNK]
        marks = ",".join("?" for _ in page)
        if small:
            fetched = conn.execute(
                f"SELECT id, json_extract(data,'$.metadata'), occurred_at, received_at "
                f"FROM sources WHERE scope=? AND deleted=0 AND id IN ({marks})",
                (scope, *page),
            ).fetchall()
            for sid, meta_raw, occurred_at, received_at in fetched:
                metadata = json.loads(meta_raw) if isinstance(meta_raw, str) else {}
                if not isinstance(metadata, dict):
                    metadata = {}
                eff_at = metadata.get("original_occurred_at") or occurred_at
                rows.append((sid, eff_at, received_at, metadata.get("runtime_event_id"), metadata.get("host_event"), metadata))
        else:
            fetched = conn.execute(
                "SELECT id, COALESCE(json_extract(data,'$.metadata.original_occurred_at'), occurred_at), "
                "received_at, json_extract(data,'$.metadata.runtime_event_id'), "
                "json_extract(data,'$.metadata.host_event') "
                f"FROM sources WHERE scope=? AND deleted=0 AND id IN ({marks})",
                (scope, *page),
            ).fetchall()
            for sid, eff_at, received_at, runtime_event_id, host_event in fetched:
                rows.append((sid, eff_at, received_at, runtime_event_id, host_event, None))

    if not rows:
        return {}

    # Preserve input order when collecting artifact_paths (first 8 unique paths).
    rows_in_input_order = sorted(rows, key=lambda r: order[r[0]])
    runtime_by_sid = {}
    if has_runtime:
        rt_pairs = [(r[0], r[3]) for r in rows_in_input_order if r[3]]
        for start in range(0, len(rt_pairs), _CHUNK):
            page_pairs = rt_pairs[start:start + _CHUNK]
            rt_ids = list(dict.fromkeys(rt_id for _, rt_id in page_pairs))
            marks = ",".join("?" for _ in rt_ids)
            rt_paths = {
                row[0]: row[1].strip()
                for row in conn.execute(
                    f"SELECT id, json_extract(data,'$.artifact.path') FROM mind_runtime_events WHERE id IN ({marks})",
                    rt_ids,
                ).fetchall()
                if isinstance(row[1], str) and row[1].strip()
            }
            for sid, rt_id in page_pairs:
                if rt_id in rt_paths:
                    runtime_by_sid[sid] = rt_paths[rt_id]
            if len(set(runtime_by_sid.values())) >= 8:
                break

    record_paths_by_sid = {}
    if has_records:
        media_sids = [r[0] for r in rows_in_input_order if r[4] in _MEDIA_HOST_EVENTS]
        collected_unique = set()
        for start in range(0, len(media_sids), _CHUNK):
            page_sids = media_sids[start:start + _CHUNK]
            root_to_sid = {"mem_" + digest([sid, "root"])[:32]: sid for sid in page_sids}
            marks = ",".join("?" for _ in root_to_sid)
            for rid, content in conn.execute(
                "SELECT id, content FROM ("
                f"SELECT id, json_extract(data,'$.content') AS content FROM records WHERE id IN ({marks}) AND deleted=0"
                ") WHERE typeof(content)='text' AND (instr(content,'[')>0 OR instr(content,'path')>0)",
                tuple(root_to_sid),
            ).fetchall():
                extracted = _extract_record_paths(content)
                if extracted:
                    sid = root_to_sid[rid]
                    record_paths_by_sid[sid] = extracted
                    collected_unique.update(extracted)
            if len(collected_unique) >= 8:
                break

    artifact_paths = []
    seen_paths = set()
    for r in rows_in_input_order:
        sid = r[0]
        rpath = runtime_by_sid.get(sid)
        if rpath and rpath not in seen_paths:
            seen_paths.add(rpath)
            artifact_paths.append(rpath)
            if len(artifact_paths) >= 8:
                break
        for cpath in record_paths_by_sid.get(sid, ()):
            if cpath not in seen_paths:
                seen_paths.add(cpath)
                artifact_paths.append(cpath)
                if len(artifact_paths) >= 8:
                    break
        if len(artifact_paths) >= 8:
            break

    # Keep the earliest and latest evidence when many sources support one item.
    rows_by_time = sorted(rows, key=lambda r: (r[1] or "", order[r[0]]))
    selected_rows = rows_by_time if len(rows_by_time) <= 2 else [rows_by_time[0], rows_by_time[-1]]
    selected_sids = [r[0] for r in selected_rows]

    meta_by_sid = {r[0]: r[5] for r in selected_rows if r[5] is not None}
    need_meta = [sid for sid in selected_sids if sid not in meta_by_sid]
    if need_meta:
        marks = ",".join("?" for _ in need_meta)
        for sid, meta_raw in conn.execute(
            f"SELECT id, json_extract(data,'$.metadata') FROM sources WHERE scope=? AND deleted=0 AND id IN ({marks})",
            (scope, *need_meta),
        ).fetchall():
            parsed = json.loads(meta_raw) if isinstance(meta_raw, str) else {}
            meta_by_sid[sid] = parsed if isinstance(parsed, dict) else {}

    annotations = {}
    if annotated and selected_sids:
        marks = ",".join("?" for _ in selected_sids)
        for sid, ann_raw in conn.execute(
            f"SELECT source_id, data FROM mind_companion_sources WHERE scope=? AND source_id IN ({marks})",
            (scope, *selected_sids),
        ).fetchall():
            annotations[sid] = json.loads(ann_raw) if ann_raw else {}

    shown = []
    for sid, at, received_at, _, _, _ in selected_rows:
        metadata = meta_by_sid.get(sid, {})
        identity = {**metadata, **annotations.get(sid, {})}
        fact = {
            "source_id": sid,
            "source_at": at,
            "recorded_at": received_at,
            "source_age_hours": elapsed_hours(at, now),
        }
        for key in ("speaker_person_id", "recipient_person_id", "subject_ids"):
            if identity.get(key):
                fact[key] = identity[key]
        participants = [
            {k: p[k] for k in ("person_id", "role") if k in p}
            for p in identity.get("participants", [])
            if p.get("person_id")
        ]
        if participants:
            fact["participants"] = participants
        shown.append(fact)

    return {
        "as_of": now,
        "sources": shown,
        **({"other_source_count": len(rows) - len(shown)} if len(rows) > len(shown) else {}),
        **({"artifact_paths": artifact_paths} if artifact_paths else {}),
    }
