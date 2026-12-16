"""Synthetic archive-to-host exercises. No real account, bridge, or model is used."""

import base64
import json
import os
import re
import sqlite3
import time
import zipfile
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import Mock
from zoneinfo import ZoneInfo

import httpx
import pytest
from test_wechat_archive import _database, _table

from eventmem.core import Engine
from eventmem.core.models import Scope, SourceInput
from kin_mind import host, person_impressions
from kin_mind.appraisal import Appraisals
from kin_mind.context import Contexts
from kin_mind.state import Mind
from kin_mind.wechat_archive import (
    MultimodalEnricher,
    WeChatArchiveStore,
    WeChatEventBatch,
    WeChatMessage,
    WeChatVectorIndex,
    build_episodes_for_conversation,
    conversation_id,
    encrypt_db_file,
    eventize_pending_episodes,
    extract_file_excerpt,
    get_event_detail,
    is_plain_image,
    is_supported_audio,
    resolve_local_file,
    search_events,
    service,
)

ROOM = "10101@chatroom"
PEER = "wxid_synthetic_peer"
GROUP = conversation_id(ROOM)
PRIVATE = conversation_id(PEER)
SILK = b"\x02#!SILK_V3\x01\x02"
PNG = b"\x89PNG\r\n\x1a\n" + bytes(25000)
ENCRYPTED = bytes.fromhex("070856320807") + bytes(25000)
NOW = int(time.time()) // 86400 * 86400 - 43200
OLD = NOW - 183 * 86400
ZONE = ZoneInfo("Asia/Shanghai")
OLD_DAY = datetime.fromtimestamp(OLD, ZONE).date().isoformat()
KEY = bytes(range(32))


def _clean(value):
    text = json.dumps(value, ensure_ascii=False).lower()
    for marker in ("wxid_", "@chatroom", "%40chatroom", "platform_key", "media_key", KEY.hex()):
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
    assert texts["205"] == "[语音（时长 8s，加密暂未解码）]"
    assert texts["207"] == "[图片（未解密）]"
    assert service.query(tmp_path, {"op": "search", "query": "蓝图"})["hits"][0]["msg_id"] == "204"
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
        tmp_path, source, engine=mind.engine, asr_fn=hear, vision_fn=vision, propose_fn=update
    )
    assert third["events_created"] == 0 and third["events_updated"] == 1 and third["pulse"] is None
    final = service.query(tmp_path, {"op": "event_detail", "event_id": event_id})["event"]
    _clean(final)
    assert final["revision"] == 2 and final["status"] == "resolved" and not final["open_items"]
    assert final["conv_ids"] == [GROUP, PRIVATE] and len(final["conv_names"]) == 2
    assert {"设计组", "复核组"} <= set(final["participants"])
    assert {"orbit.md", "final.md"} <= set(final["related_files"])
    assert [r["snapshot"]["status"] for r in final["revisions"]] == ["ongoing", "resolved"]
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
        conv_id=GROUP,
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
        assert not ep["closed"] and ep["revision"] == 1 and ep["first_msg_id"] == "4"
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
        assert [tuple(r) for r in rows] == [("4", 1), ("6", 1), ("7", 1), ("8", 1), ("9", 1), ("39", 0)]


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
        assert result["history_scanned"] and [m["msg_id"] for m in result["hits"]] == ["100"]
    for extra in ({"start": OLD_DAY, "end": OLD_DAY}, {"around_msg_id": "100"}):
        thread = service.query(tmp_path, {"op": "thread", "conv_id": GROUP, **extra, "config": source})
        assert thread["history_scanned"] and thread["messages"][0]["msg_id"] == "100"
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
    assert service.query(tmp_path, request)["hits"][0]["msg_id"] == "100"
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

    def send(client, request, **kwargs):
        payload = json.loads(request.content)
        assert request.headers["x-api-key"] == "synthetic-only"
        if str(request.url) == relay + "/kin/asr":
            calls.append("voice")
            assert Path(payload["path"]).read_bytes() == SILK
            return httpx.Response(200, json={"text": "桥接语音"}, request=request)
        assert str(request.url) == relay + "/messages" and payload["model"] == "task"
        blocks = payload["messages"][0]["content"]
        if "tools" in payload:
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
    for purpose in ("chat", "startup", "proactive"):
        built = contexts.build(query=unique_token, purpose=purpose, record=False)
        dumped = json.dumps(built, ensure_ascii=False)
        assert obs_id not in dumped
        assert "微信核对摘录" not in dumped
        assert normal_id in dumped or "平常聊天提到" in dumped
    for purpose in ("read", "work"):
        built = contexts.build(query=unique_token, purpose=purpose, record=False)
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
