"""Host-facing WeChat archive. Only explicit erasure visits Kin's observation sources."""

from __future__ import annotations

import fcntl
import json
from contextlib import contextmanager
from functools import wraps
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
    consolidate_events,
    eventize_pending_episodes,
    get_event_detail,
    merge_events_records,
    search_events,
    update_event_manual,
)
from .models import WeChatSourceConfig, sanitize_platform_ids
from .multimodal import MultimodalEnricher
from .store import WeChatArchiveStore

_PRIVATE = {"platform_key", "media_key", "local_id", "shard", "key_hex", "config"}


@contextmanager
def _lock_file(path: Path, *, shared: bool = False):
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a+b") as lock:
        fcntl.flock(lock, fcntl.LOCK_SH if shared else fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(lock, fcntl.LOCK_UN)


def _resume_incomplete_purges(directory: Path, engine=None):
    if (directory / "wechat-archive.sqlite3").is_file():
        store = _archive(directory)
        for task in store.pending_purges():
            if not task["complete"]:
                _resume(store, engine, task)


@contextmanager
def _archive_lock(data_dir, *, shared: bool = False, engine=None, resume_purges: bool = True):
    """Short cross-process lock for fast local state mutations, shadow reads, and observation writes."""
    directory = Path(data_dir)
    if shared:
        if resume_purges and (directory / "wechat-archive.sqlite3").is_file():
            store = _archive(directory)
            if any(not task["complete"] for task in store.pending_purges()):
                with _lock_file(directory / "wechat-archive.lock", shared=False):
                    _resume_incomplete_purges(directory, engine)
        with _lock_file(directory / "wechat-archive.lock", shared=True):
            yield
        return
    with _lock_file(directory / "wechat-archive.lock", shared=False):
        if resume_purges:
            _resume_incomplete_purges(directory, engine)
        yield


def _serialized(operation):
    """Short cross-process lock for fast local state mutations (never held across slow network/LLM I/O)."""
    @wraps(operation)
    def locked(data_dir, *args, **kwargs):
        with _archive_lock(
            data_dir,
            shared=False,
            engine=kwargs.get("engine"),
            resume_purges=locked is not purge,
        ):
            return operation(data_dir, *args, **kwargs)
    return locked


def _serialized_sync(operation):
    """Cross-process sync lock: serializes background sync/backfill/eventize without blocking reads or purges."""
    @wraps(operation)
    def locked(data_dir, *args, **kwargs):
        with _lock_file(Path(data_dir) / "wechat-sync.lock", shared=False):
            return operation(data_dir, *args, **kwargs)
    return locked


def _public(value):
    if isinstance(value, str):
        return sanitize_platform_ids(value)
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
    stats["pending_episodes"] = store.pending_episode_count()
    return _public(
        {
            "enabled": enabled,
            "adapter": source.adapter,
            "ready": enabled and ready,
            "key_configured": key,
            "last_sync_at": store.meta("last_sync_at"),
            "last_eventize_at": store.meta("last_eventize_at"),
            "last_consolidate_at": store.meta("last_consolidate_at"),
            "last_error": store.meta("last_error") or None,
            "stats": stats,
            "pulse": build_pulse(store),
        }
    )


@_serialized
def discover(data_dir, config):
    store = _archive(data_dir)
    adapter = _adapter(data_dir, _options(config))
    found = store.register_conversations(adapter.discover_conversations())
    return _public({"conversations": [_conversation(c) for c in found]})


@_serialized
def set_tier(data_dir, conv_id, tier, linked_person_id=None):
    _archive(data_dir).set_tier(conv_id, tier, linked_person_id)
    return _public({"ok": True, "conv_id": conv_id, "tier": tier})


def _import(store, adapter, conv_id, options, window, *, now_ts=None):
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
        since = (
            int(time.time() if now_ts is None else now_ts) - int(options.get("backfill_days", 30)) * 86400
        )
    added = 0
    while True:
        messages, updated = adapter.fetch_incremental(key, cursor, since_ts=since, limit=500)
        added += store.upsert_messages(conv_id, store.unpurged(conv_id, messages, new_only=True))
        store.update_cursor(conv_id, updated, _iso(since) if not cursor else None)
        if len(messages) < 500 or cursor == updated:
            return added
        cursor = updated


def _due(last, now, minutes):
    if not last or minutes == 0:
        return True
    return now - datetime.fromisoformat(last.replace("Z", "+00:00")).timestamp() >= minutes * 60


def _eventize_archive(
    store,
    options,
    *,
    engine,
    limit_episodes,
    propose_fn,
    consolidate_fn,
    now,
    force,
    conv_id=None,
    consolidate=None,
    commit_lock=None,
):
    minutes = max(0, int(options.get("eventize_minutes", 30)))
    if not options.get("eventize_enabled", True) or (
        not force and not _due(store.meta("last_eventize_at"), now, minutes)
    ):
        return {
            "eventize_skipped": True,
            "events_created": 0,
            "events_updated": 0,
            "events_merged": 0,
            "events_closed": 0,
            "warnings": [],
        }
    vectors = _vectors(store.path.parent, engine, options)
    result = eventize_pending_episodes(
        store,
        engine=engine,
        limit_episodes=limit_episodes,
        propose_fn=propose_fn,
        conv_id=conv_id,
        vector_index=vectors,
        only_settled=not force,
        settle_grace_minutes=minutes,
        max_batches=2,
        now_ts=now,
        commit_lock=commit_lock,
    )
    result.update(eventize_skipped=False, events_closed=0)
    stamp = _iso(now)
    store.set_meta(last_eventize_at=stamp)
    automatic = options.get("auto_consolidate", True)
    if not automatic and not consolidate:
        return result
    created = int(store.meta("events_since_consolidate") or 0) + result["events_created"]
    store.set_meta(events_since_consolidate=str(created))
    if consolidate is False or (consolidate_fn is None and (engine is None or propose_fn is not None)):
        return result
    interval = max(0, int(options.get("consolidate_minutes", 240)))
    if not (consolidate or created >= 6 or _due(store.meta("last_consolidate_at"), now, interval)):
        return result
    if len(search_events(store, status="active", limit=2)) < 2:
        return result
    merged = consolidate_events(
        store,
        engine=engine,
        propose_fn=consolidate_fn,
        vector_index=vectors,
        commit_lock=commit_lock,
    )
    result["events_merged"] += merged["events_merged"]
    result["events_closed"] = merged["events_closed"]
    result["warnings"].extend(merged["warnings"])
    if not merged["warnings"]:
        store.set_meta(last_consolidate_at=stamp, events_since_consolidate="0")
    return result


def _run(
    data_dir,
    options,
    *,
    engine,
    limit_episodes,
    asr_fn,
    vision_fn,
    propose_fn,
    conv_id=None,
    window=None,
    force_eventize: bool = False,
    consolidate_fn=None,
    now_ts=None,
):
    commit_lock = lambda: _archive_lock(data_dir, shared=False, engine=engine)
    shadow_lock = lambda: _archive_lock(data_dir, shared=True, resume_purges=False)
    with commit_lock():
        store = _archive(data_dir)
        conversations = store.list_conversations()
    now = time.time() if now_ts is None else now_ts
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
            with commit_lock():
                try:
                    added += _import(store, adapter, cid, options, window, now_ts=now)
                except PermissionError:
                    # Conversation was turned off or purged between listing and import.
                    continue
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
                shadow_lock=shadow_lock,
            )
            for key, count in counts.items():
                processed[key] += count
            changed = [m.msg_id for m, before in zip(enriched, pending) if m != before]
            with commit_lock():
                episodes += build_episodes_for_conversation(
                    store,
                    cid,
                    now_ts=now,
                    refresh_message_ids=changed,
                    tz=options.get("timezone") or options.get("tz") or "Asia/Shanghai",
                )
        result = _eventize_archive(
            store,
            options,
            engine=engine,
            limit_episodes=limit_episodes,
            propose_fn=propose_fn,
            consolidate_fn=consolidate_fn,
            now=now,
            force=force_eventize or window is not None,
            conv_id=conv_id,
            commit_lock=commit_lock,
        )
    except Exception as exc:
        store.set_meta(last_error=f"微信归档处理失败（{type(exc).__name__}）")
        raise
    stamp = _iso(now)
    warnings = list(dict.fromkeys([*enricher.warnings, *result.pop("warnings")]))
    with commit_lock():
        store.set_meta(last_sync_at=stamp, last_error="，".join(warnings))
        pulse = build_pulse(store)
    report = dict(
        synced_at=stamp,
        conversations_scanned=len(conversations),
        messages_added=added,
        episodes_updated=episodes,
        media_processed=processed,
        pulse=pulse,
        warnings=warnings,
        **result,
    )
    if conv_id:
        report["conv_id"] = conv_id
    return _public(report)


