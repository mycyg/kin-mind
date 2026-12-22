"""Read-only importers for desktop WeChat databases and SQLite exports."""

from __future__ import annotations

import hashlib
import heapq
import re
import sqlite3
import xml.etree.ElementTree as ET
from contextlib import closing, contextmanager
from datetime import datetime, timezone
from itertools import islice
from pathlib import Path
from typing import Protocol

import zstandard

from kin_mind.computer import safe_url

from .models import (
    WeChatForwardItem,
    WeChatMessage,
    WeChatSourceConfig,
    conversation_id,
    message_id,
    sanitize_platform_ids,
)
from .sqlcipher4 import IncrementalShadowStore, parse_key_hex

_MAX_CONTENT = 8 * 1024 * 1024
_PREFIX = re.compile(r"^((?:wxid_|gh_)[a-zA-Z0-9_-]+|[0-9]+@(?:chatroom|openim)):\r?\n")
_AMP = re.compile(r"&(?!amp;|lt;|gt;|quot;|apos;|#[0-9]+;|#x[0-9a-fA-F]+;)")
_NAMES = ("remark", "remark_name", "display_name", "nick_name", "name", "alias")
_USER = ("username", "wxid", "user_id", "contact_id", "id")
_CHAT = (
    "chat_id",
    "session_id",
    "conversation_id",
    "talker",
    "chat_username",
    "session_username",
    "peer_id",
    "peer",
    "str_talker",
    "chat",
    "username",
    "talker_id",
    "conversation",
    "session",
    "chat_wxid",
    "session_key",
    "wxid",
)
_TIME = ("create_time", "timestamp", "sent_at", "time", "ts", "created_at", "message_time", "msg_time")
_SERVER = (
    "server_id",
    "msg_svr_id",
    "svr_id",
    "msg_server_id",
    "server_msg_id",
    "message_server_id",
    "message_svr_id",
    "message_id",
    "msg_id",
)
_LOCAL = ("local_id", "msg_local_id", "message_local_id", "local_msg_id", "local_row_id")
_CONTENT = ("message_content", "content", "text", "str_content", "body", "message", "plain_text")
_FILENAME = ("file_name", "original_name", "resource_name", "name")
_FILEPATH = ("file_path", "local_path", "resource_path", "relative_path", "path")
_FILESIZE = ("file_size", "size_bytes", "total_len", "size")
_TYPES = {
    "text": 1,
    "image": 3,
    "voice": 34,
    "audio": 34,
    "video": 43,
    "sticker": 47,
    "location": 48,
    "app": 49,
    "file": 11002,
    "quote": 11001,
    "system": 10000,
}


class WeChatArchiveAdapter(Protocol):
    def discover_conversations(self) -> list[dict]: ...

    def fetch_incremental(
        self, platform_key: str, cursor: dict, *, since_ts: int | None = None, limit: int = 500
    ) -> tuple[list[WeChatMessage], dict]: ...

    def history_pages(self, platform_key, conv_id, *, start_ts, end_ts, page_size=500): ...

    def locate_files(self, platform_key, conv_id, missing): ...

    def search_history(
        self,
        platform_key: str,
        conv_id: str,
        *,
        query: str = "",
        start_ts: int | None = None,
        end_ts: int | None = None,
        sender: str = "",
        limit: int = 50,
    ) -> list[WeChatMessage]: ...

    def read_history_window(
        self,
        platform_key: str,
        conv_id: str,
        *,
        around_ts: int | None = None,
        start_ts: int | None = None,
        end_ts: int | None = None,
        limit: int = 40,
    ) -> list[WeChatMessage]: ...

    def find_history_message(self, platform_key, conv_id, around, *, start_ts=None, end_ts=None): ...

    def extract_voice_blob(self, shard: str, local_id: int, server_id: str | None = None) -> bytes | None: ...


def _str(value) -> str:
    if isinstance(value, bytes):
        return value.decode("utf-8", errors="replace")
    return "" if value is None else str(value)


def _int(value, default=0):
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


def _ts(value) -> int:
    n = _int(value, None)
    if n is not None:
        while abs(n) >= 100_000_000_000:
            n //= 1000
        return n
    try:
        dt = datetime.fromisoformat(_str(value).replace("Z", "+00:00"))
        return int((dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)).timestamp())
    except ValueError:
        return 0


def _iso(ts: int) -> str:
    return datetime.fromtimestamp(ts, timezone.utc).isoformat()


def _display(value, fallback="") -> str:
    text = _str(value).strip()
    redacted = sanitize_platform_ids(text)
    return fallback if redacted in ("", "[已隐藏]") else redacted


