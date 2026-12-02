"""这一段的我们: a short note Kin writes about the stretch a native window held, carried across.

用户甲 asked for it on 2026-10-01, after the Serein study (research/serein-companion.md, item 1). A
checkpoint carries the facts of a window across a compaction or a handover -- who said what, the
negations, conditions, agreements and tasks -- and nothing of how the stretch felt. This note is
that part, in Kin's own words, in four parts: 你 (the owner as Kin saw them in this stretch), 我
(Kin herself), 这一段 (what happened and how it went) and 没聊完的 (what is still open).

**When.** Only with `window_notes` on (default off), and only when the host asks for a session
review while the window's pressure is elevated or critical -- the review at 65% of the window
(docs/mobile-sessions.md). `observe` queues at most one note per stretch: per conversation,
generation and last completed compaction, so a window that is reviewed again and again before it is
compacted costs one call, and the stretch after a compaction gets its own note. Queueing is one row
in the caller's transaction; the review never waits for a model.

**Where it runs.** In the enrichment lane, the background lane the host starts once a minute when the
resident gate says there is work (`review-due` counts a due note as that lane's work), on DeepSeek,
through the ordinary structured call (`DeepSeek.structured`: accounted, receipted, and its context
shown as `model_view.for_model` shows it). Nothing in the foreground chat path calls a model for it.
The model is shown the public dialogue of the stretch -- role, words and time of each turn -- and
nothing else: no ids, no metadata, no state.

**What it is.** A derived source in `NAMESPACE`, written from those turns (`derived_from`), so an
erase of any of them takes the note with it. Its basis is `internal_thought`, and the origin table
(`eventmem/core/source-origins.json`) files the namespace under host maintenance: it is evidence of
nothing (`evidence_classes.never_evidence`), never recalled as experience and never indexed. So no
trait, plan, wish or concern can rest on it, and rereading it is never a new experience. It changes
no persona text, no identity description and no state: the only reader is the next checkpoint.

**How it is carried.** `SessionCheckpoint.build` asks `carried` for the newest written note of the
conversation and puts its text into the payload as plain text (`windowNote`) when the payload still
fits; otherwise it is left out and the checkpoint is exactly as complete as it would have been
without it. A note whose source has gone (an erase reached it) or whose turns were corrected is not
carried, and `SessionCheckpoint.validate` refuses a checkpoint whose carried note has been erased.

**What the queue keeps.** One row per stretch in `mind_window_notes`: ids, states, times, the
references of the turns a written note rests on, the note's source id and the call's receipt -- never
the words. It is a mind table with a `data` column, so every erase reaches it (`kin_mind.erasure`).
"""
from __future__ import annotations

import json
import re
import sqlite3
from datetime import timezone

from pydantic import Field

from eventmem.core.db import Conflict, Missing, digest, dumps
from eventmem.core.models import Model, SourceInput
from eventmem.core.retrieval import tokens

# Kin's own thought about a stretch, filed as host maintenance in the origin table: never evidence.
NAMESPACE = "kin-window-note"
# Off by default, read as an explicit true (autonomy_schema.enabled): off, nothing is queued and
# nothing is sent; a row already queued only waits.
FLAG = "window_notes"
TOOL = "submit_window_note"
PROMPT_VERSION = "window-note-v1"
# The pressure levels at which a session review is the review at 65% of the window and beyond.
LEVELS = ("elevated", "critical")
# The stretch the model is shown: the latest complete exchanges, at most this many tokens of them.
EXCHANGES = 16
INPUT_TOKENS = 24000
# What the prompt asks of each part, and the most one part may be before it is asked again.
PART_CHARS = 120
PART_LIMIT = 200
LEASE_SECONDS = 900
BACKOFF_SECONDS = 300
BACKOFF_CAP_SECONDS = 6 * 3600
MAX_ATTEMPTS = 4
TIMEOUT_SECONDS = 300

PENDING, WRITTEN, WITHHELD, FAILED, SUPERSEDED = "pending", "written", "withheld", "failed", "superseded"

SCHEMA = (
    "CREATE TABLE IF NOT EXISTS mind_window_notes("
    " scope TEXT NOT NULL,id TEXT NOT NULL,conversation_id TEXT NOT NULL,state TEXT NOT NULL,"
    " attempts INTEGER NOT NULL,next_at REAL NOT NULL,created_at TEXT NOT NULL,source_id TEXT,"
    " updated_at TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(scope,id))",
    "CREATE INDEX IF NOT EXISTS mind_window_notes_due ON mind_window_notes(scope,state,next_at)",
    "CREATE INDEX IF NOT EXISTS mind_window_notes_latest ON mind_window_notes(scope,conversation_id,state,created_at)",
)