@_serialized_sync
def sync(
    data_dir,
    config,
    *,
    engine=None,
    limit_episodes=8,
    asr_fn=None,
    vision_fn=None,
    propose_fn=None,
    force_eventize: bool = False,
    consolidate_fn=None,
    now_ts=None,
):
    return _run(
        data_dir,
        _options(config),
        engine=engine,
        limit_episodes=limit_episodes,
        asr_fn=asr_fn,
        vision_fn=vision_fn,
        propose_fn=propose_fn,
        force_eventize=force_eventize,
        consolidate_fn=consolidate_fn,
        now_ts=now_ts,
    )


@_serialized_sync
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
    consolidate_fn=None,
    now_ts=None,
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
        consolidate_fn=consolidate_fn,
        now_ts=now_ts,
        limit_episodes=limit_episodes,
        asr_fn=asr_fn,
        vision_fn=vision_fn,
        propose_fn=propose_fn,
    )


@_serialized_sync
def eventize(
    data_dir,
    config,
    *,
    engine=None,
    consolidate=None,
    limit_episodes=12,
    propose_fn=None,
    consolidate_fn=None,
):
    commit_lock = lambda: _archive_lock(data_dir, shared=False, engine=engine)
    with commit_lock():
        store = _archive(data_dir)
    result = _eventize_archive(
        store,
        _options(config),
        engine=engine,
        limit_episodes=limit_episodes,
        propose_fn=propose_fn,
        consolidate_fn=consolidate_fn,
        now=time.time(),
        force=True,
        consolidate=consolidate,
        commit_lock=commit_lock,
    )
    return _public({**result, "pulse": build_pulse(store)})


