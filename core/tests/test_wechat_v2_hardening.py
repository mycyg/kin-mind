"""Synthetic archive upgrades, concurrent writers, and local attachment processing."""

import hashlib
import json
import multiprocessing
import os
import sqlite3
import threading
import zipfile
from concurrent.futures import ProcessPoolExecutor, ThreadPoolExecutor
from contextlib import closing
from datetime import datetime
from pathlib import Path
from unittest.mock import Mock
from zoneinfo import ZoneInfo

import pytest
from kin_mind.wechat_archive import (
    IncrementalShadowStore,
    MultimodalEnricher,
    WeChatArchiveStore,
    WeChatVectorIndex,
    Wx4DirAdapter,
    adapters,
    build_encrypted_wal,
    build_episodes_for_conversation,
    build_pulse,
    consolidate_events,
    derive_keys,
    encrypt_db_file,
    eventize_pending_episodes,
    events,
    extract_file_excerpt,
    get_event_detail,
    merge_events_manual,
    multimodal,
    search_events,
    service,
    sqlcipher4,
    update_event_manual,
)
from kin_mind.wechat_archive.dat_codec import readable_image
from kin_mind.wechat_archive.store import _SCHEMA, repair_indexes
from test_wechat_archive import _mid, _table
from test_wechat_events import (
    GROUP,
    NOW,
    PEER,
    PNG,
    PRIVATE,
    ROOM,
    SILK,
    _export,
    _memory,
    _message,
    _mind,
    _png,
    _seed_events,
    _stamp,
)
from test_wechat_sqlcipher4 import KEY, ROWS, _check, _pages, _plain


def _publish(args):
    root, source = args
    return IncrementalShadowStore(root).sync_db(source, "data.db", KEY).pages_decrypted


def test_processes_publish_one_base_and_replay_wal(tmp_path, monkeypatch):
    plain, source, root = tmp_path / "plain", tmp_path / "input", tmp_path / "shadow"
    _plain(plain)
    salt = encrypt_db_file(plain, source, KEY)
    pages = _pages(plain)
    with ProcessPoolExecutor(2, mp_context=multiprocessing.get_context("spawn")) as pool:
        assert sorted(pool.map(_publish, [(root, source)] * 2)) == [0, len(pages)]
    store = IncrementalShadowStore(root)
    original = sqlcipher4._copy
    copied = []

    def track(src, dest):
        copied.append(src)
        original(src, dest)

    monkeypatch.setattr(sqlcipher4, "_copy", track)
    dest = store.sync_db(source, "data.db", KEY).shadow_path
    assert not copied and (root / ".shadow.lock").is_file()
    _check(dest, ROWS)
    keys = derive_keys(KEY, salt)
    wal = Path(str(source) + "-wal")
    txns = []
    expected = ROWS.copy()
    for n in (1, 200):
        expected[n] = (n, ROWS[n][1].replace("x", "y"))
        with closing(sqlite3.connect(plain)) as db, db:
            db.execute("UPDATE entries SET note=? WHERE id=?", (expected[n][1], n))
        updated = _pages(plain)
        changed = {i: page for i, page in updated.items() if page != pages[i]}
        assert any(i > 1 for i in changed)
        txns.append((changed, len(pages)))
        pages = updated
        wal.write_bytes(build_encrypted_wal(txns, *keys, salt=salt))
        assert store.sync_db(source, "data.db", KEY).wal_frames_applied == len(set().union(*(t[0] for t in txns)))
        _check(dest, expected)
        _check(Path(str(dest) + ".base"), ROWS)
    assert source not in copied
    assert json.loads((root / "data.db.meta.json").read_text())["source"]["salt"] == salt.hex()
    wal.write_bytes(
        build_encrypted_wal([({2: pages[2], len(pages) + 2: pages[3]}, len(pages) + 2)], *keys, salt=salt)
    )
    with pytest.raises(ValueError, match="Missing pages"):
        store.sync_db(source, "data.db", KEY)
    _check(dest, expected)


def test_checkpoint_during_wal_copy_and_static_shadow(tmp_path, monkeypatch):
    plain, source = tmp_path / "plain", tmp_path / "input"
    _plain(plain)
    salt = encrypt_db_file(plain, source, KEY)
    store = IncrementalShadowStore(tmp_path / "shadow")
    store.sync_db(source, "data.db", KEY)
    wal = Path(str(source) + "-wal")
    wal.write_bytes(b"")
    copy = sqlcipher4._copy

    def checkpoint(src, dest):
        copy(src, dest)
        if src == wal:
            with closing(sqlite3.connect(plain)) as db, db:
                db.execute("UPDATE entries SET note='synthetic' WHERE id=1")
            encrypt_db_file(plain, source, KEY, salt=salt)
            wal.unlink()

    monkeypatch.setattr(sqlcipher4, "_copy", checkpoint)
    result = store.sync_db(source, "data.db", KEY)
    _check(result.shadow_path, [ROWS[0], (1, "synthetic"), *ROWS[2:]])
    _memory(tmp_path)
    root = tmp_path / "wechat-shadow"
    (root / "message").mkdir(parents=True)
    path = root / "message/message_0.db"
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("PRAGMA journal_mode=WAL")
        db.execute(f"CREATE TABLE {_table(ROOM)}(local_id INTEGER,create_time INTEGER,content TEXT)")
        db.execute(f"INSERT INTO {_table(ROOM)} VALUES(1,?,'base')", (NOW,))
    assert path.read_bytes()[18:20] == b"\x02\x02"
    result = service.query(tmp_path, {"op": "search", "include_history": True})
    assert result["hits"][0]["text"] == "base"
    assert not list(path.parent.glob("*-shm"))
    with closing(sqlite3.connect(path)) as db:
        db.execute(f"INSERT INTO {_table(ROOM)} VALUES(2,?,'wal')", (NOW + 1,))
        db.commit()
        assert Wx4DirAdapter(root).search_history(ROOM, GROUP)[0].text == "wal"


