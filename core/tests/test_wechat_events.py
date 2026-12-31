"""Synthetic archive-to-host exercises. No real account, bridge, or model is used."""

import base64
import json
import os
import re
import sqlite3
import struct
import time
import zipfile
import zlib
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import Mock
from zoneinfo import ZoneInfo

import httpx
import pytest
from eventmem.core import Engine
from eventmem.core.models import Scope, SourceInput
from kin_mind import host, person_impressions
from kin_mind.appraisal import Appraisals
from kin_mind.context import Contexts
from kin_mind.state import Mind
from kin_mind.wechat_archive import (
    MultimodalEnricher,
    WeChatArchiveStore,
    WeChatConsolidateBatch,
    WeChatEventBatch,
    WeChatMessage,
    WeChatSourceConfig,
    WeChatVectorIndex,
    build_episodes_for_conversation,
    build_pulse,
    consolidate_events,
    conversation_id,
    encrypt_db_file,
    eventize_pending_episodes,
    extract_file_excerpt,
    get_event_detail,
    is_plain_image,
    is_supported_audio,
    merge_events_records,
    resolve_local_file,
    search_events,
    service,
)
from test_wechat_archive import _database, _mid, _table

ROOM = "10101@chatroom"
PEER = "wxid_synthetic_peer"
GROUP = conversation_id(ROOM)
PRIVATE = conversation_id(PEER)
SILK = b"\x02#!SILK_V3\x01\x02"


def _png(size=128):
    def chunk(name, data):
        return struct.pack(">I", len(data)) + name + data + struct.pack(">I", zlib.crc32(name + data))

    header = struct.pack(">2I5B", size, size, 8, 2, 0, 0, 0)
    pixels = zlib.compress(bytes(size * (1 + 3 * size)), level=0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) + chunk(b"IDAT", pixels) + chunk(b"IEND", b"")


PNG = _png()
ENCRYPTED = bytes.fromhex("070856320807") + bytes(25000)
NOW = int(time.time()) // 86400 * 86400 - 43200
OLD = NOW - 183 * 86400
ZONE = ZoneInfo("Asia/Shanghai")
OLD_DAY = datetime.fromtimestamp(OLD, ZONE).date().isoformat()
KEY = bytes(range(32))


def _clean(value):
    text = json.dumps(value, ensure_ascii=False).lower()
    for marker in ("wxid_", "@chatroom", "%40chatroom", "platform_key", "media_key", "key_hex", KEY.hex()):
        assert marker not in text


@pytest.fixture(scope="module")
def source(tmp_path_factory):
    root = tmp_path_factory.mktemp("cipher")
    plain = root / "plain"
    media = root / "msg"
    month = media / "file" / datetime.fromtimestamp(NOW, ZONE).strftime("%Y-%m")
    month.mkdir(parents=True)
    (month / "orbit.md").write_text("纸鸢号 轨道样稿 wxid_mock")
    (month / "draft.html").write_text("<style>hidden</style><p>目标 &amp; 进度</p><script>bad()</script>")
    for name, data in (("fig.png", PNG), ("locked.dat", ENCRYPTED), ("another.png", PNG)):
        (media / name).write_bytes(data)
    with _database(plain / "session/session.db") as db:
        db.execute("CREATE TABLE SessionTable(username TEXT,display_name TEXT,last_timestamp INTEGER)")
        db.executemany(
            "INSERT INTO SessionTable VALUES(?,?,?)",
            [(ROOM, "模拟组 " + ROOM, NOW), (PEER, "合成审阅员", NOW + 600)],
        )
    with _database(plain / "message/message_0.db") as db:
        db.execute(
            f"CREATE TABLE {_table(ROOM)}(local_id INTEGER,server_id INTEGER,create_time INTEGER,content TEXT)"
        )
        db.execute(f"INSERT INTO {_table(ROOM)} VALUES(1,100,?,?)", (OLD, "远古档案 " + ROOM))
    with _database(plain / "message/message_1.db") as db:
        for account in (ROOM, PEER):
            db.execute(f"""CREATE TABLE {_table(account)}(local_id INTEGER PRIMARY KEY, server_id INTEGER,
                create_time INTEGER, local_type INTEGER, message_content TEXT, file_name TEXT)""")
        rows = [
            (1, "纸鸢号需要审阅 " + PEER, None),
            (11002, "orbit.md", "orbit.md"),
            (11002, "draft.html", "draft.html"),
            (34, '<voicemsg voicelength="3200"/>', None),
            (34, '<voicemsg voicelength="7200"/>', None),
            (3, '<img md5="another"/>', None),
            (3, "", "locked.dat"),
            (3, "", "fig.png"),
            (47, "", None),
        ]
        db.executemany(
            f"INSERT INTO {_table(ROOM)} VALUES(?,?,?,?,?,?)",
            [(i, 200 + i, NOW + i, *r) for i, r in enumerate(rows, 1)],
        )
        db.execute(
            f"INSERT INTO {_table(PEER)} VALUES(1,301,?,1,?,NULL)", (NOW + 600, "纸鸢号审阅通过 " + PEER)
        )
    with _database(plain / "message/media_1.db") as db:
        db.execute("CREATE TABLE VoiceInfo(local_id INTEGER,svr_id INTEGER,voice_data BLOB)")
        db.executemany("INSERT INTO VoiceInfo VALUES(?,?,?)", [(4, 204, SILK), (5, 205, b"opaque")])
    for file in plain.rglob("*.db"):
        encrypt_db_file(file, root / "cipher" / file.relative_to(plain), KEY)
    return {
        "enabled": True,
        "adapter": "wx4_sqlcipher",
        "db_dir": str(root / "cipher"),
        "key_hex": KEY.hex(),
        "media_dir": str(media),
        "backfill_days": 30,
        "multimodal": {"image_daily_limit": 1},
    }


@pytest.fixture
def configured(tmp_path, source):
    result = service.discover(tmp_path, source)
    _clean(result)
    assert {c["conv_id"] for c in result["conversations"]} == {GROUP, PRIVATE}
    service.set_tier(tmp_path, GROUP, "memory")
    service.set_tier(tmp_path, PRIVATE, "query")
    return WeChatArchiveStore(tmp_path)


def _propose(episodes, candidates):
    (ep,) = episodes
    _clean([ep, candidates])
    assert ep["conv_id"] == GROUP
    return WeChatEventBatch.model_validate(
        {
            "create_events": [
                {
                    "title": "纸鸢号",
                    "event_key": "orbit",
                    "summary": "准备初审 " + ROOM,
                    "progress_note": "提交首版，等待审阅",
                    "episode_ids": [ep["episode_id"]],
                    "open_items": ["审阅"],
                    "participants": ["设计组"],
                }
            ]
        }
    )


def _mind(root):
    mind = Mind(Engine(root / "db"), Scope(persona="synthetic"))
    sid = mind.engine.receive(
        SourceInput(
            namespace="synthetic",
            key="setup",
            scope=mind.scope,
            authority="explicit",
            text="初始化",
            metadata={"role": "user", "host_event": "message"},
        )
    )["id"]
    mind.initialize(agent_version="test-v1", evidence_ids=[sid])
    Appraisals(mind).memory.configure(
        {"context": True, "records": True, "graph": True, "graph_recall": True}
    )
    with mind.engine.db.connect(write=True) as db:
        person_impressions._ensure(db)
    return mind


def _counts(engine):
    with engine.db.connect() as db:
        tables = ["sources", "records", "mind_appraisals", "mind_person_impressions", "vector_indexes"]
        tables += [
            r[0]
            for r in db.execute(
                "SELECT name FROM sqlite_master WHERE type='table' AND name GLOB 'mind_graph_*'"
            )
        ]
        return {t: db.execute(f"SELECT count(*) FROM {t}").fetchone()[0] for t in tables}


