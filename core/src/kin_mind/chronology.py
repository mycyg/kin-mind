"""When something was said is not when it happens: four separate times for one remembered fact.

`sent_at` (+ `sent_tz`) is when the source message was sent. `event_date`, `due_date` and
`completed_date` are what its text says about the world, and each stays empty unless the text
supports it. A plan never carries a completion date, and every fact quotes its source verbatim.

Functions that write are atomic. They commit only when the caller has no transaction open;
inside a caller's transaction the commit stays with the caller.
"""

from __future__ import annotations

import hashlib
import json
import re
import sqlite3
from collections.abc import Iterable, Iterator
from contextlib import contextmanager
from datetime import date, datetime, timedelta, timezone, tzinfo
from zoneinfo import ZoneInfo

STATES = frozenset({"completed", "in-progress", "planned", "unconfirmed"})
DATE_FIELDS = ("event_date", "due_date", "completed_date")
COLUMNS = ("id", "source_id", "sent_at", "sent_tz", "title", "quote", "state", *DATE_FIELDS, "created_at")

RELATIVE_DAYS = {
    "today": 0, "tomorrow": 1, "yesterday": -1,
    "今天": 0, "明天": 1, "后天": 2, "昨天": -1,
}

_SCHEMA = (
    """CREATE TABLE IF NOT EXISTS mind_temporal_facts(
 id TEXT PRIMARY KEY, source_id TEXT NOT NULL, sent_at TEXT NOT NULL, sent_tz TEXT NOT NULL,
 title TEXT NOT NULL, quote TEXT NOT NULL, state TEXT NOT NULL,
 event_date TEXT, due_date TEXT, completed_date TEXT, created_at TEXT NOT NULL)""",
    "CREATE INDEX IF NOT EXISTS mind_temporal_source ON mind_temporal_facts(source_id)",
    "CREATE INDEX IF NOT EXISTS mind_temporal_event ON mind_temporal_facts(event_date)",
    "CREATE INDEX IF NOT EXISTS mind_temporal_due ON mind_temporal_facts(due_date)",
    "CREATE INDEX IF NOT EXISTS mind_temporal_completed ON mind_temporal_facts(completed_date)",
)
_PURGE_TRIGGER = """CREATE TRIGGER IF NOT EXISTS mind_temporal_facts_purge AFTER DELETE ON records
BEGIN DELETE FROM mind_temporal_facts WHERE source_id = OLD.id; END"""

# `date.fromisoformat` alone also accepts `20260105` and `2026-W01-1`.
_DATE = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}")
_OFFSET = re.compile(r"([+-])([01][0-9]|2[0-3]):([0-5][0-9])")
# Files in a tz database that load like zones but do not say where the sender was. `localtime`
# is this machine's own zone, which is exactly the guess this module must not make.
_NOT_A_ZONE = frozenset({"localtime", "posixrules", "factory"})


@contextmanager
def _atomic(conn: sqlite3.Connection) -> Iterator[None]:
    # An outermost savepoint commits on RELEASE; a nested one leaves that to the caller.
    conn.execute("SAVEPOINT kin_chronology")
    try:
        yield
        conn.execute("RELEASE kin_chronology")
    except BaseException:
        if conn.in_transaction:
            conn.execute("ROLLBACK TO kin_chronology")
            conn.execute("RELEASE kin_chronology")
        raise


def _rows(conn: sqlite3.Connection, sql: str, params: tuple = ()) -> list[dict]:
    cursor = conn.cursor()
    cursor.row_factory = None  # the same result whatever row factory the connection carries
    return [dict(zip(COLUMNS, row, strict=True)) for row in cursor.execute(sql, params)]


def ensure_temporal_schema(conn: sqlite3.Connection) -> None:
    """Create the table, its indexes and, when `records` exists, the purge-on-delete trigger.

    Safe to repeat. If `records` is created later, call this again to install the trigger.
    """
    with _atomic(conn):
        for statement in _SCHEMA:
            conn.execute(statement)
        if conn.execute(
            "SELECT 1 FROM sqlite_master m JOIN pragma_table_info(m.name) c"
            " WHERE m.type='table' AND m.name='records' COLLATE NOCASE AND c.name='id' COLLATE NOCASE"
        ).fetchone():
            conn.execute(_PURGE_TRIGGER)


def _calendar_date(value: object, field: str) -> str:
    if not isinstance(value, str) or not _DATE.fullmatch(value):
        raise ValueError(f"{field} must be a YYYY-MM-DD date, got {value!r}")
    try:
        date.fromisoformat(value)
    except ValueError:
        raise ValueError(f"{field} is not a real calendar date: {value!r}") from None
    return value


