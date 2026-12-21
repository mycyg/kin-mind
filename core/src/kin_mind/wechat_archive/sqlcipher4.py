"""Authenticated SQLCipher 4 snapshots. Source files are only ever copied."""

from __future__ import annotations

import fcntl
import hashlib
import hmac
import json
import os
import re
import shutil
import struct
import subprocess
import sys
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from tempfile import TemporaryDirectory

from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes

PAGE_SIZE = 4096
SALT_SIZE = 16
IV_SIZE = 16
HMAC_SIZE = 64
RESERVE_SIZE = 80
KDF_ITER = 256_000
HMAC_KDF_ITER = 2
HMAC_SALT_MASK = 0x3A

_END = PAGE_SIZE - RESERVE_SIZE
_TAG = _END + IV_SIZE
_HEADER = b"SQLite format 3\x00"
_WAL_MAGIC = 0x377F0682
_WAL_VERSION = 3007000


class SQLCipherAuthError(ValueError):
    """The key or the authenticated contents of a page did not match."""


def parse_key_hex(key_hex: str) -> bytes:
    if not isinstance(key_hex, str) or not re.fullmatch(r"[0-9a-fA-F]{64}", key_hex):
        raise ValueError("Expected a 64-character hexadecimal database key")
    return bytes.fromhex(key_hex)


def derive_keys(key32: bytes, salt: bytes) -> tuple[bytes, bytes]:
    if len(key32) != 32 or len(salt) != SALT_SIZE:
        raise ValueError("Expected a 32-byte database key and 16-byte salt")
    enc = hashlib.pbkdf2_hmac("sha512", key32, salt, KDF_ITER, dklen=32)
    masked = bytes(b ^ HMAC_SALT_MASK for b in salt)
    return enc, hashlib.pbkdf2_hmac("sha512", enc, masked, HMAC_KDF_ITER, dklen=32)


def _start(page: bytes, pgno: int) -> int:
    if len(page) != PAGE_SIZE or not 1 <= pgno <= 0xFFFFFFFF:
        raise ValueError("Invalid page length or page number")
    return SALT_SIZE if pgno == 1 else 0


def _tag(data: bytes, pgno: int, key: bytes) -> bytes:
    return hmac.digest(key, data + struct.pack("<I", pgno), "sha512")


def _authenticate(page: bytes, pgno: int, hmac_key: bytes) -> int:
    start = _start(page, pgno)
    expected = _tag(page[start:_TAG], pgno, hmac_key)
    if not hmac.compare_digest(expected, page[_TAG:]):
        raise SQLCipherAuthError(f"Authentication failed on page {pgno}")
    return start


def verify_and_decrypt_page(page: bytes, pgno: int, enc_key: bytes, hmac_key: bytes) -> bytes:
    start = _authenticate(page, pgno, hmac_key)
    cipher = Cipher(algorithms.AES256(enc_key), modes.CBC(page[_END:_TAG])).decryptor()
    plain = cipher.update(page[start:_END]) + cipher.finalize()
    return (_HEADER if start else b"") + plain + bytes(RESERVE_SIZE)


def wal_checksum(data: bytes, s0: int, s1: int, *, big_endian: bool) -> tuple[int, int]:
    if len(data) % 8:
        raise ValueError("WAL checksum input must be a multiple of eight bytes")
    for x, y in struct.iter_unpack(">II" if big_endian else "<II", data):
        s0 = (s0 + x + s1) & 0xFFFFFFFF
        s1 = (s1 + y + s0) & 0xFFFFFFFF
    return s0, s1