def test_old_store_migrates_ids_links_tombstones_and_cache(tmp_path):
    path = tmp_path / "wechat-archive.sqlite3"
    raw = "87234982374927843"
    mid = _mid(raw, GROUP)
    with closing(sqlite3.connect(path)) as db, db:
        db.executescript(_SCHEMA)
        db.execute(
            """INSERT INTO wx_conversations(internal_id,platform_key,display_name,kind,tier)
                      VALUES(?,?,'fixture','group','memory')""",
            (GROUP, ROOM),
        )
        for key, kind in [(raw, "file"), ("23", "image"), ("24", "image"), ("25", "image")]:
            db.execute(
                """INSERT INTO wx_messages(conv_id,msg_id,shard,local_id,create_time,occurred_at,
                       sender_name,is_owner,kind,text,forward_items,file_name)
                       VALUES(?,?,'0',1,?,?,'sender',0,?,'fixture','[]',?)""",
                (GROUP, key, NOW, _stamp(NOW), kind, "sheet.zip" if kind == "file" else None),
            )
        db.execute(
            """INSERT INTO wx_file_links(id,conv_id,msg_id,file_name,occurred_at,sender_name)
                   VALUES('link',?,?,'sheet.zip',?,'sender')""",
            (GROUP, raw, _stamp(NOW)),
        )
        db.execute(
            """INSERT INTO wx_episodes(conv_id,first_msg_id,last_msg_id,message_ids_json,
                   start_at,end_at,summary) VALUES(?,?,?,?,?,?,'old')""",
            (GROUP, raw, "23", json.dumps([raw, "23"]), _stamp(NOW), _stamp(NOW)),
        )
        db.executemany(
            "INSERT INTO wx_media_cache(conv_id,msg_id,media_kind,summary) VALUES(?,?,?,?)",
            [(GROUP, raw, "file", ""), (GROUP, "23", "image", None), (GROUP, "24", "image", "saved")],
        )
        db.execute("INSERT INTO wx_tombstones(kind,key) VALUES('message',?)", (GROUP + ":0:42:77",))
    for _ in range(2):
        store = WeChatArchiveStore(tmp_path)
        store.ensure_event_schema()
        with store._connect() as db:
            assert not db.execute("PRAGMA foreign_key_check").fetchall()
            assert (
                db.execute("SELECT msg_id FROM wx_messages WHERE raw_msg_id=?", (raw,)).fetchone()[0] == mid
            )
            ep = db.execute("SELECT * FROM wx_episodes").fetchone()
            assert json.loads(ep["message_ids_json"]) == [mid, _mid(23, GROUP)]
            assert [ep["first_msg_id"], ep["last_msg_id"]] == [mid, _mid(23, GROUP)]
            assert db.execute("SELECT msg_id FROM wx_file_links").fetchone()[0] == mid
        assert store.is_tombstoned("message", GROUP + ":" + _mid("0:42:77", GROUP))
        assert [m.msg_id for m in store.pending_media(GROUP)] == [mid]
        assert store.cached_media(GROUP, _mid(24, GROUP), "image")["summary"] == "saved"
        for key in ("23", "25"):
            assert store.cached_media(GROUP, _mid(key, GROUP), "image")["status"] == "legacy_skip"
        assert store.read_thread(GROUP, around_msg_id=raw, limit=1)[0].msg_id == mid
        assert not store.unpurged(GROUP, [_message(int(raw), NOW, "fixture")], new_only=True)
    with zipfile.ZipFile(tmp_path / "sheet.zip", "w") as archive:
        archive.writestr("summary.txt", "synthetic")
    _enrich(store, tmp_path, vision_fn=lambda *_: pytest.fail("legacy image"))
    assert store.cached_media(GROUP, mid, "file")["summary"] == "summary.txt"
    result = service.query(tmp_path, {"op": "file_context", "file_name": "sheet"})
    assert raw not in json.dumps(result) and result["matches"][0]["file"]["msg_id"] == mid
    store.tombstone_key("message", GROUP + ":" + mid)
    assert not store.find_file_context("sheet") and not store.pending_media(GROUP)


def _enrich(store, root, *, cid=GROUP, enricher=None, **kwargs):
    worker = enricher or MultimodalEnricher(**kwargs)
    return worker.enrich_messages(
        store,
        Mock(),
        cid,
        store.pending_media(cid),
        tier="memory",
        config={"media_dir": str(root)},
        temp_dir=root / "tmp",
    )


def test_packed_image_thumbnail_and_private_path(tmp_path, monkeypatch):
    store = _memory(tmp_path)
    media = tmp_path / "wxid_synth_fixture" / "msg"
    digest = "ba" * 16
    room_hash = hashlib.md5(ROOM.encode(), usedforsecurity=False).hexdigest()
    month = datetime.fromtimestamp(NOW, ZoneInfo("Asia/Shanghai")).strftime("%Y-%m")
    folder = media / "attach" / room_hash / month / "Img"
    folder.mkdir(parents=True)
    (folder / (digest + "_h.dat")).write_bytes(b"wxgf" + bytes(100))
    (folder / (digest + "_t.dat")).write_bytes(PNG)
    db_dir = tmp_path / "source/message"
    db_dir.mkdir(parents=True)
    with closing(sqlite3.connect(db_dir / "message_1.db")) as db, db:
        db.execute(f"""CREATE TABLE {_table(ROOM)}(local_id INTEGER,server_id INTEGER,create_time INTEGER,
                       local_type INTEGER,content TEXT,packed_info_data BLOB,file_path TEXT)""")
        db.execute(
            f"INSERT INTO {_table(ROOM)} VALUES(2,876543210123,?,3,'',?,NULL)",
            (NOW, b"\x0a\x22\x12\x20" + digest.encode()),
        )
    rows, _ = Wx4DirAdapter(db_dir.parent).fetch_incremental(ROOM, {})
    file = media / "outside" / "doc.txt"
    file.parent.mkdir()
    file.write_text("synthetic report")
    store.upsert_messages(
        GROUP,
        [
            _message(1, NOW - 1, "before"),
            rows[0],
            _message(3, NOW + 1, "after"),
            _message(4, NOW + 2, "[图片]"),
            _message(5, NOW + 3, "[文件]", kind="file", file_name="doc.txt", file_path=str(file)),
        ],
    )
    monkeypatch.setattr(os, "walk", lambda *_a, **_k: pytest.fail("direct lookup should not walk"))
    see = Mock(return_value="image summary")
    _, counts = _enrich(store, media, vision_fn=see)
    assert counts == {"files": 1, "vision": 1, "asr": 0}
    data, mime, context = see.call_args.args
    assert data == PNG and mime == "image/png" and "before" in context and "after" in context
    assert "[图片]" not in context
    assert store.cached_media(GROUP, _mid(5, GROUP), "file")["raw_local_path"] == str(file)
    response = service.query(tmp_path, {"op": "file_context", "file_name": "doc"})
    public = json.dumps(response)
    assert digest not in public and room_hash not in public
    assert "synthetic report" in public and "876543210123" not in public
    for name in ("wxid_", "media_locator", "raw_msg_id", "raw_local_path"):
        assert name not in public
    assert not readable_image(_png(1)) and not readable_image(PNG[:200])


