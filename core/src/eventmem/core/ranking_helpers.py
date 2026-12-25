"""Pure helpers for memory ranking: device locks, recency boost, rerank text."""

from __future__ import annotations

import re
import threading
from collections.abc import Callable, Iterator
from contextlib import contextmanager, suppress
from datetime import date, datetime
from math import inf

__all__ = [
    "device_lock_pair",
    "format_rerank_document",
    "recency_rrf_boost",
    "serialized_inference",
]

_SECONDS_PER_DAY = 86400.0
_MAX_SPEAKER_CHARS = 24

_TIMESTAMP_RE = re.compile(
    r"""
    (?P<year>\d{4}) (?P<dash>-?) (?P<month>\d{2}) (?P=dash) (?P<day>\d{2})
    (?:
        [Tt\ ] (?P<hour>\d{2})
        (?: (?P<colon>:?) (?P<minute>\d{2})
            (?: (?P=colon) (?P<second>\d{2}) (?: [.,] (?P<fraction>\d+) )? )?
        )?
        (?: [Zz] | (?P<offset_hour>[+-]\d{2}) (?: :? (?P<offset_minute>[0-5]\d) )? )?
    )?
    """,
    re.ASCII | re.VERBOSE,
)
_DATE_PREFIX_RE = re.compile(r"^\d{4}-\d{2}-\d{2}(?=$|\s|\||[Tt]\d)", re.ASCII)
_HEADER_RE = re.compile(r"^\[([^\]]+)\]")


def device_lock_pair(
    embed_device: str, rerank_device: str
) -> tuple[threading.Lock, threading.Lock]:
    """Return (embed_lock, rerank_lock), one shared lock if either uses MPS."""
    if _is_mps(embed_device) or _is_mps(rerank_device):
        shared = threading.Lock()
        return shared, shared
    return threading.Lock(), threading.Lock()


@contextmanager
def serialized_inference(
    lock: threading.Lock, *, sync_fn: Callable[[], None] | None = None
) -> Iterator[None]:
    """Hold lock for the body, then run sync_fn before releasing it.

    Errors from sync_fn are suppressed so cleanup never masks the body outcome.
    The lock is not reentrant: do not nest calls that share a lock.
    """
    with lock:
        try:
            yield
        finally:
            if callable(sync_fn):
                with suppress(Exception):
                    sync_fn()


def recency_rrf_boost(
    item_ts: str | None,
    now_ts: str | None,
    *,
    half_life_days: float = 7.0,
    max_boost: float = 0.0020,
) -> float:
    """Return an exponentially decaying recency boost in [0.0, max_boost]."""
    if not item_ts or not now_ts:
        return 0.0
    if not (0 < max_boost < inf and 0 < half_life_days < inf):
        return 0.0
    item_dt = _parse_timestamp(item_ts)
    now_dt = _parse_timestamp(now_ts)
    if item_dt is None or now_dt is None:
        return 0.0
    age_days = (now_dt - item_dt).total_seconds() / _SECONDS_PER_DAY
    if age_days <= 0.0:
        return float(max_boost)
    return float(max_boost * (0.5 ** (age_days / half_life_days)))


def format_rerank_document(
    text: str,
    *,
    occurred_at: str | None = None,
    speaker: str | None = None,
    max_chars: int = 600,
) -> str:
    """Prefix text with a compact [date | speaker] header, within max_chars."""
    text = str(text or "").strip()
    if not text or max_chars <= 0:
        return ""
    existing = _HEADER_RE.match(text)
    if existing and _date_prefix(existing[1]):
        return text[:max_chars]
    parts = [part for part in (_date_prefix(occurred_at), _clean_speaker(speaker)) if part]
    header = f"[{' | '.join(parts)}] " if parts else ""
    if len(header) >= max_chars:
        return text[:max_chars]
    return header + text[: max_chars - len(header)]


def _is_mps(device: str) -> bool:
    name = str(device or "").strip().lower()
    return name == "mps" or name.startswith("mps:")


def _parse_timestamp(value: str) -> datetime | None:
    """Parse an ISO-8601 calendar timestamp, treating naive values as UTC.

    fromisoformat() differs between Python versions and lets some malformed
    strings through, so it is only given a canonical form.
    """
    match = _TIMESTAMP_RE.fullmatch(str(value).strip())
    if match is None:
        return None
    part = match.groupdict("00")
    offset_hour = match["offset_hour"] or "+00"
    fraction = part["fraction"][:6].ljust(6, "0")
    try:
        return datetime.fromisoformat(
            f"{part['year']}-{part['month']}-{part['day']}"
            f"T{part['hour']}:{part['minute']}:{part['second']}.{fraction}"
            f"{offset_hour}:{part['offset_minute']}"
        )
    except ValueError:
        return None


def _date_prefix(occurred_at: str | None) -> str:
    match = _DATE_PREFIX_RE.match(str(occurred_at or "").strip())
    if not match:
        return ""
    try:
        date.fromisoformat(match[0])
    except ValueError:
        return ""
    return match[0]


def _clean_speaker(speaker: str | None) -> str:
    # rstrip: truncation can land just after an inner space.
    return " ".join(str(speaker or "").split())[:_MAX_SPEAKER_CHARS].rstrip()