def test_isolation_media_and_cross_conversation_event(tmp_path, source, configured):
    mind = _mind(tmp_path)
    baseline = _counts(mind.engine)
    calls = []

    def hear(path):
        assert path.read_bytes() == SILK
        calls.append(path)
        return "校对蓝图 " + PEER

    vision = Mock(return_value="预览图为三角形 " + ROOM)
    report = service.sync(
        tmp_path, source, engine=mind.engine, asr_fn=hear, vision_fn=vision, propose_fn=_propose
    )
    _clean(report)
    assert report["messages_added"] == 10 and report["events_created"] == report["episodes_updated"] == 1
    assert report["media_processed"] == {"asr": 1, "vision": 1, "files": 2}
    assert len(calls) == 1 and not calls[0].exists()
    assert vision.call_count == 1 and vision.call_args.args[:2] == (PNG, "image/png")
    assert configured.meta("vision_count:" + datetime.now(ZONE).date().isoformat()) == "1"
    assert configured.cached_media(GROUP, "204", "voice")["transcript"].startswith("校对蓝图")
    assert configured.cached_media(GROUP, "208", "image")["summary"].startswith("预览图")
    (pulse,) = report["pulse"]["active_events"]
    event_id = pulse["event_id"]
    assert re.fullmatch("wxev_[0-9a-f]{16}", event_id) and pulse["status"] == "ongoing"
    detail = get_event_detail(configured, event_id)
    assert detail["revision"] == 1 and detail["open_items"] == ["审阅"]
    assert {"orbit.md", "draft.html"} <= set(detail["related_files"])
    assert "三角形" in detail["episodes"][0]["text"] and "校对蓝图" in detail["episodes"][0]["text"]
    assert len(detail["episodes"]) == 1 and detail["episodes"][0]["conv_id"] == GROUP
    messages = service.query(tmp_path, {"op": "thread", "conv_id": GROUP})
    _clean(messages)
    texts = {m["msg_id"]: m["text"] for m in messages["messages"]}
    assert texts[_mid(205, GROUP)] == "[语音（时长 8s，加密暂未解码）]"
    assert texts[_mid(207, GROUP)] == "[图片（未解密）]"
    assert service.query(tmp_path, {"op": "search", "query": "蓝图"})["hits"][0]["msg_id"] == _mid(204, GROUP)
    for name, excerpt in (("orbit.md", "轨道样稿"), ("draft.html", "目标 & 进度")):
        result = service.query(tmp_path, {"op": "file_context", "file_name": name})
        _clean(result)
        (match,) = result["matches"]
        assert excerpt in match["file"]["excerpt"] and "bad()" not in match["file"]["excerpt"]
        assert Path(match["file"]["local_path"]).name == name
        assert result["events"][0]["event_id"] == event_id and match["context"]
    second = service.sync(
        tmp_path, source, engine=mind.engine, asr_fn=hear, vision_fn=vision, propose_fn=_propose
    )
    assert second["messages_added"] == second["episodes_updated"] == second["events_created"] == 0
    assert len(calls) == vision.call_count == 1
    assert _counts(mind.engine) == baseline
    context = Contexts(mind).build(query="纸鸢号", record=False)
    assert not any(i["id"].startswith(("wxev_", "wxep_", "wxconv_")) for i in context["index"])
    assert all(
        x not in json.dumps(context, ensure_ascii=False)
        for x in (event_id, "准备初审", "校对蓝图", "轨道样稿")
    )

    def update(episodes, candidates):
        (ep,) = episodes
        assert ep["conv_id"] == PRIVATE and "通过" in ep["text"]
        assert candidates[0]["event_id"] == event_id
        return {
            "update_events": [
                {
                    "event_id": event_id,
                    "episode_ids": [ep["episode_id"]],
                    "status": "resolved",
                    "summary": "交付通过",
                    "change_note": "终审",
                    "key_decisions": ["采用初稿"],
                    "participants": ["复核组"],
                    "related_files": ["final.md"],
                }
            ]
        }

    service.set_tier(tmp_path, PRIVATE, "memory")
    third = service.sync(
        tmp_path,
        source,
        engine=mind.engine,
        asr_fn=hear,
        vision_fn=vision,
        propose_fn=update,
        force_eventize=True,
    )
    assert third["events_created"] == 0 and third["events_updated"] == 1 and third["pulse"] is None
    final = service.query(tmp_path, {"op": "event_detail", "event_id": event_id})["event"]
    _clean(final)
    assert final["revision"] == 2 and final["status"] == "resolved" and not final["open_items"]
    assert final["conv_ids"] == [GROUP, PRIVATE] and len(final["conv_names"]) == 2
    assert {"设计组", "复核组"} <= set(final["participants"])
    assert {"orbit.md", "final.md"} <= set(final["related_files"])
    assert [r["snapshot"]["status"] for r in final["revisions"]] == ["ongoing", "resolved"]
    assert [entry["note"] for entry in final["timeline"]] == ["提交首版，等待审阅", "终审"]
    assert [ep["relation"] for ep in final["episodes"]] == ["origin", "resolves"]
    assert search_events(configured, conv_id=PRIVATE, query="交付")[0]["event_id"] == event_id
    assert not search_events(configured, query="初审")
    service.set_tier(tmp_path, PRIVATE, "off")
    assert get_event_detail(configured, event_id) is None
    service.purge(tmp_path, conv_id=PRIVATE)
    assert configured.is_tombstoned("event", event_id)
    assert _counts(mind.engine) == baseline


def _message(number, ts, body, **fields):
    return WeChatMessage(
        conv_id=fields.pop("conv_id", GROUP),
        msg_id=str(number),
        local_id=number,
        create_time=ts,
        occurred_at=datetime.fromtimestamp(ts, timezone.utc).isoformat(),
        sender_name="示例",
        kind=fields.pop("kind", "text"),
        text=body,
        **fields,
    )


def _memory(tmp_path):
    store = WeChatArchiveStore(tmp_path)
    store.register_conversations([{"platform_key": ROOM, "display_name": "样本", "kind": "group"}])
    store.set_tier(GROUP, "memory")
    return store


def test_tail_revisions_phatic_and_cuts(tmp_path):
    store = _memory(tmp_path)
    store.upsert_messages(
        GROUP, [_message(i, NOW - 3600 + i, s) for i, s in enumerate(["收到", "好的", "[动画表情]"])]
    )
    store.upsert_messages(GROUP, [_message(4, NOW, "第一版")])
    assert build_episodes_for_conversation(store, GROUP, now_ts=NOW) == 1
    with store._connect() as db:
        (ep,) = db.execute("SELECT * FROM wx_episodes")
        assert not ep["closed"] and ep["revision"] == 1 and ep["first_msg_id"] == _mid(4, GROUP)
    store.upsert_messages(GROUP, [_message(5, NOW + 30, "新增预算")])
    assert build_episodes_for_conversation(store, GROUP, now_ts=NOW + 60) == 1
    assert build_episodes_for_conversation(store, GROUP, now_ts=NOW + 1829) == 0
    assert build_episodes_for_conversation(store, GROUP, now_ts=NOW + 1830) == 1
    with store._connect() as db:
        (tail,) = db.execute("SELECT * FROM wx_episodes")
        assert tail["closed"] and tail["id"] == ep["id"] and tail["revision"] == 2
        assert (
            db.execute("SELECT count(*) FROM wx_episodes_fts WHERE tokens MATCH '预算'").fetchone()[0] == 1
        )
    midnight = NOW + 4 * 3600
    store.upsert_messages(
        GROUP,
        [
            _message(6, midnight - 1, "前一天"),
            _message(7, midnight, "后一日"),
            _message(8, midnight + 1801, "长" * 2200),
        ],
    )
    store.upsert_messages(GROUP, [_message(i, midnight + 1801 + i, "讨论") for i in range(9, 40)])
    assert build_episodes_for_conversation(store, GROUP, now_ts=midnight + 1900) == 5
    with store._connect() as db:
        rows = db.execute("SELECT first_msg_id,closed FROM wx_episodes ORDER BY start_at").fetchall()
        assert [tuple(r) for r in rows] == [(_mid(i, GROUP), int(i != 39)) for i in (4, 6, 7, 8, 9, 39)]


@pytest.mark.parametrize("field", ["skip_episode_ids", "create_events", "update_events"])
def test_fabricated_episode_rejects_entire_batch(tmp_path, field):
    store = _memory(tmp_path)
    store.upsert_messages(GROUP, [_message(1, NOW, "独立资料")])
    build_episodes_for_conversation(store, GROUP)

    def invalid(eps, candidates):
        batch = _propose(eps, candidates).model_dump()
        forged = {"summary": "捏造", "episode_ids": ["wxep_fabricated"]}
        batch[field].append(
            {
                "skip_episode_ids": "wxep_fabricated",
                "create_events": {**forged, "title": "样本"},
                "update_events": {**forged, "event_id": "wxev_invalid"},
            }[field]
        )
        return batch

    with pytest.raises(ValueError, match="episode_id"):
        eventize_pending_episodes(store, propose_fn=invalid)
    with store._connect() as db:
        assert db.execute("SELECT eventized_rev FROM wx_episodes").fetchone()[0] == 0
        for table in ("wx_events", "wx_event_episodes", "wx_event_revisions", "wx_events_fts"):
            assert not db.execute(f"SELECT 1 FROM {table}").fetchone()
    eventize_pending_episodes(store, propose_fn=invalid, eventize_enabled=False)
    assert eventize_pending_episodes(store)["events_created"] == 0
    assert eventize_pending_episodes(store, propose_fn=_propose)["events_created"] == 1