def parse_committed_wal_frames(
    wal_bytes: bytes, *, expected_page_size: int = PAGE_SIZE
) -> tuple[dict[int, bytes], int | None]:
    if len(wal_bytes) < 32:
        return {}, None
    magic, version, size, _, salt1, salt2, c1, c2 = struct.unpack_from(">8I", wal_bytes)
    if (
        magic not in (_WAL_MAGIC, _WAL_MAGIC + 1)
        or version != _WAL_VERSION
        or size != expected_page_size
        or not size
        or size % 8
    ):
        return {}, None
    big = magic == _WAL_MAGIC + 1
    checksum = wal_checksum(wal_bytes[:24], 0, 0, big_endian=big)
    if checksum != (c1, c2):
        return {}, None

    pending: dict[int, bytes] = {}
    committed: dict[int, bytes] = {}
    db_size = None
    stride = 24 + size
    for pos in range(32, len(wal_bytes) - stride + 1, stride):
        pgno, end, a, b, c1, c2 = struct.unpack_from(">6I", wal_bytes, pos)
        if pgno == 0 or (a, b) != (salt1, salt2):
            break
        page = wal_bytes[pos + 24 : pos + stride]
        checksum = wal_checksum(wal_bytes[pos : pos + 8] + page, *checksum, big_endian=big)
        if checksum != (c1, c2):
            break
        pending[pgno] = page
        if end:
            committed.update((n, p) for n, p in pending.items() if n <= end)
            pending.clear()
            if db_size is not None and end < db_size:
                committed = {n: p for n, p in committed.items() if n <= end}
            db_size = end
    return committed, db_size


@dataclass(frozen=True)
class ShadowSyncResult:
    pages_total: int
    pages_decrypted: int
    reused_cached_pages: int
    wal_frames_applied: int
    shadow_path: Path


def _copy(src: Path, dest: Path) -> None:
    if sys.platform == "darwin":
        try:
            subprocess.run(
                ["cp", "-c", str(src.absolute()), str(dest.absolute())], check=True, capture_output=True
            )
        except (OSError, subprocess.CalledProcessError):
            shutil.copy2(src, dest)
    else:
        shutil.copy2(src, dest)
    dest.chmod(0o600)


@contextmanager
def shadow_lock(directory):
    """Always acquired after the archive lock when both are needed."""
    path = directory / ".shadow.lock"
    while True:
        directory.mkdir(parents=True, exist_ok=True, mode=0o700)
        try:
            handle = path.open("a+b")
        except FileNotFoundError:
            continue
        with handle:
            fcntl.flock(handle, fcntl.LOCK_EX)
            # A purge may have unlinked the lock while this process waited.
            try:
                if path.stat().st_ino != os.fstat(handle.fileno()).st_ino:
                    continue
            except FileNotFoundError:
                continue
            try:
                yield
            finally:
                if directory.exists() and list(directory.iterdir()) == [path]:
                    path.unlink(missing_ok=True)
            return


def _stat(path, prefix):
    try:
        stat = path.stat()
    except FileNotFoundError:
        return {}
    return {
        prefix + "_ino": stat.st_ino,
        prefix + "_size": stat.st_size,
        prefix + "_mtime_ns": stat.st_mtime_ns,
        prefix + "_ctime_ns": stat.st_ctime_ns,
    }


def _source_state(path):
    with path.open("rb") as stream:
        salt = stream.read(SALT_SIZE)
    return {**_stat(path, "src"), "salt": salt.hex()}


class _CheckpointRace(Exception):
    pass


