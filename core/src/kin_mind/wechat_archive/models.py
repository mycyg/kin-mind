"""Configuration, internal conversation identity and model-visible archive records."""

from __future__ import annotations

import hashlib
import re
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, PrivateAttr, field_validator

ConversationTier = Literal["off", "query", "memory"]
AdapterKind = Literal["wx4_sqlcipher", "wxr_sqlite", "wx4_dir", "moect_sqlite"]

# Start a room match only at the beginning of a possible identifier. Retrying
# every suffix of a long ASCII attachment would make redaction quadratic.
_PLATFORM_ID = re.compile(
    r"(?<![0-9A-Za-z_-])[0-9A-Za-z_-]+(?:@|%40)chatroom|wxid_[A-Za-z0-9_-]*"
    r"|(?:@|%40)chatroom|platform_key|media_key|key_hex",
    re.IGNORECASE | re.ASCII,
)


def sanitize_platform_ids(text: str) -> str:
    return _PLATFORM_ID.sub("[已隐藏]", text)


def conversation_id(platform_key: str) -> str:
    return "wxconv_" + hashlib.sha256(platform_key.encode()).hexdigest()[:12]


def message_id(conv_id: str, raw_id: str) -> str:
    if re.fullmatch(r"wxmsg_[0-9a-f]{12}", raw_id):
        return raw_id
    return "wxmsg_" + hashlib.sha256(f"{conv_id}:{raw_id}".encode()).hexdigest()[:12]


class WeChatSourceConfig(BaseModel):
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)

    adapter: AdapterKind = "wx4_sqlcipher"
    db_dir: str | None = None
    db_path: str | None = None
    media_dir: str | None = None
    key_hex: str | None = Field(default=None, repr=False, exclude=True)
    max_duration_sec: int = 120
    max_asr_per_tick: int = 8
    max_vision_per_tick: int = 6
    poll_minutes: int = 5
    eventize_minutes: int = 30
    consolidate_minutes: int = 240
    backfill_days: int = 30
    workspace_roots: list[str] = Field(default_factory=list)


def _sanitize(value):
    if isinstance(value, str):
        return sanitize_platform_ids(value)
    if isinstance(value, dict):
        return {_sanitize(k): _sanitize(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_sanitize(v) for v in value]
    return value


class _VisibleRecord(BaseModel):
    model_config = ConfigDict(extra="forbid", validate_assignment=True)

    @field_validator("*", mode="after")
    @classmethod
    def _redact_identifiers(cls, value):
        return _sanitize(value)


class WeChatConversation(_VisibleRecord):
    internal_id: str
    display_name: str
    kind: Literal["p2p", "group"]
    tier: ConversationTier = "off"
    linked_person_id: str | None = None
    last_message_at: str | None = None
    message_count: int = 0


class WeChatForwardItem(_VisibleRecord):
    sender_name: str
    occurred_at: str | None
    kind: str
    text: str
    file_name: str | None = None


class WeChatMessage(_VisibleRecord):
    conv_id: str
    msg_id: str
    shard: str = "0"
    local_id: int = 0
    create_time: int
    occurred_at: str
    sender_name: str
    sender_person_id: str | None = None
    is_owner: bool = False
    kind: str
    text: str
    quote: dict | None = None
    forward_items: list[WeChatForwardItem] = Field(default_factory=list)
    file_name: str | None = None
    file_size: int | None = None
    file_path: str | None = None
    media_kind: str | None = None
    media_key: str | None = Field(default=None, exclude=True, repr=False)
    media_summary: str | None = None
    duration_sec: int | None = None
    _raw_msg_id: str | None = PrivateAttr(default=None)
    _media_locator: dict = PrivateAttr(default_factory=dict)

    def __init__(self, **data):
        raw = data.get("msg_id")
        path = data.pop("file_path", None) if data.get("kind") == "image" else data.get("file_path")
        if isinstance(raw, str) and "conv_id" in data:
            data["msg_id"] = message_id(data["conv_id"], raw)
        super().__init__(**data)
        if raw != self.msg_id:
            self._raw_msg_id = raw
        if path:
            self._media_locator["path"] = str(path)


class WeChatFileLink(_VisibleRecord):
    id: str
    conv_id: str
    conv_name: str
    msg_id: str
    file_name: str
    local_path: str | None
    size_bytes: int | None
    excerpt: str | None
    occurred_at: str
    sender_name: str

    @field_validator("msg_id")
    @classmethod
    def _internal_message_id(cls, value, info):
        return message_id(info.data["conv_id"], value) if "conv_id" in info.data else value