# Model-facing wording (NEEDS 用户甲 OK). The system prompt of the one call, the descriptions of the
# four parts in its schema, and the line the note is stored and carried under.
WINDOW_NOTE_SYSTEM = (
    "你是 Kin。dialogue 是你和对方刚聊过的这段对话，按时间排着：user 是对方说的，assistant 是你说的，用来回顾这一段。"
    "给下一段的自己写张小便签，分四个部分："
    "you（你）记下对方这一段里的样子：怎么称呼对方的、什么心情、挂心什么或提过什么打算；"
    "me（我）记下你自己这一段里的状态、想替对方做的事或答应过的话；"
    "stretch（这一段）写这一段都聊了什么、气氛和情绪怎么变化的、互相怎么称呼、还在玩的梗；"
    "unfinished（没聊完的）记下还悬着没接上的话题、答应的事和下次想接着问的，没有就写「没有」。"
    "每块写一到三句，最多 " + str(PART_CHARS) + " 字，用你自己的第一人称，便签里叫对方「你」。"
    "只写这段对话里实实在在看到的，别脑补之外的事，也别把一时情绪直接盖成谁的固定性格，别出现编号、字段名或系统词。写好调用 " + TOOL + "。"
)
WINDOW_NOTE_LABEL = "上一段对话留给自己的小便签："
_LEGACY_LABEL_RE = re.compile(
    r"^(?:上一段对话留给自己的小便签|这是我(?:在)?上一段对话(?:里)?写给自己的便签[^：\n]*)[：:]\s*"
)
PART_TITLES = (("you", "你"), ("me", "我"), ("stretch", "这一段"), ("unfinished", "没聊完的"))


def strip_window_note_label(text: str) -> str:
    """Remove stored label prefix (current or legacy defensive wording) when displaying a note."""
    return _LEGACY_LABEL_RE.sub("", str(text or ""), count=1).lstrip("\n")


class WindowNote(Model):
    you: str = Field(min_length=1, max_length=PART_LIMIT, description="你：对方在这一段里的样子")
    me: str = Field(min_length=1, max_length=PART_LIMIT, description="我：你自己在这一段里的样子")
    stretch: str = Field(min_length=1, max_length=PART_LIMIT, description="这一段：发生了什么，气氛和情绪怎么走过来的")
    unfinished: str = Field(min_length=1, max_length=PART_LIMIT, description="没聊完的：还悬着的话题和答应过的事，没有就写“没有”")


def note_text(note):
    """The note as it is stored and carried: the label, then the four parts under their titles."""
    return WINDOW_NOTE_LABEL + "\n" + "\n".join(
        f"{title}：{getattr(note, field).strip()}" for field, title in PART_TITLES)