def test_history_is_transient_until_backfill(tmp_path, source, configured):
    mind = _mind(tmp_path)
    before = _counts(mind.engine)
    service.sync(
        tmp_path,
        source,
        engine=mind.engine,
        asr_fn=lambda _: "语音",
        vision_fn=lambda *_: "图",
        propose_fn=_propose,
    )
    assert configured.history_start(GROUP)
    assert (tmp_path / "wechat-shadow/message/message_0.db").is_file()
    request = {"op": "search", "query": "远古", "config": source, "conv_id": GROUP}
    assert service.query(tmp_path, request) == {"hits": [], "history_scanned": False}
    for extra in ({"include_history": True}, {"start": OLD_DAY, "end": OLD_DAY}):
        result = service.query(tmp_path, {**request, **extra})
        _clean(result)
        assert result["history_scanned"] and [m["msg_id"] for m in result["hits"]] == [_mid(100, GROUP)]
    for extra in ({"start": OLD_DAY, "end": OLD_DAY}, {"around_msg_id": "100"}):
        thread = service.query(tmp_path, {"op": "thread", "conv_id": GROUP, **extra, "config": source})
        assert thread["history_scanned"] and thread["messages"][0]["msg_id"] == _mid(100, GROUP)
    assert not configured.search_messages("远古")
    cursor = configured.get_cursor(GROUP)

    def history(episodes, candidates):
        (ep,) = episodes
        assert "远古档案" in ep["text"]
        return {
            "create_events": [
                {
                    "episode_ids": [ep["episode_id"]],
                    "title": "历史事件",
                    "summary": "远古档案",
                    "status": "resolved",
                }
            ]
        }

    report = service.backfill(
        tmp_path,
        source,
        GROUP,
        OLD_DAY,
        OLD_DAY,
        engine=mind.engine,
        propose_fn=history,
        vision_fn=lambda *_: pytest.fail("daily quota exceeded"),
    )
    assert report["messages_added"] == report["events_created"] == 1
    assert configured.get_cursor(GROUP) == cursor
    assert service.query(tmp_path, request)["hits"][0]["msg_id"] == _mid(100, GROUP)
    events = service.query(tmp_path, {"op": "events", "start": OLD_DAY, "end": OLD_DAY})["events"]
    assert [e["title"] for e in events] == ["历史事件"]
    assert len(service.query(tmp_path, {**request, "include_history": True})["hits"]) == 1
    assert _counts(mind.engine) == before
    service.set_tier(tmp_path, GROUP, "off")
    assert not service.query(tmp_path, {**request, "include_history": True})["hits"]
    with pytest.raises(PermissionError):
        service.backfill(tmp_path, source, GROUP, OLD_DAY, OLD_DAY)


def test_purge_tombstones_observation_erasure_and_history(tmp_path, source, configured):
    mind = _mind(tmp_path)
    engine = mind.engine
    service.set_tier(tmp_path, PRIVATE, "off")
    report = service.sync(
        tmp_path, source, asr_fn=lambda _: "云端文本", vision_fn=lambda *_: "示例图", propose_fn=_propose
    )
    event_id = report["pulse"]["active_events"][0]["event_id"]
    episode_id = get_event_detail(configured, event_id)["episodes"][0]["episode_id"]

    def observe(key, locator, text, *, namespace="kin-wechat-observation", scope=mind.scope):
        return engine.receive(
            SourceInput(
                namespace=namespace,
                key=key,
                scope=scope,
                text=text,
                metadata={"locator": locator},
                extract=False,
                authority="document",
            )
        )["id"]

    by_event = observe("a", f"wechat://event/{event_id}", "相关资料")
    by_text = observe("b", "wechat://thread/other/22", f"文件来自 {GROUP}")
    by_locator = observe("c", f"wechat://file/{GROUP}/202", "文件资料")
    unrelated = observe("d", f"wechat://thread/{PRIVATE}/301", "其他资料")
    other_scope = observe("e", f"wechat://file/{GROUP}/202", "其他范围", scope=Scope(persona="other"))
    other_kind = observe("f", f"wechat://file/{GROUP}/202", "相同定位", namespace="synthetic")
    derived = engine.receive(
        SourceInput(
            namespace="synthetic", key="derived", scope=mind.scope, text="合成衍生摘要", extract=False
        ),
        derived_from=[by_text],
    )["id"]
    engine.delete = Mock(wraps=engine.delete)
    erased = service.purge(tmp_path, engine=engine, scope=mind.scope, event_id=event_id)
    assert erased["deleted_events"] == erased["deleted_observations"] == 1
    engine.delete.assert_called_once_with(by_event)
    assert configured.is_tombstoned("event", event_id)
    after = service.sync(
        tmp_path,
        source,
        asr_fn=lambda _: pytest.fail("cached voice"),
        vision_fn=lambda *_: pytest.fail("quota"),
        propose_fn=lambda *_: pytest.fail("resurrection"),
    )
    assert after["pulse"] is None and not search_events(configured)
    late = service.sync(
        tmp_path,
        {**source, "multimodal": {"image_daily_limit": 2}},
        vision_fn=lambda *_: "延迟识别",
        propose_fn=lambda *_: pytest.fail("resurrection"),
    )
    assert late["media_processed"]["vision"] == 1 and not search_events(configured)
    report = service.purge(tmp_path, engine=engine, scope=mind.scope, conv_id=GROUP)
    assert report["deleted_messages"] == 9 and report["deleted_episodes"] == 1
    assert report["deleted_observations"] == 2
    assert {c.args[0] for c in engine.delete.call_args_list} == {by_event, by_text, by_locator}
    with engine.db.connect() as db:
        left = {r[0] for r in db.execute("SELECT id FROM sources")}
        assert left.isdisjoint({derived, by_text, by_event, by_locator})
        assert {unrelated, other_kind, other_scope} <= left
    assert configured.is_tombstoned("episode", episode_id)
    assert configured.is_tombstoned("message", f"{GROUP}:204")
    with configured._connect() as db:
        for table in (
            "wx_messages",
            "wx_episodes",
            "wx_events",
            "wx_events_fts",
            "wx_messages_fts",
            "wx_episodes_fts",
            "wx_file_links",
            "wx_media_cache",
            "wx_event_revisions",
            "wx_event_episodes",
        ):
            assert not db.execute(f"SELECT 1 FROM {table}").fetchone()
        assert tuple(
            db.execute(
                "SELECT tier,cursor_json,history_indexed_from FROM wx_conversations WHERE internal_id=?",
                (GROUP,),
            ).fetchone()
        ) == ("off", "{}", None)
    assert not (tmp_path / "wechat-shadow").exists()
    service.set_tier(tmp_path, GROUP, "memory")
    assert service.sync(tmp_path, source, propose_fn=_propose)["messages_added"] == 0
    assert not service.query(
        tmp_path, {"op": "search", "query": "纸鸢号", "include_history": True, "config": source}
    )["hits"]
    service.set_tier(tmp_path, PRIVATE, "query")
    assert service.sync(tmp_path, source)["messages_added"] == 1
    wiped = service.purge(tmp_path, engine=engine, scope=mind.scope, all_data=True)
    assert wiped["deleted_observations"] == wiped["deleted_messages"] == 1
    assert not configured.list_conversations()
    assert len(configured.list_conversations(include_off=True)) == 2


def test_host_dispatch_all_actions_and_no_platform_identifiers(tmp_path, source):
    config = {"root": str(tmp_path / "db"), "scope": {"persona": "synthetic"}}
    options = {
        **source,
        "eventize_enabled": False,
        "multimodal": {"voice_asr": False, "image_vision": False},
    }

    def rpc(name, **kwargs):
        if name not in ("set-tier", "purge"):
            kwargs["config"] = options
        result = host._dispatch(config, "wechat-archive-" + name, kwargs)
        _clean(result)
        return result

    initial = rpc("status")
    assert initial["ready"] and initial["key_configured"] and initial["stats"]["messages_indexed"] == 0
    assert len(rpc("discover")["conversations"]) == 2
    assert rpc("set-tier", conv_id=GROUP, tier="memory", linked_person_id=PEER)["ok"]
    assert rpc("sync")["messages_added"] == 9
    assert (tmp_path / "wechat-archive.sqlite3").is_file()
    assert not (tmp_path / "db/wechat-archive.sqlite3").exists()
    assert len(rpc("query", op="list", include_off=True)["conversations"]) == 2
    assert rpc("query", op="search", query="远古", include_history=True)["history_scanned"]
    assert len(rpc("query", op="thread", conv_id=GROUP)["messages"]) == 9
    assert rpc("query", op="file_context", file_name="orbit.md")["matches"]
    assert rpc("query", op="events")["events"] == []
    assert rpc("query", op="event_detail", event_id="wxev_synthetic")["event"] is None
    assert rpc("query", op="pulse")["pulse"] is None
    assert rpc("backfill", conv_id=GROUP, start=OLD_DAY, end=OLD_DAY)["messages_added"] == 1
    assert rpc("status")["stats"]["messages_indexed"] == 10
    assert rpc("purge", all=True)["deleted_messages"] == 10
    assert not rpc("query", op="list")["conversations"]

    import io

    frames = "\n".join(
        json.dumps({"id": i, "action": "wechat-archive-" + name, "args": args})
        for i, (name, args) in enumerate(
            [
                ("status", {"config": options}),
                ("discover", {"config": options}),
                ("set-tier", {"conv_id": GROUP, "tier": "query"}),
                ("query", {"op": "list", "config": options}),
            ],
            1,
        )
    ) + "\n"
    out = io.StringIO()
    host.serve(config, stdin=io.StringIO(frames), stdout=out)
    replies = [json.loads(line) for line in out.getvalue().splitlines() if line.strip()]
    assert [r["ok"] for r in replies] == [True, True, True, True]
    assert replies[3]["result"]["conversations"][0]["conv_id"] == GROUP
    _clean(replies)