def test_pdf_text_and_blank_scan_zip_directory_and_shared_strings(tmp_path):
    from reportlab.pdfgen.canvas import Canvas

    pdf = tmp_path / "fixture.pdf"
    canvas = Canvas(str(pdf))
    canvas.showPage()
    canvas.save()
    assert extract_file_excerpt(pdf) is None
    canvas = Canvas(str(pdf))
    for text in ("synthetic report", "word " * 500, "last page"):
        canvas.drawString(10, 500, text)
        canvas.showPage()
    canvas.save()
    excerpt = extract_file_excerpt(pdf)
    assert excerpt.startswith("synthetic report") and len(excerpt) == 1200 and "last page" not in excerpt
    package = tmp_path / "fixture.zip"
    with zipfile.ZipFile(package, "w") as archive:
        archive.writestr("folder/", "")
        for i in range(23):
            archive.writestr(f"folder/file{i}.db", "body")
    assert extract_file_excerpt(package).split() == [f"folder/file{i}.db" for i in range(20)]
    assert not (tmp_path / "folder").exists()
    sheet = tmp_path / "fixture.xlsx"
    with zipfile.ZipFile(sheet, "w") as archive:
        archive.writestr(
            "xl/worksheets/sheet1.xml",
            """<sheet><c t="s"><v>1</v></c>
            <c><v>3.25</v></c><c t="inlineStr"><is><t>inline</t></is></c></sheet>""",
        )
        archive.writestr(
            "xl/sharedStrings.xml",
            """<sst><si><t>unused</t></si>
            <si><r><t>cell</t></r><r><t>value</t></r></si></sst>""",
        )
    assert extract_file_excerpt(sheet) == "cellvalue 3.25 inline"


def test_negative_cache_budget_and_changed_file(tmp_path, monkeypatch):
    store = _memory(tmp_path)
    image = _message(1, NOW, "[图片]", kind="image", file_name="sample.png")
    store.upsert_messages(GROUP, [image])
    now = [NOW]
    clock = Mock(time=lambda: now[0])
    monkeypatch.setattr(multimodal, "time", clock)
    monkeypatch.setattr("kin_mind.wechat_archive.store.time", clock)
    for delay in (900, 3600, 21600):
        _enrich(store, tmp_path)
        cached = store.cached_media(GROUP, image.msg_id, "image")
        assert cached["status"] == "missing" and cached["retry_after"] == now[0] + delay
        assert store.read_thread(GROUP)[0].text == "[图片]"
        with monkeypatch.context() as patch:
            patch.setattr(os, "walk", lambda *_a, **_k: pytest.fail("negative cache miss"))
            _enrich(store, tmp_path)
        now[0] += delay
    now[0] -= 10
    path = tmp_path / "sample.png"
    path.write_bytes(PNG)
    vision = Mock(side_effect=[RuntimeError("failure"), "  ", "complete"])
    day = datetime.now(ZoneInfo("Asia/Shanghai")).date().isoformat()
    for index, status in enumerate(["error", "empty", "ok"]):
        os.utime(path, (NOW + index, NOW + index))
        worker = MultimodalEnricher(vision_fn=vision, max_vision_per_tick=1)
        _enrich(store, tmp_path, enricher=worker)
        assert worker.vision_left == 0
        assert store.cached_media(GROUP, image.msg_id, "image")["status"] == status
        assert store.meta("vision_count:" + day) == str(int(status == "ok"))
    assert vision.call_count == 3 and not store.pending_media(GROUP)


def test_single_index_across_conversations_and_configurable_limits(tmp_path, monkeypatch):
    store = _memory(tmp_path)
    store.register_conversations([{"platform_key": PEER, "display_name": "other", "kind": "p2p"}])
    store.set_tier(PRIVATE, "memory")
    roots = tmp_path / "media"
    for folder in ("build", "dist", "node_modules", ".git", ".venv", "__pycache__"):
        (roots / folder).mkdir(parents=True)
        (roots / folder / (folder + ".txt")).write_text("content")
    for cid, name in ((GROUP, "dist"), (PRIVATE, "build")):
        store.upsert_messages(
            cid,
            [
                _message(1, NOW, "attachment", conv_id=cid, kind="file", file_name=name + ".txt"),
                _message(2, NOW, "voice", conv_id=cid, kind="voice", duration_sec=170),
                _message(3, NOW, "image", conv_id=cid, kind="image", file_name="img.png"),
            ],
        )
    assert len(store.pending_media(GROUP)) == 2
    assert len(store.pending_media(GROUP, 180)) == 3
    (roots / "img.png").write_bytes(PNG)
    walk = Mock(wraps=os.walk)
    monkeypatch.setattr(os, "walk", walk)
    cfg = {
        **_export(tmp_path, []),
        "media_dir": str(roots),
        "max_duration_sec": 180,
        "max_asr_per_tick": 1,
        "max_vision_per_tick": 1,
    }
    monkeypatch.setattr(adapters.WxrSqliteAdapter, "extract_voice_blob", lambda *_: SILK)
    result = service.sync(tmp_path, cfg, vision_fn=lambda *_: "summary", asr_fn=lambda _: "transcript")
    assert result["media_processed"] == {"files": 2, "vision": 1, "asr": 1}
    assert walk.call_count == 1
    for folder in ("node_modules", ".git", ".venv", "__pycache__"):
        assert multimodal.resolve_local_file(folder + ".txt", NOW, [roots]) is None


