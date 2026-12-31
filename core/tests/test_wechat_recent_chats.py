"""Synthetic tests for authorized recent WeChat conversations snapshot (`recent_chats`)."""

from __future__ import annotations

import json
import time
from datetime import datetime, timezone

from eventmem.core import Engine
from eventmem.core.models import Scope, SourceInput
from kin_mind import host
from kin_mind.memory import MemoryContinuity
from kin_mind.state import Mind
from kin_mind.wechat_archive import (
    WeChatArchiveStore,
    WeChatMessage,
    build_pulse,
    build_recent_chats,
    conversation_id,
    service,
)


def _iso(ts: int) -> str:
    return datetime.fromtimestamp(ts, timezone.utc).isoformat()


def _msg(conv_id: str, idx: int, ts: int, text: str, sender: str = "林溪") -> WeChatMessage:
    return WeChatMessage(
        conv_id=conv_id,
        msg_id=f"raw-{idx}",
        local_id=idx,
        create_time=ts,
        occurred_at=_iso(ts),
        sender_name=sender,
        kind="text",
        text=text,
    )


def _assert_clean_public(payload) -> None:
    dumped = json.dumps(payload, ensure_ascii=False).lower()
    for forbidden in ("wxid_", "@chatroom", "%40chatroom", "platform_key", "media_key", "key_hex"):
        assert forbidden not in dumped


def test_recent_chats_missing_db_and_only_off_tier_return_none(tmp_path):
    assert service.query(tmp_path, {"op": "recent_chats"}) == {"recent_chats": None}
    assert service.query(tmp_path, {"op": "recent_chats", "record_observation": True}) == {
        "recent_chats": None,
        "source_ids": [],
        "observations": [],
    }
    assert not (tmp_path / "wechat-archive.sqlite3").exists()

    store = WeChatArchiveStore(tmp_path)
    now = int(time.time())
    conv = store.register_conversations([
        {"platform_key": "wxid_off_only", "display_name": "未授权会话", "kind": "p2p", "last_message_at": _iso(now)}
    ])[0]
    store.set_tier(conv.internal_id, "off", "person:person_a")

    assert build_recent_chats(store, owner_ids=("person:person_a",)) is None
    assert service.query(tmp_path, {"op": "recent_chats"}) == {"recent_chats": None}
    assert build_recent_chats(store, max_chats=0, owner_ids=("person:person_a",)) is None


def test_recent_chats_surfaces_query_and_memory_without_events_and_excludes_off(tmp_path):
    store = WeChatArchiveStore(tmp_path)
    now = int(time.time())
    store.set_meta(last_sync_at=_iso(now))

    convs = store.register_conversations([
        {"platform_key": "wxid_synth_casual", "display_name": "小光日常", "kind": "p2p"},
        {"platform_key": "20001@chatroom", "display_name": "家庭群", "kind": "group"},
        {"platform_key": "wxid_synth_secret_off", "display_name": "私密未授权", "kind": "p2p", "last_message_at": _iso(now)},
        {"platform_key": "wxid_synth_empty_query", "display_name": "空会话", "kind": "p2p"},
    ])
    casual_id, group_id, off_id, empty_id = [c.internal_id for c in convs]
    store.set_tier(casual_id, "query", "person:person_b")
    store.set_tier(group_id, "memory")
    store.set_tier(off_id, "off", "person:person_a")
    store.set_tier(empty_id, "query")

    # Add 2 messages within 24h + 1 older message (48h ago) to query-tier chat, and 1 recent message to memory-tier group.
    # Neither conversation has any wx_events!
    store.upsert_messages(casual_id, [
        _msg(casual_id, 1, now - 48 * 3600, "两天前的闲聊原文不应泄露"),
        _msg(casual_id, 2, now - 3600, "刚买了一束花不应泄露"),
        _msg(casual_id, 3, now - 600, "晚饭吃面条不应泄露"),
    ])
    store.upsert_messages(group_id, [
        _msg(group_id, 1, now - 1200, "周末去公园散步不应泄露"),
    ])

    # Existing build_pulse invariant: still None when there are zero wx_events.
    assert build_pulse(store) is None

    snapshot = build_recent_chats(store, max_chats=6, owner_ids=("person:person_a", "person:person_b"), now_ts=now)
    assert snapshot is not None
    assert snapshot["synced_at"] == _iso(now)
    ids = [c["conv_id"] for c in snapshot["conversations"]]
    assert ids == [casual_id, group_id]
    assert off_id not in ids
    assert empty_id not in ids

    first, second = snapshot["conversations"]
    assert first == {
        "conv_id": casual_id,
        "name": "小光日常",
        "kind": "p2p",
        "tier": "query",
        "linked_person_id": "person:person_b",
        "last_message_at": _iso(now - 600),
        "recent_count_24h": 2,
    }
    assert second == {
        "conv_id": group_id,
        "name": "家庭群",
        "kind": "group",
        "tier": "memory",
        "last_message_at": _iso(now - 1200),
        "recent_count_24h": 1,
    }
    assert "linked_person_id" not in second
    dumped = json.dumps(snapshot, ensure_ascii=False)
    assert "不应泄露" not in dumped
    assert "私密未授权" not in dumped
    _assert_clean_public(snapshot)


