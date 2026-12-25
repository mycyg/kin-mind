"""Memory sleep: tidy what is redundant, propose what could be said once, lose nothing silently.

Three layers, cheapest first. Layer 1 needs neither model nor vectors: expired temporary items
and exact duplicates. Layer 2 merges near-duplicates by cosine similarity. Layer 3 hands related
items to an optional `synthesize_fn` and only proposes the result.

The caller owns the live items. A run copies what should leave into `mind_sleep_archive`, where
it can be restored, and reports the ids; removing them from the live store, or storing a
synthesis, is up to the caller. Members of a synthesis are therefore kept, never archived.

Functions that write are atomic. They commit only when the caller has no transaction open;
inside a caller's transaction the commit stays with the caller.
"""

from __future__ import annotations

import json
import logging
import math
import sqlite3
import time
import unicodedata
import uuid
from collections import defaultdict
from collections.abc import Callable, Iterable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

_SCHEMA = (
    """CREATE TABLE IF NOT EXISTS mind_sleep_archive(
 archive_id TEXT PRIMARY KEY, original_id TEXT NOT NULL, content TEXT NOT NULL,
 source_ids_json TEXT NOT NULL, reason TEXT NOT NULL, merged_into TEXT,
 archived_at TEXT NOT NULL, expires_at TEXT NOT NULL, restored_at TEXT)""",
    "CREATE INDEX IF NOT EXISTS mind_sleep_archive_original ON mind_sleep_archive(original_id)",
    """CREATE TABLE IF NOT EXISTS mind_sleep_runs(
 run_id TEXT PRIMARY KEY, mode TEXT NOT NULL, examined INT, archived INT, synthesized INT,
 started_at TEXT NOT NULL, finished_at TEXT NOT NULL)""",
)

log = logging.getLogger(__name__)

SynthesizeFn = Callable[[list[dict]], dict | None]


@contextmanager
def _atomic(conn: sqlite3.Connection) -> Iterator[None]:
    # An outermost savepoint commits on RELEASE; a nested one leaves that to the caller.
    conn.execute("SAVEPOINT kin_sleep")
    try:
        yield
        conn.execute("RELEASE kin_sleep")
    except BaseException:
        if conn.in_transaction:
            conn.execute("ROLLBACK TO kin_sleep")
            conn.execute("RELEASE kin_sleep")
        raise


def _fetch(conn: sqlite3.Connection, sql: str, params: tuple = ()) -> list[tuple]:
    cursor = conn.cursor()
    cursor.row_factory = None  # plain tuples, whatever row factory the connection carries
    return cursor.execute(sql, params).fetchall()


def ensure_sleep_schema(conn: sqlite3.Connection) -> None:
    with _atomic(conn):
        for statement in _SCHEMA:
            conn.execute(statement)


@dataclass(slots=True)
class _Memory:
    item: dict
    id: str
    content: str
    source_ids: list[str]
    text: str  # normalized content
    anchor: str | None  # the day it was said
    permanent: bool
    expires_at: datetime | None
    rank: tuple[float, int, str]
    unit: list[float] | None = None  # computed only for layer 1 survivors


def _moment(value: object) -> datetime | None:
    """An aware datetime (UTC when no offset is given), or None when it cannot be read."""
    try:
        parsed = datetime.fromisoformat(value)
    except (TypeError, ValueError):
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


def _anchor(sent_at: str | None) -> str | None:
    if sent_at is None:
        return None
    sent = _moment(sent_at)
    # An unreadable date is still not "no date": it only matches itself.
    return sent.date().isoformat() if sent else f"unreadable:{sent_at}"


def _unit(embedding: Iterable[float] | None) -> list[float] | None:
    try:
        vector = [float(value) for value in embedding]
    except (TypeError, ValueError, OverflowError):
        return None
    length = math.hypot(*vector)
    return [value / length for value in vector] if math.isfinite(length) and length > 0 else None


def _cosine(a: _Memory, b: _Memory) -> float | None:
    """None when the two cannot be compared: a vector is missing or their dimensions differ."""
    if a.unit is None or b.unit is None or len(a.unit) != len(b.unit):
        return None
    # Rounded so that float noise does not decide which side of a threshold a pair is on.
    return round(math.sumprod(a.unit, b.unit), 12)


def _memory(item: dict) -> _Memory:
    item_id, content, sources = item.get("id"), item.get("content"), item.get("source_ids")
    if not isinstance(item_id, str) or not isinstance(content, str):
        raise ValueError("every item needs a text id and content")  # noqa: TRY004
    if not isinstance(sources, (list, tuple, set, frozenset)) or not all(isinstance(s, str) for s in sources):
        raise ValueError(f"source_ids of {item_id!r} must be a list of ids")
    permanent = item.get("durability") != "temporary"
    return _Memory(
        item=item,
        id=item_id,
        content=content,
        source_ids=list(sources),
        text=" ".join(unicodedata.normalize("NFC", content).lower().split()),
        anchor=_anchor(item.get("sent_at")),
        permanent=permanent,
        expires_at=None if permanent else _moment(item.get("expires_at")),
        rank=(item.get("importance") or 0.0, item.get("access_count") or 0, item_id),
    )


