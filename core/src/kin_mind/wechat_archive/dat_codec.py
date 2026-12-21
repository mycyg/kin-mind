"""Pure-Python read-only WeChat .dat image decoding and validation (in-memory only)."""

from __future__ import annotations

import hashlib
import re
import struct
from collections.abc import Sequence
from io import BytesIO
from pathlib import Path
from struct import unpack_from

from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes

_V1_MAGIC = b"\x07\x08V1\x08\x07"
_V2_MAGIC = b"\x07\x08V2\x08\x07"
_V1_KEY = b"cfcd208495d565ef"
_KVCOMM_KEY_RE = re.compile(r"^key_(\d+)_.*\.statistic$")
_ACCT_SUFFIX_RE = re.compile(r"_[0-9a-fA-F]{4,}$")

# Process-local memory cache keyed by resolved root directory; never persisted or logged.
_KEY_CACHE: dict[Path, tuple[bytes | None, int | None]] = {}

_XOR_TABLES: dict[int, bytes] = {}


def _xor_bytes(data: bytes, mask: int) -> bytes:
    if not data or mask == 0:
        return data
    table = _XOR_TABLES.get(mask)
    if table is None:
        table = bytes(i ^ mask for i in range(256))
        _XOR_TABLES[mask] = table
    return data.translate(table)


def is_plain_image(data: bytes) -> tuple[bool, str | None]:
    if data.startswith(b"\xff\xd8\xff"):
        return True, "image/jpeg"
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return True, "image/png"
    if data.startswith(b"RIFF") and data[8:12] == b"WEBP":
        return True, "image/webp"
    if data.startswith((b"GIF87a", b"GIF89a")):
        return True, "image/gif"
    return False, None


def readable_image(data: bytes) -> str | None:
    plain, mime = is_plain_image(data)
    if not plain:
        return None
    try:
        from PIL import Image
    except ImportError:
        if len(data) < 4096:
            return None
        complete = {
            "image/jpeg": data.endswith(b"\xff\xd9"),
            "image/png": data.endswith(b"IEND\xaeB\x60\x82"),
            "image/gif": data.endswith(b";"),
            "image/webp": len(data) >= 12 and unpack_from("<I", data, 4)[0] + 8 == len(data),
        }
        return mime if complete[mime] else None
    try:
        with Image.open(BytesIO(data)) as image:
            image.load()
            if min(image.size) >= 128 or (min(image.size) > 1 and len(data) >= 4096):
                return mime
    except (OSError, ValueError, SyntaxError, Image.DecompressionBombError):
        return None
    return None


def _magic_kind(prefix: bytes) -> str | None:
    if prefix.startswith(b"\xff\xd8\xff"):
        return "jpeg"
    if prefix.startswith(b"\x89PNG\r\n\x1a\n"):
        return "png"
    if prefix.startswith((b"GIF87a", b"GIF89a")):
        return "gif"
    if prefix.startswith(b"RIFF") and prefix[8:12] == b"WEBP":
        return "webp"
    if prefix.startswith(b"wxgf"):
        return "wxgf"
    return None


def _discover_kvcomm(paths: Sequence[Path]) -> tuple[Path | None, list[str], list[str]]:
    """Find read-only kvcomm statistic key codes and candidate account directory identifiers."""
    kv_dir: Path | None = None
    codes: list[str] = []
    accounts: list[str] = []
    seen_dirs: set[Path] = set()
    seen_accts: set[str] = set()

    def add_account(name: str) -> None:
        if not name or name in {"msg", "attach", "Img", "db_storage", "xwechat_files", "kvcomm"}:
            return
        stripped = _ACCT_SUFFIX_RE.sub("", name)
        for cand in (stripped, name):
            if cand and cand not in seen_accts:
                seen_accts.add(cand)
                accounts.append(cand)

    for raw in paths:
        try:
            cur = raw.resolve()
        except OSError:
            continue
        parts = cur.parts
        for i, part in enumerate(parts):
            if part in {"msg", "db_storage"} and i > 0:
                add_account(parts[i - 1])
            elif part == "xwechat_files" and i + 1 < len(parts):
                add_account(parts[i + 1])
        chain = [cur if cur.is_dir() else cur.parent, *list(cur.parents)[:6]]
        for parent in chain:
            if parent in seen_dirs:
                continue
            seen_dirs.add(parent)
            candidate = parent / "kvcomm"
            if candidate.is_dir():
                found = []
                try:
                    for child in sorted(candidate.iterdir()):
                        m = _KVCOMM_KEY_RE.match(child.name)
                        if m:
                            found.append(m.group(1))
                except OSError:
                    continue
                if found:
                    kv_dir = candidate
                    codes = list(dict.fromkeys(found))
                    break
        if kv_dir is not None:
            break
    return kv_dir, codes, accounts


