"""Text first, vectors when they can be had: a missing embedder never costs a memory.

Text is stored whether or not it could be embedded, stays findable by its words until it is, and
gets its vector from a later backfill. A turn counts as extracted only when extraction really
ran, so a skipped or failed one is always tried again.

Functions that write are atomic. They commit only when the caller has no transaction open;
inside a caller's transaction the commit stays with the caller.
"""

from __future__ import annotations

import heapq
import json
import logging
import math
import re
import sqlite3
import unicodedata
from collections.abc import Callable, Iterable, Iterator
from contextlib import contextmanager
from datetime import datetime, timezone

EXTRACTION_STATUSES = frozenset({"extracted", "deferred_no_model", "failed"})
# Added when the whole query appears verbatim; coverage and Jaccard are each at most 1.
SUBSTRING_BOOST = 0.5
NOTICE_ERROR_CHARS = 200

_SCHEMA = (
    """CREATE TABLE IF NOT EXISTS mind_extraction_state(
 turn_id TEXT PRIMARY KEY, status TEXT NOT NULL, error TEXT, updated_at TEXT NOT NULL)""",
    """CREATE TABLE IF NOT EXISTS mind_vector_items(
 item_id TEXT PRIMARY KEY, content TEXT NOT NULL, embedding_json TEXT, dim INTEGER,
 updated_at TEXT NOT NULL)""",
)

_WORD = re.compile(r"[a-z0-9]{2,}")
# Runs of 々〇, kana (without the ・ separator), Han with its extensions, and Hangul.
_CJK_RUN = re.compile(
    "[\u3005\u3007\u3041-\u3096\u309d-\u309f\u30a1-\u30fa\u30fc-\u30ff"
    "\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7a3\uf900-\ufaff\U00020000-\U0003ffff]+"
)

log = logging.getLogger(__name__)


@contextmanager
def _atomic(conn: sqlite3.Connection) -> Iterator[None]:
    # An outermost savepoint commits on RELEASE; a nested one leaves that to the caller.
    conn.execute("SAVEPOINT kin_embed")
    try:
        yield
        conn.execute("RELEASE kin_embed")
    except BaseException:
        if conn.in_transaction:
            conn.execute("ROLLBACK TO kin_embed")
            conn.execute("RELEASE kin_embed")
        raise


def _fetch(conn: sqlite3.Connection, sql: str, params: tuple = ()) -> list[tuple]:
    cursor = conn.cursor()
    cursor.row_factory = None  # plain tuples, whatever row factory the connection carries
    return cursor.execute(sql, params).fetchall()


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def ensure_embed_resilience_schema(conn: sqlite3.Connection) -> None:
    with _atomic(conn):
        for statement in _SCHEMA:
            conn.execute(statement)


def record_extraction_status(
    conn: sqlite3.Connection, turn_id: str, status: str, error: str | None = None
) -> None:
    """Record how extraction of a turn ended; the latest outcome replaces the one before."""
    if status not in EXTRACTION_STATUSES:
        raise ValueError(f"status must be one of {sorted(EXTRACTION_STATUSES)}, got {status!r}")
    with _atomic(conn):
        conn.execute(
            "INSERT INTO mind_extraction_state(turn_id,status,error,updated_at) VALUES(?,?,?,?)"
            " ON CONFLICT(turn_id) DO UPDATE SET status=excluded.status, error=excluded.error,"
            " updated_at=excluded.updated_at",
            (turn_id, status, error, _now()),
        )


def should_retry_extraction(conn: sqlite3.Connection, turn_id: str) -> bool:
    """False only for a turn that was really extracted."""
    return not _fetch(
        conn, "SELECT 1 FROM mind_extraction_state WHERE turn_id=? AND status='extracted'", (turn_id,)
    )


def _encode(embedding: object) -> tuple[str, int] | None:
    """`(json, dim)` for a usable vector; None for a missing, empty or non-finite one."""
    try:
        vector = [float(value) for value in embedding]
    except (TypeError, ValueError, OverflowError):
        return None
    if not vector or not all(map(math.isfinite, vector)):
        return None
    return json.dumps(vector), len(vector)


def store_text_item(
    conn: sqlite3.Connection, item_id: str, content: str, embedding: list[float] | None = None
) -> None:
    """Store the text always, and its vector when there is a usable one.

    An unusable vector is treated as missing, so the backfill picks the item up. Storing the same
    text again without a vector keeps the vector it has; changed text drops the outdated one.
    """
    encoded, dim = _encode(embedding) or (None, None)
    with _atomic(conn):
        conn.execute(
            "INSERT INTO mind_vector_items(item_id,content,embedding_json,dim,updated_at) VALUES(?,?,?,?,?)"
            " ON CONFLICT(item_id) DO UPDATE SET"
            " embedding_json=CASE WHEN excluded.dim IS NULL AND content=excluded.content"
            " THEN embedding_json ELSE excluded.embedding_json END,"
            " dim=CASE WHEN excluded.dim IS NULL AND content=excluded.content THEN dim ELSE excluded.dim END,"
            " content=excluded.content, updated_at=excluded.updated_at",
            (item_id, content, encoded, dim, _now()),
        )


def _fold(text: str) -> str:
    """One form for text that reads the same: full-width letters, case, runs of whitespace."""
    return " ".join(unicodedata.normalize("NFKC", text).lower().split())


