"""Host-facing WeChat archive. Only explicit erasure visits Kin's observation sources."""

from __future__ import annotations

import json
import re
import shutil
import sys
import time
from datetime import datetime, timezone
from datetime import time as day_time
from pathlib import Path
from zoneinfo import ZoneInfo

from eventmem.core.models import Scope

from .adapters import create_adapter
from .events import (
    WeChatVectorIndex,
    build_episodes_for_conversation,
    build_pulse,
    eventize_pending_episodes,
    get_event_detail,
    search_events,
)
from .models import WeChatSourceConfig, sanitize_platform_ids
from .multimodal import MultimodalEnricher
from .store import WeChatArchiveStore

_PRIVATE = {"platform_key", "media_key", "local_id", "shard", "key_hex", "config"}


def _public(value):
    if isinstance(value, str):
        return re.sub(
            r"wxid_|(?:@|%40)chatroom", "[已隐藏]", sanitize_platform_ids(value), flags=re.IGNORECASE
        )
    if isinstance(value, dict):
        return {_public(k): _public(v) for k, v in value.items() if k not in _PRIVATE}
    if isinstance(value, (list, tuple)):
        return [_public(v) for v in value]
    return value


def _options(config):
    if isinstance(config, WeChatSourceConfig):
        return {**config.model_dump(), "key_hex": config.key_hex}
    return config or {}


def _source(options):
    return WeChatSourceConfig.model_validate(
        {k: options[k] for k in WeChatSourceConfig.model_fields if k in options}
    )


def _adapter(data_dir, options):
    if options.get("enabled") is False:
        raise PermissionError("微信归档未开启")
    return create_adapter(_source(options), Path(data_dir) / "wechat-shadow")


def _archive(data_dir):
    store = WeChatArchiveStore(Path(data_dir))
    store.ensure_event_schema()
    return store


def _vectors(data_dir, engine, options):
    return WeChatVectorIndex(
        data_dir,
        engine,
        enabled=options.get("vector_enabled", True),
        rerank=options.get("recall_reranker"),
        scope=options.get("_scope"),
    )


def _bound(value, options, *, end=False):
    if value is None or value == "":
        return None
    if isinstance(value, (float, int)) or str(value).isdigit():
        return int(value)
    dt = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    if end and len(str(value)) == 10:
        dt = datetime.combine(dt.date(), day_time(23, 59, 59))
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=ZoneInfo(options.get("timezone") or options.get("tz") or "Asia/Shanghai"))
    return int(dt.timestamp())


def _iso(ts):
    return datetime.fromtimestamp(ts, timezone.utc).isoformat() if ts is not None else None


def _conversation(c):
    return {"conv_id": c.internal_id, **c.model_dump(exclude={"internal_id"})}


def status(data_dir, config):
    store = _archive(data_dir)
    options = _options(config)
    source = _source(options)
    enabled = options.get("enabled", True)
    key = bool(source.key_hex)
    if source.adapter in {"wx4_dir", "wx4_sqlcipher"}:
        ready = bool(source.db_dir and (Path(source.db_dir) / "session/session.db").is_file())
        if source.adapter == "wx4_sqlcipher":
            ready = ready and bool(re.fullmatch("[0-9a-fA-F]{64}", source.key_hex or ""))
    else:
        ready = bool(
            (source.db_path and Path(source.db_path).is_file())
            or (
                not source.db_path
                and source.db_dir
                and (Path(source.db_dir) / "export/wechat.db").is_file()
            )
        )
    with store._connect() as db:
        stats = dict(
            db.execute("""SELECT
            (SELECT count(*) FROM wx_conversations) conversations_total,
            (SELECT count(*) FROM wx_conversations WHERE tier='query') conversations_query,
            (SELECT count(*) FROM wx_conversations WHERE tier='memory') conversations_memory,
            (SELECT count(*) FROM wx_messages) messages_indexed,
            (SELECT count(*) FROM wx_episodes) episodes_total,
            (SELECT count(*) FROM wx_events) events_total,
            (SELECT count(*) FROM wx_events WHERE status IN ('ongoing','pending')) events_ongoing,
            (SELECT count(*) FROM wx_file_links) file_links_total""").fetchone()
        )
    return _public(
        {
            "enabled": enabled,
            "adapter": source.adapter,
            "ready": enabled and ready,
            "key_configured": key,
            "last_sync_at": store.meta("last_sync_at"),
            "last_error": store.meta("last_error") or None,
            "stats": stats,
        }
    )


