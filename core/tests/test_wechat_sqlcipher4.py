import sqlite3
import struct
from contextlib import closing
from pathlib import Path

import pytest

from kin_mind.wechat_archive.sqlcipher4 import (
    PAGE_SIZE,
    RESERVE_SIZE,
    IncrementalShadowStore,
    SQLCipherAuthError,
    build_encrypted_wal,
    derive_keys,
    encrypt_db_file,
    encrypt_page,
    parse_committed_wal_frames,
    parse_key_hex,
    verify_and_decrypt_page,
    wal_checksum,
)

KEY = bytes.fromhex("11" * 32)
ROWS = [(i, f"合成数据-{i:04d}" + "x" * 110) for i in range(300)]


def _plain(path):
    with closing(sqlite3.connect(path)) as db:
        db.executescript("PRAGMA page_size=4096; VACUUM;")
    data = bytearray(path.read_bytes())
    data[20] = RESERVE_SIZE
    struct.pack_into(">H", data, 105, PAGE_SIZE - RESERVE_SIZE)
    path.write_bytes(data)
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("CREATE TABLE entries(id INTEGER PRIMARY KEY, note TEXT)")
        db.executemany("INSERT INTO entries VALUES(?,?)", ROWS)


def _pages(path):
    data = path.read_bytes()
    return {i // PAGE_SIZE + 1: data[i : i + PAGE_SIZE] for i in range(0, len(data), PAGE_SIZE)}


def _check(path, rows):
    with closing(sqlite3.connect(f"{path.as_uri()}?mode=ro&immutable=1", uri=True)) as db:
        assert db.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
        assert db.execute("SELECT * FROM entries ORDER BY id").fetchall() == rows


@pytest.fixture
def files(tmp_path):
    plain, source = tmp_path / "input.db", tmp_path / "source.db"
    _plain(plain)
    salt = encrypt_db_file(plain, source, KEY)
    return plain, source, salt, IncrementalShadowStore(tmp_path / "shadow")


def test_page_one_matches_independent_reference_tag():
    # Fixed synthetic vector generated with PBKDF2HMAC, OpenSSL enc and HMAC-SHA512.
    # The tag authenticates the ciphertext, IV and little-endian page number.
    salt, iv = bytes(range(16)), bytes(range(16, 32))
    plain = b"SQLite format 3\0" + bytes(range(250)) * 16 + bytes(80)
    keys = derive_keys(KEY, salt)
    page = encrypt_page(plain, 1, *keys, salt=salt, iv=iv)
    assert page[:16] == salt and page[-80:-64] == iv
    assert page[-64:].hex() == (
        "4d5cd8aa6eb764584f1f56215aec19d2a524b415406686e0939c4e36e2240d64"
        "72d1accc6e037934322c63989b72674d01d5f077ce0017f94c88398ba8b731d3"
    )
    assert verify_and_decrypt_page(page, 1, *keys) == plain


def test_round_trip_and_permissions(files):
    plain, source, _, store = files
    with closing(sqlite3.connect(source)) as db, pytest.raises(sqlite3.DatabaseError):
        db.execute("SELECT * FROM entries").fetchall()
    first = store.sync_db(source, "message/shard.db", KEY)
    assert first.pages_decrypted == first.pages_total == len(_pages(plain)) > 2
    assert first.reused_cached_pages == first.wal_frames_applied == 0
    _check(first.shadow_path, ROWS)
    assert store.shadow_dir.stat().st_mode & 0o777 == 0o700
    for suffix in ("", ".base", ".hmacs.bin"):
        assert Path(str(first.shadow_path) + suffix).stat().st_mode & 0o777 == 0o600
    again = IncrementalShadowStore(store.shadow_dir).sync_db(source, "message/shard.db", KEY)
    assert again.pages_decrypted == 0 and again.reused_cached_pages == first.pages_total


@pytest.mark.parametrize("offset", [72, PAGE_SIZE + 12, PAGE_SIZE - 1])
def test_tamper_preserves_previous_snapshot(files, offset):
    _, source, _, store = files
    path = store.sync_db(source, "data.db", KEY).shadow_path
    damaged = bytearray(source.read_bytes())
    damaged[offset] ^= 1
    source.write_bytes(damaged)
    with pytest.raises(SQLCipherAuthError):
        store.sync_db(source, "data.db", KEY)
    _check(path, ROWS)
    assert not any(p.is_dir() for p in store.shadow_dir.iterdir())


def test_incorrect_key_even_with_warm_cache(files):
    _, source, _, store = files
    store.sync_db(source, "data.db", KEY)
    with pytest.raises(SQLCipherAuthError):
        store.sync_db(source, "data.db", b"z" * 32)
    _check(store.sync_db(source, "data.db", KEY).shadow_path, ROWS)


def test_keys_and_page_validation():
    assert parse_key_hex("11" * 32) == KEY
    for bad in ("gg" * 32, "11" * 31, "11" * 33, " " * 64):
        with pytest.raises(ValueError):
            parse_key_hex(bad)
    for page, n in [(b"short", 1), (bytes(PAGE_SIZE), 0)]:
        with pytest.raises(ValueError):
            verify_and_decrypt_page(page, n, KEY, KEY)
    encrypted = encrypt_page(bytes(PAGE_SIZE), 2, KEY, KEY, iv=bytes(16))
    with pytest.raises(SQLCipherAuthError):
        verify_and_decrypt_page(encrypted, 3, KEY, KEY)


def test_single_changed_page_and_shrink(files):
    plain, source, salt, store = files
    store.sync_db(source, "data.db", KEY)
    before = _pages(plain)
    replacement = ROWS[100][1].replace("0100", "7777")
    with closing(sqlite3.connect(plain)) as db, db:
        db.execute("UPDATE entries SET note=? WHERE id=100", (replacement,))
    changes = {n: p for n, p in _pages(plain).items() if n != 1 and before[n] != p}
    assert len(changes) == 1
    n, page = changes.popitem()
    with source.open("r+b") as out:
        out.seek((n - 1) * PAGE_SIZE)
        out.write(encrypt_page(page, n, *derive_keys(KEY, salt)))
    result = store.sync_db(source, "data.db", KEY)
    assert result.pages_decrypted == 1 < result.pages_total
    assert result.reused_cached_pages == result.pages_total - 1 > 0
    _check(result.shadow_path, ROWS[:100] + [(100, replacement)] + ROWS[101:])
    with closing(sqlite3.connect(plain)) as db:
        db.executescript("DELETE FROM entries WHERE id>5; VACUUM;")
    encrypt_db_file(plain, source, KEY, salt=salt)
    smaller = store.sync_db(source, "data.db", KEY)
    assert smaller.pages_total < result.pages_total
    assert smaller.shadow_path.stat().st_size == plain.stat().st_size
    _check(smaller.shadow_path, ROWS[:6])


@pytest.mark.parametrize("big", [False, True])
def test_two_commits_bad_tail_and_checkpoint(files, big):
    plain, source, salt, store = files
    keys = derive_keys(KEY, salt)
    txns = []
    before = _pages(plain)
    with closing(sqlite3.connect(plain)) as db:
        for sql in (
            "UPDATE entries SET note='首笔提交' WHERE id=1",
            "INSERT INTO entries VALUES(301, '第二笔提交')",
            "UPDATE entries SET note='未提交' WHERE id=1",
        ):
            db.execute(sql)
            db.commit()
            after = _pages(plain)
            txns.append(({n: p for n, p in after.items() if before.get(n) != p}, len(after)))
            before = after
    pending, _ = txns.pop()
    wal = build_encrypted_wal(
        txns, *keys, salt=salt, uncommitted_frames=list(pending.items()), big_endian=big
    )
    path = Path(str(source) + "-wal")
    path.write_bytes(wal)
    result = store.sync_db(source, "data.db", KEY)
    assert result.wal_frames_applied == len(txns[0][0].keys() | txns[1][0].keys()) > 0
    _check(result.shadow_path, [ROWS[0], (1, "首笔提交"), *ROWS[2:], (301, "第二笔提交")])
    _check(Path(str(result.shadow_path) + ".base"), ROWS)
    first_end = 32 + len(txns[0][0]) * (24 + PAGE_SIZE)
    first = parse_committed_wal_frames(wal[:first_end])
    assert first[1] == txns[0][1] and first[0].keys() == txns[0][0].keys()
    for offset in (0, 7, 11, 24, 31, first_end + 8, first_end + 24 + 12):
        damaged = bytearray(wal)
        damaged[offset] ^= 1
        assert parse_committed_wal_frames(bytes(damaged)) == (({}, None) if offset < 32 else first)
    assert parse_committed_wal_frames(wal[: first_end + 25]) == first
    path.unlink()
    restored = store.sync_db(source, "data.db", KEY)
    assert restored.pages_decrypted == restored.wal_frames_applied == 0
    _check(restored.shadow_path, ROWS)


def test_sqlite_native_wal_and_independent_authentication(files):
    plain, source, salt, store = files
    with closing(sqlite3.connect(plain)) as db:
        db.execute("PRAGMA journal_mode=WAL")
        db.execute("UPDATE entries SET note='原生事务' WHERE id=10")
        db.commit()
        native = Path(str(plain) + "-wal").read_bytes()
        pages, size = parse_committed_wal_frames(native)
        assert size == db.execute("PRAGMA page_count").fetchone()[0]
        assert any("原生事务".encode() in page for page in pages.values())
    pgno, page = next(iter(pages.items()))
    wal = bytearray(build_encrypted_wal([({pgno: page}, size)], *derive_keys(KEY, salt), salt=salt))
    wal[-1] ^= 1
    # Recompute the public frame checksum. The keyed page MAC must still fail.
    state = struct.unpack_from(">II", wal, 24)
    struct.pack_into(">II", wal, 48, *wal_checksum(wal[32:40] + wal[56:], *state, big_endian=False))
    assert parse_committed_wal_frames(wal)[1] == size
    Path(str(source) + "-wal").write_bytes(wal)
    with pytest.raises(SQLCipherAuthError):
        store.sync_db(source, "data.db", KEY)
    assert not list(store.shadow_dir.iterdir())