def _synthesize(
    ranked: list[_Memory], synthesize_fn: SynthesizeFn, low: float, high: float, batch_size: int
) -> list[dict]:
    """Proposals for groups related to a common memory with cosine in `[low, high)`.

    `synthesize_fn` receives whole items, `sent_at` included, because related memories may come
    from different days. A group it declines or fails on is skipped.
    """
    proposals = []
    waiting = ranked
    while waiting:
        lead, *waiting = waiting
        related = []
        for memory in waiting:
            cosine = _cosine(lead, memory)
            if cosine is not None and low <= cosine < high:
                related.append(memory)
                if len(related) == batch_size - 1:
                    break
        if not related:
            continue
        cluster = [lead, *related]
        member_ids = [memory.id for memory in cluster]
        waiting = [memory for memory in waiting if memory.id not in member_ids]
        try:
            draft = synthesize_fn([dict(memory.item) for memory in cluster])
        except Exception as exc:  # noqa: BLE001 - one bad answer must not cost the whole cycle
            log.warning("synthesis of %d memories failed: %s", len(cluster), type(exc).__name__)
            continue
        content = draft.get("content") if isinstance(draft, dict) else None
        if not isinstance(content, str) or not content.strip():
            continue
        durability = draft.get("durability")
        if durability not in ("permanent", "temporary"):
            durability = "permanent" if any(memory.permanent for memory in cluster) else "temporary"
        proposals.append({
            "content": content,
            "durability": durability,
            # Taken from the members, never from the model: evidence is neither lost nor invented.
            "source_ids": list(dict.fromkeys(s for memory in cluster for s in memory.source_ids)),
            "member_ids": member_ids,
        })
    return proposals


def _plan(
    items: Iterable[dict],
    now: datetime,
    similarity_threshold: float,
    llm_low: float,
    llm_batch_size: int,
    synthesize_fn: SynthesizeFn | None,
) -> dict:
    if not 0 < similarity_threshold <= 1:
        raise ValueError("similarity_threshold must be in (0, 1]")
    if llm_batch_size < 2:
        raise ValueError("llm_batch_size must be at least 2")
    memories = [_memory(item) for item in items]
    if len({memory.id for memory in memories}) != len(memories):
        raise ValueError("item ids must be unique")  # or an item could be archived into itself

    archive: dict[str, tuple[str, str | None]] = {}
    exact = {}
    for memory in sorted(memories, key=lambda m: m.rank, reverse=True):
        if memory.expires_at is not None and memory.expires_at <= now:
            archive[memory.id] = ("expired", None)
            continue
        survivor = exact.setdefault((memory.anchor, memory.text), memory)
        if survivor is not memory:
            archive[memory.id] = ("exact_duplicate", survivor.id)

    # Only compare against higher-ranked survivors, never through a chain of neighbours.
    groups = defaultdict(list)
    ranked = []
    for memory in exact.values():
        memory.unit = _unit(memory.item.get("embedding"))
        if memory.unit is None:
            continue
        group = groups[memory.anchor, len(memory.unit)]
        for survivor in group:
            if _cosine(survivor, memory) >= similarity_threshold:
                archive[memory.id] = ("near_duplicate", survivor.id)
                break
        else:
            group.append(memory)
            ranked.append(memory)
    # A layer 1 survivor may itself be merged in layer 2: point at the memory that is really kept.
    for memory_id, (reason, target) in archive.items():
        while target in archive:
            target = archive[target][1]
        archive[memory_id] = (reason, target)

    return {
        "examined": len(memories),
        "archive_proposed": [
            {
                "original_id": memory.id,
                "content": memory.content,
                "source_ids": memory.source_ids,
                "reason": archive[memory.id][0],
                "merged_into": archive[memory.id][1],
            }
            for memory in memories if memory.id in archive
        ],
        "synthesis_proposed": (
            _synthesize(ranked, synthesize_fn, llm_low, similarity_threshold, llm_batch_size)
            if synthesize_fn else []
        ),
        "kept_ids": [memory.id for memory in memories if memory.id not in archive],
    }


def _now(now_iso: str | None) -> datetime:
    if now_iso is None:
        return datetime.now(timezone.utc)
    now = _moment(now_iso)
    if now is None:
        raise ValueError(f"now_iso must be an ISO 8601 timestamp, got {now_iso!r}")
    return now.astimezone(timezone.utc)


