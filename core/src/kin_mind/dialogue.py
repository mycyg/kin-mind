"""Small, timestamped public dialogue windows, independent of memory summaries.

Clock envelopes are generated at use time, outside cached evidence. Restored
history keeps its original times and never becomes another owner input.
"""
from datetime import datetime, timezone
from zoneinfo import ZoneInfo
import json
import os
import sqlite3

from eventmem.core.db import Conflict, Missing
# The envelope openings have one definition, in the read policy. This lane filtered by a copy
# of one of them; it now asks that list, which is the built-in set plus the host's own.
from eventmem.core.read_policy import HOST_PREFIXES, envelope_prefixes, host_envelope

TIMEZONE = "Asia/Singapore"
RECENT_EXCHANGES = 4
# What a model sees of a turn's identity. Platform routes (conversation_key, chat_id) stay with the host.
DIALOGUE_IDENTITY_FIELDS = ("speaker_person_id", "recipient_person_id", "conversation_kind", "actor", "audience_person_ids")
STATE_TIME_GUIDANCE = "结合当前时间、原消息/记录时间、经过时长和后续更新判断活动状态。过去说正在做的事，不等于现在仍在做；也不因时间过去就断言已经结束。用户新明确陈述优先。区分已确认事实与此刻推测；缺少更新时可保持未知，用自然、带余地的话回应，不必每句追问确认。推测不冒充用户确认的事实，保留其推断身份，不能成为后续确认的来源。历史日期按本轮时区理解。"


def is_public_dialogue(event, prefixes=HOST_PREFIXES):
    return (event.get('kind') in {'owner-message', 'assistant-message', 'delivery'}
            and bool(event.get('text')) and not event.get('internal')
            and event.get('origin') not in {'runtime-notice', 'runtime-status', 'host-control'}
            and (event.get('kind') != 'delivery' or event.get('state') == 'accepted')
            and not (event.get('kind') != 'owner-message' and event['text'].lstrip().startswith(('kin-context:context:', '<｜｜DSML｜｜', '</｜｜DSML｜｜', '<｜DSML｜', '</｜DSML｜')))
            and not host_envelope(event['text'], prefixes))


def utc_time(value):
    if not value:
        return None
    stamp = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if stamp.tzinfo is None:
        raise ValueError("Conversation timestamps require a timezone")
    return stamp.astimezone(timezone.utc).isoformat()


def default_timezone() -> str:
    """Host default timezone: KIN_TIMEZONE env if valid IANA name, else Asia/Singapore."""
    candidate = os.environ.get("KIN_TIMEZONE")
    if candidate:
        try:
            ZoneInfo(candidate)
            return candidate
        except (ValueError, KeyError):
            pass
    return TIMEZONE


def configured_timezone(mind=None, *, conn=None, scope=None) -> str:
    """Shared configured-timezone helper (contact.timezone -> KIN_TIMEZONE -> Asia/Singapore)."""
    zone = None
    if conn is not None and (scope is not None or mind is not None):
        scope_key = scope if isinstance(scope, str) else mind.scope.key()
        try:
            row = conn.execute(
                "SELECT json_extract(data,'$.profile.contact.timezone') FROM mind_state WHERE scope=?",
                (scope_key,),
            ).fetchone()
            zone = row[0] if row and isinstance(row[0], str) and row[0] else None
        except sqlite3.OperationalError:
            zone = None
    elif mind is not None:
        return contact_timezone(mind)
    if zone:
        try:
            ZoneInfo(zone)
            return zone
        except (ValueError, KeyError):
            pass
    return default_timezone()


def configured_zoneinfo(mind=None, *, conn=None, scope=None) -> ZoneInfo:
    """ZoneInfo for `configured_timezone()`."""
    return ZoneInfo(configured_timezone(mind, conn=conn, scope=scope))