def discover(data_dir, config):
    store = _archive(data_dir)
    adapter = _adapter(data_dir, _options(config))
    found = store.register_conversations(adapter.discover_conversations())
    return _public({"conversations": [_conversation(c) for c in found]})


def set_tier(data_dir, conv_id, tier, linked_person_id=None):
    _archive(data_dir).set_tier(conv_id, tier, linked_person_id)
    return _public({"ok": True, "conv_id": conv_id, "tier": tier})


def _import(store, adapter, conv_id, options, window):
    key = store.get_platform_key(conv_id)
    cursor = store.get_cursor(conv_id)
    if window:
        start, end = window
        history = adapter.search_history(key, conv_id, start_ts=start, end_ts=end, limit=sys.maxsize)
        added = store.upsert_messages(conv_id, store.unpurged(conv_id, history, new_only=True))
        # A disjoint backfill is not proof that the gap after it has been indexed.
        boundary = _bound(store.history_start(conv_id), options)
        if boundary is not None and start < boundary <= end + 1:
            store.update_cursor(conv_id, cursor, _iso(start))
        return added
    since = _bound(store.history_start(conv_id), options)
    if since is None:
        since = int(time.time()) - int(options.get("backfill_days", 30)) * 86400
    added = 0
    while True:
        messages, updated = adapter.fetch_incremental(key, cursor, since_ts=since, limit=500)
        added += store.upsert_messages(conv_id, store.unpurged(conv_id, messages, new_only=True))
        store.update_cursor(conv_id, updated, _iso(since) if not cursor else None)
        if len(messages) < 500 or cursor == updated:
            return added
        cursor = updated


def _run(
    data_dir, options, *, engine, limit_episodes, asr_fn, vision_fn, propose_fn, conv_id=None, window=None
):
    store = _archive(data_dir)
    conversations = store.list_conversations()
    if conv_id is not None:
        conversations = [c for c in conversations if c.internal_id == conv_id]
        if not conversations:
            raise PermissionError("会话未授权")
    enricher = MultimodalEnricher(engine, asr_fn=asr_fn, vision_fn=vision_fn)
    processed = {"asr": 0, "vision": 0, "files": 0}
    added = episodes = 0
    try:
        adapter = _adapter(data_dir, options)
        for conversation in conversations:
            cid = conversation.internal_id
            added += _import(store, adapter, cid, options, window)
            if conversation.tier != "memory":
                continue
            pending = store.pending_media(cid)
            enriched, counts = enricher.enrich_messages(
                store,
                adapter,
                cid,
                pending,
                tier="memory",
                config=options,
                temp_dir=Path(data_dir) / "wechat-tmp",
            )
            for key, count in counts.items():
                processed[key] += count
            changed = [m.msg_id for m, before in zip(enriched, pending) if m != before]
            episodes += build_episodes_for_conversation(
                store,
                cid,
                refresh_message_ids=changed,
                tz=options.get("timezone") or options.get("tz") or "Asia/Shanghai",
            )
        result = eventize_pending_episodes(
            store,
            engine=engine,
            limit_episodes=limit_episodes,
            propose_fn=propose_fn,
            eventize_enabled=options.get("eventize_enabled", True),
            conv_id=conv_id,
            vector_index=_vectors(data_dir, engine, options),
        )
    except Exception as exc:
        store.set_meta(last_error=f"微信归档处理失败（{type(exc).__name__}）")
        raise
    stamp = datetime.now(timezone.utc).isoformat()
    warnings = list(dict.fromkeys([*enricher.warnings, *result.pop("warnings")]))
    store.set_meta(last_sync_at=stamp, last_error="，".join(warnings))
    report = dict(
        synced_at=stamp,
        conversations_scanned=len(conversations),
        messages_added=added,
        episodes_updated=episodes,
        media_processed=processed,
        pulse=build_pulse(store),
        warnings=warnings,
        **result,
    )
    if conv_id:
        report["conv_id"] = conv_id
    return _public(report)