def test_file_resolution_magic_and_office(tmp_path):
    root = tmp_path / "allowed"
    first, second = root / "msg/file/2000-02", root / "msg/video/2000-03"
    for path, stamp in ((first, NOW - 4000), (second, NOW + 1)):
        path.mkdir(parents=True)
        (path / "draft.txt").write_text("文档" * 2000)
        os.utime(path / "draft.txt", (stamp, stamp))
    assert resolve_local_file("draft.txt", NOW, [root]) == second / "draft.txt"
    assert len(extract_file_excerpt(second / "draft.txt")) == 1200
    outside = tmp_path / "private.txt"
    outside.write_text("资料")
    (root / "escape.txt").symlink_to(outside)
    (root / "jump").symlink_to(tmp_path, target_is_directory=True)
    for name in (".env", "a.key", "b.db", "c.sqlite3", "wechat-archive.json", "kin-bridge.env"):
        (root / name).write_text("受限")
        assert resolve_local_file(name, NOW, [root]) is None
    for name in ("escape.txt", "private.txt", "../private.txt", "*.txt"):
        assert resolve_local_file(name, NOW, [root]) is None
    for ext, filename in (
        ("docx", "word/document.xml"),
        ("pptx", "ppt/slides/slide1.xml"),
        ("xlsx", "xl/sharedStrings.xml"),
    ):
        path = root / ("simulated." + ext)
        with zipfile.ZipFile(path, "w") as stream:
            stream.writestr(filename, '<root xmlns:t="urn:test"><t:t>示例文字</t:t></root>')
        before = path.read_bytes()
        assert extract_file_excerpt(path) == "示例文字"
        assert path.read_bytes() == before
    for data in (SILK, SILK[1:], b"OggS", b"RIFF1234WAVE"):
        assert is_supported_audio(data)
    assert not is_supported_audio(b"RIFF1234WEBP")
    for data, mime in (
        (PNG, "png"),
        (b"RIFF1234WEBP", "webp"),
        (b"GIF89a", "gif"),
        (b"\xff\xd8\xff", "jpeg"),
    ):
        assert is_plain_image(data) == (True, "image/" + mime)
    for data in (ENCRYPTED, bytes.fromhex("070856310807"), b"other"):
        assert is_plain_image(data) == (False, None)


def test_caps_cache_and_deferred_media(tmp_path):
    store = _memory(tmp_path)
    folder = tmp_path / "files"
    folder.mkdir()
    (folder / "valid.png").write_bytes(PNG)
    (folder / "tiny.png").write_bytes(PNG[:24999])
    messages = [_message(i, NOW + i, "[语音]", kind="voice", duration_sec=3) for i in range(9)]
    messages += [_message(i, NOW + i, "[图片]", kind="image", file_name="valid.png") for i in range(10, 17)]
    messages += [
        _message(17, NOW + 17, "[语音]", kind="voice", duration_sec=121),
        _message(18, NOW + 18, "[图片]", kind="image", file_name="tiny.png"),
        _message(19, NOW + 19, "[动画表情]", kind="sticker", file_name="valid.png"),
    ]
    adapter = Mock()
    adapter.extract_voice_blob.return_value = SILK
    hear, see = Mock(return_value="转写"), Mock(return_value="插图")
    options = {"tier": "memory", "config": {"media_dir": str(folder)}, "temp_dir": tmp_path / "tmp"}
    first = MultimodalEnricher(asr_fn=hear, vision_fn=see)
    _, counts = first.enrich_messages(store, adapter, GROUP, messages, **options)
    assert counts == {"asr": 8, "vision": 6, "files": 0}
    assert hear.call_count == 8 and see.call_count == 6
    build_episodes_for_conversation(store, GROUP)
    second = MultimodalEnricher(asr_fn=hear, vision_fn=see)
    enriched, counts = second.enrich_messages(store, adapter, GROUP, messages, **options)
    assert counts == {"asr": 1, "vision": 1, "files": 0}
    assert hear.call_count == 9 and see.call_count == 7
    assert enriched[0].media_summary == "转写" and enriched[9].media_summary == "插图"
    build_episodes_for_conversation(store, GROUP, refresh_message_ids=["8", "16"])
    with store._connect() as db:
        (ep,) = db.execute("SELECT * FROM wx_episodes")
        assert ep["revision"] == 2 and ep["text"].count("转写") == 9 and ep["text"].count("插图") == 7


def test_default_bridge_and_structured_provider(tmp_path, source, configured, monkeypatch):
    mind = _mind(tmp_path)
    baseline = _counts(mind.engine)
    relay = "http://127.0.0.1:18765/v1"
    credentials = tmp_path / "state/credentials"
    credentials.mkdir(parents=True)
    (credentials / "kin-bridge.env").write_text("RESPONSES_RELAY_API_KEY=synthetic-only\n")
    mind.engine.model_config_file = credentials.parent / "model-config.json"
    mind.engine.model_config_file.write_text(
        json.dumps(
            {
                "version": 1,
                "providers": {
                    "kin": {
                        "id": "kin",
                        "baseUrl": relay,
                        "protocol": "anthropic-messages",
                        "credentialFile": "kin-bridge.env",
                        "models": ["task"],
                    }
                },
                "roleProfiles": {
                    role: {"providerId": "kin", "model": "task"}
                    for role in ("memoryRecall", "memoryVision", "memorySummary")
                },
            }
        )
    )
    calls = []
    consolidations = []

    def send(client, request, **kwargs):
        payload = json.loads(request.content)
        assert request.headers["x-api-key"] == "synthetic-only"
        if str(request.url) == relay + "/kin/asr":
            calls.append("voice")
            assert Path(payload["path"]).read_bytes() == SILK
            return httpx.Response(200, json={"text": "桥接语音"}, request=request)
        assert str(request.url) == relay + "/messages" and payload["model"] == "task"
        blocks = payload["messages"][0]["content"]
        if "tools" in payload and payload["tools"][0]["name"] == "submit_wechat_consolidation":
            assert len(json.loads(blocks)["events"]) == 1
            consolidations.append(json.loads(blocks)["events"][0]["event_id"])
            reply = {"type": "tool_use", "name": "submit_wechat_consolidation", "input": {}}
        elif "tools" in payload:
            calls.append("event")
            assert payload["tools"][0]["name"] == "submit_wechat_events"
            assert payload["tools"][0]["input_schema"]["additionalProperties"] is False
            context = json.loads(blocks)
            (ep,) = context["episodes"]
            assert "桥接语音" in ep["text"] and "桥接图片" in ep["text"]
            proposal = _propose(context["episodes"], context["candidate_events"])
            reply = {"type": "tool_use", "name": "submit_wechat_events", "input": proposal.model_dump()}
        else:
            calls.append("image")
            (image,) = [b["source"] for b in blocks if b["type"] == "image"]
            assert image["media_type"] == "image/png" and base64.b64decode(image["data"]) == PNG
            reply = {"type": "text", "text": "桥接图片"}
        return httpx.Response(
            200,
            json={
                "id": "synthetic",
                "model": "task",
                "content": [reply],
                "stop_reason": "end_turn",
                "usage": {"input_tokens": 8, "output_tokens": 8},
            },
            request=request,
        )

    monkeypatch.setattr(httpx.Client, "send", send)
    result = service.sync(tmp_path, {**source, "asr_endpoint": relay + "/kin/asr"}, engine=mind.engine)
    assert sorted(calls) == ["event", "image", "voice"]
    assert consolidations == [result["pulse"]["active_events"][0]["event_id"]]
    assert result["events_created"] == 1 and result["warnings"] == []
    assert _counts(mind.engine) == baseline
    with pytest.raises(ValueError, match="bridge"):
        MultimodalEnricher(mind.engine)._transcribe(
            tmp_path / "wechat-tmp/simulated.silk", {"asr_endpoint": "http://127.0.0.1:9/v1/kin/asr"}
        )
    assert len(calls) == 3
    monkeypatch.setattr(
        httpx.Client,
        "send",
        lambda client, request, **kwargs: httpx.Response(
            200, json={"text": "", "error": f"SILK 解码失败 {PEER}"}, request=request
        ),
    )
    enricher = MultimodalEnricher(mind.engine)
    store = _memory(tmp_path)
    adapter = Mock()
    adapter.extract_voice_blob.return_value = SILK
    enricher.enrich_messages(
        store,
        adapter,
        GROUP,
        [_message(99, NOW, "[语音]", kind="voice", duration_sec=3)],
        tier="memory",
        config={"asr_endpoint": relay + "/kin/asr"},
        temp_dir=tmp_path / "wechat-tmp",
    )
    assert enricher.warnings == ["voice 处理失败（SILK 解码失败 [已隐藏]）"]