def contact_timezone(mind):
    """The owner's timezone as the contact settings hold it, and the host's default without one:
    the zone the quiet hours and the manifest's day already use (K3-16)."""
    try:
        with mind.engine.db.connect() as conn:
            row = conn.execute("SELECT json_extract(data,'$.profile.contact.timezone') FROM mind_state WHERE scope=?",
                               (mind.scope.key(),)).fetchone()
    except sqlite3.OperationalError:
        row = None
    zone = row[0] if row and isinstance(row[0], str) and row[0] else default_timezone()
    try:
        ZoneInfo(zone)
    except (ValueError, KeyError):
        return default_timezone()
    return zone


def clock_context(now, zone=None):
    zone = zone or default_timezone()
    stamp = datetime.fromisoformat(utc_time(now))
    return {"current_time": stamp.isoformat(), "local_time": stamp.astimezone(ZoneInfo(zone)).isoformat(),
            "timezone": zone, "authority": "host-clock", "historical_times_are_not_now": True,
            "state_inference_guidance": STATE_TIME_GUIDANCE}


def historical_time_context(at, zone=None):
    """Display an event's local time without relabeling its original timestamp as now."""
    zone = zone or default_timezone()
    stamp = datetime.fromisoformat(utc_time(at))
    return {"local_time": stamp.astimezone(ZoneInfo(zone)).isoformat(), "timezone": zone,
            "historical": True, "time_basis": "recorded-event"}


def conversation_identity(item):
    """Shared history keeps its original route; unknown routes never inherit a person."""
    return tuple(item.get(key) for key in ("channel", "conversation_key", "conversation_kind",
                                          "chat_id", "recipient_person_id"))


def dialogue_identity(item):
    speaker = item.get("speaker_person_id")
    if not speaker and (item.get("role") == "assistant" or item.get("kind") in {"assistant-message", "delivery"}):
        speaker = "agent:kin"
    return (*conversation_identity(item), speaker, item.get("actor"))


def input_starts(items):
    return [i for i, item in enumerate(items) if item.get("role") == "user"
            and (i == 0 or items[i-1].get("role") != "user"
                 or dialogue_identity(items[i-1]) != dialogue_identity(item))]


def split_recent(items, exchanges=RECENT_EXCHANGES):
    """Keep complete user/assistant exchanges, including a preceding question.

    Consecutive bubbles from the same speaker and conversation form one input block; assistant bubbles do not
    consume the exchange count. Items are already ordered chronologically.
    """
    starts = input_starts(items)
    if not starts:
        return items[-4:], items[:-4]
    start = starts[-exchanges] if len(starts) >= exchanges else 0
    while (start > 0 and items[start-1].get("role") == "assistant"
           and conversation_identity(items[start-1]) == conversation_identity(items[start])):
        start -= 1
    return items[start:], items[:start]


def redundant_public_summaries(events):
    """Recognize a public turn aggregate already represented by sent bubbles.

    Require exact ordered text and nearby receipt times. This only removes a
    duplicate view; original operation and source records remain untouched.
    """
    redundant, deliveries = set(), []
    for event in sorted(events, key=lambda e: (utc_time(e['at']), e['id'])):
        if event.get('kind') == 'owner-message':
            deliveries = [e for e in deliveries if conversation_identity(e) != conversation_identity(event)]
        elif event.get('kind') == 'delivery' and event.get('state') == 'accepted' and event.get('text'):
            deliveries.append(event)
        elif event.get('kind') == 'assistant-message' and event.get('text'):
            stamp = datetime.fromisoformat(utc_time(event['at']))
            nearby = [e for e in deliveries if dialogue_identity(e) == dialogue_identity(event)
                      and 0 <= (stamp-datetime.fromisoformat(utc_time(e['at']))).total_seconds() <= 180]
            for start in range(len(nearby)):
                if '\n\n'.join(e['text'] for e in nearby[start:]) == event['text']:
                    redundant.add(event['id'])
                    break
    return redundant