def test_history_sql_filter_reset_shard_order_and_group_prefix(tmp_path, monkeypatch):
    root = tmp_path / "message"
    root.mkdir()
    table = _table(ROOM)
    for shard in (10, 2):
        with closing(sqlite3.connect(root / f"message_{shard}.db")) as db, db:
            db.execute(f"""CREATE TABLE {table}(local_id INTEGER PRIMARY KEY,server_id INTEGER,create_time,
                       is_owner INTEGER,real_sender_id INTEGER,content TEXT)""")
            db.executemany(
                f"INSERT INTO {table} VALUES(?,?,?,?,?,?)",
                [
                    (1, shard * 100 + 1, NOW, 0, 0, "TODO:\nitem"),
                    (2, shard * 100 + 2, NOW * 1000 + 123, 0, 0, "Note:\nitem"),
                    (3, shard * 100 + 3, _stamp(NOW + 1), 1, 0, "wxid_synth_a:\nitem"),
                    (4, shard * 100 + 4, NOW + 2, 0, 3, "wxid_synth_b:\nitem"),
                    (5, shard * 100 + 5, NOW + 3, 0, 0, "wxid_synth_c:\nitem"),
                ],
            )
    reader = Wx4DirAdapter(tmp_path)
    rows, cursor = reader.fetch_incremental(ROOM, {}, limit=5)
    assert {row.shard for row in rows} == {"2"}
    assert [row.text for row in rows] == [
        "TODO:\nitem",
        "Note:\nitem",
        "[已隐藏]:\nitem",
        "[已隐藏]:\nitem",
        "item",
    ]
    assert len(reader.search_history(ROOM, GROUP, start_ts=NOW, end_ts=NOW)) == 4
    assert len(reader.search_history(ROOM, GROUP, start_ts=NOW + 1, end_ts=NOW + 1)) == 2
    with closing(sqlite3.connect(root / "message_2.db")) as db, db:
        db.execute(f"DELETE FROM {table}")
        db.execute(f"INSERT INTO {table} VALUES(1,999,?,0,0,'reset')", (NOW + 10,))
    fresh, _ = reader.fetch_incremental(ROOM, cursor, limit=1)
    assert fresh[0].text == "reset"
    _memory(tmp_path)
    cfg = {"adapter": "wx4_dir", "db_dir": str(tmp_path)}
    monkeypatch.setattr(Wx4DirAdapter, "search_history", lambda *_a, **_k: pytest.fail("full history"))
    result = service.query(
        tmp_path,
        {"op": "thread", "conv_id": GROUP, "around_msg_id": _mid(999, GROUP), "config": cfg, "limit": 3},
    )
    assert result["messages"][-1]["text"] == "reset"


def test_tier_binding_disabled_status_and_sender(tmp_path):
    root = tmp_path / "disabled"
    assert not service.status(root, {"enabled": False})["stats"]["events_ongoing"]
    assert service.query(root, {"op": "list"}) == {"conversations": []}
    assert not root.exists()
    store = _memory(tmp_path)
    for clear in (None, ""):
        service.set_tier(tmp_path, GROUP, "memory", "person:sample")
        service.set_tier(tmp_path, GROUP, "query")
        assert store.list_conversations()[0].linked_person_id == "person:sample"
        service.set_tier(tmp_path, GROUP, "memory", clear)
        assert store.list_conversations()[0].linked_person_id is None
    msg = _message(1, NOW, "sample", sender_person_id="person:sample")
    msg.sender_name = "MixEdName"
    store.upsert_messages(GROUP, [msg])
    assert store.search_messages("", sender="xed")[0].msg_id == msg.msg_id
    assert store.search_messages("", sender="person:sample") and not store.search_messages(
        "", sender="person:s"
    )


def test_scan_watermark_and_late_history(tmp_path, monkeypatch):
    store = _memory(tmp_path)
    store.upsert_messages(GROUP, [_message(1, NOW, "收到")])
    assert not build_episodes_for_conversation(store, GROUP)
    with monkeypatch.context() as patch:
        patch.setattr(events, "_message", lambda *_: pytest.fail("unchanged greeting rescanned"))
        assert not build_episodes_for_conversation(store, GROUP)
    store.upsert_messages(GROUP, [_message(2, NOW - 3600, "late history")])
    assert build_episodes_for_conversation(store, GROUP, now_ts=NOW + 3600) == 1
    store.upsert_messages(GROUP, [_message(2, NOW - 3600, "revised")])
    assert build_episodes_for_conversation(store, GROUP, refresh_message_ids=[_mid(2, GROUP)]) == 1


def test_full_consolidation_preview_single_close_and_conflict(tmp_path):
    store = _memory(tmp_path)
    ids = _seed_events(store, 67)
    offered = []

    def close(items):
        assert len(items) <= 60
        offered.extend(i["event_id"] for i in items)
        return {
            "close_events": [
                {"event_id": item["event_id"], "status": "archived", "progress_note": "closed"}
                for item in items
                if item["event_id"] != ids["议题1"]
            ]
        }

    preview = consolidate_events(store, propose_fn=close, dry_run=True)
    assert len(preview["plan"]) == 2 and preview["events_closed"] == 66
    assert (
        sorted(offered) == sorted(ids.values())
        and len(search_events(store, status="active", limit=100)) == 67
    )

    def race(items):
        update_event_manual(store, items[1]["event_id"], {"title": "edited"}, expected_revision=1)
        return {"close_events": [{"event_id": i["event_id"], "status": "resolved"} for i in items[:2]]}

    conflict = consolidate_events(store, propose_fn=race)
    assert conflict["warnings"] and conflict["events_closed"] == 0
    assert get_event_detail(store, ids["议题67"])["revision"] == 1
    with pytest.raises(ValueError, match="revision conflict"):
        service.update_event(tmp_path, ids["议题66"], {"title": "stale"}, expected_revision=1)
    with pytest.raises(ValueError, match="revision conflict"):
        merge_events_manual(store, ids["议题66"], [ids["议题67"]], expected_revision=1)
    assert consolidate_events(store, propose_fn=close)["events_closed"] == 66
    key = ids["议题1"]
    before = get_event_detail(store, key)["last_at"]
    result = service.eventize(
        tmp_path,
        {},
        consolidate=True,
        consolidate_fn=lambda items: {
            "close_events": [
                {"event_id": items[0]["event_id"], "status": "resolved", "progress_note": "done"}
            ]
        },
    )
    assert result["events_closed"] == 1 and get_event_detail(store, key)["last_at"] == before
    assert not build_pulse(store)


