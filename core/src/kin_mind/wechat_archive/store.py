"""The independent WeChat index, including episode and event provenance."""

from __future__ import annotations

import json
import secrets
import sqlite3
from collections.abc import Iterable
from contextlib import closing, contextmanager
from pathlib import Path

from eventmem.core.db import tokenize

from .models import (
    ConversationTier,
    WeChatConversation,
    WeChatFileLink,
    WeChatMessage,
    conversation_id,
    sanitize_platform_ids,
)

_SCHEMA = """
CREATE TABLE IF NOT EXISTS wx_conversations (
    internal_id TEXT PRIMARY KEY, platform_key TEXT NOT NULL UNIQUE,
    display_name TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('p2p','group')),
    tier TEXT NOT NULL DEFAULT 'off' CHECK(tier IN ('off','query','memory')),
    linked_person_id TEXT, last_message_at TEXT, cursor_json TEXT NOT NULL DEFAULT '{}',
    history_indexed_from TEXT
);
CREATE TABLE IF NOT EXISTS wx_messages (
    conv_id TEXT NOT NULL REFERENCES wx_conversations(internal_id) ON DELETE CASCADE,
    msg_id TEXT NOT NULL, shard TEXT NOT NULL, local_id INTEGER NOT NULL,
    create_time INTEGER NOT NULL, occurred_at TEXT NOT NULL,
    sender_name TEXT NOT NULL, sender_person_id TEXT, is_owner INTEGER NOT NULL,
    kind TEXT NOT NULL, text TEXT NOT NULL, quote TEXT, forward_items TEXT NOT NULL,
    file_name TEXT, file_size INTEGER, file_path TEXT, media_kind TEXT, media_key TEXT,
    media_summary TEXT, duration_sec INTEGER, PRIMARY KEY (conv_id,msg_id)
);
CREATE INDEX IF NOT EXISTS wx_message_order ON wx_messages(conv_id,create_time,shard,local_id,msg_id);
CREATE VIRTUAL TABLE IF NOT EXISTS wx_messages_fts USING fts5(tokens);
CREATE TABLE IF NOT EXISTS wx_file_links (
    id TEXT PRIMARY KEY, conv_id TEXT NOT NULL, msg_id TEXT NOT NULL,
    file_name TEXT NOT NULL, local_path TEXT, size_bytes INTEGER, excerpt TEXT,
    occurred_at TEXT NOT NULL, sender_name TEXT NOT NULL, UNIQUE(conv_id,msg_id),
    FOREIGN KEY(conv_id,msg_id) REFERENCES wx_messages(conv_id,msg_id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS wx_media_cache (
    conv_id TEXT NOT NULL, msg_id TEXT NOT NULL, media_kind TEXT NOT NULL, media_key TEXT,
    local_path TEXT, summary TEXT, transcript TEXT, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY(conv_id,msg_id,media_kind),
    FOREIGN KEY(conv_id,msg_id) REFERENCES wx_messages(conv_id,msg_id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS wx_episodes (
    id TEXT PRIMARY KEY DEFAULT ('wxep_' || lower(hex(randomblob(8)))),
    conv_id TEXT NOT NULL REFERENCES wx_conversations(internal_id) ON DELETE CASCADE,
    start_at TEXT NOT NULL, end_at TEXT NOT NULL, first_msg_id TEXT, last_msg_id TEXT,
    message_ids_json TEXT NOT NULL DEFAULT '[]', participants_json TEXT NOT NULL DEFAULT '[]',
    summary TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS wx_episode_order ON wx_episodes(conv_id,start_at);
CREATE VIRTUAL TABLE IF NOT EXISTS wx_episodes_fts USING fts5(tokens);
CREATE TABLE IF NOT EXISTS wx_events (
    id TEXT PRIMARY KEY DEFAULT ('wxev_' || lower(hex(randomblob(8)))),
    conv_id TEXT NOT NULL REFERENCES wx_conversations(internal_id) ON DELETE CASCADE,
    title TEXT NOT NULL, summary TEXT NOT NULL, start_at TEXT, end_at TEXT,
    status TEXT NOT NULL DEFAULT 'ongoing', key_decisions_json TEXT NOT NULL DEFAULT '[]',
    open_items_json TEXT NOT NULL DEFAULT '[]', related_files_json TEXT NOT NULL DEFAULT '[]',
    participants_json TEXT NOT NULL DEFAULT '[]',
    revision INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS wx_event_order ON wx_events(conv_id,start_at);
CREATE TABLE IF NOT EXISTS wx_event_episodes (
    event_id TEXT NOT NULL REFERENCES wx_events(id) ON DELETE CASCADE,
    episode_id TEXT NOT NULL REFERENCES wx_episodes(id) ON DELETE CASCADE,
    PRIMARY KEY(event_id,episode_id)
);
CREATE TABLE IF NOT EXISTS wx_event_revisions (
    event_id TEXT NOT NULL REFERENCES wx_events(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL, snapshot_json TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY(event_id,revision)
);
CREATE VIRTUAL TABLE IF NOT EXISTS wx_events_fts USING fts5(tokens);
CREATE TRIGGER IF NOT EXISTS wx_forget_episode_sources BEFORE DELETE ON wx_episodes
BEGIN
    DELETE FROM wx_events WHERE id IN (
        SELECT event_id FROM wx_event_episodes WHERE episode_id=old.id
    );
END;
CREATE TABLE IF NOT EXISTS wx_tombstones (
    kind TEXT NOT NULL, key TEXT NOT NULL, deleted_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY(kind,key)
);
CREATE TABLE IF NOT EXISTS wx_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
INSERT OR IGNORE INTO wx_meta VALUES('schema_version','1');
"""