def test_wechat_observation_excluded_from_passive_chat_recall(tmp_path):
    mind = _mind(tmp_path)
    unique_token = "星图校准密码甲乙丙"
    obs_id = mind.engine.receive(
        SourceInput(
            namespace="kin-wechat-observation",
            key="obs-wechat-1",
            scope=mind.scope,
            authority="document",
            kind="observation",
            text=f"微信核对摘录：{unique_token}",
            extract=False,
            metadata={"locator": f"wechat://thread/{GROUP}/999"},
        )
    )["id"]
    normal_id = mind.engine.receive(
        SourceInput(
            namespace="synthetic",
            key="chat-turn-1",
            scope=mind.scope,
            authority="explicit",
            text=f"平常聊天提到：{unique_token}",
            extract=False,
            metadata={"role": "user", "host_event": "message"},
        )
    )["id"]
    contexts = Contexts(mind)
    # Fit both records even when offline token counting falls back to UTF-8 bytes.
    # This ensures the observation cannot disappear simply through truncation.
    for purpose in ("chat", "startup", "proactive"):
        built = contexts.build(query=unique_token, purpose=purpose, record=False, budget=8192)
        dumped = json.dumps(built, ensure_ascii=False)
        assert obs_id not in dumped
        assert "微信核对摘录" not in dumped
        assert normal_id in dumped or "平常聊天提到" in dumped
    for purpose in ("read", "work"):
        built = contexts.build(query=unique_token, purpose=purpose, record=False, budget=8192)
        dumped = json.dumps(built, ensure_ascii=False)
        assert "微信核对摘录" in dumped


def test_independent_lancedb_hybrid_search_and_delete(tmp_path, monkeypatch):
    lancedb = pytest.importorskip("lancedb")
    from eventmem.core.local_embedding import MODEL

    engine = Engine(tmp_path / "db")
    engine.settings(
        "models",
        {
            "embedding": {
                "endpoint": "http://127.0.0.1:18888/v1",
                "model": MODEL,
                "local_embedding": True,
                "dimensions": 32,
            }
        },
    )
    store = _memory(tmp_path)
    store.upsert_messages(GROUP, [_message(1, NOW, "纸鸢号初稿")])
    build_episodes_for_conversation(store, GROUP)
    kinds = []

    def embed(client, request, **kwargs):
        assert request.headers["authorization"].startswith("Bearer ")
        assert str(request.url) == "http://127.0.0.1:18888/v1/embeddings"
        json_ = json.loads(request.content)
        assert json_["model"] == MODEL
        kinds.append(json_["input_type"])
        data = [{"index": i, "embedding": [1.0] + [0.0] * 31} for i, _ in enumerate(json_["input"])]
        return httpx.Response(200, json={"data": data}, request=request)

    monkeypatch.setattr(httpx.Client, "send", embed)
    vectors = WeChatVectorIndex(tmp_path, engine)
    eventize_pending_episodes(store, engine=engine, propose_fn=_propose, vector_index=vectors)
    assert not search_events(store, query="unrelated")
    (hit,) = search_events(store, query="unrelated", vector_index=vectors)
    assert hit["title"] == "纸鸢号" and kinds == ["document", "query"]
    assert not (engine.db.root / "vectors").exists()
    with engine.db.connect() as db:
        assert db.execute("SELECT count(*) FROM vector_indexes").fetchone()[0] == 0
    table = lancedb.connect(str(tmp_path / "wechat-vectors")).open_table("events")
    assert table.count_rows() == 1
    # A second, lexical-only result must survive alongside the semantic-only match.
    _seed_events(store, 0, private=1)
    [by_title] = search_events(store, query="议题100")
    lexical = by_title["event_id"]
    assert by_title["title"] == "议题100" and lexical != hit["event_id"]
    hybrid = search_events(store, query="议题100", vector_index=vectors)
    assert {e["event_id"] for e in hybrid} == {lexical, hit["event_id"]}
    service.purge(tmp_path, event_id=hit["event_id"])
    assert lancedb.connect(str(tmp_path / "wechat-vectors")).open_table("events").count_rows() == 0
    service.purge(tmp_path, all_data=True)
    assert not (tmp_path / "wechat-vectors").exists()


def test_incremental_pages_keep_history_boundary_and_query_only_tier(tmp_path):
    path = tmp_path / "export.db"
    with closing(sqlite3.connect(path)) as db, db:
        db.execute(
            "CREATE TABLE messages(chat_id TEXT,local_id INTEGER,create_time INTEGER,content TEXT,kind TEXT)"
        )
        db.executemany(
            "INSERT INTO messages VALUES(?,?,?,?,?)",
            [
                (PEER, i, OLD if i == 501 else NOW, f"样本 {i}", "voice" if i == 1 else "text")
                for i in range(1, 503)
            ],
        )
    config = {"adapter": "wxr_sqlite", "db_path": str(path)}
    service.discover(tmp_path, config)
    service.set_tier(tmp_path, PRIVATE, "query")
    report = service.sync(
        tmp_path,
        config,
        asr_fn=lambda _: pytest.fail("query-only media"),
        propose_fn=lambda *_: pytest.fail("query-only events"),
    )
    assert report["messages_added"] == 501 and report["episodes_updated"] == 0
    assert service.sync(tmp_path, config)["messages_added"] == 0
    store = WeChatArchiveStore(tmp_path)
    assert not store.search_messages("501")
    assert store.search_messages("502")[0].local_id == 502
    assert not store.cached_media(PRIVATE, f"0:1:{NOW}", "voice")


def _stamp(ts):
    return datetime.fromtimestamp(ts, timezone.utc).isoformat()


def _export(tmp_path, times):
    path = tmp_path / "synthetic.db"
    with closing(sqlite3.connect(path)) as db, db:
        db.execute(
            "CREATE TABLE IF NOT EXISTS messages(chat_id TEXT,local_id INTEGER,create_time INTEGER,content TEXT)"
        )
        db.executemany(
            "INSERT INTO messages VALUES(?,?,?,?)",
            [(ROOM, ts, ts, f"合成讨论 {ts}") for ts in times],
        )
    return {"adapter": "wxr_sqlite", "db_path": str(path)}


def _separate(episodes, candidates):
    _clean([episodes, candidates])
    return {
        "create_events": [
            {
                "title": "议题" + label,
                "summary": ep["summary"],
                "episode_ids": [ep["episode_id"]],
                "key_decisions": ["决定" + label],
                "open_items": ["待办" + label],
            }
            for ep in episodes
            for label in [ep["files"][0][4:-3] if ep["files"] else ep["first_msg_id"]]
        ]
    }


def _seed_events(store, count, *, private=0):
    for cid, size in [(GROUP, count), (PRIVATE, private)]:
        if not size:
            continue
        if cid == PRIVATE:
            store.register_conversations([{"platform_key": PEER, "display_name": "联络点", "kind": "p2p"}])
            store.set_tier(cid, "memory")
        rows = []
        for i in range(size):
            number = i + (100 if cid == PRIVATE else 1)
            msg = _message(number, NOW - (size - i) * 3600, f"资料 {number}", file_name=f"file{number}.md", conv_id=cid)
            msg.sender_name = f"成员{number}"
            rows.append(msg)
        store.upsert_messages(cid, rows)
        build_episodes_for_conversation(store, cid, now_ts=NOW)
        result = eventize_pending_episodes(store, propose_fn=_separate, conv_id=cid, limit_episodes=size)
        assert result["events_created"] == size
    return {e["title"]: e["event_id"] for e in search_events(store, limit=count + private)}


def test_unarchived_pages_filter_before_offset(tmp_path):
    store = _memory(tmp_path)
    ids = _seed_events(store, 5)
    with store._connect() as db:
        db.execute("UPDATE wx_events SET status='archived' WHERE id=?", (ids["议题4"],))
    pages = [search_events(store, status="unarchived", limit=2, offset=i) for i in (0, 2)]
    assert [row["title"] for page in pages for row in page] == ["议题5", "议题3", "议题2", "议题1"]
    assert search_events(store, status="archived")[0]["event_id"] == ids["议题4"]