def _decode(data, compressed=False) -> str:
    if isinstance(data, bytes) and (compressed or data.startswith(b"\x28\xb5\x2f\xfd")):
        try:
            with zstandard.ZstdDecompressor(max_window_size=8192).stream_reader(data) as stream:
                data = stream.read(_MAX_CONTENT + 1)
        except zstandard.ZstdError:
            return "[压缩消息无法读取]"
        if len(data) > _MAX_CONTENT:
            return "[压缩消息过大]"
    return _str(data).strip("\x00")


def _xml(text: str) -> ET.Element | None:
    text = text.strip()
    if not text.startswith("<") or "<!DOCTYPE" in text.upper():
        return None
    try:
        return ET.fromstring(text)
    except ET.ParseError:
        # Preserve literal CDATA, especially embedded forward XML.
        parts = re.split(r"(<!\[CDATA\[.*?\]\]>)", text, flags=re.DOTALL)
        try:
            return ET.fromstring("".join(p if i % 2 else _AMP.sub("&amp;", p) for i, p in enumerate(parts)))
        except ET.ParseError:
            return None


def _field(node: ET.Element | None, *names: str) -> str:
    if node is not None:
        for name in names:
            value = node.get(name) or node.findtext(name)
            if value and value.strip():
                return value.strip()
    return ""


def _element(node, tag):
    if node is None or node.tag == tag:
        return node
    return node.find(".//" + tag)


def _forward_items(app, *, max_depth=4, max_items=80) -> list[WeChatForwardItem]:
    items = []

    def visit(node, depth):
        if node is None or depth > max_depth or len(items) >= max_items:
            return
        if node.tag in ("recorditem", "recordxml", "recordinfo") and not len(node):
            visit(_xml(node.text or ""), depth)
            return
        if node.tag != "dataitem":
            for child in node:
                if child.tag in ("recorditem", "recordxml", "recordinfo", "datalist", "dataitem"):
                    visit(child, depth)
            return
        code = _field(node, "datatype", "type")
        kind = {
            "1": "text",
            "2": "image",
            "3": "voice",
            "4": "video",
            "5": "link",
            "6": "location",
            "8": "file",
            "17": "forward",
        }.get(code, "text")
        title = _field(node, "datatitle", "title", "filename")
        text = _field(node, "datadesc", "desc", "content") or title
        when = _field(node, "srcMsgCreateTime", "sourcetime", "sourcecreatetime", "createtime")
        ts = _ts(when)
        sender = _field(node, "sourcename", "displayname", "fromname", "dataitemsource/realchatname")
        items.append(
            WeChatForwardItem(
                sender_name=_display(sender, "群成员"),
                occurred_at=_iso(ts) if ts else when or None,
                kind=kind,
                text=text
                or {"image": "[图片]", "voice": "[语音]", "video": "[视频]", "forward": "[合并转发]"}.get(
                    kind, "[消息]"
                ),
                file_name=title if kind == "file" else None,
            )
        )
        for child in node:
            if child.tag in ("recordxml", "recorditem", "recordinfo", "datalist"):
                visit(child, depth + 1)

    visit(app, 1)
    return items


def _app_message(root, base, subtype, content):
    app = _element(root, "appmsg")
    if app is None:
        app = root
    subtype = {11001: 57, 11002: 6}.get(base, _int(_field(app, "type"), subtype))
    title = _field(app, "title")
    desc = _field(app, "des")
    if subtype in (57, 11001):
        ref = _element(app, "refermsg")
        snippet = _field(ref, "content")
        nested = _xml(snippet)
        if nested is not None:
            snippet = _field(nested, ".//title", ".//des") or "[引用消息]"
        return {
            "kind": "quote",
            "text": title if app is not None else content,
            "quote": {"sender_name": _display(_field(ref, "displayname"), "对方"), "text": snippet[:500]},
        }
    if subtype in (6, 11002):
        ext = _field(app, "appattach/fileext", "fileext").lstrip(".")
        name = title or (content if app is None and not content.startswith("<") else "")
        if ext and name and not name.lower().endswith("." + ext.lower()):
            name += "." + ext
        size = _int(_field(app, "appattach/totallen", "totallen"), None)
        return {"kind": "file", "text": "[文件] " + name, "file_name": name or None, "file_size": size}
    if subtype == 5:
        url = _field(app, "url")
        return {
            "kind": "link",
            "text": "\n".join(
                filter(None, [title, desc, safe_url(sanitize_platform_ids(url)) if url else ""])
            ),
        }
    if subtype in (33, 36):
        source = _field(app, "sourcedisplayname", "appname", "appinfo/appname", "weappinfo/appname")
        return {"kind": "mini_program", "text": " ".join(filter(None, ["[小程序]", title, source]))}
    if subtype == 19:
        items = _forward_items(app)
        summary = [title or "[合并转发]", *(f"{i.sender_name}：{i.text}" for i in items)]
        return {"kind": "forward", "text": "\n".join(summary), "forward_items": items}
    return {"kind": "app", "text": title or desc or ("[应用消息]" if content.startswith("<") else content)}