class IncrementalShadowStore:
    def __init__(self, shadow_dir: Path):
        self.shadow_dir = Path(shadow_dir).resolve()
        self.shadow_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.shadow_dir.chmod(0o700)
        self._keys: dict[tuple[str, bytes], tuple[bytes, bytes]] = {}
        self._key32: bytes | None = None

    def sync_db(self, src_db: Path, rel_name: str, key32: bytes) -> ShadowSyncResult:
        with shadow_lock(self.shadow_dir):
            for _ in range(3):
                try:
                    return self._sync(src_db, rel_name, key32)
                except _CheckpointRace:
                    continue
            raise RuntimeError("Database changed during snapshot")

    def _sync(self, src_db, rel_name, key32):
        dest = self.shadow_dir / rel_name
        if (
            Path(rel_name).is_absolute()
            or ".." in Path(rel_name).parts
            or not dest.resolve().is_relative_to(self.shadow_dir)
            or dest.resolve() == src_db.resolve()
        ):
            raise ValueError("Expected a relative path inside the shadow directory")
        dest.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        base = Path(str(dest) + ".base")
        tags = Path(str(dest) + ".hmacs.bin")
        wal_src = Path(str(src_db) + "-wal")
        meta = Path(str(dest) + ".meta.json")
        try:
            previous = json.loads(meta.read_text())
        except (FileNotFoundError, ValueError):
            previous = {}
        state = _source_state(src_db)
        wal_state = _stat(wal_src, "wal")
        salt = bytes.fromhex(state["salt"])
        size = state["src_size"]
        if not size or size % PAGE_SIZE:
            raise ValueError("Incomplete SQLCipher database")
        total = size // PAGE_SIZE
        if self._key32 != key32:
            self._keys.clear()
            self._key32 = key32
        if (rel_name, salt) not in self._keys:
            keys = derive_keys(key32, salt)
            # A metadata hit alone cannot authenticate a new caller's key.
            with src_db.open("rb") as src:
                _authenticate(src.read(PAGE_SIZE), 1, keys[1])
            self._keys[rel_name, salt] = keys
        keys = self._keys[rel_name, salt]
        reusable = (
            previous.get("source") == state
            and base.is_file()
            and tags.is_file()
            and base.stat().st_size == size
            and tags.stat().st_size == SALT_SIZE + total * HMAC_SIZE
        )
        if reusable and previous.get("wal") == wal_state and dest.is_file():
            return ShadowSyncResult(total, 0, total, 0, dest)
        with TemporaryDirectory(dir=self.shadow_dir) as staging:
            stage = Path(staging)
            snapshot = stage / "source"
            wal = stage / "wal"
            if not reusable:
                _copy(src_db, snapshot)
            if wal_state:
                try:
                    _copy(wal_src, wal)
                except FileNotFoundError as exc:
                    raise _CheckpointRace from exc
            if wal_state != _stat(wal_src, "wal") or state != _source_state(src_db):
                raise _CheckpointRace
            decrypted = 0
            updated = base
            if not reusable:
                with snapshot.open("rb") as source:
                    if source.read(SALT_SIZE) != salt or snapshot.stat().st_size != size:
                        raise _CheckpointRace
                cached = b""
                if dest.is_file() and tags.is_file() and base.is_file():
                    data = tags.read_bytes()
                    base_size = base.stat().st_size
                    if (
                        data[:SALT_SIZE] == salt
                        and base_size % PAGE_SIZE == 0
                        and len(data) == SALT_SIZE + base_size // PAGE_SIZE * HMAC_SIZE
                    ):
                        cached = data[SALT_SIZE:]
                updated = stage / "base"
                if cached:
                    _copy(base, updated)
                else:
                    updated.touch(mode=0o600)
                new_tags = bytearray(salt)
                with snapshot.open("rb") as source, updated.open("r+b") as out:
                    for pgno in range(1, total + 1):
                        page = source.read(PAGE_SIZE)
                        tag = page[_TAG:]
                        new_tags.extend(tag)
                        i = (pgno - 1) * HMAC_SIZE
                        if hmac.compare_digest(cached[i : i + HMAC_SIZE], tag):
                            # A modified ciphertext may still carry its old, cached tag.
                            _authenticate(page, pgno, keys[1])
                            continue
                        out.seek((pgno - 1) * PAGE_SIZE)
                        out.write(verify_and_decrypt_page(page, pgno, *keys))
                        decrypted += 1
                    out.truncate(size)
                tag_file = stage / "tags"
                tag_file.write_bytes(new_tags)
                tag_file.chmod(0o600)

            pages, final_size = parse_committed_wal_frames(wal.read_bytes()) if wal.exists() else ({}, None)
            readable = stage / "readable"
            _copy(updated, readable)
            if final_size is not None:
                if not all(p in pages for p in range(total + 1, final_size + 1)):
                    raise ValueError("Missing pages in WAL snapshot")
                with readable.open("r+b") as out:
                    for pgno, page in pages.items():
                        out.seek((pgno - 1) * PAGE_SIZE)
                        out.write(verify_and_decrypt_page(page, pgno, *keys))
                    out.truncate(final_size * PAGE_SIZE)

            # A crash between replacements must leave a cache miss, never stale tags.
            metadata = stage / "meta"
            metadata.write_text(json.dumps({"source": state, "wal": wal_state}))
            metadata.chmod(0o600)
            meta.unlink(missing_ok=True)
            if not reusable:
                tags.unlink(missing_ok=True)
                updated.replace(base)
                tag_file.replace(tags)
            readable.replace(dest)
            metadata.replace(meta)
            return ShadowSyncResult(total, decrypted, total - decrypted, len(pages), dest)


