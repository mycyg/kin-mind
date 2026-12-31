"""Synthetic tests for per-owner/group companion targets and exploration execution_brief context."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

from eventmem.core import Engine
from eventmem.core.models import Scope, SourceInput
from kin_mind import companion_host
from kin_mind.companions import person_a
from kin_mind.decision_context import execution_brief
from kin_mind.memory import MemoryContinuity
from kin_mind.model_view import for_model, leaks
from kin_mind.state import Mind

SCOPE = Scope(persona="kin-owner-awareness")
CO_OWNER = "person:person_b"
CONTACT = "person:contact_c"
FAMILY_GROUP = "group:family"
HOBBY_GROUP = "group:hobby"
OLDER_GROUP = "group:older"


def _setup(tmp_path):
    now = [datetime(2026, 12, 24, 7, 0, tzinfo=timezone.utc)]
    engine = Engine(tmp_path / "memory")
    mind = Mind(engine, SCOPE, clock=lambda: now[0].isoformat())
    seed = engine.receive(SourceInput(
        namespace="synthetic",
        key="seed",
        scope=SCOPE,
        authority="explicit",
        text="初始化记忆",
        occurred_at=(now[0] - timedelta(days=1)).isoformat(),
        metadata={"role": "user", "host_event": "message"},
    ))["id"]
    mind.initialize(agent_version="test-v1", evidence_ids=[seed])
    memory = MemoryContinuity(mind)
    memory.configure({
        "records": True,
        "owner_ids": [person_a, CO_OWNER],
        "known_people_names": {
            person_a: "小光",
            CO_OWNER: "林溪",
            CONTACT: "朋友丙",
            FAMILY_GROUP: "家庭群",
            HOBBY_GROUP: "周末小群",
            OLDER_GROUP: "旧兴趣群",
        },
    })
    cfg = {"root": str(engine.db.root), "scope": SCOPE.model_dump(), "agent_version": "test-v1"}
    return engine, mind, memory, cfg, now


def _record_turn(
    memory: MemoryContinuity,
    *,
    event_id: str,
    at: datetime,
    text: str,
    recipient: str,
    speaker: str,
    conversation_key: str,
    kind: str = "owner-message",
    chat_kind: str = "p2p",
    channel: str = "feishu",
) -> str:
    payload = {
        "id": event_id,
        "kind": kind,
        "at": at.isoformat(),
        "text": text,
        "channel": channel,
        "speaker_person_id": speaker,
        "recipient_person_id": recipient,
        "conversation_key": conversation_key,
        "conversation_kind": chat_kind,
        "chat_id": conversation_key,
        "actor": speaker,
        **({"state": "accepted", "message_id": f"msg-{event_id}"} if kind == "delivery" else {}),
    }
    res = memory.ingest(payload)
    return res["source_id"]


def test_companion_targets_recent_dialogue_limits_for_owners_groups_and_contacts(tmp_path):
    engine, mind, memory, cfg, now = _setup(tmp_path)
    base = now[0] - timedelta(hours=4)

    # Seed primary owner (person_a) turns.
    for i in range(4):
        _record_turn(
            memory,
            event_id=f"a-{i}",
            at=base + timedelta(minutes=i),
            text=f"小光私聊第 {i} 句",
            recipient=person_a,
            speaker=person_a if i % 2 == 0 else "agent:kin",
            conversation_key="chat:a",
            kind="owner-message" if i % 2 == 0 else "delivery",
        )

    # Seed 5 exchanges (10 turns) for co-owner (person_b), including >260 char text.
    long_b = "林溪长消息" + ("甲" * 300)
    for i in range(10):
        _record_turn(
            memory,
            event_id=f"b-{i}",
            at=base + timedelta(minutes=10 + i),
            text=long_b if i == 9 else f"林溪私聊第 {i} 句",
            recipient=CO_OWNER,
            speaker=CO_OWNER if i % 2 == 0 else "agent:kin",
            conversation_key="chat:b",
            kind="owner-message" if i % 2 == 0 else "delivery",
        )

    # Seed 4 exchanges (9 turns: includes a 2-bubble turn so last 3 exchanges hold 7 turns -> capped at 6).
    long_g = "家庭群长消息" + ("乙" * 300)
    group_script = [
        (person_a, "owner-message", "家庭群消息第 0 句"),
        ("agent:kin", "delivery", "家庭群消息第 1 句"),
        (CO_OWNER, "owner-message", "家庭群消息第 2 句"),
        (CO_OWNER, "owner-message", "家庭群消息第 3 句"),
        ("agent:kin", "delivery", "家庭群消息第 4 句"),
        (person_a, "owner-message", "家庭群消息第 5 句"),
        ("agent:kin", "delivery", "家庭群消息第 6 句"),
        (CO_OWNER, "owner-message", "家庭群消息第 7 句"),
        ("agent:kin", "delivery", long_g),
    ]
    for i, (sp, kind, text) in enumerate(group_script):
        _record_turn(
            memory,
            event_id=f"g-{i}",
            at=base + timedelta(minutes=30 + i),
            text=text,
            recipient=FAMILY_GROUP,
            speaker=sp,
            conversation_key="chat:family",
            kind=kind,
            chat_kind="group",
        )

    # Seed 4 exchanges (8 turns) for ordinary contact, including >260 char text.
    long_c = "朋友丙长消息" + ("丙" * 300)
    for i in range(8):
        _record_turn(
            memory,
            event_id=f"c-{i}",
            at=base + timedelta(minutes=50 + i),
            text=long_c if i == 7 else f"朋友丙私聊第 {i} 句",
            recipient=CONTACT,
            speaker=CONTACT if i % 2 == 0 else "agent:kin",
            conversation_key="chat:c",
            kind="owner-message" if i % 2 == 0 else "delivery",
        )

    targets = companion_host.dispatch_companion(engine, cfg, "companion-targets", {
        "routes": {
            person_a: {"person_id": person_a, "conversation_key": "chat:a", "channel": "feishu"},
            CO_OWNER: {"person_id": CO_OWNER, "conversation_key": "chat:b", "channel": "feishu"},
            FAMILY_GROUP: {"person_id": FAMILY_GROUP, "conversation_key": "chat:family", "channel": "feishu"},
            CONTACT: {"person_id": CONTACT, "conversation_key": "chat:c", "channel": "feishu"},
        }
    })

    # Invariant: person_a MUST NOT carry recent_dialogue.
    assert "recent_dialogue" not in targets[person_a]

    # Co-owner gets up to 8 turns (exchanges=4, [-8:]) with 260-char slice and traceable source_id.
    b_turns = targets[CO_OWNER]["recent_dialogue"]
    assert len(b_turns) == 8
    assert b_turns[0]["text"] == "林溪私聊第 2 句"
    assert len(b_turns[-1]["text"]) == 260
    assert all(t["source_id"].startswith("src_") and t["channel"] == "feishu" for t in b_turns)

    # Bound group gets up to 6 turns (exchanges=3, [-6:]) with true speaker_person_id and source_id.
    g_turns = targets[FAMILY_GROUP]["recent_dialogue"]
    assert len(g_turns) == 6
    assert len(g_turns[-1]["text"]) == 260
    assert all(t["source_id"].startswith("src_") for t in g_turns)
    assert all(t.get("speaker_person_id") != FAMILY_GROUP for t in g_turns)
    assert {t["speaker_person_id"] for t in g_turns} == {person_a, CO_OWNER, "agent:kin"}

    # Ordinary contact stays capped at 4 turns and 240-char slice.
    c_turns = targets[CONTACT]["recent_dialogue"]
    assert len(c_turns) == 4
    assert c_turns[0]["text"] == "朋友丙私聊第 4 句"
    assert len(c_turns[-1]["text"]) == 240
    assert all(t["source_id"].startswith("src_") for t in c_turns)

    # Group fallback works by recipient when conversation_key does not match stored key.
    fallback_group = companion_host.dispatch_companion(engine, cfg, "companion-context", {
        "person_id": FAMILY_GROUP,
        "conversation_key": "chat:family-other-route",
        "agenda_only": True,
    })
    assert len(fallback_group["recent_dialogue"]) == 6

    # Model-facing projection keeps source_id clean with zero metadata leaks.
    assert not leaks(for_model(targets))


def test_execution_brief_omits_owners_recent_dialogue_when_already_covered(tmp_path):
    _, mind, memory, _, now = _setup(tmp_path)
    base = now[0] - timedelta(hours=2)

    # Single-owner 6 exchanges: latest 4 exchanges already in recent_dialogue cover all recent owner turns.
    for i in range(12):
        _record_turn(
            memory,
            event_id=f"single-{i}",
            at=base + timedelta(minutes=i),
            text=f"小光单人对话 {i}",
            recipient=person_a,
            speaker=person_a if i % 2 == 0 else "agent:kin",
            conversation_key="chat:a",
            kind="owner-message" if i % 2 == 0 else "delivery",
        )

    shown = []
    brief = execution_brief(mind, question="回顾近况", evidence_ids=[], shown=shown)
    assert brief["recent_dialogue"]
    assert "owners_recent_dialogue" not in brief


def test_execution_brief_adds_deduped_owners_recent_dialogue_and_tracks_erasure_lineage(tmp_path):
    engine, mind, memory, _, now = _setup(tmp_path)
    base = now[0] - timedelta(hours=6)

    # Older group (should be excluded because only top 2 active groups are included).
    _record_turn(
        memory,
        event_id="og-0",
        at=base,
        text="很早之前的旧兴趣群消息",
        recipient=OLDER_GROUP,
        speaker=person_a,
        conversation_key="chat:older",
        chat_kind="group",
    )

    # Earlier turns for primary owner (4 turns -> latest 3 kept), co-owner (4 turns -> latest 3 kept),
    # and two active groups (3 turns each -> total capped at 8).
    owner_a_sources = []
    for i in range(4):
        sid = _record_turn(
            memory,
            event_id=f"oa-{i}",
            at=base + timedelta(minutes=10 + i),
            text=("小光超长背景" + "丁" * 300) if i == 3 else f"小光近况 {i}",
            recipient=person_a,
            speaker=person_a if i % 2 == 0 else "agent:kin",
            conversation_key="chat:a",
            kind="owner-message" if i % 2 == 0 else "delivery",
        )
        owner_a_sources.append(sid)

    co_owner_sources = []
    for i in range(4):
        sid = _record_turn(
            memory,
            event_id=f"ob-{i}",
            at=base + timedelta(minutes=20 + i),
            text=f"林溪近况 {i}",
            recipient=CO_OWNER,
            speaker=CO_OWNER if i % 2 == 0 else "agent:kin",
            conversation_key="chat:b",
            kind="owner-message" if i % 2 == 0 else "delivery",
        )
        co_owner_sources.append(sid)

    family_sources = []
    for i in range(3):
        sid = _record_turn(
            memory,
            event_id=f"fg-{i}",
            at=base + timedelta(minutes=30 + i),
            text=f"家庭群近况 {i}",
            recipient=FAMILY_GROUP,
            speaker=person_a if i % 2 == 0 else CO_OWNER,
            conversation_key="chat:family",
            chat_kind="group",
        )
        family_sources.append(sid)

    for i in range(3):
        _record_turn(
            memory,
            event_id=f"hg-{i}",
            at=base + timedelta(minutes=40 + i),
            text=f"周末小群近况 {i}",
            recipient=HOBBY_GROUP,
            speaker=CO_OWNER if i % 2 == 0 else person_a,
            conversation_key="chat:hobby",
            chat_kind="group",
        )

    # Crowd out brief["recent_dialogue"] with 5 exchanges from an ordinary contact.
    for i in range(10):
        _record_turn(
            memory,
            event_id=f"crowd-{i}",
            at=base + timedelta(minutes=60 + i),
            text=f"朋友丙连续消息 {i}",
            recipient=CONTACT,
            speaker=CONTACT if i % 2 == 0 else "agent:kin",
            conversation_key="chat:c",
            kind="owner-message" if i % 2 == 0 else "delivery",
        )

    shown = []
    brief = execution_brief(mind, question="整理近期话题", evidence_ids=[], shown=shown)

    # Existing recent_dialogue stays untouched (all contact turns).
    assert brief["recent_dialogue"]
    assert all(t["recipient_person_id"] == CONTACT for t in brief["recent_dialogue"])

    extra = brief["owners_recent_dialogue"]
    assert len(extra) == 8
    recent_sids = {t["source_id"] for t in brief["recent_dialogue"]}
    extra_sids = {t["source_id"] for t in extra}
    assert recent_sids.isdisjoint(extra_sids)

    # Per-target cap (<= 3), priority order (person_a: 3, person_b: 3, most active group hobby: 2),
    # old 3rd group excluded.
    counts: dict[str, int] = {}
    for entry in extra:
        counts[entry["recipient_person_id"]] = counts.get(entry["recipient_person_id"], 0) + 1
        assert set(entry) <= {
            "role",
            "text",
            "occurred_at",
            "speaker_person_id",
            "recipient_person_id",
            "channel",
            "source_id",
        }
        assert len(entry["text"]) <= 260
        assert "conversation_key" not in entry and "chat_id" not in entry
    assert counts[person_a] == 3
    assert counts[CO_OWNER] == 3
    assert counts[HOBBY_GROUP] == 2
    assert OLDER_GROUP not in counts

    # Erasure lineage: every source_id in owners_recent_dialogue is recorded in `shown`.
    shown_sids = {ref.get("source_id") for ref in shown if isinstance(ref, dict)}
    assert extra_sids <= shown_sids
    assert not leaks(for_model(brief))

    # Deleting a surfaced owner source removes it from subsequent briefs cleanly.
    erased_sid = owner_a_sources[-1]
    engine.delete(erased_sid)
    shown_after = []
    brief_after = execution_brief(mind, question="整理近期话题", evidence_ids=[], shown=shown_after)
    remaining = {turn["source_id"] for turn in brief_after["owners_recent_dialogue"]}
    assert remaining and erased_sid not in remaining
    assert extra_sids - {erased_sid} <= remaining
    assert set(owner_a_sources[:-1] + co_owner_sources[-3:]) <= remaining
    assert "小光超长背景" not in str(brief_after)
    assert remaining <= {ref.get("source_id") for ref in shown_after if isinstance(ref, dict)}