def preview_sleep_cycle(
    conn: sqlite3.Connection,
    items: Iterable[dict],
    *,
    now_iso: str | None = None,
    similarity_threshold: float = 0.95,
    llm_low: float = 0.75,
    llm_batch_size: int = 20,
    synthesize_fn: SynthesizeFn | None = None,
) -> dict:
    """What `run_sleep_cycle` would do with these items. `conn` is not used, so nothing is written."""
    return _plan(items, _now(now_iso), similarity_threshold, llm_low, llm_batch_size, synthesize_fn)


def run_sleep_cycle(
    conn: sqlite3.Connection,
    items: Iterable[dict],
    *,
    now_iso: str | None = None,
    retention_days: int = 30,
    similarity_threshold: float = 0.95,
    llm_low: float = 0.75,
    llm_batch_size: int = 20,
    synthesize_fn: SynthesizeFn | None = None,
) -> dict:
    """Archive what the plan proposes and log the run, together or not at all.

    Returns the preview's keys plus `run_id`, the counts `archived` and `synthesized`, and an
    `archive_id` on every archived entry. An identical, still-restorable archive is reused.
    No transaction of ours is open while `synthesize_fn` runs.
    """
    if retention_days < 0:
        raise ValueError("retention_days cannot be negative")
    now = _now(now_iso)
    started = time.monotonic()
    plan = _plan(items, now, similarity_threshold, llm_low, llm_batch_size, synthesize_fn)
    now_text, expires_text = now.isoformat(), (now + timedelta(days=retention_days)).isoformat()
    run_id = "sleep_" + uuid.uuid4().hex
    archived, synthesized = 0, len(plan["synthesis_proposed"])
    still_restorable = (
        "original_id=? AND content=? AND source_ids_json=? AND reason=? AND merged_into IS ?"
        " AND restored_at IS NULL AND expires_at>?"
    )
    with _atomic(conn):
        for entry in plan["archive_proposed"]:
            entry["archive_id"] = "archive_" + uuid.uuid4().hex
            payload = (entry["original_id"], entry["content"], json.dumps(entry["source_ids"]),
                       entry["reason"], entry["merged_into"])
            copy = (*payload, now_text)
            added = conn.execute(
                "INSERT INTO mind_sleep_archive(archive_id,original_id,content,source_ids_json,reason,"
                "merged_into,archived_at,expires_at) SELECT ?,?,?,?,?,?,?,?"
                f" WHERE NOT EXISTS (SELECT 1 FROM mind_sleep_archive WHERE {still_restorable})",
                (entry["archive_id"], *payload, now_text, expires_text, *copy),
            ).rowcount
            archived += added
            if not added:
                [(entry["archive_id"],)] = _fetch(
                    conn, f"SELECT archive_id FROM mind_sleep_archive WHERE {still_restorable} LIMIT 1", copy
                )
        finished = now + timedelta(seconds=time.monotonic() - started)
        conn.execute(
            "INSERT INTO mind_sleep_runs(run_id,mode,examined,archived,synthesized,started_at,finished_at)"
            " VALUES(?,?,?,?,?,?,?)",
            (run_id, "run", plan["examined"], archived, synthesized, now_text, finished.isoformat()),
        )
    return {"run_id": run_id, **plan, "archived": archived, "synthesized": synthesized}


def restore_archived(conn: sqlite3.Connection, archive_id: str) -> dict | None:
    """Return an unexpired archive once, marking it restored in the same statement."""
    now = _now(None).isoformat()
    with _atomic(conn):
        rows = _fetch(
            conn,
            "UPDATE mind_sleep_archive SET restored_at=? WHERE archive_id=? AND restored_at IS NULL AND expires_at>?"
            " RETURNING original_id,content,source_ids_json,reason,merged_into,archived_at,restored_at",
            (now, archive_id, now),
        )
    if not rows:
        return None
    original_id, content, source_ids, reason, merged_into, archived_at, restored_at = rows[0]
    return {
        "archive_id": archive_id,
        "id": original_id,
        "content": content,
        "source_ids": json.loads(source_ids),
        "reason": reason,
        "merged_into": merged_into,
        "archived_at": archived_at,
        "restored_at": restored_at,
    }


def erase_sleep_records(conn: sqlite3.Connection, source_ids: Iterable[str]) -> int:
    """Permanently delete every archive copy of, or derived from, these ids, restored or not."""
    if isinstance(source_ids, str):  # would be read as single characters and erase nothing
        raise TypeError("source_ids must be a collection of ids, not one string")
    with _atomic(conn):
        return conn.execute(
            "DELETE FROM mind_sleep_archive WHERE original_id IN (SELECT value FROM json_each(:erased))"
            " OR EXISTS (SELECT 1 FROM json_each(source_ids_json)"
            " WHERE value IN (SELECT value FROM json_each(:erased)))",
            {"erased": json.dumps(list(source_ids))},
        ).rowcount