@_serialized
def update_event(data_dir, event_id, patch, *, engine=None, config=None):
    store = _archive(data_dir)
    event = update_event_manual(
        store, event_id, patch, vector_index=_vectors(data_dir, engine, _options(config))
    )
    return _public({"event": event, "pulse": build_pulse(store)})


@_serialized
def merge_events(data_dir, target_event_id, source_event_ids, *, patch=None, engine=None, config=None):
    store = _archive(data_dir)
    patch = {} if patch is None else patch
    if not isinstance(patch, dict) or patch.keys() - {
        "title",
        "summary",
        "status",
        "key_decisions",
        "open_items",
        "related_files",
        "progress_note",
    }:
        raise ValueError("Invalid merge patch")
    event = merge_events_records(
        store,
        target_event_id,
        source_event_ids,
        vector_index=_vectors(data_dir, engine, _options(config)),
        **patch,
    )
    return _public({"event": event, "pulse": build_pulse(store)})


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
        local = store.search_messages(query, conv_ids=conversations.keys(), sender=sender, **bounds)
    found = {(m.conv_id, m.msg_id): m for m in local}
    history_convs = []
    for conv in conversations:
        boundary = _bound(store.history_start(conv), options)
        earlier = any(t is not None and (boundary is None or t < boundary) for t in (start, end))
        if request.get("include_history") or earlier or (around and not local):
            history_convs.append(conv)
    adapter = None
    if history_convs:
        with _archive_lock(data_dir, shared=True, resume_purges=False):
            for conv in history_convs:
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
    directory = Path(data_dir)
    if (directory / "wechat-archive.sqlite3").is_file():
        store = _archive(directory)
        if any(not task["complete"] for task in store.pending_purges()):
            with _archive_lock(directory, shared=False, engine=engine, resume_purges=True):
                pass
    else:
        store = _archive(directory)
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
    result = _public(result)
    if request.get("record_observation") is True:
        with _archive_lock(directory, shared=True, engine=engine, resume_purges=True):
            receipt = _observe(engine, Scope.model_validate(options["_scope"]), result,
                               session=request.get("run_id") or "host")
        return {**result, **receipt}
    return result