def _text(value: object, field: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"{field} must be non-empty text")
    return value


def validate_temporal_fact(fact: dict, original_text: str) -> dict:
    """The storable form of `fact`, or `ValueError` naming what the source does not support.

    Returns `title`, `quote`, `state` and all three dates (`None` when absent), plus `id` when
    the caller supplied one. Any other key is dropped.
    """
    if not isinstance(fact, dict):
        raise ValueError("temporal fact must be a dict")  # noqa: TRY004
    state = fact.get("state")
    if not isinstance(state, str) or state not in STATES:
        raise ValueError(f"state must be one of {sorted(STATES)}, got {state!r}")
    if state != "completed" and fact.get("completed_date") is not None:
        raise ValueError("promise/plan cannot carry completed_date")
    clean = {"title": _text(fact.get("title"), "title"), "quote": _text(fact.get("quote"), "quote"), "state": state}
    if clean["quote"] not in original_text:
        raise ValueError("quote is not verbatim in the original text")
    for field in DATE_FIELDS:
        value = fact.get(field)
        clean[field] = None if value is None else _calendar_date(value, field)
    if fact.get("id") is not None:
        clean["id"] = _text(fact["id"], "id")
    return clean


def _zone(sent_tz: str | None) -> tzinfo | None:
    if not isinstance(sent_tz, str) or sent_tz.lower() in _NOT_A_ZONE:
        return None
    if sent_tz == "Z":
        return timezone.utc
    if sent_tz == "-00:00":  # RFC 3339: the sender's local offset is unknown
        return None
    if match := _OFFSET.fullmatch(sent_tz):
        sign, hours, minutes = match.groups()
        offset = timedelta(hours=int(hours), minutes=int(minutes))
        return timezone(-offset if sign == "-" else offset)
    try:
        return ZoneInfo(sent_tz)
    except (KeyError, ValueError, OSError):  # not found, malformed key, unreadable entry
        return None


def resolve_relative_date(token: str, sent_at: str, sent_tz: str | None) -> str | None:
    """The calendar date `token` meant to the sender when the message was sent.

    `None` when the token, the timestamp or the zone is not known; the system clock is never
    consulted. A `sent_at` without an offset is read as wall-clock time in `sent_tz`.
    """
    days = RELATIVE_DAYS.get(token.strip().lower())
    zone = _zone(sent_tz)
    if days is None or zone is None:
        return None
    try:
        sent = datetime.fromisoformat(sent_at)
        local = sent if sent.tzinfo is None else sent.astimezone(zone)
        # Step whole calendar days, so a daylight-saving change cannot shift the answer.
        return (local.date() + timedelta(days=days)).isoformat()
    except (TypeError, ValueError, OverflowError):
        return None


def _fact_id(source_id: str, fact: dict, occurrence: int) -> str:
    key = json.dumps([source_id, fact["title"], fact["quote"], occurrence])
    return "tf_" + hashlib.sha256(key.encode()).hexdigest()[:32]


def _assign_ids(conn: sqlite3.Connection, source_id: str, facts: Iterable[dict]) -> None:
    """Keep generated ids stable when only part of a multi-date quote is extracted again."""
    groups = {}
    for fact in facts:
        if "id" not in fact:
            groups.setdefault((fact["title"], fact["quote"]), []).append(fact)
    if not groups:
        return
    rows = _rows(conn, f"SELECT {','.join(COLUMNS)} FROM mind_temporal_facts WHERE source_id=?", (source_id,))
    previous = {row["id"]: row for row in rows}
    for group in groups.values():
        available = [_fact_id(source_id, group[0], i) for i in range(len(group))]
        while len(available) < len(previous) and available[-1] in previous:
            available.append(_fact_id(source_id, group[0], len(available)))
        # Reserve existing matches before assigning the remaining slots to corrections.
        for fields in (("state", *DATE_FIELDS), DATE_FIELDS, ("event_date", "due_date")):
            for fact in group:
                if "id" in fact:
                    continue
                for key in available:
                    if key in previous and all(previous[key][f] == fact[f] for f in fields):
                        fact["id"] = key
                        available.remove(key)
                        break
        for fact in group:
            if "id" not in fact:
                fact["id"] = available.pop(0)