def encrypt_page(
    plain_page: bytes,
    pgno: int,
    enc_key: bytes,
    hmac_key: bytes,
    *,
    salt: bytes = b"",
    iv: bytes | None = None,
) -> bytes:
    start = _start(plain_page, pgno)
    if start and len(salt) != SALT_SIZE:
        raise ValueError("Page one requires a 16-byte salt")
    iv = os.urandom(IV_SIZE) if iv is None else iv
    cipher = Cipher(algorithms.AES256(enc_key), modes.CBC(iv)).encryptor()
    body = cipher.update(plain_page[start:_END]) + cipher.finalize() + iv
    return (salt if start else b"") + body + _tag(body, pgno, hmac_key)


def encrypt_db_file(plain_db: Path, out_db: Path, key32: bytes, *, salt: bytes | None = None) -> bytes:
    salt = os.urandom(SALT_SIZE) if salt is None else salt
    keys = derive_keys(key32, salt)
    with plain_db.open("rb") as source:
        header = source.read(21)
        if (
            not header.startswith(_HEADER)
            or header[16:18] != struct.pack(">H", PAGE_SIZE)
            or header[20:21] != bytes([RESERVE_SIZE])
        ):
            raise ValueError("SQLite input must use 4096-byte pages with 80 reserved bytes")
        source.seek(0)
        out_db.parent.mkdir(parents=True, exist_ok=True)
        with out_db.open("wb") as dest:
            for n, page in enumerate(iter(lambda: source.read(PAGE_SIZE), b""), 1):
                dest.write(encrypt_page(page, n, *keys, salt=salt))
    return salt


def build_encrypted_wal(
    committed_txns: list[tuple[dict[int, bytes], int]],
    enc_key: bytes,
    hmac_key: bytes,
    *,
    salt: bytes,
    wal_salt1: int = 0x11223344,
    wal_salt2: int = 0x55667788,
    uncommitted_frames: list[tuple[int, bytes]] = (),
    big_endian: bool = False,
) -> bytes:
    header = struct.pack(
        ">6I", _WAL_MAGIC + int(big_endian), _WAL_VERSION, PAGE_SIZE, 0, wal_salt1, wal_salt2
    )
    checksum = wal_checksum(header, 0, 0, big_endian=big_endian)
    wal = bytearray(header + struct.pack(">II", *checksum))

    def append(pgno: int, plain: bytes, end: int) -> None:
        nonlocal checksum
        frame = struct.pack(">4I", pgno, end, wal_salt1, wal_salt2)
        page = encrypt_page(plain, pgno, enc_key, hmac_key, salt=salt)
        checksum = wal_checksum(frame[:8] + page, *checksum, big_endian=big_endian)
        wal.extend(frame + struct.pack(">II", *checksum) + page)

    for pages, size in committed_txns:
        if not pages or size <= 0:
            raise ValueError("A commit requires frames and a positive database size")
        for i, (pgno, page) in enumerate(pages.items(), 1):
            append(pgno, page, size if i == len(pages) else 0)
    for pgno, page in uncommitted_frames:
        append(pgno, page, 0)
    return bytes(wal)