def observe(engine, scope, result, *, session="host", data_dir=None):
    root = engine.db.root
    directory = data_dir or (root.parent if root.name == "db" else root)
    return _locked_observe(directory, engine=engine, scope=scope, result=result, session=session)


@_serialized
def _locked_observe(data_dir, *, engine, scope, result, session):
    return _observe(engine, scope, result, session=session)


def _observe(engine, scope, result, *, session):
    """Keep separate observations for independent conversations, including every search hit."""
    from uuid import uuid4
    from eventmem.core.db import dumps
    from eventmem.core.models import SourceInput

    groups = {}

    def collect(item, inherited=()):
        if isinstance(item, list):
            for child in item:
                collect(child, inherited)
        elif isinstance(item, dict):
            keys = set(inherited)
            for field in ("conv_id", "event_id", "conv_ids", "event_ids"):
                value = item.get(field)
                keys.update(i for i in (value if isinstance(value, list) else [value]) if isinstance(i, str) and i)
            children = {k: v for k, v in item.items() if isinstance(v, (list, dict))
                        and k in {"messages", "hits", "matches", "events", "conversations", "active_events",
                                  "pulse", "event", "results", "items", "observations", "result"}}
            if children:
                for child in children.values():
                    collect(child, keys)
            elif item:
                # A joint event stays joint. Never put a mixed query body in a single-chat source.
                groups.setdefault(tuple(sorted(keys)), []).append(item)

    public = _public(result)
    if isinstance(public, dict) and public.get("conv_ids") and not public.get("event_id"):
        # A host observing several conversations at once may send only their locators.
        # No one of those independent sources may contain a joint excerpt.
        for cid in dict.fromkeys(public["conv_ids"]):
            collect({"conv_id": cid})
    else:
        collect(public)
    observations = []
    for targets, entries in groups.items():
        observed = engine.receive(SourceInput(namespace="kin-wechat-observation", key=uuid4().hex,
            scope=scope, session=session, authority="document", kind="observation", extract=False,
            text=dumps(entries), metadata={"host_event": "wechat-observation", "actor": "agent:kin",
                "speaker_person_id": "agent:kin", "knowledge_basis": "external_source", "targets": targets}))
        observations.append({"source_id": observed["id"], "targets": list(targets),
                             **({"conv_id": targets[0]} if len(targets) == 1 and targets[0].startswith("wxconv_") else {})})
    return {"source_ids": [o["source_id"] for o in observations], "observations": observations}


def _observations(engine, scope, targets, all_data):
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
        if "targets" in metadata and metadata["targets"]:
            if targets.intersection(metadata["targets"]):
                ids.append(row["id"])
            continue
        content = json.dumps(metadata, ensure_ascii=False)
        if row["blob"]:
            content += "\n" + (engine.db.blobs / row["blob"]).read_text(errors="replace")
        if targets.intersection(re.findall(r"(?<![A-Za-z0-9_])wx(?:conv|ev)_[A-Za-z0-9_-]+", content)):
            ids.append(row["id"])
    return ids