_CONVERSATIONS = """
SELECT internal_id,display_name,kind,tier,linked_person_id,last_message_at,
       (SELECT count(*) FROM wx_messages m WHERE m.conv_id=c.internal_id) AS message_count
FROM wx_conversations c
"""
_PENDING = """FROM wx_episodes p JOIN wx_conversations c ON c.internal_id=p.conv_id
    WHERE c.tier='memory' AND p.eventized_rev<p.revision
    AND NOT EXISTS (SELECT 1 FROM wx_tombstones WHERE kind IN ('episode','event_source') AND key=p.id)"""
_ORDER = ("create_time", "shard", "local_id", "msg_id")
_FIELDS = tuple(WeChatMessage.model_fields)
_UPDATES = ",".join(f"{k}=excluded.{k}" for k in _FIELDS if k not in ("conv_id", "msg_id"))
_UPSERT = (
    f"INSERT INTO wx_messages({','.join(_FIELDS)}) VALUES({','.join(':' + k for k in _FIELDS)}) "
    f"ON CONFLICT(conv_id,msg_id) DO UPDATE SET {_UPDATES} RETURNING rowid"
)


def _order(desc: bool) -> str:
    return ", ".join("m." + name + (" DESC" if desc else "") for name in _ORDER)


def _message(row: sqlite3.Row) -> WeChatMessage:
    fields = dict(row)
    for name in ("quote", "forward_items"):
        if fields[name] is not None:
            fields[name] = json.loads(fields[name])
    return WeChatMessage(**fields)


def _message_tokens(msg):
    words = [msg.sender_name, msg.text, msg.file_name, msg.media_summary]
    if msg.quote:
        words.extend(str(v) for v in msg.quote.values())
    for item in msg.forward_items:
        words.extend((item.sender_name, item.text, item.file_name))
    return tokenize(" ".join(filter(None, words)))


def _sync_indexes(db, *, write):
    from .events import _event, _event_text

    tables = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    changes = {}
    for table in ("wx_messages", "wx_episodes", "wx_events"):
        index = table + "_fts"
        if table not in tables:
            continue
        old = dict(db.execute(f"SELECT rowid,tokens FROM {index}")) if index in tables else {}
        add = {}
        for row in db.execute(f"SELECT rowid,* FROM {table}"):
            fields = dict(row)
            key = fields.pop("rowid")
            if table == "wx_messages":
                tokens = _message_tokens(_message(fields))
            elif table == "wx_episodes":
                tokens = tokenize(fields.get("text") or fields["summary"])
            else:
                fields.setdefault("conv_ids_json", "[]")
                fields.setdefault("conv_names_json", "[]")
                fields.setdefault("timeline_json", "[]")
                tokens = tokenize(_event_text(_event(fields)))
            if old.get(key) == tokens:
                del old[key]
            else:
                add[key] = tokens
        if old or add or index not in tables:
            changes[index] = len(old.keys() | add.keys())
            if write:
                db.executemany(f"DELETE FROM {index} WHERE rowid=?", [(key,) for key in old])
                db.executemany(f"INSERT INTO {index}(rowid,tokens) VALUES(?,?)", add.items())
    return changes