def test_pulse_visibility_rotation_and_empty_proposal(tmp_path):
    store = _memory(tmp_path)
    ids = _seed_events(store, 2, private=1)
    service.update_event(tmp_path, ids["议题2"], {"open_items": [], "related_files": []})
    store.set_tier(PRIVATE, "off")
    stats = service.status(tmp_path, {})["stats"]
    assert (stats["events_total"], stats["events_visible"], stats["events_ongoing"]) == (3, 2, 2)
    assert build_pulse(store, max_events=1)["active_events"][0]["event_id"] == ids["议题1"]
    store.set_tier(PRIVATE, "memory")
    for cid in (GROUP, PRIVATE):
        store.upsert_messages(cid, [_message(200 + i, NOW + i * 4000, "new", conv_id=cid) for i in range(4)])
        build_episodes_for_conversation(store, cid)
    seen = []

    def propose(episodes, _candidates):
        seen.append(episodes[0]["conv_id"])
        if len(seen) == 1:
            return {}
        return {"skip_episode_ids": [e["episode_id"] for e in episodes]}

    result = service.eventize(tmp_path, {}, propose_fn=propose, limit_episodes=1)
    assert result["warnings"] and store.meta("last_eventize_at") is None
    assert len(seen) == 2 and set(seen) == {GROUP, PRIVATE}
    eventize_pending_episodes(store, propose_fn=propose, limit_episodes=1)
    assert seen[2] == seen[0]


def test_observation_and_purge_share_boundary_and_erase_only_its_targets(tmp_path, monkeypatch):
    store = _memory(tmp_path)
    mind = _mind(tmp_path)
    store.register_conversations([{"platform_key": PEER, "display_name": "other", "kind": "p2p"}])
    store.set_tier(PRIVATE, "memory")
    for cid, word in [(GROUP, "eraseuniqueterm"), (PRIVATE, "keepuniqueterm")]:
        store.upsert_messages(cid, [_message(1, NOW, word, conv_id=cid, kind="file", file_name="draft.txt")])
        build_episodes_for_conversation(store, cid)
    entered, proceed, purging = threading.Event(), threading.Event(), threading.Event()
    original = service._observe

    def pause(*args, **kwargs):
        entered.set()
        assert proceed.wait(5)
        return original(*args, **kwargs)

    def purge():
        purging.set()
        return service.purge(tmp_path, conv_id=GROUP, engine=mind.engine, scope=mind.scope)

    monkeypatch.setattr(service, "_observe", pause)
    request = {
        "op": "file_context",
        "file_name": "draft",
        "config": {"_scope": mind.scope.model_dump()},
        "record_observation": True,
    }
    with ThreadPoolExecutor(2) as pool:
        query = pool.submit(service.query, tmp_path, request, engine=mind.engine)
        assert entered.wait(5)
        deletion = pool.submit(purge)
        try:
            assert purging.wait(5)
            with pytest.raises(TimeoutError):
                deletion.result(timeout=0.1)
        finally:
            proceed.set()
        observed = query.result(timeout=5)["observations"]
        receipt = deletion.result(timeout=5)
    targets = {tuple(item["targets"]): item["source_id"] for item in observed}
    assert set(targets) == {(GROUP,), (PRIVATE,)}
    assert receipt["deleted_source_ids"] == [targets[GROUP,]]
    assert mind.engine.source(targets[PRIVATE,])["id"] == targets[PRIVATE,]
    with store._connect() as db:
        for name in ("wx_messages_fts", "wx_episodes_fts"):
            blocks = b"".join(r[0] for r in db.execute(f"SELECT block FROM {name}_data"))
            assert b"eraseuniqueterm" not in blocks and b"keepuniqueterm" in blocks


def test_full_purge_invalidates_pending_metadata(tmp_path):
    store = _memory(tmp_path)
    cfg = _export(tmp_path, [NOW])

    def discard(episodes, candidates):
        service.purge(tmp_path, all_data=True)
        return {"skip_episode_ids": [e["episode_id"] for e in episodes]}

    with pytest.raises(ValueError, match="purged"):
        service.sync(tmp_path, cfg, propose_fn=discard, force_eventize=True, now_ts=NOW + 3600)
    assert not store.list_conversations()
    for name in ("last_sync_at", "last_eventize_at", "last_error", "events_since_consolidate"):
        assert store.meta(name) is None


def test_lance_repair_only_missing_or_outdated_and_prune_versions(tmp_path, monkeypatch):
    store = _memory(tmp_path)
    ids = _seed_events(store, 3)
    index = WeChatVectorIndex(tmp_path)
    index.config = Mock()
    embed = Mock(side_effect=lambda texts, _kind: [[0., 1.] if "revised" in text else [1., 0.] for text in texts])
    monkeypatch.setattr(index, "_embed", embed)
    index.upsert(search_events(store, limit=2))
    update_event_manual(store, ids["议题3"], {"summary": "revised"})
    embed.reset_mock()
    assert repair_indexes(tmp_path, vector_index=index)["wx_events_vectors"] == 2
    embed.assert_not_called()
    assert repair_indexes(tmp_path, write=True, vector_index=index)["wx_events_vectors"] == 2
    assert len(embed.call_args.args[0]) == 2
    assert repair_indexes(tmp_path, vector_index=index) == {}
    assert index.search("revised", 1) == [(ids["议题3"], 2)]
    index.purge([ids["议题1"]])
    assert ids["议题1"] not in index.revisions()
    table = index._connect().open_table("events")
    assert len(table.list_versions()) == 1 and table.count_rows() == 2