def _receipt(task):
    return {"purged": task["complete"], **{key: value for key, value in task.items()
                                          if key == "opId" or key.startswith("deleted_")}}


def _resume(store, engine, task):
    from eventmem.core.maintenance import erase_set
    if task["complete"]:
        return _receipt(task)
    if not task.get("vectors_done"):
        WeChatVectorIndex(store.path.parent).purge(task["event_ids"], all_data=task["all"])
        task["vectors_done"] = True
        store.save_purge(task)
    if not task.get("shadow_done"):
        shadow = store.path.parent / "wechat-shadow"
        if (task["conv_id"] or task["all"]) and shadow.is_dir() and not shadow.is_symlink():
            shutil.rmtree(shadow)
        task["shadow_done"] = True
        store.save_purge(task)
    while task["observations"]:
        if engine is None:
            raise RuntimeError("WeChat purge needs the memory store")
        sid = task["observations"][0]
        with engine.db.connect() as conn:
            live = conn.execute("SELECT 1 FROM sources WHERE id=?", (sid,)).fetchone()
            if live:
                records, sources = erase_set(conn, sid)
                for table, key, keys in (("records", "deleted_record_ids", records),
                                         ("sources", "deleted_source_ids", sources)):
                    task[key] = sorted(set(task[key]) | {i for i in keys if conn.execute(
                        f"SELECT 1 FROM {table} WHERE id=?", (i,)).fetchone()})
        if live:
            # The closure must survive even a crash after delete commits but before it returns.
            store.save_purge(task)
            result = engine.delete(sid)
            for key in ("record_ids", "source_ids"):
                task["deleted_" + key] = sorted(set(task["deleted_" + key]) | set(result[key]))
        task["observations"].pop(0)
        store.save_purge(task)
    if engine is not None:
        from ..erasure import tombstoned
        with engine.db.connect() as conn:
            for key in ("deleted_record_ids", "deleted_source_ids"):
                task[key] = sorted(tombstoned(conn, task[key]))
    task["complete"] = True
    store.save_purge(task)
    return _receipt(task)


def purge(data_dir, *, engine=None, scope=None, conv_id=None, event_id=None, all_data=False,
          op=None, op_id=None):
    all_data = all_data is True
    directory = Path(data_dir)
    scope_key = Scope.model_validate(scope).key() if scope is not None else None
    if op == "pending":
        if not (directory / "wechat-archive.sqlite3").is_file():
            return {"pending": []}
        store = _archive(directory)
        if not any(task["scope"] == scope_key for task in store.pending_purges()):
            return {"pending": []}
    with _archive_lock(directory, shared=False, engine=engine, resume_purges=False):
        store = _archive(directory)
        tasks = [task for task in store.pending_purges() if task["scope"] == scope_key]
        if op == "ack":
            if not op_id:
                raise ValueError("Missing purge operation ID")
            task = next((task for task in tasks if task["opId"] == op_id), None)
            if task is not None:
                if not task["complete"]:
                    raise ValueError("Purge is not complete")
                store.ack_purge(op_id)
            return {"opId": op_id, "acked": True}
        if op == "pending":
            return {"pending": [_resume(store, engine, task) for task in tasks]}
        for task in tasks:
            if (task["opId"] == op_id if op_id else
                    (task["conv_id"], task["event_id"], task["all"]) == (conv_id, event_id, all_data)):
                return _resume(store, engine, task)
        if op_id or not (conv_id or event_id or all_data):
            raise ValueError("请选择清除范围")
        for task in tasks:
            if not task["complete"]:
                _resume(store, engine, task)

        def freeze(targets, all_data):
            if engine is None or scope is None:
                return []
            return _observations(engine, scope, targets, all_data)

        _, report = store.erase_archive(conv_id=conv_id, event_id=event_id, all_data=all_data,
                                        freeze=freeze, scope=scope_key)
        task = next(task for task in store.pending_purges() if task["opId"] == report["opId"])
        return _resume(store, engine, task)