def test_recent_chats_ranking_owner_linked_even_without_messages_then_other_linked_then_recency(tmp_path):
    store = WeChatArchiveStore(tmp_path)
    now = int(time.time())
    store.set_meta(last_sync_at=_iso(now))

    convs = store.register_conversations([
        {"platform_key": "wxid_owner_b_idle", "display_name": "林溪", "kind": "p2p"},
        {"platform_key": "wxid_owner_a_old", "display_name": "小光", "kind": "p2p", "last_message_at": _iso(now - 5 * 3600)},
        {"platform_key": "wxid_contact_c", "display_name": "朋友丙", "kind": "p2p", "last_message_at": _iso(now - 3 * 3600)},
        {"platform_key": "30001@chatroom", "display_name": "家庭群", "kind": "group", "last_message_at": _iso(now - 1800)},
        {"platform_key": "30002@chatroom", "display_name": "读书群", "kind": "group", "last_message_at": _iso(now - 3600)},
    ])
    owner_b_id, owner_a_id, contact_c_id, newer_group_id, older_group_id = [c.internal_id for c in convs]
    store.set_tier(owner_b_id, "query", "person:person_b")
    store.set_tier(owner_a_id, "memory", "person:person_a")
    store.set_tier(contact_c_id, "query", "person:contact_c")
    store.set_tier(newer_group_id, "memory")
    store.set_tier(older_group_id, "query")

    snapshot = build_recent_chats(store, max_chats=6, owner_ids=("person:person_a", "person:person_b"), now_ts=now)
    assert snapshot is not None
    assert [c["conv_id"] for c in snapshot["conversations"]] == [
        owner_a_id,
        owner_b_id,
        contact_c_id,
        newer_group_id,
        older_group_id,
    ]
    # Owner-linked chat without last_message_at omits the key cleanly instead of emitting None.
    owner_b_entry = snapshot["conversations"][1]
    assert owner_b_entry["linked_person_id"] == "person:person_b"
    assert "last_message_at" not in owner_b_entry
    assert owner_b_entry["recent_count_24h"] == 0


def test_recent_chats_scrubs_platform_ids_and_clamps_limits(tmp_path):
    store = WeChatArchiveStore(tmp_path)
    now = int(time.time())
    store.set_meta(last_sync_at=_iso(now))

    raw_rows = [
        {
            "platform_key": f"wxid_synth_{i}",
            "display_name": (
                f"家庭群 wxid_secret_{i} {i}@chatroom {i}%40chatroom " + ("长名称" * 25)
                if i == 0
                else f"合成会话 {i}"
            ),
            "kind": "group" if i % 2 else "p2p",
            "last_message_at": _iso(now - i * 60),
        }
        for i in range(15)
    ]
    registered = store.register_conversations(raw_rows)
    for c in registered:
        store.set_tier(c.internal_id, "query")

    default_res = service.query(tmp_path, {"op": "recent_chats"})
    assert len(default_res["recent_chats"]["conversations"]) == 6
    first_name = default_res["recent_chats"]["conversations"][0]["name"]
    assert len(first_name) <= 60
    _assert_clean_public(default_res)

    clamped_res = service.query(tmp_path, {"op": "recent_chats", "limit": 50})
    assert len(clamped_res["recent_chats"]["conversations"]) == 12
    _assert_clean_public(clamped_res)

    zero_res = service.query(tmp_path, {"op": "recent_chats", "limit": 0})
    assert zero_res == {"recent_chats": None}


def test_recent_chats_host_query_resolves_dynamic_owners_without_writing_observations(tmp_path):
    engine = Engine(tmp_path / "memory")
    scope = Scope(persona="kin-synth-recent")
    mind = Mind(engine, scope)
    seed = engine.receive(SourceInput(
        namespace="synthetic",
        key="init",
        scope=scope,
        authority="explicit",
        text="初始化",
        metadata={"role": "user", "host_event": "message"},
    ))["id"]
    mind.initialize(agent_version="test-v1", evidence_ids=[seed])
    MemoryContinuity(mind).configure({
        "owner_ids": ["person:person_a", "person:person_b"],
        "known_people_names": {"person:person_a": "小光", "person:person_b": "林溪"},
    })

    archive_dir = tmp_path / "archive"
    store = WeChatArchiveStore(archive_dir)
    now = int(time.time())
    store.set_meta(last_sync_at=_iso(now))
    convs = store.register_conversations([
        {"platform_key": "wxid_co_owner", "display_name": "林溪", "kind": "p2p", "last_message_at": _iso(now - 3600)},
        {"platform_key": "40001@chatroom", "display_name": "家庭群", "kind": "group", "last_message_at": _iso(now - 60)},
        {"platform_key": "synthetic-contact", "display_name": "Contact", "kind": "p2p", "last_message_at": _iso(now - 120)},
    ])
    co_owner_conv, group_conv = convs[0].internal_id, convs[1].internal_id
    store.set_tier(co_owner_conv, "query", "person:person_b")
    store.set_tier(group_conv, "memory")
    contact = convs[2].internal_id
    store.set_tier(contact, "query", "person:contact_c")

    cfg = {
        "root": str(engine.db.root),
        "scope": scope.model_dump(),
        "agent_version": "test-v1",
        "wechat_archive_dir": str(archive_dir),
    }
    res = host.dispatch(cfg, "wechat-archive-query", {"op": "recent_chats"})
    assert [c["conv_id"] for c in res["recent_chats"]["conversations"]] == [co_owner_conv, contact, group_conv]
    _assert_clean_public(res)

    # Host snapshot must NOT record observations unless explicitly requested.
    with engine.db.connect() as conn:
        obs_count = conn.execute(
            "SELECT count(*) FROM sources WHERE namespace='kin-wechat-observation' AND deleted=0"
        ).fetchone()[0]
    assert obs_count == 0

    # Explicit record_observation=True records independent per-conversation observations.
    observed = service.query(
        archive_dir,
        {"op": "recent_chats", "record_observation": True, "config": {"_scope": scope.model_dump()}},
        engine=engine,
    )
    assert len(set(observed["source_ids"])) == 3
    assert {o["conv_id"] for o in observed["observations"]} == {co_owner_conv, contact, group_conv}
    assert conversation_id("wxid_co_owner") == co_owner_conv