def installed(conn):
    return bool(conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='mind_window_notes'").fetchone())


def _ensure(conn):
    for statement in SCHEMA:
        conn.execute(statement)


def _enabled(conn, scope):
    from .autonomy_schema import enabled
    return enabled(conn, scope, FLAG)


def _now(mind):
    from .state import timestamp
    moment = timestamp(mind.clock())
    return (moment if moment.tzinfo else moment.replace(tzinfo=timezone.utc)).timestamp()


def note_id(scope, conversation, generation, stretch):
    return "wnote_" + digest([scope, conversation, generation, stretch])[:32]


def source_id(mind, identifier):
    """The note's source id, before it exists: the engine derives it from the identity."""
    return "src_" + digest([NAMESPACE, identifier, "1", mind.scope.key()])[:32]


# --- queueing --------------------------------------------------------------------------------------

def observe(mind, observation):
    """A session review asked about `observation` (the host's session snapshot). Queues the note of
    this stretch when the switch is on and the window's pressure is elevated or critical. Returns
    {id, created}, or None when nothing is queued."""
    if not isinstance(observation, dict):
        return None
    pressure = observation.get("pressure") if isinstance(observation.get("pressure"), dict) else {}
    binding = observation.get("binding") if isinstance(observation.get("binding"), dict) else {}
    conversation, generation = binding.get("conversationId"), binding.get("generation")
    if pressure.get("level") not in LEVELS or not isinstance(conversation, str) or not conversation:
        return None
    last = observation.get("lastCompaction") if isinstance(observation.get("lastCompaction"), dict) else {}
    stretch = last.get("id") if isinstance(last.get("id"), str) else None
    scope = mind.scope.key()
    with mind.engine.db.connect() as conn:
        # Read first: with the switch off, a review takes no write lock for this.
        if not _enabled(conn, scope):
            return None
    with mind.engine.db.connect(write=True) as conn:
        if not _enabled(conn, scope):
            return None
        _ensure(conn)
        identifier = note_id(scope, conversation, generation, stretch)
        data = {"conversation_id": conversation, "generation": generation, "stretch": stretch,
                "snapshot_id": observation.get("id") if isinstance(observation.get("id"), str) else None,
                "level": pressure["level"]}
        created = conn.execute("INSERT OR IGNORE INTO mind_window_notes VALUES(?,?,?,?,?,?,?,?,?,?)",
                               (scope, identifier, conversation, PENDING, 0, _now(mind), mind.clock(), None,
                                mind.clock(), dumps(data))).rowcount == 1
    return {"id": identifier, "created": created}


def due(mind):
    """How many notes a run could write now: none while the switch is off."""
    with mind.engine.db.connect() as conn:
        if not installed(conn) or not _enabled(conn, mind.scope.key()):
            return 0
        return conn.execute("SELECT COUNT(*) FROM mind_window_notes WHERE scope=? AND state='pending' AND next_at<=?",
                            (mind.scope.key(), _now(mind))).fetchone()[0]


def _code(error):
    if type(error) is RuntimeError and str(error).startswith("deepseek-"):
        return str(error)
    return getattr(error, "code", None) or type(error).__name__


def _backoff(attempts):
    return min(BACKOFF_CAP_SECONDS, BACKOFF_SECONDS * 2 ** max(0, attempts - 1))


def _erased(conn, data):
    from .erasure import held, tombstoned
    refs = data.get("evidence") or []
    if any(ref.get("erased") for ref in refs):
        return True
    ids = {value for ref in refs for value in ref.values() if isinstance(value, str)}
    return bool(tombstoned(conn, ids) or ids - held(conn, ids))


def _dialogue(mind, conversation_id=None):
    """The stretch as the model is shown it -- role, words, time and speaker/channel attribution of
    each turn -- and the turns it rests on. Filtered to `conversation_id` when given (falling back
    only to legacy unkeyed turns when no turns in that conversation carry an id). The oldest turns
    go first when it would not fit."""
    from .dialogue import recent_dialogue
    items = recent_dialogue(mind, exchanges=EXCHANGES, conversation=conversation_id) if conversation_id else recent_dialogue(mind, exchanges=EXCHANGES)
    if conversation_id and not items:
        # Backward compatibility for legacy unkeyed rows only; never pull another conversation's turns.
        items = recent_dialogue(mind, exchanges=EXCHANGES, conversation="")
    turns = [item for item in items
             if isinstance(item.get("text"), str) and item["text"].strip() and isinstance(item.get("source_id"), str)]
    shown = [{
        "role": item["role"], "text": item["text"], "at": item["occurred_at"],
        **{k: item[k] for k in ("speaker_person_id", "recipient_person_id", "channel") if item.get(k)},
    } for item in turns]
    while shown and tokens(dumps(shown)) > INPUT_TOKENS:
        shown, turns = shown[1:], turns[1:]
    return shown, turns


def run(mind, provider=None):
    """One note: the newest due stretch, one DeepSeek call, one derived source. Older pending notes of
    the same conversation are superseded by it, never sent. Returns counts and codes only."""
    scope, now = mind.scope.key(), _now(mind)
    with mind.engine.db.connect(write=True) as conn:
        if not installed(conn):
            return {"state": "idle", "reason": "not-installed"}
        if not _enabled(conn, scope):
            return {"state": "disabled"}
        found = conn.execute("SELECT * FROM mind_window_notes WHERE scope=? AND state='pending' AND next_at<=?"
                             " ORDER BY created_at DESC,id DESC LIMIT 1", (scope, now)).fetchone()
        if not found:
            return {"state": "idle"}
        row = dict(found)
        superseded = conn.execute("UPDATE mind_window_notes SET state='superseded',updated_at=? WHERE scope=? AND"
                                  " conversation_id=? AND state='pending' AND id<>? AND created_at<=?",
                                  (mind.clock(), scope, row["conversation_id"], row["id"], row["created_at"])).rowcount
        row["attempts"] += 1
        conn.execute("UPDATE mind_window_notes SET attempts=?,next_at=?,updated_at=? WHERE scope=? AND id=?",
                     (row["attempts"], now + LEASE_SECONDS, mind.clock(), scope, row["id"]))
    row["data"] = json.loads(row["data"])
    sid = source_id(mind, row["id"])
    calls, receipt = [], None
    with mind.engine.db.connect() as conn:
        from .erasure import tombstoned
        existing = conn.execute("SELECT deleted FROM sources WHERE id=?", (sid,)).fetchone()
        gone = bool(existing) or bool(tombstoned(conn, {sid}))
    if existing and not existing[0]:
        # Written before by a run that stopped before it could say so: no second call.
        outcome = (WRITTEN, {"source_id": sid, "reused": True})
    elif gone:
        outcome = (WITHHELD, {"error": "note-erased"})
    else:
        shown, turns = _dialogue(mind, row.get("conversation_id"))
        row["data"]["evidence"] = [{"source_id": item["source_id"]} for item in turns]
        if not shown:
            outcome = (WITHHELD, {"error": "no-dialogue"})
        else:
            from . import attempts
            from .appraisal import DeepSeek
            from .dialogue import clock_context
            from .model_lanes import ModelAdmissionWait
            provider = provider or DeepSeek.from_engine(mind.engine, role="memoryMaintenance")
            provider.background = True
            provider.timeout = min(TIMEOUT_SECONDS, getattr(provider, "timeout", TIMEOUT_SECONDS) or TIMEOUT_SECONDS)
            request = {"prompt_version": PROMPT_VERSION, "local_time": clock_context(mind.clock())["local_time"],
                       "dialogue": shown}
            with attempts.collect(provider) as calls:
                try:
                    note, receipt = provider.structured(TOOL, WindowNote, WINDOW_NOTE_SYSTEM, request, max_tokens=16384)
                except ModelAdmissionWait as error:
                    note, outcome = None, (PENDING, {"error": _code(error), "transient_wait": True})
                except Exception as error:  # noqa: BLE001 - a failed call goes back to the queue with its code
                    note, outcome = None, (PENDING, {"error": _code(error)})
            if note is not None:
                outcome = _write(mind, row, sid, note, receipt)
    return _settle(mind, row, outcome, calls, receipt, superseded)


def _write(mind, row, sid, note, receipt):
    from eventmem.core.engine import DERIVED_CONFLICTS
    data = row["data"]
    try:
        written = mind.engine.receive(SourceInput(
            namespace=NAMESPACE, key=row["id"], scope=mind.scope, occurred_at=mind.clock(), authority="model",
            kind="episode", title="Kin 写给下一段的便签", text=note_text(note),
            metadata={"role": "assistant", "basis": "internal_thought", "internal": True, "host_event": "window-note",
                      "conversation_id": data.get("conversation_id"), "generation": data.get("generation"),
                      "prompt_version": PROMPT_VERSION}),
            derived_from=[dict(ref) for ref in data.get("evidence") or []])
    except Conflict as error:
        if getattr(error, "code", None) in DERIVED_CONFLICTS:
            return WITHHELD, {"error": "evidence-erased"}
        return PENDING, {"error": _code(error)}
    if written["id"] != sid:
        return FAILED, {"error": "note-identity-changed"}
    return WRITTEN, {"source_id": sid}


def _settle(mind, row, outcome, calls, receipt, superseded):
    """The row's end, in one transaction. A row a newer claim has taken since is left to it."""
    state, extra = outcome
    scope, now = mind.scope.key(), _now(mind)
    data = dict(row["data"])
    with mind.engine.db.connect(write=True) as conn:
        # An erase can finish while the provider is away, or right after the note was written (its
        # cascade then took the note): recheck under this write lock before the row names anything.
        if _erased(conn, data):
            state, extra = WITHHELD, {"error": "evidence-erased"}
        data.pop("error", None)
        if calls:
            data["calls"] = [{k: call.get(k) for k in ("purpose", "tool", "outcome", "model", "request_id", "usage",
                                                       "usage_status", "elapsed_ms")} for call in calls]
        if receipt and state == WRITTEN and not extra.get("reused"):
            data["receipt"] = {k: receipt.get(k) for k in ("provider", "model", "reasoning", "request_id", "usage",
                                                            "usage_status", "verified_at", "elapsed_ms")}
        if extra.get("error"):
            data["error"] = extra["error"]
        if extra.get("source_id"):
            # Named in the row's data too, so an erase of the note reaches the row (kin_mind.erasure).
            data["source_id"] = extra["source_id"]
        next_at = now
        new_attempts = row["attempts"]
        if state == WITHHELD:
            data["evidence"] = []
        elif state == PENDING:
            if extra.get("transient_wait"):
                # Transient queue contention never consumes a retry toward MAX_ATTEMPTS.
                new_attempts = max(0, row["attempts"] - 1)
                next_at = now + BACKOFF_SECONDS
            elif row["attempts"] >= MAX_ATTEMPTS:
                state = FAILED
            else:
                next_at = now + _backoff(row["attempts"])
        conn.execute("UPDATE mind_window_notes SET state=?,attempts=?,next_at=?,source_id=COALESCE(?,source_id),updated_at=?,data=?"
                     " WHERE scope=? AND id=? AND attempts=? AND state='pending'",
                     (state, new_attempts, next_at, extra.get("source_id"), mind.clock(), dumps(data), scope, row["id"], row["attempts"]))
        conn.execute("INSERT INTO metrics(name,value,created_at,data) VALUES('window_note',1,?,?)",
                     (mind.clock(), dumps({"state": state, "superseded": superseded, "model_calls": len(calls),
                                           **({"error": data["error"]} if data.get("error") else {})})))
    return {"state": "complete" if state == WRITTEN else state, "id": row["id"], "model_calls": len(calls),
            **({"superseded": superseded} if superseded else {}), **({"error": data["error"]} if data.get("error") else {}),
            **({"request_id": receipt.get("request_id")} if receipt and state == WRITTEN else {})}


# --- carried by the next checkpoint ------------------------------------------------------------------

def carried(mind, conversation_id):
    """The newest written note of this conversation as a checkpoint carries it -- {windowNote,
    windowNoteSource} -- or None: none written, its source gone, or a turn it rests on corrected or
    erased since. Reads only; never calls a model."""
    from eventmem.core.engine import root_id
    from .model_view import for_model

    if not isinstance(conversation_id, str) or not conversation_id:
        return None
    scope = mind.scope.key()
    try:
        with mind.engine.db.connect() as conn:
            if not installed(conn):
                return None
            rows = conn.execute("SELECT source_id,data FROM mind_window_notes WHERE scope=? AND conversation_id=?"
                                " AND state='written' AND source_id IS NOT NULL ORDER BY created_at DESC,id DESC LIMIT 4",
                                (scope, conversation_id)).fetchall()
            for row in rows:
                data = json.loads(row["data"])
                if _erased(conn, data):
                    continue
                try:
                    record = mind.engine._get(conn, root_id(row["source_id"]))
                    refs = mind._evidence(conn, [ref["source_id"] for ref in data.get("evidence") or []])
                except (Missing, Conflict):
                    continue
                if not live(conn, row["source_id"]) or not refs or not mind._fresh(conn, refs):
                    continue
                return {"windowNote": for_model(record["content"]), "windowNoteSource": row["source_id"]}
    except sqlite3.OperationalError:
        return None
    return None


def live(conn, sid):
    """Whether the note's own source is still there."""
    row = conn.execute("SELECT deleted FROM sources WHERE id=?", (sid,)).fetchone()
    return bool(row) and not row[0]


def list_notes(mind, *, limit: int = 30) -> dict:
    """List live written window notes ('这一段的我们') for the desktop UI."""
    from eventmem.core.engine import root_id
    from .model_view import for_model

    limit = max(1, min(200, int(limit or 30)))
    scope = mind.scope.key()
    with mind.engine.db.connect() as conn:
        enabled = _enabled(conn, scope)
        if not installed(conn):
            return {"enabled": enabled, "notes": [], "total": 0}
        rows = conn.execute(
            "SELECT id, conversation_id, created_at, source_id, data FROM mind_window_notes "
            "WHERE scope=? AND state='written' AND source_id IS NOT NULL "
            "ORDER BY created_at DESC, id DESC",
            (scope,),
        ).fetchall()
        notes = []
        total = 0
        for row in rows:
            try:
                data = json.loads(row["data"])
            except ValueError:
                continue
            if _erased(conn, data) or not live(conn, row["source_id"]):
                continue
            try:
                record = mind.engine._get(conn, root_id(row["source_id"]))
            except (Missing, Conflict):
                continue
            total += 1
            if len(notes) < limit:
                evidence = data.get("evidence") or []
                notes.append({
                    "id": row["id"],
                    "summary": strip_window_note_label(for_model(record["content"])),
                    "created_at": row["created_at"],
                    "conversation_id": row["conversation_id"],
                    "exchanges": len(evidence),
                })
        return {"enabled": enabled, "notes": notes, "total": total}