def sync(data_dir, config, *, engine=None, limit_episodes=8, asr_fn=None, vision_fn=None, propose_fn=None):
    return _run(
        data_dir,
        _options(config),
        engine=engine,
        limit_episodes=limit_episodes,
        asr_fn=asr_fn,
        vision_fn=vision_fn,
        propose_fn=propose_fn,
    )


def backfill(
    data_dir,
    config,
    conv_id,
    start,
    end,
    *,
    engine=None,
    limit_episodes=8,
    asr_fn=None,
    vision_fn=None,
    propose_fn=None,
):
    options = _options(config)
    start_ts, end_ts = _bound(start, options), _bound(end, options, end=True)
    if not conv_id or start_ts is None or end_ts is None or start_ts > end_ts:
        raise ValueError("需要有效的会话和起止时间")
    return _run(
        data_dir,
        options,
        engine=engine,
        conv_id=conv_id,
        window=(start_ts, end_ts),
        limit_episodes=limit_episodes,
        asr_fn=asr_fn,
        vision_fn=vision_fn,
        propose_fn=propose_fn,
    )


def _lookup(store, data_dir, request, options, start, end, limit):
    cid = request.get("conv_id")
    thread = request["op"] == "thread"
    around = request.get("around_msg_id") if thread else None
    query = request.get("query") or ""
    sender = request.get("sender") or ""
    conversations = {
        c.internal_id: c.display_name for c in store.list_conversations() if not cid or c.internal_id == cid
    }
    bounds = {"start_at": _iso(start), "end_at": _iso(end), "limit": limit}
    if thread:
        if not cid:
            raise ValueError("请选择会话")
        local = store.read_thread(cid, around_msg_id=around, **bounds)
    else:
        local = store.search_messages(query, conv_ids=list(conversations), sender=sender, **bounds)
    found = {(m.conv_id, m.msg_id): m for m in local}
    adapter = None
    for conv in conversations:
        boundary = _bound(store.history_start(conv), options)
        earlier = any(t is not None and (boundary is None or t < boundary) for t in (start, end))
        if not (request.get("include_history") or earlier or (around and not local)):
            continue
        if adapter is None:
            if not (options.keys() - {"_scope"}) and (Path(data_dir) / "wechat-shadow/message").is_dir():
                options = {"adapter": "wx4_dir", "db_dir": str(Path(data_dir) / "wechat-shadow")}
            adapter = _adapter(data_dir, options)
        key = store.get_platform_key(conv)
        with store._connect() as db:
            erased = db.execute(
                "SELECT count(*) FROM wx_tombstones WHERE kind='message' AND key GLOB ?", (conv + ":*",)
            ).fetchone()[0]
        params = {"start_ts": start, "end_ts": end, "limit": limit + erased}
        if thread:
            center = found.get((conv, around))
            if around and not center:
                if store.is_tombstoned("message", f"{conv}:{around}"):
                    continue
                records = adapter.search_history(key, conv, start_ts=start, end_ts=end, limit=sys.maxsize)
                center = next((m for m in records if m.msg_id == around), None)
                if not center:
                    continue
                found[(conv, around)] = center
            history = adapter.read_history_window(
                key, conv, around_ts=center.create_time if center else None, **params
            )
        else:
            history = adapter.search_history(key, conv, query=query, sender=sender, **params)
        for msg in store.unpurged(conv, history):
            found.setdefault((conv, msg.msg_id), msg)
    ordered = sorted(
        found.values(), key=lambda m: (m.create_time, m.shard, m.local_id, m.msg_id), reverse=not thread
    )
    if around and ordered:
        anchor = next((i for i, m in enumerate(ordered) if m.msg_id == around), None)
        if anchor is None:
            ordered = []
        else:
            left = max(0, min(anchor - limit // 2, len(ordered) - limit))
            ordered = ordered[left : left + limit]
    elif thread:
        ordered = ordered[-limit:] if limit else []
    else:
        ordered = ordered[:limit]
    messages = [{**m.model_dump(), "conv_name": conversations[m.conv_id]} for m in ordered]
    if thread:
        return {"conv_id": cid, "messages": messages, "history_scanned": adapter is not None}
    return {"hits": messages, "history_scanned": adapter is not None}


def query(data_dir, request, *, engine=None):
    store = _archive(data_dir)
    options = _options(request.get("config"))
    op = request["op"]
    limit = max(0, int(request.get("limit", {"thread": 40, "search": 30, "pulse": 6}.get(op, 20))))
    conv = request.get("conv_id")
    start, end = _bound(request.get("start"), options), _bound(request.get("end"), options, end=True)
    if op == "pulse":
        result = {"pulse": build_pulse(store, max_events=limit)}
    elif op == "list":
        rows = store.list_conversations(include_off=request.get("include_off") is True)
        result = {"conversations": [_conversation(c) for c in rows]}
    elif op in {"events", "file_context"}:
        filename = request.get("file_name")
        if op == "file_context" and not filename:
            raise ValueError("需要文件名")
        result = {
            "events": search_events(
                store,
                query=request.get("query", ""),
                status=request.get("status"),
                conv_id=conv,
                file_name=filename,
                start=_iso(start),
                end=_iso(end),
                limit=limit,
                vector_index=_vectors(data_dir, engine, options),
            )
        }
        if op == "file_context":
            result["matches"] = store.find_file_context(
                filename, conv_ids=[conv] if conv else None, limit=limit
            )
    elif op == "event_detail":
        result = {"event": get_event_detail(store, request["event_id"])}
    elif op in {"search", "thread"}:
        result = _lookup(store, data_dir, request, options, start, end, limit)
    else:
        raise ValueError("未知微信归档查询")
    return _public(result)


def _erase_observations(engine, scope, targets, all_data):
    scope_key = Scope.model_validate(scope).key()
    with engine.db.connect() as db:
        sources = db.execute(
            """SELECT id,data,blob FROM sources WHERE namespace='kin-wechat-observation'
                              AND scope=? AND deleted=0""",
            (scope_key,),
        ).fetchall()
    ids = []
    for row in sources:
        if all_data:
            ids.append(row["id"])
            continue
        metadata = json.loads(row["data"]).get("metadata", {})
        content = json.dumps(metadata, ensure_ascii=False)
        if row["blob"]:
            content += "\n" + (engine.db.blobs / row["blob"]).read_text(errors="replace")
        if targets.intersection(re.findall(r"(?<![A-Za-z0-9_])wx(?:conv|ev)_[A-Za-z0-9_-]+", content)):
            ids.append(row["id"])
    for source_id in ids:
        engine.delete(source_id)
    return len(ids)


def purge(data_dir, *, engine=None, scope=None, conv_id=None, event_id=None, all_data=False):
    all_data = all_data is True
    if not (conv_id or event_id or all_data is True):
        raise ValueError("请选择清除范围")
    store = _archive(data_dir)
    targets, report = store.erase_archive(conv_id=conv_id, event_id=event_id, all_data=all_data)
    WeChatVectorIndex(data_dir).purge(targets, all_data=all_data)
    if conv_id or all_data:
        # Shadow shards can mix several chats. Discard the derived snapshots, never the source.
        shadow = Path(data_dir) / "wechat-shadow"
        if shadow.is_dir() and not shadow.is_symlink():
            shutil.rmtree(shadow)
    if conv_id:
        targets.add(conv_id)
    observations = 0
    if engine is not None and scope is not None:
        observations = _erase_observations(engine, scope, targets, all_data)
    return _public({"purged": True, **report, "deleted_observations": observations})
