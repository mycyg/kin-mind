"""Configuration, internal conversation identity and model-visible archive records."""

from __future__ import annotations

import hashlib
import re
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator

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


class WeChatSourceConfig(BaseModel):
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)

    adapter: AdapterKind = "wx4_sqlcipher"
    db_dir: str | None = None
    db_path: str | None = None
    media_dir: str | None = None
    key_hex: str | None = Field(default=None, repr=False, exclude=True)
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
    media_key: str | None = None
    media_summary: str | None = None
    duration_sec: int | None = None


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