def _candidate_v2_keys(kv_dir: Path | None, codes: Sequence[str], accounts: Sequence[str]) -> list[bytes]:
    keys: list[bytes] = []
    seen: set[bytes] = set()
    if kv_dir is not None:
        cached = _KEY_CACHE.get(kv_dir)
        if cached and cached[0]:
            keys.append(cached[0])
            seen.add(cached[0])
    for code in codes:
        for acct in accounts:
            for combined in (code + acct, acct + code):
                derived = hashlib.md5(combined.encode("utf-8"), usedforsecurity=False).hexdigest()[:16].encode("ascii")
                if derived not in seen:
                    seen.add(derived)
                    keys.append(derived)
    return keys


def _decrypt_aes_prefix(raw: bytes, aes_sz: int, key: bytes) -> tuple[bytes | None, str | None]:
    if aes_sz == 0:
        return b"", None
    aligned = (aes_sz // 16 + 1) * 16
    end = 15 + aligned
    if end > len(raw):
        return None, None
    decryptor = Cipher(algorithms.AES128(key), modes.ECB()).decryptor()
    plain = decryptor.update(raw[15:end]) + decryptor.finalize()
    pad = plain[-1]
    if not (1 <= pad <= 16 and plain[-pad:] == bytes([pad]) * pad):
        return None, None
    unpadded = plain[:-pad]
    if len(unpadded) != aes_sz:
        return None, None
    kind = _magic_kind(unpadded)
    if not kind:
        return None, None
    return unpadded, kind


def _infer_tail_xor(
    head: bytes,
    middle: bytes,
    tail: bytes,
    kind: str,
    cached_xor: int | None,
) -> tuple[bytes | None, str | None, int | None]:
    if not tail:
        assembled = head + middle
        mime = readable_image(assembled)
        return (assembled, mime, 0) if mime else (None, None, None)

    tried: set[int] = set()

    def attempt(mask: int) -> tuple[bytes | None, str | None, int | None]:
        if mask in tried or not (0 <= mask <= 255):
            return None, None, None
        tried.add(mask)
        assembled = head + middle + _xor_bytes(tail, mask)
        mime = readable_image(assembled)
        return (assembled, mime, mask) if mime else (None, None, None)

    if cached_xor is not None:
        res = attempt(cached_xor)
        if res[0] is not None:
            return res

    window = tail[-min(len(tail), 8192) :]
    candidates: list[int] = []

    if kind == "jpeg" and len(window) >= 2:
        # Check exact end first, then scan backward for FF D9 EOI marker.
        for idx in range(len(window) - 2, -1, -1):
            k0 = window[idx] ^ 0xFF
            if (window[idx + 1] ^ k0) == 0xD9:
                if k0 not in tried:
                    candidates.append(k0)
                if len(candidates) >= 8:
                    break
    elif kind == "png" and len(window) >= 8:
        iend = b"IEND\xaeB\x60\x82"
        for idx in range(len(window) - 8, -1, -1):
            k = window[idx + 7] ^ 0x82
            if all((window[idx + j] ^ k) == iend[j] for j in range(8)):
                candidates.append(k)
                break
    elif kind == "gif" and window:
        for idx in range(len(window) - 1, max(-1, len(window) - 65), -1):
            candidates.append(window[idx] ^ 0x3B)
            if len(candidates) >= 4:
                break

    for mask in candidates:
        res = attempt(mask)
        if res[0] is not None:
            return res

    # Fallback: try 0 (no XOR) or if small tail/webp try cached/common masks.
    res = attempt(0)
    if res[0] is not None:
        return res
    return None, None, None


def _decode_v4(raw: bytes, search_paths: Sequence[Path]) -> tuple[bytes | None, str | None]:
    if len(raw) < 16:
        return None, None
    is_v1 = raw.startswith(_V1_MAGIC)
    is_v2 = raw.startswith(_V2_MAGIC)
    if not (is_v1 or is_v2):
        return None, None
    aes_sz, xor_sz = struct.unpack_from("<LL", raw, 6)
    aligned = (aes_sz // 16 + 1) * 16 if aes_sz > 0 else 0
    end = 15 + aligned
    if end > len(raw) or xor_sz > len(raw) - end:
        return None, None
    middle = raw[end : len(raw) - xor_sz]
    tail = raw[len(raw) - xor_sz :] if xor_sz > 0 else b""

    kv_dir: Path | None = None
    cached_xor: int | None = None
    if is_v1:
        keys = [_V1_KEY]
    else:
        kv_dir, codes, accounts = _discover_kvcomm(search_paths)
        keys = _candidate_v2_keys(kv_dir, codes, accounts)
        if kv_dir is not None and kv_dir in _KEY_CACHE:
            cached_xor = _KEY_CACHE[kv_dir][1]

    for key in keys:
        head, kind = _decrypt_aes_prefix(raw, aes_sz, key)
        if head is None:
            continue
        if kind is None:
            # aes_sz == 0; determine kind from middle or tail.
            kind = _magic_kind(middle[:16]) or "jpeg"
        if kind == "wxgf":
            if kv_dir is not None:
                _KEY_CACHE[kv_dir] = (key, cached_xor)
            return None, "wxgf"
        decoded, mime, mask = _infer_tail_xor(head, middle, tail, kind, cached_xor)
        if decoded is not None and mime is not None:
            if kv_dir is not None:
                _KEY_CACHE[kv_dir] = (key, mask)
            return decoded, mime
    return None, None


def _decode_v3_xor(raw: bytes) -> tuple[bytes | None, str | None]:
    if len(raw) < 16:
        return None, None
    signatures = (
        (b"\xff\xd8\xff", None),
        (b"\x89PNG\r\n\x1a\n", None),
        (b"GIF87a", None),
        (b"GIF89a", None),
        (b"RIFF", (8, b"WEBP")),
    )
    for sig, extra in signatures:
        mask = raw[0] ^ sig[0]
        if mask == 0:
            continue
        if all((raw[i] ^ mask) == sig[i] for i in range(len(sig))):
            if extra is not None:
                off, want = extra
                if not all((raw[off + i] ^ mask) == want[i] for i in range(len(want))):
                    continue
            decoded = _xor_bytes(raw, mask)
            mime = readable_image(decoded)
            if mime:
                return decoded, mime
    return None, None


def decode_image_bytes(raw: bytes, *, search_paths: Sequence[Path] = ()) -> tuple[bytes | None, str | None]:
    """Decode plaintext or WeChat V3/V4 .dat bytes in memory. Returns (bytes, mime) or (None, 'wxgf'|None)."""
    if not raw:
        return None, None
    mime = readable_image(raw)
    if mime:
        return raw, mime
    if raw.startswith((_V1_MAGIC, _V2_MAGIC)):
        return _decode_v4(raw, search_paths)
    return _decode_v3_xor(raw)


def decode_image_file(path: Path, *, roots: Sequence[Path] = ()) -> tuple[bytes | None, str | None]:
    """Read and decode a local image or WeChat .dat file in memory, with WXGF -> _t.dat thumbnail fallback."""
    search_paths = [path, *roots]
    raw = path.read_bytes()
    data, mime = decode_image_bytes(raw, search_paths=search_paths)
    if data is not None and mime:
        return data, mime
    if path.suffix.lower() == ".dat" and not path.stem.endswith("_t"):
        thumb = path.with_name(re.sub(r"_(h|W)$", "", path.stem) + "_t.dat")
        if thumb.is_file() and not thumb.is_symlink():
            thumb_raw = thumb.read_bytes()
            t_data, t_mime = decode_image_bytes(thumb_raw, search_paths=[thumb, *roots])
            if t_data is not None and t_mime:
                return t_data, t_mime
    return None, None