def _base_type(local_type):
    return _int(local_type, _TYPES.get(_str(local_type).lower(), 1)) & 0xFFFFFFFF


def _body(local_type, subtype, content, media_dir, ts, media_key):
    base = _base_type(local_type)
    if base == 1:
        return {"kind": "text", "text": content}
    root = _xml(content)
    if base in (49, 11001, 11002):
        return _app_message(root, base, subtype or (_int(local_type) >> 32), content)
    if base in (3, 34, 43, 47):
        kind, text, tag = {
            3: ("image", "[图片]", "img"),
            34: ("voice", "[语音]", "voicemsg"),
            43: ("video", "[视频]", "videomsg"),
            47: ("sticker", "[动画表情]", "emoji"),
        }[base]
        node = _element(root, tag)
        digest = _field(node, "md5", "rawmd5", "filemd5")
        result = {"kind": kind, "text": text, "media_kind": kind, "media_key": digest or None}
        if base == 3:
            result["media_key"] = digest or _field(node, "aeskey") or None
        if base == 34:
            ms = _int(_field(node, "voicelength", "length"), None)
            result.update(media_key=media_key, duration_sec=(ms + 999) // 1000 if ms is not None else None)
        if base == 43 and media_dir and re.fullmatch(r"[0-9a-fA-F]{32}", digest):
            month = datetime.fromtimestamp(ts, timezone.utc).astimezone().strftime("%Y-%m")
            root_dir = Path(media_dir)
            video = (
                root_dir / ("video" if root_dir.name == "msg" else "msg/video") / month / (digest + ".mp4")
            )
            result["file_path"] = str(video)
        return result
    if base == 48:
        location = _element(root, "location")
        return {
            "kind": "location",
            "text": " ".join(
                filter(None, ("[位置]", _field(location, "poiname"), _field(location, "label")))
            ),
        }
    if base in (10000, 10002):
        return {"kind": "system", "text": _field(root, ".//replacemsg", ".//plain") or content}
    return {"kind": "other", "text": content if root is None else "[消息]"}


def _norm(name):
    return name.lower().replace("_", "")


def _q(name):
    return '"' + name.replace('"', '""') + '"'


def _row(row):
    return {_norm(k): v for k, v in zip(row.keys(), row)}


def _get(row, *names, default=None):
    for name in names:
        v = row.get(_norm(name))
        if v is not None and v != "" and v != b"":
            return v
    return default


def _tables(db):
    return {_norm(r[0]): r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}


def _columns(db, table):
    return {_norm(r[1]): r[1] for r in db.execute(f"PRAGMA table_info({_q(table)})")}


def _text_factory(raw):
    try:
        return raw.decode()
    except UnicodeDecodeError:
        return raw


@contextmanager
def _readonly(path, *, immutable=False):
    uri = path.resolve().as_uri() + "?mode=ro" + ("&immutable=1" if immutable else "")
    with closing(sqlite3.connect(uri, uri=True)) as db:
        db.row_factory = sqlite3.Row
        db.text_factory = _text_factory
        db.execute("PRAGMA query_only=ON")
        yield db


def _records(db, table, *, rowid=False):
    fields = "rowid AS archive_rowid,*" if rowid else "*"
    for row in db.execute(f"SELECT {fields} FROM {_q(table)}"):
        yield _row(row)


def _contacts(db):
    names, members, refs, rooms = {}, {}, {}, {}
    tables = _tables(db)
    for table_name in ("stranger", "contacts", "contact", "chat_room"):
        table = tables.get(_norm(table_name))
        if not table:
            continue
        for r in _records(db, table):
            key = _str(_get(r, "chat_room_name", "room_username", "chatroom_username", *_USER))
            if not key:
                continue
            name = _display(_get(r, *_NAMES, "room_name"))
            if name:
                names[key] = name
            ref = _str(_get(r, "id", "contact_id", "room_id", "chatroom_id"))
            if ref and table_name != "stranger":
                mapping = rooms if table_name == "chat_room" else refs
                mapping[ref] = key
    table = _get(tables, "chatroom_member", "chatroom_members", "room_member")
    if table:
        for r in _records(db, table):
            room = _str(
                _get(
                    r,
                    "room_username",
                    "chatroom_username",
                    "chatroom",
                    "room_name",
                    "chat_room_name",
                    "room_id",
                    "chat_room_id",
                )
            )
            user = _str(_get(r, "member_username", "member", "username", "member_id", "contact_id"))
            name = _display(_get(r, "display_name", "member_name", "room_nickname", *_NAMES))
            if room and user and name:
                members[rooms.get(room, refs.get(room, room)), refs.get(user, user)] = name
    return names, members, refs


def _discovery(key, row, names):
    group = (
        key.endswith("@chatroom")
        or _str(_get(row, "kind", "type", "chat_type")).lower() in ("group", "chatroom", "room")
        or _int(_get(row, "is_group", "is_chatroom"))
    )
    ts = _ts(_get(row, "last_timestamp")) or _ts(
        _get(
            row,
            "sort_timestamp",
            "last_message_at",
            "last_msg_time",
            "last_time",
            "update_time",
            "last_message_time",
            "last_message_ts",
            "last_ts",
            *_TIME,
        )
    )
    name = names.get(key) or _display(_get(row, *_NAMES, "title", "chat_name", "talker_name", "session_name"))
    return {
        "platform_key": key,
        "display_name": name or ("群聊" if group else "对方"),
        "kind": "group" if group else "p2p",
        "last_message_at": _iso(ts) if ts else None,
    }


def _lookup(db, table, local_id, server_id):
    cols = _columns(db, table)
    server = _get(cols, *_SERVER, "voice_id", "msgsvrid")
    local = _get(cols, *_LOCAL, "id")
    for col, value in ((server, server_id), (local, local_id)):
        if not col or value in (None, "", "0"):
            continue
        row = db.execute(f"SELECT * FROM {_q(table)} WHERE {_q(col)}=? LIMIT 1", (value,)).fetchone()
        if row is not None:
            data = _row(row)
            if server_id and server and _str(data[_norm(server)]) not in ("", "0", server_id):
                continue
            return data
    return {}


def _voice(db, local_id, server_id):
    table = _get(_tables(db), "VoiceInfo", "voices", "voice")
    if table:
        match = _lookup(db, table, local_id, server_id)
        data = _get(match, "voice_data", "voice_buf", "voice_blob", "buf", "data", "blob", "audio_data")
        if isinstance(data, bytes):
            return data
    return None


class _MessageTable:
    def __init__(
        self,
        db,
        table,
        shard,
        key,
        contacts,
        media_dir,
        *,
        senders=None,
        resources=None,
        chat_column=None,
        chat_value=None,
        owner_name=None,
    ):
        self.db, self.table, self.shard, self.key = db, table, shard, key
        self.names, self.members, self.refs = contacts
        self.senders = senders or {}
        self.media_dir = media_dir
        self.resources = resources
        self.chat_column, self.chat_value = chat_column, chat_value
        self.owner_name = owner_name
        cols = _columns(db, table)
        local = _get(cols, *_LOCAL)
        if not local:
            local = next(
                (
                    col[1]
                    for col in db.execute(f"PRAGMA table_info({_q(table)})")
                    if _norm(col[1]) in ("id", "seq") and "INT" in col[2].upper()
                ),
                None,
            )
        self.local = _q(local) if local else "rowid"
        self.time = _get(cols, *_TIME)
        if not self.time:
            raise ValueError("Missing message timestamp column")

        self.servers = [_q(cols[_norm(k)]) for k in _SERVER if _norm(k) in cols]
        db.create_function("archive_seconds", 1, _ts, deterministic=True)

    def cursor_valid(self, after, pos):
        if after < 0:
            return True
        clause = f"{self.local}=?"
        params = [after]
        if self.chat_column:
            clause += f" AND {_q(self.chat_column)}=?"
            params.append(self.chat_value)
        fields = ",".join([_q(self.time), *self.servers])
        row = self.db.execute(f"SELECT {fields} FROM {_q(self.table)} WHERE {clause}", params).fetchone()
        if row is None:
            return False
        data = _row(row)
        return not isinstance(pos, dict) or (
            pos.get("create_time", _ts(data[_norm(self.time)])) == _ts(data[_norm(self.time)])
            and (
                "server_id" not in pos
                or pos["server_id"] == sanitize_platform_ids(_str(_get(data, *_SERVER)))
            )
        )

    def rows(self, after=None, *, desc=False, start_ts=None, end_ts=None, locator_only=False, local_id=None):
        clauses, params = [], []
        if self.chat_column:
            clauses.append(f"{_q(self.chat_column)}=?")
            params.append(self.chat_value)
        if after is not None:
            clauses.append(f"{self.local}>?")
            params.append(after)
        column = _q(self.time)
        # Native desktop rows use seconds or milliseconds. Only mixed-format
        # exports need the ISO / higher precision fallback.
        stamp = f"""CASE
            WHEN typeof({column})='integer' AND {column} BETWEEN 0 AND 99999999999 THEN {column}
            WHEN typeof({column})='integer' AND {column} BETWEEN 100000000000 AND 99999999999999 THEN {column}/1000
            ELSE archive_seconds({column}) END"""
        for op, bound in ((">=", start_ts), ("<=", end_ts)):
            if bound is not None:
                clauses.append(f"{stamp}{op}?")
                params.append(bound)
        if local_id is not None:
            clauses.append(f"{self.local}=?")
            params.append(local_id)
        fields = ",".join([_q(self.time), *self.servers]) if locator_only else "*"
        sql = f"SELECT {self.local} AS archive_local_id,{fields} FROM {_q(self.table)}"
        if clauses:
            sql += " WHERE " + " AND ".join(clauses)
        if not locator_only and local_id is None:
            sql += " ORDER BY "
            if after is None:
                sql += stamp + (" DESC," if desc else ",")
            sql += self.local + (" DESC" if desc else "")
        with closing(self.db.execute(sql, params)) as rows:
            for row in rows:
                yield _row(row)

    def message(self, r, conv_id, ts):
        local = int(r["archivelocalid"])
        server = _str(_get(r, *_SERVER))
        msg_id = server if server and server != "0" else f"{self.shard}:{local}:{ts}"
        content = _decode(_get(r, *_CONTENT), _int(_get(r, "WCDB_CT_message_content")) == 4)
        group = self.key.endswith("@chatroom")
        sender = _str(
            _get(
                r,
                "sender_username",
                "sender_wxid",
                "sender_id",
                "sender",
                "from_user",
                "from_username",
                "talker_id",
            )
        )
        real_sender = _get(r, "real_sender_id")
        real_id = _int(real_sender)
        sender = self.senders.get(real_id) or self.refs.get(sender, sender)
        owner = _str(
            _get(
                r,
                "is_owner",
                "is_self",
                "is_send",
                "is_sender",
                "from_me",
                "is_outgoing",
                "is_sent",
                "sent_by_me",
            )
        ).lower() in ("1", "true", "yes")
        local_type = _get(r, "local_type", "type", "msg_type", "message_type", "kind", default=1)
        if group:
            prefix = _PREFIX.match(content)
            if prefix and not owner and _str(real_sender) in ("", "0"):
                sender = prefix[1]
                content = content[prefix.end():]
            elif _base_type(local_type) != 1:
                content = re.sub(r"^[^\s:<>]+:\s*(?=<)", "", content, count=1)
        name = self.members.get((self.key, sender)) or self.names.get(sender)
        name = name or _display(_get(r, "sender_name", "sender_display_name", "sender_nickname", "from_name"))
        if not group and not name and (not sender or sender == self.key):
            name = self.names.get(self.key)
        owner_label = getattr(self, "owner_name", None) or "用户"
        name = owner_label if owner else name or ("群成员" if group else "对方")
        body = _body(
            local_type,
            _int(_get(r, "sub_type", "app_msg_type")),
            content,
            self.media_dir,
            ts,
            msg_id,
        )
        if body["kind"] == "file" or (body["kind"] != "image" and _get(r, "file_name")):
            meta = {}
            if self.resources:
                meta = _lookup(*self.resources, local, server)
            filename = _get(meta, *_FILENAME) or _get(r, "file_name") or body.get("file_name")
            path = _get(meta, *_FILEPATH) or _get(r, *_FILEPATH)
            size = _int(_get(meta, *_FILESIZE), _int(_get(r, *_FILESIZE), body.get("file_size")))
            if path and self.media_dir and not Path(_str(path)).is_absolute():
                path = str(Path(self.media_dir) / _str(path))
            body.update(file_name=_str(filename) or None, file_path=_str(path) or None, file_size=size)
            if body["kind"] == "file" and filename:
                body["text"] = "[文件] " + _str(filename)
        msg = WeChatMessage(
            conv_id=conv_id,
            msg_id=msg_id,
            shard=self.shard,
            local_id=local,
            create_time=ts,
            occurred_at=_iso(ts),
            sender_name=name,
            sender_person_id=_str(_get(r, "sender_person_id")) or None,
            is_owner=owner,
            **body,
        )
        if msg.kind == "image":
            if path := _str(_get(r, *_FILEPATH) or _get(r, "file_name")):
                msg._media_locator["path"] = path
            # Length-delimited protobuf strings can be nested in a resource record.
            packed = _get(r, "packed_info_data")
            if isinstance(packed, bytes) and (match := re.search(rb"\x20([0-9A-Fa-f]{32})", packed)):
                msg._media_locator["hash"] = match[1].decode("ascii").lower()
            msg._media_locator["talker_hash"] = hashlib.md5(
                self.key.encode(), usedforsecurity=False
            ).hexdigest()
        return msg


def _shard_key(shard):
    return (0, int(match[0]), shard) if (match := re.match(r"[0-9]+", shard)) else (1, 0, shard)


def _sort_key(m):
    return m.create_time, _shard_key(m.shard), m.local_id, m.msg_id


class _History:
    def fetch_incremental(
        self, platform_key: str, cursor: dict, *, since_ts: int | None = None, limit: int = 500
    ) -> tuple[list[WeChatMessage], dict]:
        conv_id = conversation_id(platform_key)
        updated, messages = dict(cursor), []
        if limit <= 0:
            return messages, updated
        with closing(self._streams(platform_key)) as streams:
            for stream in streams:
                pos = cursor.get(stream.shard, {})
                after = int(pos.get("local_id", -1) if isinstance(pos, dict) else pos)
                if not stream.cursor_valid(after, pos):
                    after = -1
                    updated.pop(stream.shard, None)
                with closing(stream.rows(after)) as rows:
                    for r in rows:
                        ts = _ts(r[_norm(stream.time)])
                        updated[stream.shard] = {
                            "local_id": int(r["archivelocalid"]),
                            "server_id": sanitize_platform_ids(_str(_get(r, *_SERVER))),
                            "create_time": ts,
                        }
                        if since_ts is not None and ts < since_ts:
                            continue
                        messages.append(stream.message(r, conv_id, ts))
                        if len(messages) == limit:
                            break
                if len(messages) == limit:
                    break
        return sorted(messages, key=_sort_key), updated

    def find_history_message(self, platform_key, conv_id, around, *, start_ts=None, end_ts=None):
        with closing(self._streams(platform_key)) as streams:
            for stream in streams:
                with closing(stream.rows(start_ts=start_ts, end_ts=end_ts, locator_only=True)) as rows:
                    for row in rows:
                        ts = _ts(row[_norm(stream.time)])
                        local = row["archivelocalid"]
                        raw = _str(_get(row, *_SERVER))
                        if not raw or raw == "0":
                            raw = f"{stream.shard}:{local}:{ts}"
                        if message_id(conv_id, raw) == around:
                            with closing(stream.rows(local_id=local)) as match:
                                return stream.message(next(match), conv_id, ts)
        return None

    def history_pages(self, platform_key, conv_id, *, start_ts, end_ts, page_size=500):
        # No global sort for import. Stream one shard at a time in local-id order.
        with closing(self._streams(platform_key)) as streams:
            for stream in streams:
                with closing(stream.rows(after=-1, start_ts=start_ts, end_ts=end_ts)) as rows:
                    while page := list(islice(rows, page_size)):
                        yield [stream.message(row, conv_id, _ts(row[_norm(stream.time)])) for row in page]

    def locate_files(self, platform_key, conv_id, missing):
        with closing(self._streams(platform_key)) as streams:
            for stream in streams:
                for (shard, local), expected in missing.items():
                    if shard != stream.shard:
                        continue
                    with closing(stream.rows(local_id=local)) as rows:
                        for row in rows:
                            msg = stream.message(row, conv_id, _ts(row[_norm(stream.time)]))
                            if msg.msg_id == expected and msg._media_locator:
                                yield msg

    def _history(self, platform_key, conv_id, query, start_ts, end_ts, sender, limit, desc, *, sender_is_owner=False):
        if limit <= 0:
            return []
        found = []
        query = query.casefold()
        for stream in self._streams(platform_key):
            count = 0
            with closing(stream.rows(desc=desc, start_ts=start_ts, end_ts=end_ts)) as rows:
                for row in rows:
                    ts = _ts(row[_norm(stream.time)])
                    msg = stream.message(row, conv_id, ts)
                    if (
                        sender
                        and not (sender_is_owner and msg.is_owner)
                        and sender != msg.sender_person_id
                        and sender.casefold() not in msg.sender_name.casefold()
                    ):
                        continue
                    text = "\n".join(
                        (
                            msg.text,
                            msg.file_name or "",
                            msg.media_summary or "",
                            _str(msg.quote.get("text")) if msg.quote else "",
                        )
                    )
                    if query and query not in text.casefold():
                        continue
                    found.append(msg)
                    count += 1
                    if count >= limit:
                        break
        select = heapq.nlargest if desc else heapq.nsmallest
        return select(limit, found, key=_sort_key)

    def search_history(
        self,
        platform_key: str,
        conv_id: str,
        *,
        query: str = "",
        start_ts: int | None = None,
        end_ts: int | None = None,
        sender: str = "",
        sender_is_owner: bool = False,
        limit: int = 50,
    ) -> list[WeChatMessage]:
        return self._history(
            platform_key, conv_id, query, start_ts, end_ts, sender, limit, True, sender_is_owner=sender_is_owner
        )

    def read_history_window(
        self,
        platform_key: str,
        conv_id: str,
        *,
        around_ts: int | None = None,
        start_ts: int | None = None,
        end_ts: int | None = None,
        limit: int = 40,
    ) -> list[WeChatMessage]:
        if around_ts is None:
            return self.search_history(platform_key, conv_id, start_ts=start_ts, end_ts=end_ts, limit=limit)[
                ::-1
            ]
        left = around_ts - 1 if end_ts is None else min(around_ts - 1, end_ts)
        right = around_ts if start_ts is None else max(around_ts, start_ts)
        before = self._history(platform_key, conv_id, "", start_ts, left, "", limit, True)
        after = self._history(platform_key, conv_id, "", right, end_ts, "", limit, False)
        n = min(len(before), max(limit // 2, limit - len(after)))
        return before[:n][::-1] + after[: limit - n]


class _Wx4SqliteReader(_History):
    def __init__(self, config: WeChatSourceConfig):
        if not config.db_dir:
            raise ValueError("A WeChat database directory is required")
        self.root = Path(config.db_dir)
        self.media_dir = config.media_dir

    def _open(self, path):
        return _readonly(path)

    def _contacts(self):
        path = self.root / "contact/contact.db"
        if not path.is_file():
            return {}, {}, {}
        with self._open(path) as db:
            return _contacts(db)

    def discover_conversations(self) -> list[dict]:
        names, _, _ = self._contacts()
        with self._open(self.root / "session/session.db") as db:
            table = _get(_tables(db), "SessionTable", "session", "sessions")
            if not table:
                raise ValueError("No WeChat session table")
            results = []
            for row in _records(db, table):
                key = _str(_get(row, "username", "session_username", "user_name", "talker", "str_usr_name"))
                if key:
                    results.append(_discovery(key, row, names))
        return sorted(results, key=lambda r: r["last_message_at"] or "", reverse=True)

    @contextmanager
    def _resources(self):
        for name in ("message/message_resource.db", "message_resource.db"):
            path = self.root / name
            if path.is_file():
                with self._open(path) as db:
                    table = _get(
                        _tables(db),
                        "message_resource",
                        "MessageResourceInfo",
                        "resources",
                        "MsgResource",
                        "MsgResourceInfo",
                        "resource",
                        "file_info",
                    )
                    if table:
                        yield db, table
                        return
        yield None

    def _streams(self, key):
        contacts = self._contacts()
        digest = hashlib.md5(key.encode(), usedforsecurity=False).hexdigest()
        files = sorted(
            (self.root / "message").glob("message_*.db"),
            key=lambda path: _shard_key(path.stem.removeprefix("message_")),
        )
        with self._resources() as resources:
            for path in files:
                match = re.fullmatch(r"message_(?!fts|resource)([A-Za-z0-9_-]+)\.db", path.name)
                if not match:
                    continue
                with self._open(path) as db:
                    tables = _tables(db)
                    table = _get(tables, "Msg_" + digest)
                    if not table:
                        continue
                    senders = {}
                    name_table = _get(tables, "Name2Id")
                    if name_table:
                        for row in _records(db, name_table, rowid=True):
                            senders[row["archiverowid"]] = _str(_get(row, "user_name", "username", "wxid"))
                    yield _MessageTable(
                        db,
                        table,
                        match[1],
                        key,
                        contacts,
                        self.media_dir,
                        senders=senders,
                        resources=resources,
                        owner_name=getattr(self, "owner_name", None),
                    )

    def extract_voice_blob(self, shard: str, local_id: int, server_id: str | None = None) -> bytes | None:
        if not re.fullmatch(r"[A-Za-z0-9_-]+", str(shard)):
            raise ValueError("Invalid media shard")
        path = self.root / "message" / f"media_{shard}.db"
        if path.is_file():
            with self._open(path) as db:
                return _voice(db, local_id, server_id)
        return None


class Wx4DirAdapter(_Wx4SqliteReader):
    """Read a plaintext db_storage directory."""

    def __init__(self, config: WeChatSourceConfig | Path, *, immutable=False):
        if not isinstance(config, WeChatSourceConfig):
            config = WeChatSourceConfig(adapter="wx4_dir", db_dir=str(config))
        super().__init__(config)
        self.immutable = immutable

    def _open(self, path):
        return _readonly(path, immutable=self.immutable)


class Wx4SqlCipherAdapter(_Wx4SqliteReader):
    """Read only authenticated, committed snapshots of db_storage."""

    def __init__(self, config: WeChatSourceConfig, shadow_dir: Path):
        super().__init__(config)
        self._key = parse_key_hex(config.key_hex or "")
        self.shadow = IncrementalShadowStore(shadow_dir)

    def _open(self, path):
        rel = path.relative_to(self.root).as_posix()
        snapshot = self.shadow.sync_db(path, rel, self._key)
        return _readonly(snapshot.shadow_path, immutable=True)


class _ExportReader(_History):
    def __init__(self, config: WeChatSourceConfig | Path):
        if not isinstance(config, WeChatSourceConfig):
            config = WeChatSourceConfig(db_path=str(config))
        if config.db_path:
            self.path = Path(config.db_path)
        elif config.db_dir:
            self.path = Path(config.db_dir) / "export/wechat.db"
        else:
            raise ValueError("An SQLite export is required")
        self.media_dir = config.media_dir

    def _layout(self, db):
        tables = _tables(db)
        sessions = _get(tables, *self.session_tables)
        messages = _get(tables, *self.message_tables)
        if not messages:
            for table in tables.values():
                cols = _columns(db, table)
                if _get(cols, *_TIME) and _get(cols, *_CONTENT) and _get(cols, *_CHAT):
                    messages = table
                    break
        if not messages:
            raise ValueError("No exported messages table")
        cols = _columns(db, messages)
        chat = _get(cols, *_CHAT)
        if not chat:
            raise ValueError("No conversation column in exported messages")
        return sessions, messages, chat

    def _sessions(self, db, layout):
        sessions, messages, chat = layout
        if sessions:
            for row in _records(db, sessions):
                key = _str(
                    _get(
                        row,
                        "username",
                        "wxid",
                        "talker",
                        "chat_username",
                        "session_username",
                        "peer_id",
                        *_CHAT,
                        "id",
                    )
                )
                if key:
                    ref = _get(row, chat)
                    if ref is None:
                        ref = _get(row, "id", default=key) if _norm(chat).endswith("id") else key
                    yield key, ref, row
        else:
            time = _get(_columns(db, messages), *_TIME)
            sql = f"SELECT {_q(chat)},max({_q(time)}) FROM {_q(messages)} GROUP BY {_q(chat)}"
            for ref, ts in db.execute(sql):
                yield _str(ref), ref, {"lasttimestamp": ts}

    def discover_conversations(self) -> list[dict]:
        with _readonly(self.path) as db:
            names, _, _ = _contacts(db)
            return [_discovery(key, row, names) for key, _, row in self._sessions(db, self._layout(db))]

    def _streams(self, key):
        with _readonly(self.path) as db:
            layout = self._layout(db)
            sessions, messages, chat = layout
            ref = key
            if sessions:
                ref = next((value for user, value, _ in self._sessions(db, layout) if user == key), key)
            yield _MessageTable(
                db,
                messages,
                "0",
                key,
                _contacts(db),
                self.media_dir,
                chat_column=chat,
                chat_value=ref,
                owner_name=getattr(self, "owner_name", None),
            )

    def extract_voice_blob(self, shard: str, local_id: int, server_id: str | None = None) -> bytes | None:
        with _readonly(self.path) as db:
            return _voice(db, local_id, server_id)


class WxrSqliteAdapter(_ExportReader):
    session_tables = ("chats", "chat")
    message_tables = ("messages", "message")


class MoectSqliteAdapter(_ExportReader):
    session_tables = ("sessions", "session", "conversations", "chats", "chat_session", "wx_session")
    message_tables = ("messages", "message", "chat_messages", "msg", "records", "wx_message")


def create_adapter(config: WeChatSourceConfig, shadow_dir: Path) -> WeChatArchiveAdapter:
    if config.adapter == "wx4_sqlcipher":
        return Wx4SqlCipherAdapter(config, shadow_dir)
    cls = {"wx4_dir": Wx4DirAdapter, "wxr_sqlite": WxrSqliteAdapter, "moect_sqlite": MoectSqliteAdapter}
    return cls[config.adapter](config)