def test_small_valid_image_and_version_reprobe(tmp_path):
    from io import BytesIO

    from PIL import Image

    stream = BytesIO()
    Image.new("RGB", (128, 128), color="green").save(stream, "PNG")
    assert len(stream.getvalue()) < 4096 and readable_image(stream.getvalue()) == "image/png"
    store = _memory(tmp_path)
    path = tmp_path / "empty.txt"
    path.write_text("new text")
    msg = _message(1, NOW, "attachment", kind="file", file_name=path.name)
    store.upsert_messages(GROUP, [msg])
    with store._connect() as db:
        db.execute(
            """INSERT INTO wx_media_cache(conv_id,msg_id,media_kind,codec_version,summary,retry_after)
                      VALUES(?,?,'file',1,'',?)""",
            (GROUP, msg.msg_id, NOW + 864000),
        )
    _enrich(store, tmp_path)
    cached = store.cached_media(GROUP, msg.msg_id, "file")
    assert cached["codec_version"] == 2 and cached["summary"] == "new text"


def test_reordered_enrichment_refreshes_only_changed_episode(tmp_path, monkeypatch):
    cfg = _export(tmp_path, [])
    store = _memory(tmp_path)
    rows = [_message(i, NOW + i * 3600, "[图片]", kind="image") for i in (1, 2)]
    store.upsert_messages(GROUP, rows)
    build_episodes_for_conversation(store, GROUP, now_ts=NOW + 10800)

    def enrich(_self, store, adapter, cid, pending, **kwargs):
        changed = pending[1].model_copy(update={"media_summary": "newly available"})
        store.upsert_messages(cid, [changed])
        return [changed], {}

    monkeypatch.setattr(MultimodalEnricher, "enrich_messages", enrich)
    result = service.sync(tmp_path, cfg, now_ts=NOW + 10800)
    assert result["episodes_updated"] == 1
    with store._connect() as db:
        refreshed = db.execute("SELECT first_msg_id FROM wx_episodes WHERE revision=2").fetchall()
    assert [row[0] for row in refreshed] == [rows[0].msg_id]


def _make_v4_dat(payload: bytes, key16: bytes, xor_mask: int, *, magic: bytes = b"\x07\x08V2\x08\x07", aes_sz: int = 128, xor_sz: int = 64) -> bytes:
    import struct
    from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes

    aes_sz = min(aes_sz, len(payload))
    xor_sz = min(xor_sz, max(0, len(payload) - aes_sz))
    head = payload[:aes_sz]
    middle = payload[aes_sz : len(payload) - xor_sz]
    tail = payload[len(payload) - xor_sz :] if xor_sz else b""
    pad_len = 16 - (len(head) % 16)
    padded = head + bytes([pad_len]) * pad_len
    enc = Cipher(algorithms.AES128(key16), modes.ECB()).encryptor()
    enc_head = enc.update(padded) + enc.finalize()
    enc_tail = bytes(b ^ xor_mask for b in tail)
    return magic + struct.pack("<LLB", aes_sz, xor_sz, 0) + enc_head + middle + enc_tail


def test_dat_codec_v3_v4_v1_v2_and_wxgf_thumb_fallback(tmp_path):
    import hashlib
    from io import BytesIO

    from PIL import Image

    from kin_mind.wechat_archive.dat_codec import decode_image_file

    buf = BytesIO()
    Image.new("RGB", (160, 160), color="teal").save(buf, "JPEG", quality=90)
    jpg = buf.getvalue()

    # 1. V3 pure XOR .dat
    v3 = tmp_path / "v3_sample.dat"
    v3.write_bytes(bytes(b ^ 0x5A for b in jpg))
    dec_v3, mime_v3 = decode_image_file(v3)
    assert mime_v3 == "image/jpeg" and dec_v3 == jpg

    # 2. V4 V1 fixed key .dat
    v1 = tmp_path / "v1_sample.dat"
    v1.write_bytes(_make_v4_dat(jpg, b"cfcd208495d565ef", 0x33, magic=b"\x07\x08V1\x08\x07"))
    dec_v1, mime_v1 = decode_image_file(v1)
    assert mime_v1 == "image/jpeg" and dec_v1 == jpg

    # 3. V4 V2 kvcomm-derived key .dat + WXGF -> encrypted V4 V2 _t.dat fallback
    container = tmp_path / "xwechat_files"
    kv_dir = container / "kvcomm"
    kv_dir.mkdir(parents=True)
    code = "987654321"
    (kv_dir / f"key_{code}_synth.statistic").write_bytes(b"\x00")
    acct_id = "synth_acct01"
    key_v2 = hashlib.md5((code + acct_id).encode("utf-8")).hexdigest()[:16].encode("ascii")

    img_dir = container / f"{acct_id}_a1b2" / "msg" / "attach" / ("a" * 32) / "2026-12" / "Img"
    img_dir.mkdir(parents=True)
    v2_full = img_dir / "deadbeef01.dat"
    v2_full.write_bytes(_make_v4_dat(jpg, key_v2, 0x7E))
    dec_v2, mime_v2 = decode_image_file(v2_full, roots=[container / f"{acct_id}_a1b2" / "msg"])
    assert mime_v2 == "image/jpeg" and dec_v2 == jpg

    # WXGF main image falls back to encrypted V4 V2 _t.dat JPEG thumbnail
    wxgf_payload = b"wxgf" + b"\x00" * 200
    wxgf_main = img_dir / "feedface02_h.dat"
    wxgf_thumb = img_dir / "feedface02_t.dat"
    wxgf_main.write_bytes(_make_v4_dat(wxgf_payload, key_v2, 0x7E, aes_sz=64, xor_sz=32))
    wxgf_thumb.write_bytes(_make_v4_dat(jpg, key_v2, 0x7E))
    dec_fb, mime_fb = decode_image_file(wxgf_main, roots=[container / f"{acct_id}_a1b2" / "msg"])
    assert mime_fb == "image/jpeg" and dec_fb == jpg

    # End-to-end MultimodalEnricher on synthetic V4 V2 .dat image (zero plaintext written on disk)
    store = _memory(tmp_path)
    msg = _message(901, NOW, "[图片]", kind="image")
    msg._media_locator["hash"] = "deadbeef01"
    msg._media_locator["talker_hash"] = "a" * 32
    store.upsert_messages(GROUP, [msg])
    seen_vision = []
    enricher = MultimodalEnricher(vision_fn=lambda data, mime, hint: (seen_vision.append((len(data), mime)) or "架构草图汇总"))
    enriched, counts = enricher.enrich_messages(
        store,
        None,
        GROUP,
        [msg],
        tier="memory",
        config={"media_dir": str(container / f"{acct_id}_a1b2" / "msg"), "image_vision": True},
        temp_dir=tmp_path / "tmp",
    )
    assert counts["vision"] == 1 and seen_vision == [(len(jpg), "image/jpeg")]
    assert enriched[0].media_summary == "架构草图汇总"
    assert not any(p.suffix == ".jpg" for p in img_dir.iterdir())