def upsert_temporal_facts(
    conn: sqlite3.Connection,
    *,
    source_id: str,
    sent_at: str,
    sent_tz: str,
    original_text: str,
    facts: list[dict],
) -> list[dict]:
    """Validate every fact, then store them all or none; returns the rows as stored.

    A fact without an `id` is identified by its source, title and quote, so extracting the same
    message again corrects its state and dates in place. Facts of one batch that share a title
    and quote but differ in dates stay separate rows. `sent_tz` is stored as given, because an
    explicit date stays valid even when the sender's zone is unknown.
    """
    _text(source_id, "source_id")
    if not isinstance(sent_tz, str):
        raise ValueError("sent_tz must be text")  # noqa: TRY004
    try:
        datetime.fromisoformat(sent_at)
    except (TypeError, ValueError):
        raise ValueError(f"sent_at must be an ISO 8601 timestamp, got {sent_at!r}") from None

    unique = {}
    for fact in facts:
        clean = validate_temporal_fact(fact, original_text)
        unique[tuple(clean.items())] = clean

    created_at = datetime.now(timezone.utc).isoformat()
    with _atomic(conn):
        _assign_ids(conn, source_id, unique.values())
        batch = {}
        for clean in unique.values():
            fact_id = clean["id"]
            if batch.setdefault(fact_id, clean) != clean:
                raise ValueError(f"two different facts share the id {fact_id!r}")
        for fact_id, clean in batch.items():
            stored = conn.execute(
                "INSERT INTO mind_temporal_facts(id,source_id,sent_at,sent_tz,title,quote,state,"
                "event_date,due_date,completed_date,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)"
                " ON CONFLICT(id) DO UPDATE SET sent_at=excluded.sent_at, sent_tz=excluded.sent_tz,"
                " title=excluded.title, quote=excluded.quote, state=excluded.state,"
                " event_date=excluded.event_date, due_date=excluded.due_date,"
                " completed_date=excluded.completed_date WHERE source_id=excluded.source_id",
                (fact_id, source_id, sent_at, sent_tz, clean["title"], clean["quote"], clean["state"],
                 *(clean[field] for field in DATE_FIELDS), created_at),
            ).rowcount
            if not stored:  # taking it over would hide the fact from its own source's erasure
                raise ValueError(f"fact id {fact_id!r} already belongs to another source")
        return [
            _rows(conn, f"SELECT {','.join(COLUMNS)} FROM mind_temporal_facts WHERE id=?", (fact_id,))[0]
            for fact_id in batch
        ]


def query_temporal_facts(
    conn: sqlite3.Connection,
    *,
    date_from: str | None = None,
    date_to: str | None = None,
    states: list[str] | None = None,
    source_id: str | None = None,
) -> list[dict]:
    """Facts matching every given filter, earliest first, facts without any date last.

    The range is inclusive and matches when at least one of the event, due or completed dates
    lies inside it. The day the message was sent never counts as the day of the fact.
    """
    where, params = [], []
    bounds = []
    for field, operator, value in (("date_from", ">=", date_from), ("date_to", "<=", date_to)):
        if value is not None:
            bounds.append((operator, _calendar_date(value, field)))
    if bounds:
        inside = []
        for column in DATE_FIELDS:
            inside.append("(" + " AND ".join(f"{column}{operator}?" for operator, _ in bounds) + ")")
            params += [value for _, value in bounds]
        where.append("(" + " OR ".join(inside) + ")")
    if states is not None:
        if unknown := set(states) - STATES:
            raise ValueError(f"unknown states: {sorted(unknown)}")
        where.append(f"state IN ({','.join('?' for _ in states)})")
        params += states
    if source_id is not None:
        where.append("source_id=?")
        params.append(source_id)
    first_date = "(SELECT min(value) FROM json_each(json_array(event_date,due_date,completed_date)))"
    return _rows(
        conn,
        f"SELECT {','.join(COLUMNS)} FROM mind_temporal_facts"
        + (" WHERE " + " AND ".join(where) if where else "")
        + f" ORDER BY {first_date} NULLS LAST, sent_at, id",
        tuple(params),
    )


def erase_temporal_facts(conn: sqlite3.Connection, source_ids: Iterable[str]) -> int:
    """Delete every fact taken from these sources; returns how many were removed."""
    if isinstance(source_ids, str):  # would be read as single characters and erase nothing
        raise TypeError("source_ids must be a collection of ids, not one string")
    with _atomic(conn):
        return conn.execute(
            "DELETE FROM mind_temporal_facts WHERE source_id IN (SELECT value FROM json_each(?))",
            (json.dumps(list(source_ids)),),
        ).rowcount