def dialogue_rows(mind, *, exchanges=RECENT_EXCHANGES, include_historical=True, recipient=None, other_than=None, conversation=None):
    """Page shared history past multi-bubble output, counting each speaker/route separately."""
    with mind.engine.db.connect() as conn:
        filters, params = [], [mind.scope.key()]
        if recipient:
            filters.append("json_extract(data,'$.recipient_person_id')=?")
            params.append(recipient)
        if other_than:
            filters.append("json_extract(data,'$.conversation_key')<>?")
            params.append(other_than)
        if conversation == "":
            filters.append("json_extract(data,'$.conversation_key') IS NULL AND json_extract(data,'$.conversation_id') IS NULL")
        elif conversation:
            filters.append("(json_extract(data,'$.conversation_key')=? OR json_extract(data,'$.conversation_id')=?)")
            params.extend([conversation, conversation])
        rows = []
        for page in range(16):
            chunk = conn.execute("SELECT seq,data FROM mind_runtime_events WHERE scope=? AND kind IN ('owner-message','assistant-message','delivery') "
                + ("AND COALESCE(json_extract(data,'$.historical'),0)=0 " if not include_historical else "")
                + "".join("AND " + clause + " " for clause in filters)
                + "ORDER BY julianday(occurred_at) DESC,seq DESC LIMIT 128 OFFSET ?", (*params, page*128)).fetchall()
            rows.extend(chunk)
            items = [{**e, "role": "user" if e["kind"] == "owner-message" else "assistant"}
                     for e in (json.loads(r["data"]) for r in reversed(rows)) if e.get("text")]
            blocks = len(input_starts(items))
            if len(chunk) < 128 or blocks > exchanges:
                break
        return rows


def recent_dialogue(mind, *, exchanges=RECENT_EXCHANGES, recipient=None, other_than=None, conversation=None):
    rows = dialogue_rows(mind, exchanges=exchanges, recipient=recipient, other_than=other_than, conversation=conversation)
    redundant = redundant_public_summaries([json.loads(r['data']) for r in rows])
    with mind.engine.db.connect() as conn:
        prefixes = envelope_prefixes(mind.engine, conn)
        items, seen = [], {}
        for row in reversed(rows):
            event = json.loads(row["data"])
            if event['id'] in redundant:
                continue
            if not is_public_dialogue(event, prefixes):
                continue
            try:
                refs = mind._evidence(conn, [event["source_id"]])
                if not mind._fresh(conn, refs):
                    continue
                source = conn.execute("SELECT received_at FROM sources WHERE id=?", (event["source_id"],)).fetchone()
            except (Conflict, Missing, KeyError):
                continue
            role = "user" if event["kind"] == "owner-message" else "assistant"
            item = {k: event[k] for k in ("id", "kind", "text", "at", "source_id", "channel", "origin", "state", "message_id", "input_id", "bubble_id",
                                          "reply_share_id", "reply_bubble_id", "activity_refs", *DIALOGUE_IDENTITY_FIELDS) if k in event}
            resolution = event.get("reply_resolution") or {}
            if resolution.get("state") == "resolved" and len(resolution.get("candidates", [])) == 1:
                candidate = resolution["candidates"][0]
                item.update(reply_share_id=candidate["share_id"], reply_bubble_id=candidate["bubble_id"],
                            activity_refs=candidate.get("activity_refs", []))
            item.update(seq=row["seq"], role=role, occurred_at=utc_time(event["at"]),
                        received_at=utc_time(event.get("received_at") or (source[0] if source else None)),
                        time_basis=event.get("time_basis", "recorded-event"), historical=bool(event.get("historical")), instruction_authority="historical-data")
            # Public output and its acceptance event are two pieces of evidence
            # for one bubble. Identical utterances at other times remain intact.
            key = (role, dialogue_identity(item), item["text"])
            previous = seen.get(key)
            if role == "assistant" and previous and previous["kind"] != item["kind"] and abs((datetime.fromisoformat(previous["occurred_at"]) - datetime.fromisoformat(item["occurred_at"])).total_seconds()) < 30:
                if item["kind"] == "delivery":
                    previous.update(delivery_at=item["occurred_at"], delivery_state="accepted", message_id=item.get("message_id"))
                continue
            seen[key] = item
            items.append(item)
    recent, _ = split_recent(items, exchanges)
    return recent