def test_group_xml_with_sender_and_image_path_stays_private(tmp_path):
    store = _memory(tmp_path)
    mind = _mind(tmp_path)
    path = "attach/" + "b" * 32 + "/Img/" + "a" * 32 + ".dat"
    cfg = _export(tmp_path, [])
    with closing(sqlite3.connect(cfg["db_path"])) as db, db:
        for column in ("real_sender_id INTEGER", "local_type INTEGER", "file_path TEXT", "file_name TEXT"):
            db.execute("ALTER TABLE messages ADD COLUMN " + column)
        db.executemany("INSERT INTO messages VALUES(?,?,?,?,3,?,?,?)", [
            (ROOM, 1, NOW, "wxid_fixture:\n<appmsg><type>6</type><title>demo.zip</title></appmsg>", 49, None, None),
            (ROOM, 2, NOW, 'sender:<voicemsg voicelength="7200"/>', 34, None, None),
            (ROOM, 3, NOW, "sender:\n<img/>", 3, path, "fixture.dat"),
            (ROOM, 4, NOW, "Note:\n<item/>", 1, None, None),
        ])
    store.set_tier(GROUP, "query")
    assert service.sync(tmp_path, cfg, now_ts=NOW)["messages_added"] == 4
    doc, voice, image, text = store.read_thread(GROUP)
    assert doc.kind == "file" and doc.file_name == "demo.zip" and "<appmsg>" not in doc.text
    assert voice.duration_sec == 8 and text.text == "Note:\n<item/>"
    assert image._media_locator["path"] == path and image.file_path is None
    report = service.query(tmp_path, {"op": "thread", "conv_id": GROUP, "record_observation": True,
                                      "config": {"_scope": mind.scope.model_dump()}}, engine=mind.engine)
    sid, = report["source_ids"]
    public = json.dumps(report) + mind.engine.source(sid, content=True).read_text()
    assert "attach/" not in public and "a" * 32 not in public and "media_locator" not in public


@pytest.mark.parametrize("backfill", [False, True])
def test_old_file_private_locator_disambiguates_duplicate_names_without_reimport(tmp_path, backfill):
    store = _memory(tmp_path)
    for folder in ("first", "second"):
        (tmp_path / folder).mkdir()
        (tmp_path / folder / "same.txt").write_text(folder)
    cfg = {**_export(tmp_path, []), "media_dir": str(tmp_path), "eventize_enabled": False}
    with closing(sqlite3.connect(cfg["db_path"])) as db, db:
        for column in ("server_id INTEGER", "kind TEXT", "file_path TEXT", "file_name TEXT"):
            db.execute("ALTER TABLE messages ADD COLUMN " + column)
        db.executemany("INSERT INTO messages VALUES(?,?,?,'new',?,'file','second/same.txt','same.txt')",
                       [(ROOM, n, NOW, n) for n in (1, 2)])
    store.upsert_messages(GROUP, [_message(n, NOW, "preserved", kind="file", file_name="same.txt",
                                           media_summary="original" if n == 1 else None) for n in (1, 2)])
    store.tombstone_key("message", GROUP + ":" + _mid(2, GROUP))
    store.update_cursor(GROUP, {"0": {"local_id": 2}}, _stamp(NOW))
    store.set_tier(GROUP, "query")
    if backfill:
        report = service.backfill(tmp_path, cfg, GROUP, NOW, NOW)
    else:
        report = service.sync(tmp_path, cfg, now_ts=NOW)
    assert report["messages_added"] == 0
    msg, = store.read_thread(GROUP)
    assert msg.text == "preserved" and msg.media_summary == "original"
    assert Path(msg._media_locator["path"]) == tmp_path / "second/same.txt" and msg.file_path is None
    store.set_tier(GROUP, "memory")
    _enrich(store, tmp_path)
    assert store.cached_media(GROUP, msg.msg_id, "file")["summary"] == "second"


