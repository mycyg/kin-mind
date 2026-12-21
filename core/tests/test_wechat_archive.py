"""Synthetic SQLite sources, all exercised through the public archive API."""

import hashlib
import json
import re
import shutil
import sqlite3
import struct
from contextlib import closing, contextmanager

import pytest
import zstandard
from kin_mind.wechat_archive import (
    MoectSqliteAdapter,
    SQLCipherAuthError,
    WeChatArchiveStore,
    WeChatConversation,
    WeChatFileLink,
    WeChatForwardItem,
    WeChatMessage,
    WeChatSourceConfig,
    Wx4DirAdapter,
    Wx4SqlCipherAdapter,
    WxrSqliteAdapter,
    build_encrypted_wal,
    conversation_id,
    create_adapter,
    derive_keys,
    encrypt_db_file,
    sanitize_platform_ids,
)
from pydantic import ValidationError

KEY = bytes.fromhex("11" * 32)
PEER = "wxid_synth_alice"
MEMBER = "wxid_synth_member"
ROOM = "100001@chatroom"
NOW = 1_800_000_000
OLD = NOW - 183 * 86400
CUTOFF = NOW - 30 * 86400
VOICE = b"\x02#!SILK_V3\x01\x00\x42"
DIGEST = "ab" * 16


def _mid(raw, cid=None):
    cid = cid or conversation_id(PEER)
    return "wxmsg_" + hashlib.sha256(f"{cid}:{raw}".encode()).hexdigest()[:12]


def _clean(value):
    text = json.dumps(value, default=lambda m: m.model_dump(), ensure_ascii=False).lower()
    for marker in ("wxid_", "@chatroom", "secret123", KEY.hex()):
        assert marker not in text


def _table(key):
    return "mSG_" + hashlib.md5(key.encode(), usedforsecurity=False).hexdigest().upper()


@contextmanager
def _database(path):
    path.parent.mkdir(parents=True, exist_ok=True)
    with closing(sqlite3.connect(path)) as db:
        db.executescript("PRAGMA page_size=4096; VACUUM;")
    header = bytearray(path.read_bytes())
    header[20] = 80
    struct.pack_into(">H", header, 105, 4016)
    path.write_bytes(header)
    with closing(sqlite3.connect(path)) as db, db:
        yield db
        assert db.execute("PRAGMA integrity_check").fetchall() == [("ok",)]


def _app(subtype, payload):
    return f"<msg><appmsg><type>{subtype}</type>{payload}</appmsg></msg>"


def _forward(level=1, depth=3):
    nested = ""
    if level < depth:
        nested = f'<dataitem datatype="17"><datatitle>分支</datatitle><recordxml>{_forward(level + 1, depth)}</recordxml></dataitem>'
    return (
        f'<recordinfo><datalist><dataitem datatype="1"><sourcename>{MEMBER}</sourcename>'
        f"<sourcetime>{NOW}</sourcetime><datadesc>第{level}层 星云计划 {ROOM}</datadesc>"
        f"</dataitem>{nested}</datalist></recordinfo>"
    )


def _shard(db):
    db.execute("CREATE TABLE Name2Id(user_name TEXT)")
    db.executemany("INSERT INTO Name2Id VALUES(?)", [(PEER,), (MEMBER,)])
    for key in (PEER, ROOM):
        db.execute(f"""CREATE TABLE {_table(key)}(local_id INTEGER PRIMARY KEY,server_id INTEGER,
                   create_time INTEGER,real_sender_id INTEGER,local_type INTEGER,message_content BLOB,
                   WCDB_CT_message_content INTEGER DEFAULT 0, is_send INTEGER DEFAULT 0)""")