def test_recent_chats_latest_preview_sanitization_media_fallback_and_tombstones(tmp_path):
    store = WeChatArchiveStore(tmp_path)
    now = int(time.time())
    store.set_meta(last_sync_at=_iso(now))

    convs = store.register_conversations([
        {"platform_key": "wxid_preview_text", "display_name": "林星", "kind": "p2p"},
        {"platform_key": "50001@chatroom", "display_name": "项目小群", "kind": "group"},
        {"platform_key": "wxid_preview_file", "display_name": "苏禾", "kind": "p2p"},
        {"platform_key": "wxid_preview_off", "display_name": "未授权会话", "kind": "p2p"},
    ])
    text_id, group_id, file_id, off_id = [c.internal_id for c in convs]
    store.set_tier(text_id, "query", "person:person_a")
    store.set_tier(group_id, "memory")
    store.set_tier(file_id, "query")
    store.set_tier(off_id, "off")

    store.upsert_messages(text_id, [
        _msg(text_id, 1, now - 1200, "较早的消息"),
        _msg(text_id, 2, now - 300, "wxid_leak99 50001@chatroom 刚把方案改完了，今晚要不要一起吃碗热汤面顺便聊聊周末计划？", sender="林星"),
        _msg(text_id, 3, now - 60, "即将被删除的敏感消息", sender="林星"),
    ])
    # Tombstone the newest message; preview must fall back to message #2 cleanly.
    store.tombstone_key("message", f"{text_id}:raw-3")

    store.upsert_messages(group_id, [
        WeChatMessage(
            conv_id=group_id,
            msg_id="raw-img",
            local_id=1,
            create_time=now - 240,
            occurred_at=_iso(now - 240),
            sender_name="周扬",
            kind="image",
            text="[图片]",
            media_summary="一张咖啡馆窗边照片",
        ),
    ])
    store.upsert_messages(file_id, [
        WeChatMessage(
            conv_id=file_id,
            msg_id="raw-file",
            local_id=1,
            create_time=now - 180,
            occurred_at=_iso(now - 180),
            sender_name="苏禾",
            kind="file",
            text="",
            file_name="季度复盘提纲.md",
        ),
    ])

    with_preview = build_recent_chats(
        store, max_chats=6, owner_ids=("person:person_a",), now_ts=now, include_preview=True
    )
    assert with_preview is not None
    by_id = {c["conv_id"]: c for c in with_preview["conversations"]}
    assert set(by_id) == {text_id, group_id, file_id}
    assert off_id not in by_id

    text_preview = by_id[text_id]["latest_preview"]
    assert text_preview.startswith("林星：")
    assert len(text_preview) <= 48
    assert "即将被删除的敏感消息" not in text_preview
    assert by_id[group_id]["latest_preview"] == "周扬：一张咖啡馆窗边照片"
    assert by_id[file_id]["latest_preview"] == "苏禾：[文件] 季度复盘提纲.md"
    _assert_clean_public(with_preview)

    # service.query op="recent_chats" enables preview by default and supports include_preview=False.
    rpc_default = service.query(tmp_path, {"op": "recent_chats"})
    rpc_by_id = {c["conv_id"]: c for c in rpc_default["recent_chats"]["conversations"]}
    assert "latest_preview" in rpc_by_id[text_id]
    assert rpc_by_id[group_id]["latest_preview"] == "周扬：一张咖啡馆窗边照片"
    _assert_clean_public(rpc_default)

    rpc_no_preview = service.query(tmp_path, {"op": "recent_chats", "include_preview": False})
    conversations = rpc_no_preview["recent_chats"]["conversations"]
    assert {c["conv_id"] for c in conversations} == {text_id, group_id, file_id}
    assert all("latest_preview" not in c for c in conversations)