def test_sharded_backfill_pages_numeric_thread_and_episode_order(tmp_path, monkeypatch):
    store = _memory(tmp_path)
    store.set_tier(GROUP, "query")
    folder = tmp_path / "message"
    folder.mkdir()
    for shard, count in [(2, 501), (10, 2)]:
        with closing(sqlite3.connect(folder / f"message_{shard}.db")) as db, db:
            db.execute(f"CREATE TABLE {_table(ROOM)}(local_id INTEGER PRIMARY KEY,create_time INTEGER,content TEXT)")
            db.executemany(f"INSERT INTO {_table(ROOM)} VALUES(?,?,?)",
                           [(i, NOW if i > count - 2 else NOW - 10, f"s{shard}m{i}") for i in range(1, count + 1)])
    store.update_cursor(GROUP, {}, _stamp(NOW + 1))
    batches = []
    write = WeChatArchiveStore.upsert_messages

    def record(self, cid, messages):
        batches.append(len(messages))
        return write(self, cid, messages)

    monkeypatch.setattr(WeChatArchiveStore, "upsert_messages", record)
    cfg = {"adapter": "wx4_dir", "db_dir": str(tmp_path)}
    assert service.backfill(tmp_path, cfg, GROUP, NOW - 10, NOW)["messages_added"] == 503
    assert batches == [500, 1, 2] and store.history_start(GROUP) == _stamp(NOW - 10)
    assert store.search_messages("", limit=1)[0].text == "s10m2"
    rows = store.read_thread(GROUP, limit=4)
    assert [m.text for m in rows] == ["s2m500", "s2m501", "s10m1", "s10m2"]
    assert store.read_thread(GROUP, around_msg_id=rows[2].msg_id, limit=3) == rows[1:]
    store.set_tier(GROUP, "memory")
    build_episodes_for_conversation(store, GROUP)
    with store._connect() as db:
        ids = [mid for r in db.execute("SELECT message_ids_json FROM wx_episodes ORDER BY rowid") for mid in json.loads(r[0])]
    assert ids[-4:] == [m.msg_id for m in rows]


def test_manual_eventize_despite_disabled_background_and_structured_warnings(tmp_path):
    from test_wechat_events import _separate

    store = _memory(tmp_path)
    cfg = {**_export(tmp_path, [NOW]), "eventize_enabled": False}
    with pytest.raises(PermissionError):
        service.sync(tmp_path, {**cfg, "enabled": False})
    assert service.status(tmp_path, cfg)["last_error"]
    assert service.sync(tmp_path, cfg, now_ts=NOW)["eventize_skipped"]
    assert service.status(tmp_path, cfg)["last_error"] is None
    report = service.sync(tmp_path, {**cfg, "eventize_enabled": True}, now_ts=NOW + 3600,
                          propose_fn=lambda *_: {}, force_eventize=True)
    status = service.status(tmp_path, cfg)
    assert report["warnings"] and status["warnings"] == json.loads(store.meta("last_warnings")) == report["warnings"]
    assert status["last_error"] is None and all(isinstance(w, str) for w in status["warnings"])
    result = service.eventize(tmp_path, cfg, propose_fn=_separate, consolidate=True)
    assert not result["eventize_skipped"] and result["events_created"] == 1 and result["warnings"] == []
    service.sync(tmp_path, cfg)
    assert service.status(tmp_path, cfg)["warnings"] == []


def test_large_shared_strings_and_pdf_cache_states(tmp_path):
    from reportlab.pdfgen.canvas import Canvas

    path = tmp_path / "large.xlsx"
    with zipfile.ZipFile(path, "w") as archive:
        archive.writestr("xl/sharedStrings.xml", "<sst><si><t>demo</t></si><si><t>" + "x"*300000 + "</t></si></sst>")
        archive.writestr("xl/worksheets/sheet1.xml", '<sheet><c t="s"><v>0</v></c><c><v>123</v></c></sheet>')
    assert extract_file_excerpt(path) == "demo 123"
    canvas = Canvas(str(tmp_path / "blank.pdf"))
    canvas.showPage()
    canvas.save()
    (tmp_path / "broken.pdf").write_bytes(b"not a pdf")
    store = _memory(tmp_path)
    store.upsert_messages(GROUP, [_message(i, NOW, "file", kind="file", file_name=name)
                                  for i, name in enumerate(("blank.pdf", "broken.pdf"), 1)])
    _enrich(store, tmp_path)
    assert [store.cached_media(GROUP, str(i), "file")["status"] for i in (1, 2)] == ["empty", "error"]


def test_formal_index_repair_previews_and_rebuilds_lance_revisions(tmp_path, monkeypatch):
    from eventmem.core import Engine, local_embedding, repair

    engine = Engine(tmp_path / "db")
    engine.settings("models", {"embedding": {"endpoint": "http://127.0.0.1:8321/v1", "model": local_embedding.MODEL,
                                             "local_embedding": True, "dimensions": 2}})
    store = _memory(tmp_path)
    events_by_title = _seed_events(store, 3)
    embed = Mock(side_effect=lambda texts, _kind: [[0., 1.] if "changed" in text else [1., 0.] for text in texts])
    monkeypatch.setattr(WeChatVectorIndex, "_embed", embed)
    index = WeChatVectorIndex(tmp_path, engine)

    def indexes(apply=False):
        return repair.run(engine.db.root, steps=("indexes",), apply=apply)["steps"]["indexes"]

    assert indexes()["plan"]["wx_events_vectors"] == 3 and not index.path.exists()
    embed.assert_not_called()
    index.upsert(search_events(store, limit=2))
    update_event_manual(store, events_by_title["议题3"], {"summary": "changed"})
    before = index.revisions()
    embed.reset_mock()
    assert indexes()["plan"]["wx_events_vectors"] == 2 and index.revisions() == before
    embed.assert_not_called()
    assert indexes(True)["done"]["wx_events_vectors"] == 2
    assert len(embed.call_args.args[0]) == 2
    assert index.revisions() == {e["event_id"]: e["revision"] for e in search_events(store)}
    assert index.search("changed", 1) == [(events_by_title["议题3"], 2)]
    assert "wx_events_vectors" not in indexes()["plan"]


def test_standalone_observe_rechecks_event_and_all_conversations(tmp_path):
    store = _memory(tmp_path)
    mind = _mind(tmp_path)
    eid = _seed_events(store, 1, private=1)["议题1"]
    event = {"event_id": eid, "conv_ids": [GROUP, PRIVATE], "text": "fixture"}
    assert service.observe(mind.engine, mind.scope, event)["source_ids"]
    service.set_tier(tmp_path, PRIVATE, "off")
    assert not service.observe(mind.engine, mind.scope, event)["source_ids"]
    service.set_tier(tmp_path, PRIVATE, "memory")
    update_event_manual(store, eid, {"status": "resolved"})
    assert service.observe(mind.engine, mind.scope, event)["source_ids"]
    service.purge(tmp_path, engine=mind.engine, scope=mind.scope, event_id=eid)
    assert not service.observe(mind.engine, mind.scope, event)["source_ids"]