@pytest.fixture(scope="module")
def sources(tmp_path_factory):
    root = tmp_path_factory.mktemp("synthetic")
    plain, cipher = root / "plain", root / "db_storage"
    with _database(plain / "session/session.db") as db:
        db.execute("CREATE TABLE SessionTable(user_name TEXT,summary TEXT,sort_timestamp INTEGER)")
        db.executemany("INSERT INTO SessionTable VALUES(?,?,?)", [(PEER, MEMBER, NOW), (ROOM, ROOM, NOW + 1)])
    with _database(plain / "contact/contact.db") as db:
        db.executescript("""
            CREATE TABLE contact(username TEXT,remark TEXT,nick_name TEXT,alias TEXT);
            CREATE TABLE stranger(username TEXT,nick_name TEXT);
            CREATE TABLE chat_room(chatroom_name TEXT, display_name TEXT);
            CREATE TABLE chatroom_member(room_username TEXT,member_username TEXT,display_name TEXT);
        """)
        db.execute("INSERT INTO contact VALUES(?,?,?,?)", (PEER, "合成甲", "昵称甲", "别名甲"))
        db.execute("INSERT INTO stranger VALUES(?,?)", (MEMBER, "合成乙"))
        db.execute("INSERT INTO chat_room VALUES(?,?)", (ROOM, f"模拟星云组 {ROOM}"))
        db.execute("INSERT INTO chatroom_member VALUES(?,?,?)", (ROOM, MEMBER, "组员乙"))
    with _database(plain / "message/media_0.db") as db:
        db.execute("CREATE TABLE VoiceInfo(local_id INTEGER,svr_id INTEGER,voice_data BLOB)")
        db.execute("INSERT INTO VoiceInfo VALUES(?,?,?)", (2, 102, VOICE))
    with _database(plain / "message/message_resource.db") as db:
        db.execute(
            "CREATE TABLE MessageResource(msg_svr_id INTEGER,file_name TEXT,local_path TEXT,size_bytes INTEGER)"
        )
        db.execute(
            "INSERT INTO MessageResource VALUES(?,?,?,?)",
            (204, "星云清单.pdf", f"附件/{PEER}/星云清单.pdf", 8192),
        )
    with _database(plain / "message/message_0.db") as db:
        _shard(db)
        db.executemany(
            f"INSERT INTO {_table(PEER)} VALUES(?,?,?,?,?,?,?,?)",
            [
                (1, 101, OLD, 1, 1, "半年前的远古星图", 0, 0),
                (2, 102, NOW - 100, 1, 34, '<msg><voicemsg voicelength="3200"/></msg>', 0, 0),
            ],
        )
        db.execute(
            f"INSERT INTO {_table(ROOM)} VALUES(?,?,?,?,?,?,?,?)", (1, 301, OLD, 2, 1, "早期记录", 0, 0)
        )
    recent = plain / "message/message_1.db"
    zstd = zstandard.ZstdCompressor()
    rows = [
        (1, f"星云计划 {PEER}", 0),
        (1, zstd.compress(f"压缩文本 {ROOM}".encode()), 4),
        (
            (57 << 32) | 49,
            _app(
                57,
                f"<title>确认收到</title><refermsg><displayname>{PEER}</displayname>"
                f"<content>合成引用片段 {ROOM}</content></refermsg>",
            ),
            0,
        ),
        (
            49,
            _app(
                6,
                "<title>星云清单</title><appattach><totallen>8192</totallen><fileext>pdf</fileext></appattach>",
            ),
            0,
        ),
        (
            49,
            _app(
                5,
                "<title>观测 & 记录</title><des>资料</des><url>https://example.invalid/card?token=secret123&n=2</url>",
            ),
            0,
        ),
        (3, f'<msg><img md5="{DIGEST}" aeskey="synthetic"/></msg>', 0),
        (47, "<msg><emoji/></msg>", 0),
        (49, _app(19, f"<title>合并记录</title><recorditem><![CDATA[{_forward()}]]></recorditem>"), 0),
        (43, f'<msg><videomsg md5="{DIGEST}"/></msg>', 0),
        (48, '<msg><location poiname="合成站" label="模拟路"/></msg>', 0),
        (49, _app(33, "<title>星图</title><sourcedisplayname>合成工具</sourcedisplayname>"), 0),
        (10002, "<sysmsg><replacemsg>合成系统通知</replacemsg></sysmsg>", 0),
        (
            11002,
            (
                "<msg><appmsg><title>额外清单</title><appattach><totallen>42</totallen>"
                "<fileext>csv</fileext></appattach></appmsg></msg>"
            ),
            0,
        ),
        (
            11001,
            (
                "<msg><appmsg><title>补充回复</title><refermsg><displayname>合成甲</displayname>"
                "<content>补充引用</content></refermsg></appmsg></msg>"
            ),
            0,
        ),
        (49, _app(36, "<title>星云图册</title><appname>图册应用</appname>"), 0),
        (10000, "合成公告", 0),
    ]
    with _database(recent) as db:
        _shard(db)
        db.executemany(
            f"INSERT INTO {_table(PEER)} VALUES(?,?,?,?,?,?,?,?)",
            [
                (i, 200 + i, NOW - 50 + i // 2, 1, typ, value, flag, int(i == 3))
                for i, (typ, value, flag) in enumerate(rows, 1)
            ],
        )
        db.executemany(
            f"INSERT INTO {_table(ROOM)} VALUES(?,?,?,?,?,?,?,?)",
            [
                (1, 302, NOW - 15, 2, 1, "星云计划群消息", 0, 0),
                (2, 303, NOW - 14, 0, 1, zstd.compress(f"{MEMBER}:\n群内前缀".encode()), 0, 0),
                (3, 304, NOW - 13, 0, 1, f"wxid_synth_unknown:\n未命名组员 {ROOM}", 0, 0),
            ],
        )
    salts = {}
    for db_path in plain.rglob("*.db"):
        salts[db_path] = encrypt_db_file(db_path, cipher / db_path.relative_to(plain), KEY)
    for directory in (plain, cipher):
        for skip in ("message_fts_0.db", "biz_message_2.db"):
            (directory / "message" / skip).write_bytes(b"excluded shard")
    before = recent.read_bytes()
    with closing(sqlite3.connect(recent)) as db, db:
        db.execute(
            f"INSERT INTO {_table(PEER)} VALUES(?,?,?,?,?,?,?,?)",
            (17, 217, NOW, 1, 1, "来自最新事务的合成消息", 0, 0),
        )
    after = recent.read_bytes()
    changed = {
        i // 4096 + 1: after[i : i + 4096]
        for i in range(0, len(after), 4096)
        if before[i : i + 4096] != after[i : i + 4096]
    }
    salt = salts[recent]
    wal = build_encrypted_wal([(changed, len(after) // 4096)], *derive_keys(KEY, salt), salt=salt)
    (cipher / "message/message_1.db-wal").write_bytes(wal)
    return plain, cipher


def _reader(sources, tmp_path, encrypted=True):
    config = WeChatSourceConfig(
        adapter="wx4_sqlcipher" if encrypted else "wx4_dir",
        db_dir=str(sources[int(encrypted)]),
        media_dir=str(tmp_path / "media"),
        key_hex=KEY.hex() if encrypted else None,
    )
    reader = create_adapter(config, tmp_path / "wechat-shadow")
    assert isinstance(reader, Wx4SqlCipherAdapter if encrypted else Wx4DirAdapter)
    return reader


def test_models_and_nested_redaction():
    cfg = WeChatSourceConfig(key_hex=KEY.hex())
    assert "key_hex" not in cfg.model_dump() and KEY.hex() not in repr(cfg) + cfg.model_dump_json()
    assert cfg.backfill_days == 30 and cfg.poll_minutes == 5
    with pytest.raises(ValidationError):
        WeChatSourceConfig(unknown=True)
    assert sanitize_platform_ids(f"{PEER} 跟 {ROOM}") == "[已隐藏] 跟 [已隐藏]"
    long_id = "a" * 131072
    assert sanitize_platform_ids(long_id + " 100001%40chatroom") == long_id + " [已隐藏]"
    conv = WeChatConversation(internal_id=conversation_id(PEER), display_name=PEER, kind="p2p")
    item = WeChatForwardItem(sender_name=PEER, occurred_at=None, kind="file", text=ROOM, file_name=PEER)
    msg = WeChatMessage(
        conv_id=conv.internal_id,
        msg_id="1",
        create_time=NOW,
        occurred_at="x",
        sender_name=PEER,
        text=ROOM,
        kind="forward",
        forward_items=[item],
        quote={PEER: [{"nested": ROOM}]},
        media_key=PEER,
    )
    msg.file_path = f"files/{ROOM}/sample"
    link = WeChatFileLink(
        id="1",
        conv_id=conv.internal_id,
        conv_name=ROOM,
        msg_id="1",
        file_name=PEER,
        local_path=ROOM,
        size_bytes=None,
        excerpt=PEER,
        occurred_at="x",
        sender_name=PEER,
    )
    _clean([conv, item, msg, link, cfg])


@pytest.mark.parametrize("encrypted", [True, False])
def test_wx4_message_types_and_shards(sources, tmp_path, encrypted):
    reader = _reader(sources, tmp_path, encrypted)
    discovery = reader.discover_conversations()
    assert [item["platform_key"] for item in discovery] == [ROOM, PEER]
    _clean([{k: v for k, v in d.items() if k != "platform_key"} for d in discovery])
    assert discovery[0]["display_name"].startswith("模拟星云组") and discovery[0]["kind"] == "group"
    assert discovery[1]["display_name"] == "合成甲" and discovery[1]["kind"] == "p2p"
    messages, cursor = reader.fetch_incremental(PEER, {}, since_ts=CUTOFF)
    _clean([messages, cursor])
    assert len(messages) == 18
    assert cursor == {
        "0": {"local_id": 2, "server_id": "102", "create_time": NOW - 100},
        "1": {"local_id": 17, "server_id": "217", "create_time": NOW},
    }
    assert reader.fetch_incremental(PEER, cursor) == ([], cursor)
    expected = {_mid(i): i for i in [102, *range(201, 218)]}
    assert {m.msg_id for m in messages} == expected.keys()
    by_id = {expected[m.msg_id]: m for m in messages}
    assert by_id[217].text == "来自最新事务的合成消息"
    assert by_id[201].sender_name == "合成甲" and by_id[201].text.startswith("星云计划")
    assert by_id[202].text.startswith("压缩文本")
    assert by_id[203].is_owner and by_id[203].kind == "quote" and by_id[203].text == "确认收到"
    assert by_id[203].quote == {"sender_name": "对方", "text": "合成引用片段 [已隐藏]"}
    assert by_id[204].file_name == "星云清单.pdf" and by_id[204].file_size == 8192
    assert by_id[204].file_path.endswith("附件/[已隐藏]/星云清单.pdf")
    assert "观测 & 记录" in by_id[205].text and "token=%5Bredacted%5D&n=2" in by_id[205].text
    assert by_id[206].media_key == DIGEST and by_id[206].text == "[图片]"
    assert by_id[207].kind == "sticker" and by_id[207].text == "[动画表情]"
    assert len(by_id[208].forward_items) == 5 and "第3层" in by_id[208].text
    assert by_id[208].forward_items[-1].text.startswith("第3层")
    assert by_id[209].file_path.endswith(DIGEST + ".mp4") and by_id[209].text == "[视频]"
    assert by_id[210].text == "[位置] 合成站 模拟路"
    assert by_id[211].text == "[小程序] 星图 合成工具"
    assert by_id[212].kind == "system" and by_id[212].text == "合成系统通知"
    assert by_id[213].file_name == "额外清单.csv" and by_id[213].file_size == 42
    assert by_id[214].text == "补充回复" and by_id[214].quote["text"] == "补充引用"
    assert by_id[215].text == "[小程序] 星云图册 图册应用"
    assert by_id[216].kind == "system" and by_id[216].text == "合成公告"
    voice = by_id[102]
    assert voice.kind == "voice" and voice.duration_sec == 4 and voice.media_key == "102"
    assert reader.extract_voice_blob(voice.shard, voice.local_id, voice.media_key) == VOICE
    assert reader.extract_voice_blob("0", 2, "999") is None
    assert reader.extract_voice_blob("1", 2) is None
    group, pos = reader.fetch_incremental(ROOM, {}, since_ts=CUTOFF)
    assert [m.sender_name for m in group] == ["组员乙", "组员乙", "群成员"]
    assert group[1].text == "群内前缀"
    _clean([group, pos])
    history = reader.search_history(PEER, conversation_id(PEER), query="远古星图", sender="合成甲")
    assert [(m.shard, m.create_time, m.msg_id) for m in history] == [("0", OLD, _mid(101))]
    assert reader.search_history(PEER, conversation_id(PEER), query="远古星图", start_ts=CUTOFF) == []
    window = reader.read_history_window(PEER, conversation_id(PEER), around_ts=NOW - 100, limit=3)
    assert [m.msg_id for m in window] == [_mid(i) for i in (101, 102, 201)]
    _clean([history, window])


@pytest.mark.parametrize("adapter", ["wxr_sqlite", "moect_sqlite"])
def test_read_only_exports(tmp_path, adapter):
    path = tmp_path / "export" / "wechat.db"
    path.parent.mkdir()
    with closing(sqlite3.connect(path)) as db, db:
        if adapter == "wxr_sqlite":
            db.executescript("""
                CREATE TABLE chats(id INTEGER PRIMARY KEY,username TEXT,display_name TEXT,last_timestamp INTEGER);
                CREATE TABLE contacts(username TEXT,remark TEXT);
                CREATE TABLE messages(local_id INTEGER PRIMARY KEY,chat_id INTEGER,sender_username TEXT,
                                      server_id TEXT,create_time INTEGER,type INTEGER,content TEXT);
            """)
            db.execute("INSERT INTO contacts VALUES(?,?)", (PEER, "导出甲"))
            db.executemany(
                "INSERT INTO chats VALUES(?,?,?,?)", [(7, PEER, PEER, NOW), (9, ROOM, "导出组", NOW)]
            )
            db.executemany(
                "INSERT INTO messages VALUES(?,?,?,?,?,?,?)",
                [
                    (11, 7, PEER, "701", OLD, 1, "历史记录"),
                    (13, 7, PEER, "702", NOW, 1, f"导出测试 {ROOM}"),
                    (14, 9, MEMBER, "901", NOW, 1, "其他会话"),
                ],
            )
        else:
            db.executescript("""
                CREATE TABLE Sessions(sessionId TEXT PRIMARY KEY,talkerName TEXT,lastTime INTEGER);
                CREATE TABLE chat_messages(localId INTEGER,sessionId TEXT,senderName TEXT,
                                          msgSvrId TEXT,createTime INTEGER,msgType TEXT,body TEXT);
            """)
            db.executemany(
                "INSERT INTO Sessions VALUES(?,?,?)", [(PEER, "导出甲", NOW), (ROOM, "导出组", NOW)]
            )
            db.executemany(
                "INSERT INTO chat_messages VALUES(?,?,?,?,?,?,?)",
                [
                    (11, PEER, "导出甲", "701", OLD * 1000, "text", "历史记录"),
                    (13, PEER, "导出甲", "702", NOW * 1000, "text", f"导出测试 {PEER}"),
                    (14, ROOM, MEMBER, "901", NOW * 1000, "text", "其他会话"),
                ],
            )
    path.chmod(0o400)
    before = path.read_bytes(), path.stat().st_mtime_ns
    reader = create_adapter(
        WeChatSourceConfig(adapter=adapter, db_path=str(path)), tmp_path / "wechat-shadow"
    )
    assert isinstance(reader, WxrSqliteAdapter if adapter == "wxr_sqlite" else MoectSqliteAdapter)
    found = reader.discover_conversations()
    assert {c["platform_key"]: c["display_name"] for c in found} == {PEER: "导出甲", ROOM: "导出组"}
    recent, cursor = reader.fetch_incremental(PEER, {}, since_ts=CUTOFF)
    assert len(recent) == 1 and recent[0].text == "导出测试 [已隐藏]"
    assert recent[0].sender_name == "导出甲" and recent[0].local_id == 13
    assert reader.fetch_incremental(PEER, cursor) == ([], cursor)
    window = reader.read_history_window(PEER, conversation_id(PEER), end_ts=NOW)
    assert [m.msg_id for m in window] == [_mid(701), _mid(702)]
    old = reader.search_history(PEER, conversation_id(PEER), query="历史", end_ts=CUTOFF)
    assert len(old) == 1 and old[0].create_time == OLD
    _clean([recent, cursor, window, old])
    assert (path.read_bytes(), path.stat().st_mtime_ns) == before
    assert list(path.parent.iterdir()) == [path]


def test_wal_appears_after_backfill(sources, tmp_path):
    cipher = tmp_path / "storage"
    shutil.copytree(sources[1], cipher, ignore=shutil.ignore_patterns("*-wal"))
    reader = _reader((sources[0], cipher), tmp_path)
    initial, pos = reader.fetch_incremental(PEER, {}, since_ts=CUTOFF)
    assert len(initial) == 17 and pos["1"]["local_id"] == 16
    wal = "message/message_1.db-wal"
    shutil.copyfile(sources[1] / wal, cipher / wal)
    fresh, advanced = reader.fetch_incremental(PEER, pos)
    assert [m.msg_id for m in fresh] == [_mid(217)] and advanced["1"]["local_id"] == 17
    assert pos["1"]["local_id"] == 16 and advanced["0"] == pos["0"]
    assert reader.fetch_incremental(PEER, advanced) == ([], advanced)
    _clean([initial, fresh, advanced])
    (cipher / wal).unlink()
    assert reader.search_history(PEER, conversation_id(PEER), query="最新事务") == []
    source = cipher / "message/message_1.db"
    damaged = bytearray(source.read_bytes())
    damaged[512] ^= 1
    source.write_bytes(damaged)
    with pytest.raises(SQLCipherAuthError):
        reader.fetch_incremental(PEER, advanced)


def test_export_natural_key_without_rowid(tmp_path):
    path = tmp_path / "natural.db"
    with closing(sqlite3.connect(path)) as db, db:
        db.executescript("""
            CREATE TABLE chats(username TEXT PRIMARY KEY, name TEXT) WITHOUT ROWID;
            CREATE TABLE messages(chat_id TEXT, id INTEGER, created_at TEXT, content TEXT,
                                  PRIMARY KEY(chat_id,id)) WITHOUT ROWID;
        """)
        db.execute("INSERT INTO chats VALUES(?,?)", (PEER, "合成甲"))
        db.execute("INSERT INTO messages VALUES(?,51,'2026-01-01T00:00:00+00:00',?)", (PEER, "独立导出"))
    adapter = WxrSqliteAdapter(path)
    assert adapter.discover_conversations()[0]["display_name"] == "合成甲"
    rows, pos = adapter.fetch_incremental(PEER, {})
    assert len(rows) == 1 and rows[0].local_id == 51 and rows[0].text == "独立导出"
    assert rows[0].msg_id == _mid("0:51:1767225600") and pos["0"]["local_id"] == 51
    assert adapter.fetch_incremental(PEER, pos) == ([], pos)
    _clean([rows, pos])


def test_incremental_pagination_across_equal_times_and_shards(sources, tmp_path):
    reader = _reader(sources, tmp_path, False)
    cursor = {}
    seen = []
    for _ in range(12):
        batch, new = reader.fetch_incremental(PEER, cursor, limit=2)
        _clean([batch, new])
        if not batch:
            assert cursor == new
            break
        assert len(batch) <= 2 and new != cursor
        cursor = new
        seen.extend(m.msg_id for m in batch)
    assert seen == [_mid(i) for i in (101, 102, *range(201, 218))]
    assert [m.msg_id for m in reader.read_history_window(PEER, conversation_id(PEER), limit=2)] == [
        _mid(216),
        _mid(217),
    ]


def test_whitelist_fts_file_context_and_purge(sources, tmp_path):
    reader = _reader(sources, tmp_path)
    data = tmp_path / "archive"
    store = WeChatArchiveStore(data)
    assert store.path.name == "wechat-archive.sqlite3" and store.path.stat().st_mode & 0o777 == 0o600
    assert not (data / "memory.sqlite3").exists()
    with closing(sqlite3.connect(store.path)) as db:
        assert db.execute("PRAGMA journal_mode").fetchone() == ("wal",)
        schema = {r[0] for r in db.execute("SELECT name FROM sqlite_master")}
        assert {
            "wx_conversations",
            "wx_messages",
            "wx_messages_fts",
            "wx_file_links",
            "wx_media_cache",
            "wx_episodes",
            "wx_episodes_fts",
            "wx_events",
            "wx_event_episodes",
            "wx_event_revisions",
            "wx_events_fts",
            "wx_tombstones",
            "wx_meta",
        } <= schema
    discovery = reader.discover_conversations()
    registered = store.register_conversations(discovery)
    _clean(registered)
    assert store.list_conversations() == []
    assert store.list_conversations(include_off=True) == registered
    group, peer = [c.internal_id for c in registered]
    assert all(re.fullmatch("wxconv_[a-f0-9]{12}", c.internal_id) and c.tier == "off" for c in registered)
    assert peer == "wxconv_" + hashlib.sha256(PEER.encode()).hexdigest()[:12]
    for fn in (store.get_platform_key, store.read_thread, store.get_cursor):
        with pytest.raises(PermissionError):
            fn(peer)
    with pytest.raises(PermissionError):
        store.upsert_messages(peer, [])
    assert store.set_tier(peer, "query", "person:synthetic").linked_person_id == "person:synthetic"
    assert store.set_tier(group, "memory").tier == "memory"
    store.register_conversations(discovery)
    assert {c.tier for c in store.list_conversations()} == {"query", "memory"}
    for cid in (peer, group):
        key = store.get_platform_key(cid)
        rows, pos = reader.fetch_incremental(key, store.get_cursor(cid), since_ts=CUTOFF)
        assert store.upsert_messages(cid, rows) == len(rows)
        store.update_cursor(cid, pos, history_indexed_from=rows[0].occurred_at)
        assert WeChatArchiveStore(data).get_cursor(cid) == pos
        assert store.upsert_messages(cid, rows) == len(rows)
    listed = store.list_conversations()
    assert {c.internal_id: c.message_count for c in listed} == {peer: 18, group: 3}
    all_hits = store.search_messages("星云计划")
    assert {m.msg_id for m in all_hits} == {_mid(201), _mid(208), _mid(302, group)}
    assert store.search_messages("星云计划", conv_ids=[]) == []
    assert [m.msg_id for m in store.search_messages("星云计划", sender="组员乙")] == [_mid(302, group)]
    assert [m.msg_id for m in store.search_messages("引用片段")] == [_mid(203)]
    assert store.search_messages("远古星图") == []
    older = reader.search_history(store.get_platform_key(peer), peer, query="远古星图")
    assert len(older) == 1 and older[0].create_time == OLD
    thread = store.read_thread(peer, around_msg_id="204", limit=5)
    assert [m.msg_id for m in thread] == [_mid(i) for i in range(202, 207)]
    assert thread[1].quote["text"].startswith("合成引用片段")
    assert [
        m.msg_id
        for m in store.search_messages(
            "", conv_ids=[peer], start_at=thread[2].occurred_at, end_at=thread[2].occurred_at
        )
    ] == [_mid(205), _mid(204)]
    assert store.read_thread(group, around_msg_id="204") == []
    assert store.read_thread(peer, around_msg_id="208", limit=1)[0].forward_items[-1].text.startswith("第3层")
    context = store.find_file_context("星云清单.PDF", context_window=2)
    assert len(context) == 1 and context[0]["file"]["size_bytes"] == 8192
    assert context[0]["file"]["conv_name"] == "合成甲"
    assert context[0]["context"] == [m.model_dump() for m in thread]
    assert store.find_file_context("星云", conv_ids=[group]) == []
    _clean([listed, all_hits, older, thread, context, store.read_thread(group), store.search_messages("")])
    store.set_tier(peer, "off")
    assert store.find_file_context("清单") == []
    assert [m.msg_id for m in store.search_messages("星云计划")] == [_mid(302, group)]
    assert store.search_messages("", conv_ids=[peer]) == []
    with pytest.raises(PermissionError):
        store.read_thread(peer, around_msg_id="204")
    store.set_tier(peer, "query")
    with pytest.raises(ValueError):
        store.upsert_messages(group, [thread[0]])
    store.tombstone_key("message", f"{peer}:204")
    assert store.is_tombstoned("message", f"{peer}:204")
    assert store.upsert_messages(peer, [thread[2]]) == 0
    assert store.find_file_context("星云清单") == [] and store.search_messages("星云清单") == []
    assert store.read_thread(peer, around_msg_id="204") == []
    with closing(sqlite3.connect(store.path)) as db, db:
        db.execute("INSERT INTO wx_media_cache(conv_id,msg_id,media_kind) VALUES(?,?,'voice')", (peer, _mid(102)))
        ep = db.execute(
            """INSERT INTO wx_episodes(conv_id,start_at,end_at,summary)
                        VALUES(?,?,?,?) RETURNING rowid,id""",
            (peer, "a", "b", "合成片段"),
        ).fetchone()
        ev = db.execute(
            """INSERT INTO wx_events(conv_id,title,summary)
                        VALUES(?,?,?) RETURNING rowid,id""",
            (peer, "合成事件", "合成摘要"),
        ).fetchone()
        assert re.fullmatch("wxep_[0-9a-f]{16}", ep[1]) and re.fullmatch("wxev_[0-9a-f]{16}", ev[1])
        db.execute("INSERT INTO wx_event_episodes VALUES(?,?)", (ev[1], ep[1]))
        db.execute(
            "INSERT INTO wx_event_revisions(event_id,revision,snapshot_json) VALUES(?,1,'{}')", (ev[1],)
        )
        db.execute("INSERT INTO wx_episodes_fts(rowid,tokens) VALUES(?,'片段')", (ep[0],))
        db.execute("INSERT INTO wx_events_fts(rowid,tokens) VALUES(?,'事件')", (ev[0],))
        for table in ("wx_messages", "wx_messages_fts", "wx_file_links", "wx_conversations"):
            for row in db.execute(f"SELECT * FROM {table}"):
                _clean([v for v in row if table != "wx_conversations" or v not in (PEER, ROOM)])
    store.purge_conversation(peer)
    assert store.is_tombstoned("conversation", peer)
    assert store.upsert_messages(peer, thread) == 0
    assert [c.internal_id for c in store.register_conversations(discovery)] == [group]
    assert [m.msg_id for m in store.search_messages("星云计划")] == [_mid(302, group)]
    with closing(sqlite3.connect(store.path)) as db:
        assert db.execute("PRAGMA foreign_key_check").fetchall() == []
        assert db.execute("SELECT count(*) FROM wx_messages_fts").fetchone() == (3,)
        for table in (
            "wx_media_cache",
            "wx_file_links",
            "wx_episodes",
            "wx_episodes_fts",
            "wx_events",
            "wx_events_fts",
            "wx_event_episodes",
            "wx_event_revisions",
        ):
            assert db.execute(f"SELECT count(*) FROM {table}").fetchone() == (0,)
    assert not (data / "memory.sqlite3").exists()


def test_forward_and_decompression_limits(tmp_path):
    path = tmp_path / "limits.db"
    many = '<dataitem datatype="1"><datadesc>合成条目</datadesc></dataitem>' * 85
    with closing(sqlite3.connect(path)) as db, db:
        db.execute(
            "CREATE TABLE messages(chat_id TEXT, local_id INTEGER, type INTEGER, content BLOB, ts INTEGER)"
        )
        db.executemany(
            "INSERT INTO messages VALUES(?,?,?,?,?)",
            [
                (PEER, 1, 49, _app(19, "<recorditem>" + _forward(depth=6) + "</recorditem>"), NOW),
                (PEER, 2, 49, _app(19, f"<recorditem><datalist>{many}</datalist></recorditem>"), NOW),
                (PEER, 3, 1, zstandard.ZstdCompressor().compress(b"a" * (8 * 1024 * 1024 + 1)), NOW),
            ],
        )
    reader = MoectSqliteAdapter(path)
    assert reader.discover_conversations()[0]["platform_key"] == PEER
    rows, pos = reader.fetch_incremental(PEER, {})
    assert "第4层" in rows[0].text and "第5层" not in rows[0].text
    assert len(rows[1].forward_items) == 80
    assert rows[2].text == "[压缩消息过大]"
    _clean([rows, pos])


def test_removing_sources_erases_shared_event_and_its_revisions(tmp_path, sources):
    store = WeChatArchiveStore(tmp_path)
    reader = _reader(sources, tmp_path, False)
    group, peer = [c.internal_id for c in store.register_conversations(reader.discover_conversations())]
    store.set_tier(peer, "memory")
    store.set_tier(group, "memory")
    store.upsert_messages(peer, reader.fetch_incremental(PEER, {})[0])
    store.upsert_messages(group, reader.fetch_incremental(ROOM, {})[0])
    with closing(sqlite3.connect(store.path)) as db, db:
        episodes = []
        for cid, ids in ((peer, [_mid(201), _mid(202)]), (group, [_mid(302, group)])):
            row, eid = db.execute(
                """INSERT INTO wx_episodes(conv_id,start_at,end_at,message_ids_json,summary)
                                  VALUES(?,?,?,?,?) RETURNING rowid,id""",
                (cid, "a", "b", json.dumps(ids), "合成片段"),
            ).fetchone()
            episodes.append(eid)
            db.execute("INSERT INTO wx_episodes_fts(rowid,tokens) VALUES(?,'片段')", (row,))
        row, event = db.execute(
            """INSERT INTO wx_events(conv_id,title,summary,revision)
                               VALUES(?,?,?,2) RETURNING rowid,id""",
            (group, "联合记录", "跨会话摘要"),
        ).fetchone()
        db.execute("INSERT INTO wx_events_fts(rowid,tokens) VALUES(?,'摘要')", (row,))
        db.executemany("INSERT INTO wx_event_episodes VALUES(?,?)", [(event, eid) for eid in episodes])
        db.executemany(
            "INSERT INTO wx_event_revisions(event_id,revision,snapshot_json) VALUES(?,?,'{}')",
            [(event, 1), (event, 2)],
        )
    store.tombstone_key("message", f"{peer}:202")
    assert not store.search_messages("压缩文本")
    with closing(sqlite3.connect(store.path)) as db:
        assert db.execute("SELECT id FROM wx_episodes").fetchall() == [(episodes[1],)]
        assert db.execute("SELECT count(*) FROM wx_episodes_fts").fetchone() == (1,)
        for table in ("wx_events", "wx_events_fts", "wx_event_episodes", "wx_event_revisions"):
            assert db.execute(f"SELECT count(*) FROM {table}").fetchone() == (0,)
    assert len(store.read_thread(group)) == 4


@pytest.mark.parametrize("stop", ["archive", "observation", "ack"])
def test_purge_recovers_frozen_observations_until_ack(tmp_path, monkeypatch, stop):
    from eventmem.core import Engine
    from eventmem.core.models import Scope, SourceInput
    from kin_mind.host import dispatch
    from kin_mind.wechat_archive import service
    from kin_mind.wechat_archive.events import WeChatVectorIndex

    scope = Scope(persona="synthetic")
    engine = Engine(tmp_path / "db")
    config = {"root": str(engine.db.root), "scope": scope.model_dump()}
    store = WeChatArchiveStore(tmp_path)
    key = store.register_conversations([{"platform_key": "synthetic", "display_name": "fixture", "kind": "p2p"}])[0].internal_id
    store.set_tier(key, "query")
    sources = [service.observe(engine, scope, {"conv_id": key, "text": "sample"})["source_ids"][0]
               for _ in range(2)]
    derived = engine.receive(SourceInput(namespace="synthetic", key="summary", scope=scope, text="sample"),
                             derived_from=[sources[0]])["id"]
    records = {rid for sid in [*sources, derived] for rid in engine.source(sid)["record_ids"]}
    action = "wechat-archive-purge"

    def interrupted(*args, **kwargs):
        raise OSError("interrupted")

    def after_delete(self, sid):
        original(self, sid)
        interrupted()

    original = Engine.delete
    with monkeypatch.context() as patch:
        if stop == "archive":
            patch.setattr(WeChatVectorIndex, "purge", interrupted)
        if stop == "observation":
            patch.setattr(Engine, "delete", after_delete)
        if stop == "ack":
            assert dispatch(config, action, {"all": True})["purged"]
        else:
            with pytest.raises(OSError):
                dispatch(config, action, {"all": True})
    task, = WeChatArchiveStore(tmp_path).pending_purges()
    assert task["deleted_observations"] == 2
    # The original operation cannot expand to a new observation created after the interruption.
    extra = engine.receive(SourceInput(namespace="kin-wechat-observation", key="later", scope=scope,
                                       text="sample", metadata={"targets": [key]}))["id"]
    pending, = dispatch(config, action, {"op": "pending"})["pending"]
    assert pending["opId"] == task["opId"] and pending["purged"]
    assert set(pending["deleted_source_ids"]) == {*sources, derived}
    assert set(pending["deleted_record_ids"]) == records
    assert dispatch(config, action, {"op": "pending"})["pending"] == [pending]
    assert engine.source(extra)["id"] == extra
    assert dispatch(config, action, {"op": "ack", "opId": pending["opId"]})["acked"]
    assert dispatch(config, action, {"op": "pending"})["pending"] == []


@pytest.mark.skipif(not hasattr(sqlite3.Connection, "setlimit"), reason="requires SQLite connection limits")
def test_many_conversations_keep_global_search_order_and_limit(tmp_path, monkeypatch):
    from kin_mind.wechat_archive import service

    store = WeChatArchiveStore(tmp_path)
    conversations = store.register_conversations([
        {"platform_key": f"chat{i}", "display_name": f"chat{i}", "kind": "p2p"} for i in range(70)])
    ids = [c.internal_id for c in conversations]
    with store._connect() as db:
        db.execute("UPDATE wx_conversations SET tier='query'")
    for i, second in ((0, 3), (1, 1), (68, 4), (69, 2)):
        store.upsert_messages(ids[i], [WeChatMessage(
            conv_id=ids[i], msg_id=str(i), create_time=1767225600 + second, occurred_at=f"2026-01-01T00:00:0{second}Z",
            sender_name="synthetic", kind="file", text="needle", file_name="needle.txt")])
    connect = WeChatArchiveStore._connect

    @contextmanager
    def limited(self):
        with connect(self) as db:
            db.setlimit(sqlite3.SQLITE_LIMIT_VARIABLE_NUMBER, 64)
            yield db

    monkeypatch.setattr(WeChatArchiveStore, "_connect", limited)
    result = service.query(tmp_path, {"op": "search", "query": "needle", "limit": 2})
    assert [m["conv_id"] for m in result["hits"]] == [ids[68], ids[0]]
    messages = store.search_messages("needle", conv_ids=ids[1:], sender="synthetic",
                                     end_at="2026-01-01T00:00:03Z", limit=1)
    assert [m.conv_id for m in messages] == [ids[69]]
    assert not store.search_messages("needle", conv_ids=[])
    files = store.find_file_context("needle", conv_ids=ids, limit=2)
    assert [f["file"]["conv_id"] for f in files] == [ids[68], ids[0]]


def test_snapshot_reads_missing_wechat_indexes_from_cloned_wal_then_apply_rebuilds(tmp_path, monkeypatch):
    from eventmem.core import Engine, repair

    engine = Engine(tmp_path / "db")
    engine.db.close_pooled()
    store = WeChatArchiveStore(tmp_path / "live")
    store.ensure_event_schema()
    cid = store.register_conversations([{"platform_key": "demo", "display_name": "demo", "kind": "p2p"}])[0].internal_id
    store.set_tier(cid, "memory")
    store.upsert_messages(cid, [WeChatMessage(conv_id=cid, msg_id="1", create_time=NOW,
                          occurred_at="2026-01-01T00:00:00Z", sender_name="synthetic", kind="text", text="needle")])
    indexes = ("wx_messages_fts", "wx_episodes_fts", "wx_events_fts")
    # Leave a closed fixture with the index losses and two new rows only in the WAL.
    with store._connect() as db:
        db.execute("PRAGMA wal_autocheckpoint=0")
        db.execute("INSERT INTO wx_episodes(conv_id,start_at,end_at,summary) VALUES(?,'a','b','needle')", (cid,))
        db.execute("INSERT INTO wx_events(conv_id,title,summary) VALUES(?,'needle','needle')", (cid,))
        for table in indexes:
            db.execute(f"DROP TABLE {table}")
        db.commit()
        for suffix in ("", "-wal", "-shm"):
            shutil.copyfile(str(store.path) + suffix, tmp_path / (store.path.name + suffix))
    original = tmp_path / store.path.name
    before = {p.name: p.read_bytes() for p in tmp_path.glob(original.name + "*")}
    connect = sqlite3.connect
    opened = []

    def track(database, *args, **kwargs):
        if original.name in str(database):
            opened.append(str(database))
        return connect(database, *args, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(sqlite3, "connect", track)
        report = repair.run(engine.db.root, still=True, steps=("indexes",), wait=0)
    assert opened and all(str(original) not in path and original.as_uri() not in path for path in opened)
    assert report["snapshot"]["wechat_side_files"] == ["-wal", "-shm"]
    assert {p.name: p.read_bytes() for p in tmp_path.glob(original.name + "*")} == before
    expected = dict.fromkeys(indexes, 1)
    assert report["steps"]["indexes"]["plan"] == expected
    assert repair.run(engine.db.root, apply=True, steps=("indexes",))["steps"]["indexes"]["done"] == expected
    with closing(sqlite3.connect(original)) as db:
        for table in indexes:
            assert db.execute(f"SELECT 1 FROM {table} WHERE {table} MATCH 'needle'").fetchone()
    assert repair.run(engine.db.root, steps=("indexes",))["steps"]["indexes"]["plan"] == {}


def test_wechat_three_indexes_repair_rollback_and_purge(tmp_path):
    from kin_mind.wechat_archive.events import build_episodes_for_conversation
    from kin_mind.wechat_archive.store import repair_indexes
    assert repair_indexes(tmp_path) == {} and not list(tmp_path.iterdir())
    store = WeChatArchiveStore(tmp_path)
    tables = ["wx_messages", "wx_episodes", "wx_events"]
    conversations = store.register_conversations([
        {"platform_key": key, "display_name": key, "kind": "p2p"} for key in ("alpha", "beta")])
    for item, word in zip(conversations, ("alphaunique", "betaunique")):
        cid = item.internal_id
        store.set_tier(cid, "memory")
        msg = WeChatMessage(conv_id=cid, msg_id="1", create_time=NOW, occurred_at="2026-01-01T00:00:00Z",
                            sender_name="synthetic", kind="text", text=word + " sharedtoken")
        store.upsert_messages(cid, [msg.model_copy(update={"media_summary": "expiredtoken"})])
        store.upsert_messages(cid, [msg])
        assert build_episodes_for_conversation(store, cid, now_ts=NOW+7200)
        with store._connect() as db:
            db.execute("INSERT INTO wx_events(id,conv_id,title,summary) VALUES(?,?,?,?)",
                       (word, cid, word, "sharedtoken"))
            db.execute("INSERT INTO wx_event_episodes(event_id,episode_id) SELECT ?,id FROM wx_episodes WHERE conv_id=?",
                       (word, cid))
    with store._connect() as db:
        assert not db.execute("SELECT 1 FROM wx_messages_fts WHERE wx_messages_fts MATCH 'expiredtoken'").fetchone()
        for table in tables:
            db.execute(f"INSERT INTO {table}_fts(rowid,tokens) VALUES(71,'orphan')")
            db.execute(f"UPDATE {table}_fts SET tokens='stale' WHERE rowid=1")
    before = {p.name: p.stat().st_mtime_ns for p in tmp_path.iterdir()}
    assert set(repair_indexes(tmp_path)) == {table + "_fts" for table in tables}
    assert {p.name: p.stat().st_mtime_ns for p in tmp_path.iterdir()} == before
    repair_indexes(tmp_path, write=True)
    assert repair_indexes(tmp_path) == {}

    def hits(table, term):
        with store._connect() as db:
            return db.execute(f"SELECT count(*) FROM {table} t JOIN {table}_fts f ON f.rowid=t.rowid "
                              f"WHERE {table}_fts MATCH ?", (term,)).fetchone()[0]

    with pytest.raises(RuntimeError), store._connect() as db:
        db.execute("DELETE FROM wx_episodes")
        raise RuntimeError("rollback")
    for table in tables:
        assert hits(table, "alphaunique") == 1 and hits(table, "sharedtoken") == 2
    store.erase_archive(event_id="betaunique")
    assert hits("wx_events", "betaunique") == 0
    assert hits("wx_messages", "betaunique") == hits("wx_episodes", "betaunique") == 1
    for _ in range(2):
        store.erase_archive(conv_id=conversations[0].internal_id)
        store = WeChatArchiveStore(tmp_path)
        assert all(hits(table, "alphaunique") == 0 for table in tables)
        assert hits("wx_messages", "sharedtoken") == 1
    store.erase_archive(all_data=True)
    with store._connect() as db:
        for table in tables:
            assert not db.execute(f"SELECT 1 FROM {table}").fetchone()
            assert not db.execute(f"SELECT 1 FROM {table}_fts").fetchone()