def test_v2_upgrade_backfills_revision_timeline_once_and_indexes_notes(tmp_path):
    store = _memory(tmp_path)
    key = _seed_events(store, 1)["议题1"]
    first, later = _stamp(NOW - 3600), _stamp(NOW)
    with store._connect() as db:
        db.execute("ALTER TABLE wx_events DROP COLUMN timeline_json")
        db.execute("UPDATE wx_meta SET value='2' WHERE key='schema_version'")
        db.execute("UPDATE wx_events SET revision=4")
        db.execute("DELETE FROM wx_event_revisions")
        db.executemany(
            """INSERT INTO wx_event_revisions(event_id,revision,occurred_at,change_note,snapshot_json)
               VALUES(?,?,?,?,?)""",
            [
                (key, 1, later, "legacycheck " + PEER, json.dumps({"conv_names": ["讨论组"]})),
                (key, 2, "", "", json.dumps({"summary": "甲" * 140})),
                (key, 3, later, "legacycheck " + PEER, "{}"),
                (key, 4, later, "", "{}"),
            ],
        )
    store.ensure_event_schema()
    assert store.meta("schema_version") == "3"
    event = get_event_detail(store, key)
    assert event["timeline"] == [
        {"at": first, "note": "甲" * 120, "source": "auto", "conv_name": None, "episode_ids": []},
        {
            "at": later,
            "note": "legacycheck [已隐藏]",
            "source": "auto",
            "conv_name": "讨论组",
            "episode_ids": [],
        },
    ]
    _clean(event)
    assert search_events(store, query="legacycheck")[0]["event_id"] == key
    store.set_meta(schema_version="2")
    store.ensure_event_schema()
    assert get_event_detail(store, key) == event


def test_eventize_cadence_and_settled_episode_gate(tmp_path):
    config = {**_export(tmp_path, [NOW]), "eventize_minutes": 30}
    assert WeChatSourceConfig().eventize_minutes == 30
    assert WeChatSourceConfig().consolidate_minutes == 240
    service.discover(tmp_path, config)
    service.set_tier(tmp_path, GROUP, "memory")
    propose = Mock(side_effect=_separate)

    def sync_at(minutes, **kwargs):
        report = service.sync(tmp_path, config, now_ts=NOW + minutes * 60, propose_fn=propose, **kwargs)
        _clean(report)
        return report

    assert sync_at(0)["events_created"] == 0
    assert service.status(tmp_path, config)["stats"]["pending_episodes"] == 1
    _export(tmp_path, [NOW + 300])
    early = sync_at(5)
    assert early["messages_added"] == 1 and early["eventize_skipped"] is True
    assert service.status(tmp_path, config)["last_eventize_at"] == _stamp(NOW)
    assert not sync_at(30)["eventize_skipped"]
    assert sync_at(35)["eventize_skipped"]
    propose.assert_not_called()
    assert sync_at(60)["events_created"] == 1
    assert propose.call_args.args[0][0]["closed"] == 1
    status = service.status(tmp_path, config)
    assert status["last_eventize_at"] == _stamp(NOW + 3600)
    assert status["stats"]["pending_episodes"] == 0
    _export(tmp_path, [NOW + 3660])
    assert sync_at(61, force_eventize=True)["events_created"] == 1
    assert propose.call_args.args[0][0]["closed"] == 0
    assert propose.call_count == 2
    config["eventize_enabled"] = False
    assert sync_at(62, force_eventize=True)["eventize_skipped"]
    config.update(eventize_enabled=True, eventize_minutes=0)
    _export(tmp_path, [NOW + 3780])
    assert sync_at(63)["events_created"] == 1
    assert propose.call_count == 3


def test_quiet_open_episode_pending_count_and_erasure_boundaries(tmp_path):
    store = _memory(tmp_path)
    store.upsert_messages(GROUP, [_message(1, NOW, "等待补充")])
    build_episodes_for_conversation(store, GROUP, now_ts=NOW)
    kwargs = {"propose_fn": _separate, "only_settled": True, "settle_grace_minutes": 10}
    assert eventize_pending_episodes(store, now_ts=NOW + 599, **kwargs)["events_created"] == 0
    assert store.pending_episode_count() == 1
    assert eventize_pending_episodes(store, now_ts=NOW + 600, **kwargs)["events_created"] == 1
    store.upsert_messages(GROUP, [_message(2, NOW + 800, "补充两点")])
    build_episodes_for_conversation(store, GROUP, now_ts=NOW + 800)
    assert store.pending_episode_count() == 1
    store.set_tier(GROUP, "query")
    assert store.pending_episode_count() == 0
    store.set_tier(GROUP, "memory")
    with store._connect() as db:
        db.execute("INSERT INTO wx_tombstones(kind,key) SELECT 'event_source',id FROM wx_episodes")
    assert store.pending_episode_count() == 0
    assert eventize_pending_episodes(store, propose_fn=_separate)["events_created"] == 0
    store.set_meta(
        last_eventize_at=_stamp(NOW), last_consolidate_at=_stamp(NOW), events_since_consolidate="3"
    )
    service.purge(tmp_path, all_data=True)
    for key in ("last_eventize_at", "last_consolidate_at", "events_since_consolidate"):
        assert store.meta(key) is None


def test_single_conversation_batches_recall_older_progress_across_three_tiers(tmp_path):
    store = _memory(tmp_path)
    ids = _seed_events(store, 21, private=7)
    target = ids["议题2"]
    for number in (1, 18, 19, 20, 21):
        service.update_event(tmp_path, ids[f"议题{number}"], {"status": "resolved"})
    service.update_event(tmp_path, ids["议题1"], {"summary": "旧会展", "timeline": [], "related_files": []})
    with store._connect() as db:
        db.execute("UPDATE wx_events SET last_at=? WHERE id=?", (_stamp(NOW - 16 * 86400), ids["议题1"]))
    service.update_event(
        tmp_path, target, {"add_progress": {"at": _stamp(NOW - 19 * 3600), "note": "fjordanchor"}}
    )
    store.upsert_messages(
        GROUP,
        [
            _message(30, NOW + 60, "fjordanchor"),
            *[
                _message(31 + i, NOW + 3700 + i, "复核资料", file_name=f"file{100 + i}.md")
                for i in range(7)
            ],
        ],
    )
    private = _message(120, NOW + 120, "单独讨论", conv_id=PRIVATE)
    store.upsert_messages(PRIVATE, [private])
    for cid in (GROUP, PRIVATE):
        build_episodes_for_conversation(store, cid, now_ts=NOW + 7200)
    calls = []

    def follow(episodes, candidates):
        _clean([episodes, candidates])
        assert len({e["conv_id"] for e in episodes}) == 1
        calls.append(episodes[0]["conv_id"])
        if calls[-1] == PRIVATE:
            return {"skip_episode_ids": [episodes[0]["episode_id"]]}
        assert len(episodes) == 2
        assert len(candidates) == 24
        assert [e["event_id"] for e in candidates[:12]] == [ids[f"议题{i}"] for i in range(17, 5, -1)]
        assert [e["event_id"] for e in candidates[12:16]] == [ids[f"议题{i}"] for i in range(21, 17, -1)]
        assert {target, ids["议题100"]} <= {e["event_id"] for e in candidates[16:]}
        assert ids["议题1"] not in {e["event_id"] for e in candidates}
        match = next(e for e in candidates if e["event_id"] == target)
        assert set(match) == {
            "event_id",
            "title",
            "status",
            "first_at",
            "last_at",
            "conv_names",
            "summary",
            "key_decisions",
            "open_items",
            "related_files",
            "timeline",
        }
        assert set(match["timeline"][-1]) == {"note", "at", "conv_name"}
        first, second = [ep["episode_id"] for ep in episodes]
        return {
            "update_events": [
                {
                    "event_id": target,
                    "summary": "已接受",
                    "episode_ids": [first, second],
                    "progress_entries": [
                        {"episode_id": second, "note": "通过复核"},
                        {"episode_id": first, "note": "收到反馈"},
                    ],
                }
            ]
        }

    result = eventize_pending_episodes(store, propose_fn=follow, now_ts=NOW + 7200, max_batches=2)
    assert result == {"events_created": 0, "events_updated": 1, "events_merged": 0, "warnings": []}
    assert calls == [GROUP, PRIVATE] and store.pending_episode_count() == 0
    event = get_event_detail(store, target)
    assert [e["note"] for e in event["timeline"][-2:]] == ["收到反馈", "通过复核"]
    for entry, ep in zip(event["timeline"][-2:], event["episodes"][-2:], strict=True):
        assert entry["at"] == ep["end_at"] and entry["episode_ids"] == [ep["episode_id"]]
        assert entry["conv_name"] == "样本" and entry["source"] == "auto"
    assert search_events(store, query="fjordanchor")[0]["event_id"] == target
    assert (
        build_pulse(store)["active_events"][0]["latest_progress"] == _stamp(NOW + 3706)[:16] + " 通过复核"
    )


