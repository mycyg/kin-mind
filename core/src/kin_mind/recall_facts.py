"""Read-time attribution and dates, kept separate from remembered prose."""
import json
import re
from datetime import datetime

from eventmem.core.db import digest

_MEDIA_PATH_RE = re.compile(r"\[(?:图片|文件|视频|语音)(?:[：:][^\]]*)?\]\s*(/[^\n\r]+)")
_RECEIPT_SUFFIX_RE = re.compile(r"（(?:平台已接收|发送失败|未确认送达)[^）]*）\s*$")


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
    annotated = conn.execute("SELECT 1 FROM sqlite_master WHERE name='mind_companion_sources'").fetchone()
    has_runtime = bool(conn.execute("SELECT 1 FROM sqlite_master WHERE name='mind_runtime_events'").fetchone())
    has_records = bool(conn.execute("SELECT 1 FROM sqlite_master WHERE name='records'").fetchone())
    found = []
    artifact_paths = []
    for sid in dict.fromkeys(source_ids):
        row = conn.execute("SELECT data,occurred_at,received_at FROM sources WHERE id=? AND scope=? AND deleted=0",
                           (sid, scope)).fetchone()
        if not row:
            continue
        metadata = json.loads(row[0]).get("metadata", {})
        if has_runtime and metadata.get("runtime_event_id"):
            rpath = conn.execute("SELECT json_extract(data,'$.artifact.path') FROM mind_runtime_events WHERE id=?",
                                 (metadata["runtime_event_id"],)).fetchone()
            if rpath and isinstance(rpath[0], str) and rpath[0].strip():
                artifact_paths.append(rpath[0].strip())
        if has_records and metadata.get("host_event") in {"message", "assistant-result", "delivery", "artifact-created", "artifact-observed"}:
            root_id = "mem_" + digest([sid, "root"])[:32]
            crow = conn.execute("SELECT json_extract(data,'$.content') FROM records WHERE id=? AND deleted=0", (root_id,)).fetchone()
            if crow and isinstance(crow[0], str):
                for raw_path in _MEDIA_PATH_RE.findall(crow[0]):
                    clean = _RECEIPT_SUFFIX_RE.sub("", raw_path).strip()
                    if clean:
                        artifact_paths.append(clean)
                if crow[0].startswith("{") and "path" in crow[0]:
                    try:
                        parsed = json.loads(crow[0])
                        apath = (parsed.get("artifact") or {}).get("path") if isinstance(parsed, dict) else None
                        if isinstance(apath, str) and apath.strip():
                            artifact_paths.append(apath.strip())
                    except ValueError:
                        pass
        annotation = conn.execute("SELECT data FROM mind_companion_sources WHERE scope=? AND source_id=?", (scope, sid)).fetchone() if annotated else None
        identity = {**metadata, **(json.loads(annotation[0]) if annotation else {})}
        at = metadata.get("original_occurred_at") or row[1]
        fact = {"source_id": sid, "source_at": at, "recorded_at": row[2],
                "source_age_hours": elapsed_hours(at, now)}
        for key in ("speaker_person_id", "recipient_person_id", "subject_ids"):
            if identity.get(key):
                fact[key] = identity[key]
        participants = [{k: p[k] for k in ("person_id", "role") if k in p}
                        for p in identity.get("participants", []) if p.get("person_id")]
        if participants:
            fact["participants"] = participants
        found.append(fact)
    if not found:
        return {}
    # Keep the earliest and latest evidence when many sources support one item.
    found.sort(key=lambda f: f["source_at"] or "")
    shown = found if len(found) <= 2 else [found[0], found[-1]]
    paths = list(dict.fromkeys(p for p in artifact_paths if p))[:8]
    return {"as_of": now, "sources": shown,
            **({"other_source_count": len(found) - len(shown)} if len(found) > len(shown) else {}),
            **({"artifact_paths": paths} if paths else {})}