def repair_indexes(data_dir, *, write=False):
    path = Path(data_dir) / "wechat-archive.sqlite3"
    if not path.is_file():
        return {}
    if write:
        store = WeChatArchiveStore(data_dir)
        migrated = store.ensure_event_schema()
        if migrated is not None:
            return migrated
        with store._connect() as db:
            db.execute("BEGIN IMMEDIATE")
            return _sync_indexes(db, write=True)
    from eventmem.core.repair import ReadOnlyStore
    with ReadOnlyStore(path, immutable_if_idle=True).connect() as db:
        return _sync_indexes(db, write=False)


def _scope(conv_ids):
    clauses = ["c.tier IN ('query','memory')"]
    values = []
    if conv_ids is not None:
        values.append(json.dumps(list(conv_ids)))
        clauses.append("c.internal_id IN (SELECT value FROM json_each(?))")
    return clauses, values


def _dates(clauses, values, start_at, end_at):
    for op, bound in ((">=", start_at), ("<=", end_at)):
        if bound is not None:
            clauses.append(f"julianday(m.occurred_at) {op} julianday(?)")
            values.append(bound)


def _tombstoned(db, kind, key):
    return (
        db.execute("SELECT 1 FROM wx_tombstones WHERE kind=? AND key=?", (kind, key)).fetchone() is not None
    )


def _enabled(db, conv_id):
    row = db.execute(
        "SELECT * FROM wx_conversations WHERE internal_id=? AND tier IN ('query','memory')",
        (conv_id,),
    ).fetchone()
    if row is None:
        raise PermissionError("Conversation is not enabled")
    return row