def test_proposed_merge_manual_changes_and_consolidation_preserve_evidence(tmp_path):
    store = _memory(tmp_path)
    ids = _seed_events(store, 4, private=1)
    target, fragment, more, finished, peer = [ids[f"议题{i}"] for i in (1, 2, 3, 4, 100)]
    store.upsert_messages(GROUP, [_message(9, NOW, "收到签字", file_name="proof.md")])
    build_episodes_for_conversation(store, GROUP, now_ts=NOW)
    markers = f"{PEER} {ROOM} 123%40chatroom platform_key media_key key_hex"

    def merge(episodes, candidates):
        _clean([episodes, candidates])
        (ep,) = episodes
        assert {target, fragment} <= {e["event_id"] for e in candidates}
        return {
            "merge_events": [
                {
                    "target_event_id": target,
                    "source_event_ids": [fragment],
                    "episode_ids": [ep["episode_id"]],
                    "progress_note": "signedproof " + markers,
                    "summary": "已签字 " + PEER,
                }
            ]
        }

    result = service.eventize(tmp_path, {}, propose_fn=merge)
    assert result["events_merged"] == 1 and store.pending_episode_count() == 0
    initial = get_event_detail(store, target)
    assert initial["revision"] == 2 and len(initial["episodes"]) == 3
    assert [ep["relation"] for ep in initial["episodes"]] == ["origin", "origin", "continues"]
    assert initial["timeline"][-1]["episode_ids"] == [initial["episodes"][-1]["episode_id"]]
    assert initial["timeline"][-1]["source"] == "merge"
    assert initial["timeline"][0]["note"] == initial["episodes"][0]["summary"][:120]
    assert initial["related_files"] == ["file1.md", "file2.md", "proof.md"]
    assert initial["key_decisions"] == ["决定1", "决定2"]
    assert initial["open_items"] == ["待办1", "待办2"]
    assert get_event_detail(store, fragment) is None
    assert search_events(store, query="signedproof")[0]["event_id"] == target
    _clean([initial, result, build_pulse(store)])
    old, new = _stamp(NOW - 10 * 86400), _stamp(NOW + 60)
    edit = service.update_event(
        tmp_path,
        target,
        {
            "title": "签审 " + PEER,
            "status": "pending",
            "summary": "等待回传 " + ROOM,
            "related_files": [*initial["related_files"], "稿件 " + PEER],
            "key_decisions": ["重签 " + ROOM],
            "open_items": ["存档"],
            "timeline": [
                *reversed(initial["timeline"]),
                {"at": old, "note": "premiere", "source": "manual"},
                initial["timeline"][0],
            ],
            "add_progress": {"at": new, "note": "manualproof " + markers, "conv_name": PEER},
            "change_note": "补录 " + markers,
        },
    )
    _clean(edit)
    edited = edit["event"]
    assert edited["revision"] == 3 and edited["status"] == "pending"
    assert edited["first_at"] == old and edited["last_at"] == new
    assert len(edited["timeline"]) == 5 and edited["timeline"][0]["note"] == "premiere"
    assert edited["timeline"][-1]["source"] == "manual"
    assert edited["revisions"][-1]["change_note"].startswith("补录")
    assert edited["revisions"][-1]["snapshot"]["timeline"] == edited["timeline"]
    assert search_events(store, query="manualproof")[0]["event_id"] == target
    merged = service.merge_events(
        tmp_path,
        target,
        [peer],
        patch={
            "title": "签字流程",
            "summary": "汇总反馈",
            "key_decisions": ["签字确认"],
            "open_items": [],
            "related_files": ["extra.md"],
            "progress_note": "已汇总 " + markers,
        },
    )
    _clean(merged)
    joint = merged["event"]
    assert joint["revision"] == 4 and len(joint["episodes"]) == 4
    assert joint["conv_ids"] == [GROUP, PRIVATE] and joint["conv_names"] == ["样本", "联络点"]
    assert {"成员1", "成员2", "成员100"} <= set(joint["participants"])
    assert set(initial["related_files"] + ["file100.md", "extra.md"]) <= set(joint["related_files"])
    assert joint["key_decisions"] == ["签字确认"] and joint["open_items"] == []
    assert joint["timeline"][-1]["source"] == "merge"
    assert joint["first_at"] == old and joint["last_at"] == new

    def consolidate(events):
        _clean(events)
        assert [e["event_id"] for e in events] == [target, finished, more]
        assert len(events[0]["timeline"]) == 5 and "key_decisions" not in events[0]
        return WeChatConsolidateBatch.model_validate(
            {
                "merge_events": [{"target_event_id": target, "source_event_ids": [more]}],
                "close_events": [
                    {"event_id": finished, "status": "resolved", "progress_note": "资料已归档"}
                ],
            }
        )

    result = consolidate_events(store, propose_fn=consolidate)
    assert result == {"events_merged": 1, "events_closed": 1, "warnings": []}
    final = get_event_detail(store, target)
    assert len(final["episodes"]) == 5 and len(final["revisions"]) == final["revision"] == 5
    assert "file3.md" in final["related_files"]
    assert len(final["timeline"]) == len(joint["timeline"]) + 1
    closed = get_event_detail(store, finished)
    assert closed["status"] == "resolved" and closed["timeline"][-1]["source"] == "auto"
    assert len(build_pulse(store)["active_events"]) == 1
    _clean([final, closed])
    for key in (fragment, more, peer):
        assert not get_event_detail(store, key) and not store.is_tombstoned("event", key)
    assert all(not store.is_tombstoned("event_source", ep["episode_id"]) for ep in final["episodes"])
    with store._connect() as db:
        assert db.execute("SELECT count(*) FROM wx_events_fts").fetchone()[0] == 2
        assert not db.execute("PRAGMA foreign_key_check").fetchall()
    store.set_tier(PRIVATE, "off")
    assert get_event_detail(store, target) is None
    with pytest.raises(ValueError):
        service.update_event(tmp_path, target, {"status": "pending"})


def test_direct_merge_links_extra_episode_and_preserves_prior_relations(tmp_path):
    store = _memory(tmp_path)
    ids = _seed_events(store, 3, private=1)
    target = ids["议题3"]
    peer_episode = get_event_detail(store, ids["议题100"])["episodes"][0]
    detail = merge_events_records(
        store,
        target,
        [ids["议题1"], ids["议题2"]],
        linked_episodes=[peer_episode],
        progress_note="补入交接资料",
        source="manual",
    )
    assert detail["first_at"] == _stamp(NOW - 3 * 3600) and detail["last_at"] == _stamp(NOW - 3600)
    assert detail["conv_ids"] == [GROUP, PRIVATE] and "file100.md" in detail["related_files"]
    assert len(detail["episodes"]) == 4
    relations = {ep["first_msg_id"]: ep["relation"] for ep in detail["episodes"]}
    assert relations == {_mid(1, GROUP): "origin", _mid(2, GROUP): "origin", _mid(3, GROUP): "origin", _mid(100, PRIVATE): "continues"}
    assert detail["timeline"][-1]["episode_ids"] == [peer_episode["episode_id"]]
    assert detail["timeline"][-1]["source"] == "manual"


def test_validation_and_atomicity_for_edited_and_proposed_events(tmp_path):
    store = _memory(tmp_path)
    ids = _seed_events(store, 3, private=1)
    a, b, c, peer = [ids[f"议题{i}"] for i in (1, 2, 3, 100)]
    store.set_tier(PRIVATE, "query")
    for target, sources in [(a, [a]), (a, [b, b]), (a, []), (a, [b, "unknown"]), (peer, [a]), (a, [peer])]:
        with pytest.raises(ValueError):
            merge_events_records(store, target, sources)
    for patch in [
        {"status": "hidden"},
        {"timeline": [{"at": _stamp(NOW), "note": "   "}]},
        {"timeline": [{"at": _stamp(NOW), "note": "注", "source": "other"}]},
        {"timeline": [{"at": _stamp(NOW), "note": "注", "extra": True}]},
        {"add_progress": {"note": "伪造", "episode_ids": ["fake"]}},
        {"conv_ids": [PRIVATE]},
    ]:
        with pytest.raises(ValueError):
            service.update_event(tmp_path, a, patch)
    merge = {"target_event_id": a, "source_event_ids": [b]}
    for invalid in [
        {"merge_events": [merge, {"target_event_id": b, "source_event_ids": [a]}]},
        {"merge_events": [merge, {"target_event_id": c, "source_event_ids": [b]}]},
        {"merge_events": [merge], "close_events": [{"event_id": a, "status": "resolved"}]},
        {"merge_events": [{**merge, "episode_ids": ["fake"]}]},
        {"merge_events": [merge], "close_events": [{"event_id": peer, "status": "archived"}]},
    ]:
        with pytest.raises(ValueError):
            consolidate_events(store, propose_fn=Mock(return_value=invalid))

    store.upsert_messages(GROUP, [_message(20, NOW, "补充"), _message(21, NOW + 3600, "第二次补充")])
    build_episodes_for_conversation(store, GROUP)
    with store._connect() as db:
        first, second = [r[0] for r in db.execute("SELECT id FROM wx_episodes WHERE eventized_rev=0")]
    update = {"event_id": b, "episode_ids": [first], "summary": "合成"}
    for invalid in [
        {"merge_events": [merge], "update_events": [update]},
        {"merge_events": [{**merge, "episode_ids": ["fake"]}]},
        {"merge_events": [{**merge, "target_event_id": "fake"}]},
        {"merge_events": [{**merge, "source_event_ids": [peer]}]},
        {"merge_events": [{**merge, "episode_ids": [first]}], "skip_episode_ids": [first]},
        {
            "create_events": [{"title": "新记录", "summary": "测试", "episode_ids": [second]}],
            "update_events": [{**update, "progress_entries": [{"episode_id": second, "note": "错引"}]}],
        },
    ]:
        with pytest.raises(ValueError):
            eventize_pending_episodes(store, propose_fn=Mock(return_value=invalid))
        assert store.pending_episode_count() == 2
        assert {e["event_id"]: e["revision"] for e in search_events(store)} == {a: 1, b: 1, c: 1}