def cjk_and_word_tokens(text: str) -> set[str]:
    """Lowercased ASCII words of two or more characters, plus overlapping CJK bigrams."""
    folded = _fold(text)
    tokens = set(_WORD.findall(folded))
    for run in _CJK_RUN.findall(folded):
        tokens.update(run[i:i + 2] for i in range(len(run) - 1))
    return tokens


def lexical_fallback_search(conn: sqlite3.Connection, query: str, limit: int = 10) -> list[dict]:
    """Find items by their words alone, best first; items sharing nothing with the query are left out.

    Score = share of the query's tokens found + Jaccard similarity + a boost when the whole query
    appears verbatim. The boost is also what finds a single CJK character, which has no bigram.
    """
    needle = _fold(query)
    if not needle or limit <= 0:
        return []
    wanted = cjk_and_word_tokens(query)

    def scored() -> Iterator[tuple[float, str, str]]:
        cursor = conn.cursor()
        cursor.row_factory = None  # read row by row: only the best `limit` are ever held
        for item_id, content in cursor.execute("SELECT item_id,content FROM mind_vector_items"):
            tokens = cjk_and_word_tokens(content)
            shared = len(wanted & tokens)
            score = shared / len(wanted) + shared / len(wanted | tokens) if shared else 0.0
            if needle in _fold(content):
                score += SUBSTRING_BOOST
            if score:
                yield score, item_id, content

    best = heapq.nsmallest(limit, scored(), key=lambda hit: (-hit[0], hit[1]))
    return [
        {"item_id": item_id, "content": content, "score": score, "mode": "lexical_fallback"}
        for score, item_id, content in best
    ]


def _missing_vectors(conn: sqlite3.Connection) -> int:
    return _fetch(conn, "SELECT COUNT(*) FROM mind_vector_items WHERE embedding_json IS NULL")[0][0]


def backfill_missing_vectors(
    conn: sqlite3.Connection,
    embed_fn: Callable[[str], list[float]],
    *,
    batch_size: int = 32,
    max_consecutive_failures: int = 3,
) -> dict:
    """One pass over the items without a vector, saved batch by batch.

    Each item is tried once per pass; one that fails stays queued for the next. After
    `max_consecutive_failures` in a row the embedder is taken to be down and the pass ends, with
    everything embedded so far saved. No transaction of ours is open while `embed_fn` runs.
    """
    if batch_size < 1 or max_consecutive_failures < 1:
        raise ValueError("batch_size and max_consecutive_failures must be at least 1")
    backfilled = failed = streak = 0
    after = None
    while streak < max_consecutive_failures:
        rows = _fetch(
            conn,
            "SELECT item_id,content FROM mind_vector_items WHERE embedding_json IS NULL"
            " AND (? IS NULL OR item_id>?) ORDER BY item_id LIMIT ?",
            (after, after, batch_size),
        )
        if not rows:
            break
        after = rows[-1][0]
        ready = []
        for item_id, content in rows:
            try:
                encoded = _encode(embed_fn(content))
                problem = None if encoded else "unusable vector"
            except Exception as exc:  # noqa: BLE001 - whatever an embedder raises, the text is safe
                encoded, problem = None, type(exc).__name__
            if encoded:
                ready.append((*encoded, _now(), item_id, content))
                streak = 0
                continue
            log.warning("embedding %s failed: %s", item_id, problem)
            failed += 1
            streak += 1
            if streak >= max_consecutive_failures:
                break
        with _atomic(conn):
            # Matching on content keeps a vector off text that changed while it was computed.
            backfilled += conn.executemany(
                "UPDATE mind_vector_items SET embedding_json=?, dim=?, updated_at=?"
                " WHERE item_id=? AND content=? AND embedding_json IS NULL", ready
            ).rowcount
    return {"backfilled": backfilled, "remaining": _missing_vectors(conn), "failed": failed}


def embedder_status(
    conn: sqlite3.Connection, *, embedder_available: bool, last_error: str | None = None
) -> dict:
    """What Health should show. `notice` is None exactly when nothing is degraded."""
    missing = _missing_vectors(conn)
    parts = []
    if not embedder_available:
        parts.append("Embedding model unavailable: memories are still saved, and search uses keywords only.")
    if missing:
        parts.append(f"{missing} saved {'memory is' if missing == 1 else 'memories are'} waiting for vectors.")
    if last_error:
        parts.append("Last error: " + " ".join(last_error.split())[:NOTICE_ERROR_CHARS])
    return {
        "mode": "hybrid" if embedder_available else "lexical_fallback",
        "missing_vectors": missing,
        "degraded": bool(parts),
        "notice": " ".join(parts) or None,
    }


def erase_vector_items(conn: sqlite3.Connection, item_ids: Iterable[str]) -> int:
    """Delete these items, text and vector; returns how many were removed."""
    if isinstance(item_ids, str):  # would be read as single characters and erase nothing
        raise TypeError("item_ids must be a collection of ids, not one string")
    with _atomic(conn):
        return conn.execute(
            "DELETE FROM mind_vector_items WHERE item_id IN (SELECT value FROM json_each(?))",
            (json.dumps(list(item_ids)),),
        ).rowcount