class WeChatArchiveStore:
    def __init__(self, data_dir: Path):
        self.path = Path(data_dir) / "wechat-archive.sqlite3"
        self.path.parent.mkdir(parents=True, exist_ok=True)
        if self._is_initialized():
            return
        self.path.touch(mode=0o600, exist_ok=True)
        self.path.chmod(0o600)
        with self._connect() as db:
            db.execute("PRAGMA journal_mode=WAL")
            db.executescript(_SCHEMA)
            for name in ("messages", "episodes", "events"):
                db.execute(f"""
                    CREATE TRIGGER IF NOT EXISTS wx_delete_{name} AFTER DELETE ON wx_{name}
                    BEGIN DELETE FROM wx_{name}_fts WHERE rowid=old.rowid; END""")

    def _is_initialized(self) -> bool:
        """Avoid write-locking DDL on every read-only open once the schema and FTS tables are in place."""
        if not self.path.is_file() or self.path.stat().st_size == 0:
            return False
        try:
            with self._connect() as db:
                if self._meta(db, "schema_version") is None:
                    return False
                objects = {
                    (row[0], row[1])
                    for row in db.execute(
                        "SELECT type, name FROM sqlite_master WHERE type IN ('table','trigger')"
                    )
                }
                required = {
                    ("table", "wx_messages_fts"),
                    ("table", "wx_episodes_fts"),
                    ("table", "wx_events_fts"),
                    ("trigger", "wx_delete_messages"),
                    ("trigger", "wx_delete_episodes"),
                    ("trigger", "wx_delete_events"),
                }
                return required.issubset(objects)
        except sqlite3.OperationalError:
            return False

    @contextmanager
    def _connect(self):
        with closing(sqlite3.connect(self.path, timeout=15.0)) as db:
            db.row_factory = sqlite3.Row
            db.execute("PRAGMA busy_timeout=15000")
            db.execute("PRAGMA foreign_keys=ON")
            with db:
                yield db

    def register_conversations(self, conversations: Iterable[dict]) -> list[WeChatConversation]:
        result = []
        with self._connect() as db:
            for item in conversations:
                key = item["platform_key"]
                cid = conversation_id(key)
                if _tombstoned(db, "conversation", cid):
                    continue
                db.execute(
                    """
                    INSERT INTO wx_conversations(internal_id,platform_key,display_name,kind,last_message_at)
                    VALUES(?,?,?,?,?) ON CONFLICT(platform_key) DO UPDATE SET
                    display_name=excluded.display_name,kind=excluded.kind,
                    last_message_at=coalesce(excluded.last_message_at,wx_conversations.last_message_at)
                    """,
                    (
                        cid,
                        key,
                        sanitize_platform_ids(item["display_name"]),
                        item["kind"],
                        item.get("last_message_at"),
                    ),
                )
                result.append(self._conversation(db, cid))
        return result

    @staticmethod
    def _conversation(db, conv_id):
        row = db.execute(_CONVERSATIONS + " WHERE internal_id=?", (conv_id,)).fetchone()
        if row is None:
            raise KeyError(conv_id)
        return WeChatConversation(**row)

    def list_conversations(self, include_off: bool = False) -> list[WeChatConversation]:
        where = "" if include_off else " WHERE tier IN ('query','memory')"
        with self._connect() as db:
            return [
                WeChatConversation(**r)
                for r in db.execute(_CONVERSATIONS + where + " ORDER BY last_message_at DESC,internal_id")
            ]

    def set_tier(
        self, conv_id: str, tier: ConversationTier, linked_person_id: str | None = None
    ) -> WeChatConversation:
        if tier not in ("off", "query", "memory"):
            raise ValueError("Unknown conversation tier")
        with self._connect() as db:
            db.execute(
                "UPDATE wx_conversations SET tier=?,linked_person_id=? WHERE internal_id=?",
                (tier, sanitize_platform_ids(linked_person_id) if linked_person_id else None, conv_id),
            )
            return self._conversation(db, conv_id)

    def get_platform_key(self, conv_id: str) -> str:
        """Internal adapter lookup only."""
        with self._connect() as db:
            return _enabled(db, conv_id)["platform_key"]

    def update_cursor(self, conv_id: str, cursor: dict, history_indexed_from=None) -> None:
        with self._connect() as db:
            _enabled(db, conv_id)
            db.execute(
                """UPDATE wx_conversations SET cursor_json=?,
                          history_indexed_from=coalesce(?,history_indexed_from) WHERE internal_id=?""",
                (
                    sanitize_platform_ids(json.dumps(cursor, ensure_ascii=False)),
                    history_indexed_from,
                    conv_id,
                ),
            )

    def get_cursor(self, conv_id: str) -> dict:
        with self._connect() as db:
            return json.loads(_enabled(db, conv_id)["cursor_json"])

    def upsert_messages(self, conv_id: str, messages: Iterable[WeChatMessage]) -> int:
        count = 0
        with self._connect() as db:
            db.execute("BEGIN IMMEDIATE")
            if _tombstoned(db, "conversation", conv_id):
                return 0
            _enabled(db, conv_id)
            for msg in messages:
                if msg.conv_id != conv_id:
                    raise ValueError("Message belongs to a different conversation")
                if _tombstoned(db, "message", f"{conv_id}:{msg.msg_id}"):
                    continue
                fields = msg.model_dump()
                for name in ("quote", "forward_items"):
                    if fields[name] is not None:
                        fields[name] = json.dumps(fields[name], ensure_ascii=False)
                rowid = db.execute(_UPSERT, fields).fetchone()[0]
                tokens = _message_tokens(msg)
                db.execute(
                    "INSERT OR REPLACE INTO wx_messages_fts(rowid,tokens) VALUES(?,?)", (rowid, tokens)
                )
                if msg.file_name:
                    db.execute(
                        """
                        INSERT INTO wx_file_links(id,conv_id,msg_id,file_name,local_path,size_bytes,
                                                  excerpt,occurred_at,sender_name)
                        VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(conv_id,msg_id) DO UPDATE SET
                        file_name=excluded.file_name,local_path=excluded.local_path,size_bytes=excluded.size_bytes,
                        excerpt=excluded.excerpt,occurred_at=excluded.occurred_at,sender_name=excluded.sender_name
                        """,
                        (
                            "wxfile_" + secrets.token_hex(8),
                            conv_id,
                            msg.msg_id,
                            msg.file_name,
                            msg.file_path,
                            msg.file_size,
                            msg.media_summary or msg.text[:240],
                            msg.occurred_at,
                            msg.sender_name,
                        ),
                    )
                else:
                    db.execute(
                        "DELETE FROM wx_file_links WHERE conv_id=? AND msg_id=?", (conv_id, msg.msg_id)
                    )
                count += 1
        return count

    def search_messages(
        self, query: str, *, conv_ids=None, start_at=None, end_at=None, sender=None, limit: int = 30
    ) -> list[WeChatMessage]:
        clauses, values = _scope(conv_ids)
        sql = "SELECT m.* FROM wx_messages m JOIN wx_conversations c ON c.internal_id=m.conv_id "
        if query.strip():
            tokens = list(dict.fromkeys(tokenize(query).split()))
            if not tokens:
                return []
            sql += "JOIN wx_messages_fts ON wx_messages_fts.rowid=m.rowid "
            clauses.append("wx_messages_fts MATCH ?")
            values.append(" AND ".join(f'"{token}"' for token in tokens))
        _dates(clauses, values, start_at, end_at)
        if sender:
            clauses.append("(m.sender_name=? OR m.sender_person_id=?)")
            values.extend((sender, sender))
        sql += "WHERE " + " AND ".join(clauses) + " ORDER BY " + _order(True) + " LIMIT ?"
        with self._connect() as db:
            return [_message(row) for row in db.execute(sql, (*values, max(0, limit)))]

    @staticmethod
    def _thread(db, conv_id, around_msg_id, start_at, end_at, limit):
        _enabled(db, conv_id)
        if limit <= 0:
            return []
        clauses, values = ["m.conv_id=?"], [conv_id]
        _dates(clauses, values, start_at, end_at)
        sql = "SELECT m.* FROM wx_messages m WHERE " + " AND ".join(clauses)
        if around_msg_id is None:
            rows = db.execute(sql + " ORDER BY " + _order(True) + " LIMIT ?", (*values, limit)).fetchall()
            return [_message(r) for r in reversed(rows)]
        center = db.execute(sql + " AND m.msg_id=?", (*values, around_msg_id)).fetchone()
        if center is None:
            return []
        key = tuple(center[k] for k in _ORDER)
        sides = []
        for op, desc, count in (("<", True, limit // 2), (">", False, (limit - 1) // 2)):
            side = sql + f" AND ({','.join(_ORDER)}) {op} (?,?,?,?) ORDER BY " + _order(desc) + " LIMIT ?"
            sides.append(db.execute(side, (*values, *key, count)).fetchall())
        return [_message(row) for row in (*reversed(sides[0]), center, *sides[1])]

    def read_thread(
        self, conv_id: str, *, around_msg_id=None, start_at=None, end_at=None, limit: int = 40
    ) -> list[WeChatMessage]:
        with self._connect() as db:
            db.execute("BEGIN")
            return self._thread(db, conv_id, around_msg_id, start_at, end_at, limit)

    def find_file_context(
        self, filename_query: str, *, conv_ids=None, context_window: int = 6, limit: int = 15
    ) -> list[dict]:
        clauses, values = _scope(conv_ids)
        clauses.append("instr(lower(f.file_name),lower(?))>0")
        sql = """SELECT f.*,c.display_name AS conv_name FROM wx_file_links f
                 JOIN wx_conversations c ON f.conv_id=c.internal_id WHERE """
        sql += " AND ".join(clauses) + " ORDER BY f.occurred_at DESC,f.id LIMIT ?"
        result = []
        with self._connect() as db:
            db.execute("BEGIN")
            for row in db.execute(sql, (*values, filename_query, max(0, limit))):
                link = WeChatFileLink(**row)
                window = self._thread(
                    db, link.conv_id, link.msg_id, None, None, max(0, context_window) * 2 + 1
                )
                result.append({"file": link.model_dump(), "context": [m.model_dump() for m in window]})
        return result

    def purge_conversation(self, conv_id: str) -> None:
        self.tombstone_key("conversation", conv_id)

    def tombstone_key(self, kind: str, key: str) -> None:
        """Message keys have the form conv_id:msg_id. Conversation keys are internal IDs."""
        key = sanitize_platform_ids(key)
        with self._connect() as db:
            db.execute("INSERT OR IGNORE INTO wx_tombstones(kind,key) VALUES(?,?)", (kind, key))
            if kind == "conversation":
                db.execute("DELETE FROM wx_conversations WHERE internal_id=?", (key,))
            elif kind == "message":
                cid, _, mid = key.partition(":")
                db.execute("DELETE FROM wx_messages WHERE conv_id=? AND msg_id=?", (cid, mid))
                db.execute(
                    """DELETE FROM wx_episodes WHERE conv_id=? AND
                             (first_msg_id=? OR last_msg_id=? OR
                              ? IN (SELECT value FROM json_each(message_ids_json)))""",
                    (cid, mid, mid, mid),
                )
            elif kind == "episode":
                db.execute("DELETE FROM wx_episodes WHERE id=?", (key,))
            elif kind == "event":
                db.execute("DELETE FROM wx_events WHERE id=?", (key,))

    def is_tombstoned(self, kind: str, key: str) -> bool:
        with self._connect() as db:
            return _tombstoned(db, kind, sanitize_platform_ids(key))

    def ensure_event_schema(self):
        """Upgrade on first use of the event service. Phase 1 readers still use two-column links."""
        columns = {
            "wx_episodes": {
                "closed": "INTEGER NOT NULL DEFAULT 0",
                "eventized_rev": "INTEGER NOT NULL DEFAULT 0",
                "files_json": "TEXT NOT NULL DEFAULT '[]'",
                "text": "TEXT NOT NULL DEFAULT ''",
            },
            "wx_events": {
                "event_key": "TEXT",
                "conv_ids_json": "TEXT NOT NULL DEFAULT '[]'",
                "conv_names_json": "TEXT NOT NULL DEFAULT '[]'",
                "first_at": "TEXT",
                "last_at": "TEXT",
                "timeline_json": "TEXT NOT NULL DEFAULT '[]'",
            },
            "wx_event_episodes": {
                "relation": "TEXT NOT NULL DEFAULT 'origin'",
                "added_at": "TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP",
            },
            "wx_event_revisions": {
                "change_note": "TEXT NOT NULL DEFAULT ''",
                "occurred_at": "TEXT NOT NULL DEFAULT ''",
            },
        }
        with self._connect() as db:
            if self._meta(db, "schema_version") == "3" and self._meta(db, "fts_aligned"):
                return
            if self._meta(db, "schema_version") == "3":
                db.execute("BEGIN IMMEDIATE")
                changes = _sync_indexes(db, write=True)
                db.execute("INSERT OR REPLACE INTO wx_meta VALUES('fts_aligned','1')")
                return changes
            db.execute("BEGIN IMMEDIATE")
            for table, definitions in columns.items():
                existing = {r[1] for r in db.execute(f"PRAGMA table_info({table})")}
                for name, definition in definitions.items():
                    if name in existing:
                        continue
                    # SQLite permits a nonconstant ALTER default only on an empty table.
                    if (
                        name == "added_at"
                        and db.execute("SELECT 1 FROM wx_event_episodes LIMIT 1").fetchone()
                    ):
                        db.execute(
                            "ALTER TABLE wx_event_episodes ADD COLUMN added_at TEXT NOT NULL DEFAULT ''"
                        )
                        db.execute("UPDATE wx_event_episodes SET added_at=CURRENT_TIMESTAMP")
                        db.execute("""CREATE TRIGGER IF NOT EXISTS wx_date_link AFTER INSERT ON wx_event_episodes
                            WHEN new.added_at='' BEGIN UPDATE wx_event_episodes SET added_at=CURRENT_TIMESTAMP
                            WHERE rowid=new.rowid; END""")
                    else:
                        db.execute(f"ALTER TABLE {table} ADD COLUMN {name} {definition}")
            db.execute("""UPDATE wx_events SET first_at=start_at,last_at=end_at,conv_ids_json=json_array(conv_id),
                       conv_names_json=json_array((SELECT display_name FROM wx_conversations c
                       WHERE c.internal_id=wx_events.conv_id)) WHERE conv_ids_json='[]'""")
            self._backfill_timelines(db)
            changes = _sync_indexes(db, write=True)
            db.execute("INSERT OR REPLACE INTO wx_meta VALUES('fts_aligned','1')")
            db.execute("UPDATE wx_meta SET value='3' WHERE key='schema_version'")
            return changes

    @staticmethod
    def _backfill_timelines(db):
        from .events import _event, _event_text, _index

        for row in db.execute("SELECT rowid,* FROM wx_events WHERE timeline_json='[]'").fetchall():
            entries, seen = [], set()
            for rev in db.execute(
                "SELECT * FROM wx_event_revisions WHERE event_id=? ORDER BY revision ASC", (row["id"],)
            ):
                snapshot = json.loads(rev["snapshot_json"])
                note = rev["change_note"].strip() or (snapshot.get("summary") or "")[:120].strip()
                note = sanitize_platform_ids(note)
                at = rev["occurred_at"] or row["first_at"] or row["last_at"] or rev["created_at"]
                if not note or (at, note) in seen:
                    continue
                seen.add((at, note))
                names = snapshot.get("conv_names")
                entries.append(
                    {
                        "at": at,
                        "note": note,
                        "conv_name": sanitize_platform_ids(names[0]) if names else None,
                        "episode_ids": [],
                        "source": "auto",
                    }
                )
            if entries:
                timeline = json.dumps(entries, ensure_ascii=False)
                db.execute("UPDATE wx_events SET timeline_json=? WHERE id=?", (timeline, row["id"]))
                event = _event({**row, "timeline_json": timeline})
                _index(db, "wx_events", row["rowid"], _event_text(event))

    def pending_episode_count(self) -> int:
        self.ensure_event_schema()
        with self._connect() as db:
            return db.execute("SELECT count(*) " + _PENDING).fetchone()[0]

    @staticmethod
    def _meta(db, key):
        row = db.execute("SELECT value FROM wx_meta WHERE key=?", (key,)).fetchone()
        return row[0] if row else None

    def meta(self, key):
        with self._connect() as db:
            return self._meta(db, key)

    def set_meta(self, **values):
        with self._connect() as db:
            db.executemany("INSERT OR REPLACE INTO wx_meta(key,value) VALUES(?,?)", values.items())

    def reserve_vision(self, day, limit):
        with self._connect() as db:
            db.execute("BEGIN IMMEDIATE")
            key = f"vision_count:{day}"
            count = int(self._meta(db, key) or 0)
            if count >= limit:
                return False
            db.execute("INSERT OR REPLACE INTO wx_meta VALUES(?,?)", (key, str(count + 1)))
            return True

    def history_start(self, conv_id):
        with self._connect() as db:
            return _enabled(db, conv_id)["history_indexed_from"]

    def unpurged(self, conv_id, messages, *, new_only=False):
        """Apply the same erasure boundary to transient history reads and imports."""
        with self._connect() as db:
            _enabled(db, conv_id)
            existing = set()
            if new_only:
                existing = {
                    r[0]
                    for r in db.execute(
                        "SELECT msg_id FROM wx_messages WHERE conv_id=? AND msg_id IN (SELECT value FROM json_each(?))",
                        (conv_id, json.dumps([m.msg_id for m in messages])),
                    )
                }
            removed = {
                r[0]
                for r in db.execute(
                    "SELECT key FROM wx_tombstones WHERE kind='message' AND key GLOB ?", (conv_id + ":*",)
                )
            }
        return [
            m
            for m in messages
            if m.conv_id == conv_id and m.msg_id not in existing and f"{conv_id}:{m.msg_id}" not in removed
        ]

    def pending_media(self, conv_id):
        with self._connect() as db:
            if _enabled(db, conv_id)["tier"] != "memory":
                return []
            return [
                _message(r)
                for r in db.execute(
                    """
                SELECT m.* FROM wx_messages m WHERE m.conv_id=? AND m.kind IN ('voice','image','file')
                AND (m.kind!='voice' OR coalesce(m.duration_sec,0)<=120)
                AND NOT EXISTS (SELECT 1 FROM wx_media_cache a WHERE a.conv_id=m.conv_id AND
                    a.msg_id=m.msg_id AND a.media_kind=m.kind)
                ORDER BY m.create_time DESC, m.local_id DESC""",
                    (conv_id,),
                )
            ]

    def cached_media(self, conv_id, msg_id, kind):
        with self._connect() as db:
            return db.execute(
                """SELECT * FROM wx_media_cache WHERE conv_id=? AND msg_id=? AND media_kind=?""",
                (conv_id, msg_id, kind),
            ).fetchone()

    def cache_media(self, msg):
        with self._connect() as db:
            db.execute(
                """INSERT OR REPLACE INTO wx_media_cache
                (conv_id,msg_id,media_kind,media_key,local_path,summary,transcript)
                SELECT conv_id,msg_id,kind,media_key,?,?,? FROM wx_messages WHERE conv_id=? AND msg_id=?""",
                (
                    msg.file_path,
                    msg.media_summary if msg.kind != "voice" else None,
                    msg.media_summary if msg.kind == "voice" else None,
                    msg.conv_id,
                    msg.msg_id,
                ),
            )

    def pending_purges(self):
        with self._connect() as db:
            return [json.loads(row[0]) for row in db.execute(
                "SELECT value FROM wx_meta WHERE key GLOB 'purge:*' ORDER BY rowid")]

    def save_purge(self, task):
        with self._connect() as db:
            db.execute("UPDATE wx_meta SET value=? WHERE key=?", (json.dumps(task), "purge:" + task["opId"]))

    def ack_purge(self, op_id):
        with self._connect() as db:
            db.execute("DELETE FROM wx_meta WHERE key=? AND json_extract(value,'$.complete')=1",
                       ("purge:" + op_id,))

    def erase_archive(self, *, conv_id=None, event_id=None, all_data=False, freeze=None, scope=None):
        """Forget the selected evidence, retaining the settings row and import exclusions."""
        self.ensure_event_schema()
        with self._connect() as db:
            db.execute("BEGIN IMMEDIATE")
            targets = {event_id} if event_id else set()
            if conv_id or all_data:
                targets.update(
                    r[0]
                    for r in db.execute(
                        """
                    SELECT id FROM wx_events WHERE ? OR conv_id=? OR ? IN (SELECT value FROM json_each(conv_ids_json))
                    OR id IN (SELECT l.event_id FROM wx_event_episodes l JOIN wx_episodes p
                               ON p.id=l.episode_id WHERE p.conv_id=?)""",
                        (all_data, conv_id, conv_id, conv_id),
                    )
                )
            conversations = ([row[0] for row in db.execute("SELECT internal_id FROM wx_conversations")]
                             if all_data else [conv_id] if conv_id else [])
            observations = freeze(targets | set(conversations), all_data) if freeze else []
            task = {"opId": secrets.token_hex(16), "scope": scope, "event_ids": sorted(targets),
                    "conv_ids": conversations, "conv_id": conv_id, "event_id": event_id, "all": all_data,
                    "observations": observations, "deleted_source_ids": [], "deleted_record_ids": [],
                    "deleted_observations": len(observations), "complete": False}
            db.executemany(
                "INSERT OR IGNORE INTO wx_tombstones(kind,key) VALUES('event',?)", [(i,) for i in targets]
            )
            ids = json.dumps(sorted(targets))
            # Seal any surviving tail so a new message cannot re-submit an erased event's evidence.
            db.execute(
                """INSERT OR IGNORE INTO wx_tombstones(kind,key)
                       SELECT 'event_source',episode_id FROM wx_event_episodes
                       WHERE event_id IN (SELECT value FROM json_each(?))""",
                (ids,),
            )
            db.execute(
                """UPDATE wx_episodes SET closed=1,eventized_rev=revision WHERE id IN
                       (SELECT episode_id FROM wx_event_episodes WHERE event_id IN (SELECT value FROM json_each(?)))""",
                (ids,),
            )
            events = db.execute(
                "DELETE FROM wx_events WHERE id IN (SELECT value FROM json_each(?))", (ids,)
            ).rowcount
            messages = episodes = 0
            if conv_id or all_data:
                params = (all_data, conv_id)
                db.execute(
                    """INSERT OR IGNORE INTO wx_tombstones(kind,key)
                           SELECT 'episode',id FROM wx_episodes WHERE ? OR conv_id=?""",
                    params,
                )
                db.execute(
                    """INSERT OR IGNORE INTO wx_tombstones(kind,key)
                           SELECT 'message',conv_id||':'||msg_id FROM wx_messages WHERE ? OR conv_id=?""",
                    params,
                )
                episodes = db.execute("DELETE FROM wx_episodes WHERE ? OR conv_id=?", params).rowcount
                messages = db.execute("DELETE FROM wx_messages WHERE ? OR conv_id=?", params).rowcount
                db.execute(
                    """UPDATE wx_conversations SET tier='off',cursor_json='{}',
                           history_indexed_from=NULL,linked_person_id=NULL WHERE ? OR internal_id=?""",
                    params,
                )
                if all_data:
                    db.execute("""DELETE FROM wx_meta WHERE key IN ('last_sync_at','last_error',
                               'last_eventize_at','last_consolidate_at','events_since_consolidate')""")
            task.update(deleted_events=events, deleted_episodes=episodes, deleted_messages=messages)
            db.execute("INSERT INTO wx_meta VALUES(?,?)", ("purge:" + task["opId"], json.dumps(task)))
        return targets, {
            key: task[key] for key in ("opId", "deleted_events", "deleted_episodes", "deleted_messages")
        }