def test_timeline_replacement_normalizes_dates_and_keeps_latest_fifty(tmp_path):
    store = _memory(tmp_path)
    key = _seed_events(store, 1)["议题1"]
    entries = [{"at": _stamp(NOW + i), "note": f"进展 {i}"} for i in range(51)]
    entries.append({"at": "2020-01-02T00:00:00+08:00", "note": "过往"})
    patch = {"timeline": [entries[10], *reversed(entries)]}
    changed = service.update_event(tmp_path, key, patch)["event"]
    assert [item["note"] for item in changed["timeline"]] == [f"进展 {i}" for i in range(1, 51)]
    replacement = service.update_event(
        tmp_path,
        key,
        {
            "timeline": [
                {"at": "2024-04-01T00:00:00Z", "note": "  midnight  "},
                {"at": "2024-04-01T03:00:00+08:00", "note": "earlier"},
            ]
        },
    )["event"]
    assert [e["note"] for e in replacement["timeline"]] == ["earlier", "midnight"]
    assert not search_events(store, query="进展")
    assert search_events(store, query="midnight")[0]["event_id"] == key
    assert service.update_event(tmp_path, key, {"timeline": []})["event"]["timeline"] == []
    assert "latest_progress" not in build_pulse(store)["active_events"][0]


def test_automatic_consolidation_first_pass_interval_burst_and_manual_trigger(tmp_path):
    config = _export(tmp_path, [NOW - i * 3600 for i in range(4, 0, -1)])
    service.discover(tmp_path, config)
    service.set_tier(tmp_path, GROUP, "memory")
    store = WeChatArchiveStore(tmp_path)
    calls = []

    def consolidate(events):
        _clean(events)
        calls.append([e["event_id"] for e in events])
        if len(calls) == 1:
            a, b, c, _ = calls[0]
            return {
                "merge_events": [{"target_event_id": a, "source_event_ids": [b]}],
                "close_events": [{"event_id": c, "status": "archived"}],
            }
        return {}

    def sync_at(minutes):
        report = service.sync(
            tmp_path,
            config,
            now_ts=NOW + minutes * 60,
            propose_fn=_separate,
            consolidate_fn=consolidate,
        )
        assert not report["warnings"]
        _clean(report)
        return report

    first = sync_at(0)
    assert first["events_created"] == 4 and first["events_merged"] == first["events_closed"] == 1
    assert len(calls) == 1 and store.meta("events_since_consolidate") == "0"
    assert service.status(tmp_path, config)["last_consolidate_at"] == _stamp(NOW)
    assert sync_at(5)["eventize_skipped"]
    assert sync_at(210)["events_merged"] == 0 and len(calls) == 1
    assert sync_at(240)["events_created"] == 0 and len(calls) == 2
    assert store.meta("last_consolidate_at") == _stamp(NOW + 240 * 60)
    _export(tmp_path, [NOW + (240 + i * 35) * 60 for i in range(5)])
    assert sync_at(420)["events_created"] == 5 and len(calls) == 2
    assert store.meta("events_since_consolidate") == "5"
    _export(tmp_path, [NOW + 415 * 60])
    assert sync_at(450)["events_created"] == 1 and len(calls) == 3
    assert store.meta("last_consolidate_at") == _stamp(NOW + 450 * 60)
    assert store.meta("events_since_consolidate") == "0"
    config["auto_consolidate"] = False
    assert sync_at(720)["events_closed"] == 0 and len(calls) == 3
    service.eventize(tmp_path, config, consolidate=True, propose_fn=_separate, consolidate_fn=consolidate)
    assert len(calls) == 4


def test_consolidation_upgrade_provider_warning_and_retry(tmp_path, monkeypatch):
    from kin_mind.appraisal import DeepSeek

    store = _memory(tmp_path)
    config = _export(tmp_path, [])
    _seed_events(store, 2)
    engine = Engine(tmp_path / "db")
    provider = Mock()
    factory = Mock(return_value=provider)
    monkeypatch.setattr(DeepSeek, "from_engine", factory)
    service.sync(tmp_path, config, engine=engine, now_ts=NOW, propose_fn=_separate)
    factory.assert_not_called()
    assert store.meta("last_consolidate_at") is None
    provider.structured.side_effect = [RuntimeError("synthetic " + PEER), (WeChatConsolidateBatch(), {})]
    report = service.sync(tmp_path, config, engine=engine, now_ts=NOW + 1800)
    assert report["warnings"] and store.meta("last_consolidate_at") is None
    _clean(report)
    result = service.sync(tmp_path, config, engine=engine, now_ts=NOW + 3600)
    assert not result["warnings"] and store.meta("last_consolidate_at") == _stamp(NOW + 3600)
    factory.assert_called_with(engine, role="memorySummary")
    name, schema, _, context = provider.structured.call_args.args
    assert name == "submit_wechat_consolidation" and schema is WeChatConsolidateBatch
    assert len(context["events"]) == 2
    _clean(context)


def test_lancedb_indices_follow_manual_and_proposed_merges(tmp_path, monkeypatch):
    from eventmem.core.local_embedding import MODEL

    lancedb = pytest.importorskip("lancedb")
    store = _memory(tmp_path)
    ids = _seed_events(store, 5)
    a, b, c, d, e = [ids[f"议题{i}"] for i in range(1, 6)]
    engine = Engine(tmp_path / "db")
    engine.settings("models", {"embedding": {"endpoint": "http://127.0.0.1:8321/v1", "model": MODEL,
                                             "local_embedding": True, "dimensions": 2}})
    vectors = WeChatVectorIndex(tmp_path, engine)
    documents = []

    def embed(self, texts, kind):
        _clean(texts)
        if kind == "document":
            documents.extend(texts)
        return [[1.0, 0.0] for _ in texts]

    monkeypatch.setattr(WeChatVectorIndex, "_embed", embed)

    def indexed():
        table = lancedb.connect(str(vectors.path)).open_table("events")
        return {row["id"]: row["revision"] for row in table.to_arrow().to_pylist()}

    vectors.upsert(search_events(store))
    assert indexed() == dict.fromkeys(ids.values(), 1)
    service.update_event(tmp_path, b, {"title": "fragmentonly", "add_progress": {"note": "priorstep"}}, engine=engine)
    assert indexed()[b] == 2 and "priorstep" in documents[-1]
    assert search_events(store, query="fragmentonly")[0]["event_id"] == b
    service.merge_events(tmp_path, a, [b], patch={"progress_note": "accepted"}, engine=engine)
    assert indexed() == {a: 2, c: 1, d: 1, e: 1}
    assert "priorstep" in documents[-1] and "accepted" in documents[-1]
    assert not search_events(store, query="fragmentonly")
    assert search_events(store, query="priorstep")[0]["event_id"] == a
    store.upsert_messages(GROUP, [_message(9, NOW, "关联资料")])
    build_episodes_for_conversation(store, GROUP)

    def propose(episodes, candidates):
        return {
            "merge_events": [
                {
                    "target_event_id": a,
                    "source_event_ids": [c],
                    "episode_ids": [episodes[0]["episode_id"]],
                }
            ]
        }

    eventize_pending_episodes(store, propose_fn=propose, vector_index=vectors)
    assert indexed() == {a: 3, d: 1, e: 1}
    consolidate_events(
        store,
        propose_fn=Mock(
            return_value={
                "merge_events": [{"target_event_id": a, "source_event_ids": [d]}],
                "close_events": [{"event_id": e, "status": "archived"}],
            }
        ),
        vector_index=vectors,
    )
    assert indexed() == {a: 4, e: 2}
    assert {event["event_id"] for event in search_events(store, query="unused", vector_index=vectors)} == {
        a,
        e,
    }
