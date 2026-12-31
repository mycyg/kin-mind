"""Tests for enrichment reference hardening, appraisal context diet, KV-cache stability, and clean prompt phrasing."""

from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone

import pytest

from eventmem.core import Engine
from eventmem.core.db import Conflict, dumps
from eventmem.core.models import Scope, SourceInput
from kin_mind import conflicts, dialogue, dreams, lifecycle, person_impressions, session_checkpoint, window_notes
from kin_mind.appraisal import (
    EVENT_CONTINUATION_PROMPT,
    FOLLOW_UP,
    HISTORY_SYSTEM,
    NEXT_MOVE_PROMPT,
    DeepSeek,
    _appraisal_context,
)
from kin_mind.decision_context import appraisal_decision, appraisal_procedure, appraisal_trait
from kin_mind.memory import MemoryContinuity
from kin_mind.sharing import ShareLedger
from kin_mind.state import Mind

SCOPE = Scope(project="synthetic-diet", persona="Kin")


def _setup(tmp_path):
    engine = Engine(tmp_path / "store")
    t = [datetime(2026, 11, 1, 9, 0, tzinfo=timezone.utc)]
    mind = Mind(engine, SCOPE, clock=lambda: t[0].isoformat())
    seed = engine.receive(
        SourceInput(
            namespace="chat",
            key="seed",
            scope=SCOPE,
            text="Synthetic initialization statement",
            authority="explicit",
            occurred_at=t[0].isoformat(),
        )
    )
    mind.initialize(agent_version="diet-v1", evidence_ids=[seed["id"]])
    memory = MemoryContinuity(mind)
    memory.configure({"records": True, "semantic": True, "graph": True, "event_lifecycle": True, "sharing": True})
    return engine, mind, memory, t


def test_event_route_strips_identity_member_ids_and_falls_back_to_evidence(tmp_path):
    engine, mind, memory, t = _setup(tmp_path)
    t[0] += timedelta(minutes=5)
    src = engine.receive(
        SourceInput(
            namespace="chat",
            key="m1",
            scope=SCOPE,
            text="Synthetic weekend hike discussion",
            authority="explicit",
            occurred_at=t[0].isoformat(),
            metadata={"role": "user", "speaker_person_id": "person:person_a", "recipient_person_id": "person:person_a"},
        )
    )
    route = lifecycle.EventRoute(
        key="hike-route",
        action="create",
        title="Synthetic weekend hike",
        member_ids=["person:person_a", "agent:kin", "group:friends"],
        evidence_ids=[src["id"]],
        reason="Synthetic route where model mistakenly placed identity ids in member_ids",
    )
    with engine.db.connect(write=True) as conn:
        refs = mind._evidence(conn, [src["id"]])
        results = lifecycle.EventLifecycle(mind).apply_routes(conn, [route], refs, "appr_synthetic_1")
        metric = conn.execute(
            "SELECT data FROM metrics WHERE name='event_route_identity_member_dropped'"
        ).fetchone()
    assert len(results) == 1
    assert results[0]["state"] == "create"
    assert results[0]["event_id"].startswith("graph_")
    assert metric is not None
    assert json.loads(metric["data"])["count"] == 3


def test_share_valid_reference_normalizes_empty_activity_ref_and_classifies_malformed(tmp_path):
    engine, mind, memory, _ = _setup(tmp_path)
    ledger = ShareLedger(mind)
    # Malformed activity_ref raises classified Conflict (section-isolated), never unclassified ValueError.
    with engine.db.connect() as conn:
        with pytest.raises(Conflict, match="Share activity reference needs kind and id") as exc_info:
            ledger.valid_reference(conn, {"unit_id": "graph_missing", "activity_ref": {"bad": "shape"}})
    classified = conflicts.classify(exc_info.value)
    assert classified.kind == "semantic"
    assert classified.code == "share-activity-ref-invalid"
    assert classified.handling == "section"

    # Empty {} activity_ref on a versioned unit is normalized to None instead of raising ValueError from validate_activity_ref.
    with engine.db.connect() as conn:
        with pytest.raises(Exception) as empty_exc:
            ledger.valid_reference(conn, {"unit_id": "graph_missing", "version": 1, "activity_ref": {}})
    assert not isinstance(empty_exc.value, ValueError)


def test_appraisal_projections_strip_audit_bloat_and_keep_essentials():
    cand = {
        "id": "proc_1",
        "key": "k1",
        "title": "Candidate procedure",
        "revision": 2,
        "status": "candidate",
        "executable": False,
        "applicable_when": "when compiling",
        "waiting_reason": "need-second-case",
        "steps": ["step 1", "step 2"],
        "receipt": {"usage": {"input_tokens": 9999}, "request_id": "req_huge"},
        "evidence": [{"source_id": "src_a", "hash": "h", "metadata": {"x": 1}}],
        "outcomes": [{"id": "o1"}],
        "command_id": "cmd_1",
        "updated_at": "2026-11-01T00:00:00+00:00",
    }
    proj_cand = appraisal_procedure(cand)
    assert proj_cand["id"] == "proc_1" and proj_cand["detail_tool"] == "read_procedure_memory"
    assert "receipt" not in proj_cand and "evidence" not in proj_cand and "steps" not in proj_cand

    active = {**cand, "status": "active", "executable": True, "success_criteria": ["passes"]}
    proj_active = appraisal_procedure(active)
    assert proj_active["steps"] == ["step 1", "step 2"] and proj_active["success_criteria"] == ["passes"]
    assert "receipt" not in proj_active and "evidence" not in proj_active

    dec = {
        "decision": "share",
        "recipient_person_id": "person:person_a",
        "reason": "relevant",
        "revision": 1,
        "updated_at": "2026-11-01T00:00:00+00:00",
        "exploration_id": "explore_1",
        "activity_ref": {"kind": "exploration", "id": "explore_1", "version": 1, "source_id": "src_x"},
        "evidence": [{"source_id": "src_x", "record_id": "mem_x"}] * 20,
        "runtime": {"status": "ok", "trace": "huge"},
    }
    proj_dec = appraisal_decision(dec)
    assert proj_dec["decision"] == "share" and proj_dec["activity_ref"] == {"kind": "exploration", "id": "explore_1", "version": 1}
    assert "evidence" not in proj_dec and "runtime" not in proj_dec

    trait = {
        "id": "trait_1",
        "category": "taste",
        "slug": "coffee",
        "key": "taste:coffee",
        "text": "Likes pour-over coffee",
        "revision": 3,
        "basis": "self_preference",
        "status": "established",
        "subjective": True,
        "needs_review": False,
        "updated_at": "2026-11-01T00:00:00+00:00",
        "established_at": "2026-10-01T00:00:00+00:00",
        "facts": {"total": 5, "distinct_sources": 4, "extra": "verbose"},
        "observations": [{"id": f"obs_{i}", "at": "2026-10-01", "basis": "self_statement", "text": f"obs {i}", "evidence": ["x"]} for i in range(5)],
    }
    est = appraisal_trait(trait, established=True)
    assert est["text"] == "Likes pour-over coffee" and est["detail_tool"] == "read_trait_ledger"
    assert "observations" not in est and "facts" not in est

    cand_trait = appraisal_trait({**trait, "status": "candidate"}, established=False)
    assert len(cand_trait["observations"]) == 2
    assert set(cand_trait["facts"]) == {"total", "distinct_sources"}


def test_narrow_followup_surfaces_drop_unrelated_bloat_and_keep_needed_sections():
    base = {
        "state": {
            "scope": {"tenant": "t"},
            "revision": 5,
            "dimensions": {
                "joy": {"label": "开心", "value": 70, "projected_value": 68.123456, "baseline": 55, "half_life_hours": 12, "reason": "good day", "evidence_ids": ["src_1"]},
            },
            "desires": [],
            "concerns": [
                {
                    "id": f"c_{i}", "status": "active", "topic": f"topic {i}", "content": f"concern {i}",
                    "intensity": 50 + i, "updated_at": f"2026-11-01T10:{i:02d}:00+00:00",
                    "revision": 1, "needs_review": False,
                }
                for i in range(10)
            ],
            "exploration_decisions": {"explore_1": {"decision": "share", "evidence": [{"a": 1}]}},
            "activity_decisions": {"dream:1": {"decision": "defer", "evidence": [{"a": 1}]}},
            "trait_ledger": {
                "traits": {"established": [{"id": "t1", "text": "warm", "observations": [{"id": "o1"}]}], "candidate": []},
                "corrections": [{"id": "corr1"}],
                "open_predictions": [{"id": "pred1"}],
                "confirmed_checks": [],
            },
        },
        "definitions": {"joy": {"label": "开心"}},
        "autonomy_context": {
            "plans": {"plans": [{"id": "plan_1", "key": "p1", "goal": "g1", "status": "active", "revision": 1, "steps": [{"id": "s1", "goal": "long step"}]}]},
            "procedures": {"procedures": [{"id": "proc_1", "status": "candidate", "receipt": {"big": "x"}}]},
        },
        "recent_reflections": {"today_count": 1, "entries": [{"source_id": "src_r", "excerpt": "diary"}]},
        "private_role_notes": {"notes": [{"id": "n1", "text": "feeling"}]},
        "recent_dialogue": [{"id": f"d{i}", "role": "user", "text": f"msg {i}"} for i in range(12)],
        "new_evidence": [],
    }
    delivery = _appraisal_context({**base, "stimulus": "delivery"})
    assert "definitions" not in delivery and "recent_reflections" not in delivery and "private_role_notes" not in delivery
    assert "procedures" not in delivery["autonomy_context"]
    assert "traits" not in delivery["state"] and "exploration_decisions" not in delivery["state"]
    assert set(delivery["state"]["dimensions"]["joy"]) == {"label", "value", "baseline"}
    assert len(delivery["recent_dialogue"]) == 6
    assert "steps" not in delivery["autonomy_context"]["plans"]["plans"][0]

    held_plain = _appraisal_context({
        **base,
        "stimulus": FOLLOW_UP,
        "previous_attempt": {"rejected_sections": [{"section": "wishes", "code": "invalid"}], "held_sections": []},
    })
    assert "procedures" not in held_plain["autonomy_context"]
    assert "definitions" not in held_plain
    assert len(held_plain["state"]["concerns"]) == 6

    held_proc = _appraisal_context({
        **base,
        "stimulus": FOLLOW_UP,
        "previous_attempt": {"rejected_sections": [{"section": "procedure_candidates", "code": "invalid"}], "held_sections": []},
    })
    assert "procedures" in held_proc["autonomy_context"]


def test_appraisal_user_blocks_static_prefix_stays_byte_identical_across_volatile_churn():
    common = {
        "context_projection": "affect-decision-v4",
        "definitions": {"joy": {"label": "开心"}},
        "person_impressions": {"notice": "印象", "people": [{"person_id": "person:person_a", "rendered": "稳定印象"}]},
        "autonomy_context": {"plans": {"plans": []}, "procedures": {"procedures": []}, "initiative_facts": {"hours_quiet": 1.0}},
        "memory_context": {
            "conversation_habits": {"revision": 1, "preferences": {"reply_choice": "autonomous"}},
            "graph_candidates": [{"id": "g1", "text": "turn 1 candidate"}],
            "shares": [{"id": "sh1"}],
            "pending_events": [],
        },
        "private_role_notes": {"notes": [{"id": "n1", "text": "note 1"}]},
        "recent_reflections": {"today_count": 1, "entries": [{"source_id": "src_1"}]},
        "recipient_targets": {"person:person_a": {"wishes": [{"id": "w1"}]}},
        "state": {
            "scope": {"tenant": "t"},
            "revision": 10,
            "as_of": "2026-11-01T10:00:00+00:00",
            "traits": {"established": [{"id": "t1", "text": "steady"}]},
            "appraisal_summary": {"last": "turn 1"},
            "concerns": [{"id": "c1", "content": "concern 1"}],
            "desires": [{"id": "d1", "topic": "topic 1"}],
            "exploration_decisions": {"e1": {"decision": "defer"}},
            "activity_decisions": {"a1": {"decision": "share"}},
        },
    }
    mutated = {
        **common,
        "autonomy_context": {**common["autonomy_context"], "initiative_facts": {"hours_quiet": 3.5}},
        "memory_context": {
            **common["memory_context"],
            "graph_candidates": [{"id": "g2", "text": "turn 2 candidate"}],
            "shares": [{"id": "sh2"}],
        },
        "private_role_notes": {"notes": [{"id": "n2", "text": "note 2"}]},
        "recent_reflections": {"today_count": 2, "entries": [{"source_id": "src_2"}]},
        "recipient_targets": {"person:person_a": {"wishes": [{"id": "w2"}]}},
        "state": {
            **common["state"],
            "revision": 11,
            "as_of": "2026-11-01T12:00:00+00:00",
            "appraisal_summary": {"last": "turn 2"},
            "concerns": [{"id": "c2", "content": "concern 2"}],
            "desires": [{"id": "d2", "topic": "topic 2"}],
            "exploration_decisions": {"e2": {"decision": "share"}},
            "activity_decisions": {"a2": {"decision": "defer"}},
        },
    }
    b1 = DeepSeek._appraisal_user_blocks(dumps(common))
    b2 = DeepSeek._appraisal_user_blocks(dumps(mutated))
    assert b1[0] == b2[0], "Static prefix block must remain byte-identical across volatile turn churn"
    assert b1[1]["text"] != b2[1]["text"]


def test_window_notes_and_dreams_strip_legacy_and_current_prefixes_and_prompts_avoid_stiff_cliches(tmp_path):
    legacy_note = (
        "这是我在上一段对话里写给自己的便签，是我自己的想法，不是对方的原话，也不是已经确认的事实：\n"
        "你：刚聊完周末计划。\n我：心情挺轻松。"
    )
    assert window_notes.strip_window_note_label(legacy_note) == "你：刚聊完周末计划。\n我：心情挺轻松。"
    assert window_notes.strip_window_note_label(window_notes.WINDOW_NOTE_LABEL + "\n你：好。") == "你：好。"

    assert dreams.strip_dream_prefix("Kin 的梦（想象出来的，不是发生过的事）：\n蓝色大门。") == "蓝色大门。"
    assert dreams.strip_dream_prefix(dreams.DREAM_PREFIX + "金色窗台。") == "金色窗台。"

    # list_notes returns clean body without legacy boilerplate.
    engine, mind, memory, _ = _setup(tmp_path)
    memory.configure({"window_notes": True})
    s1 = engine.receive(SourceInput(namespace="chat", key="w1", scope=SCOPE, text="hi", authority="explicit", occurred_at=mind.clock()))["id"]
    written_src = engine.receive(
        SourceInput(
            namespace=window_notes.NAMESPACE,
            key="wn_legacy_1",
            scope=SCOPE,
            occurred_at=mind.clock(),
            authority="model",
            kind="episode",
            title="Kin 写给下一段的便签",
            text=legacy_note,
            metadata={"role": "assistant", "basis": "internal_thought", "host_event": "window-note"},
        ),
        derived_from=[{"source_id": s1}],
    )["id"]
    with engine.db.connect(write=True) as conn:
        window_notes._ensure(conn)
        conn.execute(
            "INSERT INTO mind_window_notes VALUES(?,?,?,?,?,?,?,?,?,?)",
            (SCOPE.key(), "wn_legacy_1", "conv-1", window_notes.WRITTEN, 1, 0.0, mind.clock(), written_src, mind.clock(),
             dumps({"conversation_id": "conv-1", "evidence": [{"source_id": s1}]})),
        )
    listed = window_notes.list_notes(mind, limit=10)
    assert listed["notes"][0]["summary"] == "你：刚聊完周末计划。\n我：心情挺轻松。"

    # Guard against stiff mechanical boundary phrasing returning to key prompt constants.
    for text in (
        window_notes.WINDOW_NOTE_LABEL,
        dreams.DREAM_PREFIX,
        dialogue.STATE_TIME_GUIDANCE,
        HISTORY_SYSTEM,
        EVENT_CONTINUATION_PROMPT,
        NEXT_MOVE_PROMPT,
        person_impressions.IMPRESSION_SYSTEM,
        session_checkpoint.FACTS_INSTRUCTION,
    ):
        for cliche in ("不等于", "不代表", "严禁", "切勿", "不是对方的原话", "不算对方的原话"):
            assert cliche not in text, f"Unexpected stiff phrasing {cliche!r} in {text!r}"


def test_appraisal_user_blocks_peel_plans_host_gate_and_expression_intent():
    base = {
        "context_projection": "affect-decision-v4",
        "autonomy_context": {
            "semantic_actions": True,
            "plans": {"plans": [{"id": "plan_1", "goal": "Plan A", "status": "active"}]},
            "procedures": {"procedures": [{"id": "proc_1", "title": "Stable proc"}]},
            "initiative_facts": {"hours_quiet": 1.0},
        },
        "state": {
            "scope": {"tenant": "t"},
            "contact": {
                "enabled": True, "quiet_start": 2, "quiet_end": 8, "timezone": "Asia/Singapore",
                "host_gate": {"state": "available", "reason": None, "sent_today": 1, "observed_at": "2026-12-02T01:00:00+00:00"},
            },
            "continuity": {
                "version": 1, "features": {"window_notes": True},
                "expression_intent": {"id": "exp_1", "stance": "warm", "valid_until": "2026-12-02T02:00:00+00:00"},
            },
            "open_predictions": [{"id": "pred_1", "text": "a"}],
            "traits": {"established": [{"id": "t1", "text": "steady"}]},
        },
    }
    changed = {
        **base,
        "autonomy_context": {
            **base["autonomy_context"],
            "plans": {"plans": [{"id": "plan_2", "goal": "Plan B", "status": "completed"}]},
            "initiative_facts": {"hours_quiet": 2.5},
        },
        "state": {
            **base["state"],
            "contact": {
                **base["state"]["contact"],
                "host_gate": {"state": "blocked", "reason": "just-talked", "sent_today": 2, "observed_at": "2026-12-02T03:00:00+00:00"},
            },
            "continuity": {
                **base["state"]["continuity"],
                "expression_intent": {"id": "exp_2", "stance": "playful", "valid_until": "2026-12-02T04:00:00+00:00"},
            },
            "open_predictions": [],
        },
    }
    b1 = DeepSeek._appraisal_user_blocks(dumps(base))
    b2 = DeepSeek._appraisal_user_blocks(dumps(changed))
    assert b1[0] == b2[0]
    static = json.loads(b1[0]["text"])
    delta1 = json.loads(b1[1]["text"])
    delta2 = json.loads(b2[1]["text"])
    assert "plans" not in static["autonomy_context"]
    assert "host_gate" not in static["state"]["contact"]
    assert "expression_intent" not in static["state"]["continuity"]
    assert "open_predictions" not in static["state"]
    assert delta1["autonomy_delta"]["plans"]["plans"][0]["id"] == "plan_1"
    assert delta2["autonomy_delta"]["plans"]["plans"][0]["id"] == "plan_2"
    assert delta1["state_delta"]["contact_gate"]["state"] == "available"
    assert delta2["state_delta"]["contact_gate"]["state"] == "blocked"
    assert delta1["state_delta"]["expression_intent"]["id"] == "exp_1"
    assert delta2["state_delta"]["expression_intent"]["id"] == "exp_2"


def test_idle_review_pacing_quiet_hours_play_cooldown_and_coalescing(tmp_path):
    from kin_mind import play, recipient
    from kin_mind.actions import ActionEvents
    from kin_mind.appraisal import Appraisals

    engine, mind, memory, now = _setup(tmp_path)
    now[0] = datetime(2026, 10, 31, 14, 0, tzinfo=timezone.utc)
    # Seed explicit owner source and configure quiet hours (02:00-08:00 Asia/Singapore) + open autonomy.
    s_pol = engine.receive(SourceInput(namespace="chat", key="pol1", scope=SCOPE, text="be autonomous, quiet after 2am", authority="explicit", occurred_at=mind.clock()))["id"]
    mind.configure_behavior({
        "style": "affectionate-direct", "quiet_start_hour": 2,
        "command_id": "cmd-beh-1", "agent_version": "v1", "reason": "owner quiet hours", "evidence_ids": [s_pol],
        "expected_revision": mind.read()["revision"],
    })
    mind.configure_autonomy({
        "command_id": "cmd-auto-1", "agent_version": "v1", "reason": "owner autonomy", "evidence_ids": [s_pol],
        "expected_revision": mind.read()["revision"],
    })

    act = ActionEvents(mind)
    act.configure({"command_id": "wake-policy", "agent_version": "v1", "expected_revision": mind.read()["revision"],
                   "evidence_ids": [s_pol], "reason": "Allow idle reviews"})

    # Daytime: 2026-11-01 14:00 Asia/Singapore = 2026-11-01T06:00:00+00:00
    now[0] = datetime(2026, 11, 1, 6, 0, tzinfo=timezone.utc)
    play.configure(mind, {"boredom_threshold": 0})
    memory.configure({"idle": True, "operational_lanes": True, "idle_min_minutes": 45, "idle_max_minutes": 240, "idle_quiet_minutes": 180})

    def _commit(event_id, mins):
        with engine.db.connect(write=True) as conn:
            memory.commit_action(conn, [], event_id, mins, {"provider": "test"}, idle_review=True)
            row = recipient.cursor(conn, SCOPE.key(), "mind_action_schedule")
            data = json.loads(row["data"]) if isinstance(row["data"], str) else row["data"]
            return data["minutes"]

    # Daytime clamp: 20 -> 45, 500 -> 240, 120 -> 120.
    assert _commit("ev1", 20) == 45
    assert _commit("ev2", 500) == 240
    assert _commit("ev3", 120) == 120

    # Quiet hours: 2026-11-01 04:00 Asia/Singapore = 2026-10-31T20:00:00+00:00 -> stretched to 180m.
    now[0] = datetime(2026, 10, 31, 20, 0, tzinfo=timezone.utc)
    assert _commit("ev4", 20) == 180

    # Boredom wake skips during quiet hours and skips right after a recent review in daytime.
    s_day = engine.receive(SourceInput(namespace="chat", key="p1", scope=SCOPE, text="chat earlier", authority="explicit", occurred_at="2026-10-31T14:00:00+00:00"))["id"]
    with engine.db.connect(write=True) as conn:
        recipient.save_cursor(
            conn, SCOPE.key(), "mind_action_schedule",
            next_at="2026-11-01T08:00:00+00:00",
            data={"last_success": "2026-10-31T14:00:00+00:00", "minutes": 120},
        )
    now[0] = datetime(2026, 10, 31, 15, 0, tzinfo=timezone.utc)
    assert play.wake(mind, act, memory)
    # Quiet hours, long after the previous review.
    now[0] = datetime(2026, 10, 31, 20, 0, tzinfo=timezone.utc)
    assert play.wake(mind, act, memory) is None
    now[0] = datetime(2026, 11, 1, 5, 55, tzinfo=timezone.utc)
    _commit("daytime-review", 120)
    # Daytime but only 5 min after last_success (< min(45, 30) cooldown) -> no boredom wake.
    now[0] = datetime(2026, 11, 1, 6, 0, tzinfo=timezone.utc)
    assert play.wake(mind, act, memory) is None

    # Multiple same-tick idle-review events coalesce into ONE appraisal job linking all rows.
    jobs = Appraisals(mind)
    with engine.db.connect(write=True) as conn:
        conn.execute("DELETE FROM mind_action_events WHERE scope=?", (SCOPE.key(),))
        conn.execute("DELETE FROM mind_appraisals WHERE scope=?", (SCOPE.key(),))
        for idx in (1, 2):
            act.emit(conn, "idle-review", f"surface-{idx}", {
                "evidence_ids": [s_day], "agent_version": "v1",
                "concern_id": f"c_{idx}", "reason": "surface-after",
            })
    act.drain(jobs)
    with engine.db.connect() as conn:
        created_jobs = conn.execute("SELECT id FROM mind_appraisals WHERE scope=?", (SCOPE.key(),)).fetchall()
        evts = conn.execute("SELECT id, data FROM mind_action_events WHERE scope=? ORDER BY id", (SCOPE.key(),)).fetchall()
    assert len(created_jobs) == 1
    assert len(evts) == 2
    assert [json.loads(r[1])["job_id"] for r in evts] == [created_jobs[0][0], created_jobs[0][0]]


def test_secondary_contact_dialogue_and_recipient_targets_deduplication(tmp_path):
    from kin_mind import companion_host
    from kin_mind.companions import person_a

    engine, mind, memory, now = _setup(tmp_path)
    cfg = {"root": str(tmp_path), "scope": SCOPE.model_dump(), "agent_version": "v1"}
    person_b = "person:person_b"

    # Seed private chat turns for person_a and person_b.
    companion_host.dispatch_companion(engine, cfg, "companion-ingest", {
        "id": "in-a-1", "text": "Primary secret topic only for A", "at": "2026-11-01T04:00:00+00:00",
        "received_at": "2026-11-01T04:00:00+00:00",
        "identity": {"speaker_person_id": person_a, "conversation_key": "chat:a", "chat_type": "p2p",
                     "source_message_id": "msg-a-1", "route": {"person_id": person_a, "chat_id": "chat:a"}},
    })
    companion_host.dispatch_companion(engine, cfg, "companion-ingest", {
        "id": "in-b-1", "text": "Friend B talked about baking bread", "at": "2026-11-01T02:00:00+00:00",
        "received_at": "2026-11-01T02:00:00+00:00",
        "identity": {"speaker_person_id": person_b, "conversation_key": "chat:b", "chat_type": "p2p",
                     "source_message_id": "msg-b-1", "route": {"person_id": person_b, "chat_id": "chat:b"}},
    })

    target_a = companion_host.dispatch_companion(engine, cfg, "companion-context", {
        "person_id": person_a, "conversation_key": "chat:a", "agenda_only": True,
    })
    target_b = companion_host.dispatch_companion(engine, cfg, "companion-context", {
        "person_id": person_b, "conversation_key": "chat:b", "agenda_only": True,
    })

    # Secondary contact surfaces human-readable silence hours and its own compact recent_dialogue without A's text.
    assert target_b["interaction_timing"]["hours_since_heard"] == round(target_b["interaction_timing"]["owner_silence_seconds"] / 3600, 1)
    assert target_b["interaction_timing"]["hours_since_heard"] > 0
    assert any("baking bread" in turn["text"] for turn in target_b["recent_dialogue"])
    assert "Primary secret topic" not in dumps(target_b)
    assert "recent_dialogue" not in target_a

    # _appraisal_context deduplicates primary wishes/plans, drops duplicated kin_interests under play, and caps terminal wishes.
    projected = _appraisal_context({
        "stimulus": "idle-review",
        "state": {**mind.read(), "desires": [{"id": "w_a", "status": "wanted", "content": "for A"}]},
        "autonomy_context": {"plans": {"plans": []}, "play": {"boredom": 0.4, "interests": [{"topic": "music"}]}},
        "recipient_targets": {
            person_a: {
                **target_a,
                "route": {"chat_id": "chat:a"},
                "wishes": [{"id": "w_a", "status": "wanted", "content": "for A"}],
                "plans": [{"id": "p_a", "status": "active", "goal": "plan A"}],
                "kin_interests": [{"topic": "music", "why": "dup"}],
                "sharing_candidates": [{"text": f"share {i} " + ("x" * 200), "at": mind.clock()} for i in range(6)],
            },
            person_b: {
                **target_b,
                "route": {"chat_id": "chat:b"},
                "wishes": [
                    {"id": "wb_active", "status": "wanted", "content": "say hi to B"},
                    *[{"id": f"wb_done_{i}", "status": "completed", "content": f"old {i}",
                       "updated_at": f"2026-10-{10+i:02d}T00:00:00+00:00"} for i in range(5)],
                ],
                "kin_interests": [{"topic": "music", "why": "dup"}],
            },
        },
    })
    rt = projected["recipient_targets"]
    assert "route" not in rt[person_a] and "route" not in rt[person_b]
    assert "wishes" not in rt[person_a] and rt[person_a]["wishes_ref"] == "state.desires"
    assert "plans" not in rt[person_a] and rt[person_a]["plans_ref"] == "autonomy_context.plans"
    assert "kin_interests" not in rt[person_a] and "kin_interests" not in rt[person_b]
    assert len(rt[person_a]["sharing_candidates"]) == 4
    assert len(rt[person_a]["sharing_candidates"][0]["text"]) <= 140
    # person_b keeps its active wish + only the 3 most recent terminal wishes (ids 2, 3, 4) plus recent_dialogue.
    b_wish_ids = [w["id"] for w in rt[person_b]["wishes"]]
    assert b_wish_ids[0] == "wb_active" and len(b_wish_ids) == 4
    assert set(b_wish_ids[1:]) == {"wb_done_2", "wb_done_3", "wb_done_4"}
    assert any("baking bread" in turn["text"] for turn in rt[person_b]["recent_dialogue"])


def test_operational_omits_event_continuation_and_workspace_activity_preserves_cache_and_receipts(tmp_path):
    from kin_mind import dsh_executor, appraisal
    from kin_mind.appraisal import EVENT_CONTINUATION_PROMPT, WORKSPACE_ACTIVITY_PROMPT

    ds = DeepSeek("https://api.deepseek.com", "deepseek-chat")
    ds.event_continuation = True
    # Operational reviews leave memory empty, so EVENT_CONTINUATION_PROMPT is omitted there,
    # while historical enrichment still receives it.
    op_sys = ds._system({"stimulus": "idle-review", "operational_only": True, "workspace_activity": {"roots": ["/w"], "recent_files": [{"rel": "a.md"}]}}, None)
    enr_sys = ds._system({"stimulus": "memory-enrichment", "operational_only": False}, None)
    assert EVENT_CONTINUATION_PROMPT not in op_sys
    assert WORKSPACE_ACTIVITY_PROMPT in op_sys
    assert EVENT_CONTINUATION_PROMPT in enr_sys

    # workspace_activity is placed in volatile block[1] so block[0] stays byte-identical across file changes.
    base = {
        "context_projection": "affect-decision-v4",
        "state": {"scope": {"world": "w"}},
        "workspace_activity": {"roots": ["/w"], "recent_files": [{"rel": "a.md", "mtime": "2026-12-02T01:00:00Z"}]},
    }
    mutated = {
        **base,
        "workspace_activity": {"roots": ["/w"], "recent_files": [{"rel": "b.md", "mtime": "2026-12-02T02:00:00Z"}]},
    }
    b1 = DeepSeek._appraisal_user_blocks(dumps(base))
    b2 = DeepSeek._appraisal_user_blocks(dumps(mutated))
    assert b1[0] == b2[0]
    assert "workspace_activity" not in json.loads(b1[0]["text"])
    assert "workspace_activity" in json.loads(b1[1]["text"])

    # exploration_capabilities enables read-only computer mode only when workspace_roots are configured.
    caps_off = dsh_executor.exploration_capabilities({"agent_version": "v1"})
    caps_on = dsh_executor.exploration_capabilities({"agent_version": "v1"}, workspace_roots=[str(tmp_path)])
    assert caps_off["computer"] is False and caps_off["capabilities"]["computer"]["available"] is False
    assert caps_on["computer"] is True and caps_on["capabilities"]["computer"]["mode"] == "workspace-read-only"

    # run_exploration verifies real computer file:// receipts and rejects fabricated paths.
    read_file = tmp_path / "draft.md"
    read_file.write_text("# Draft notes\n", encoding="utf-8")
    locator = f"file://{read_file}"
    exp_dir = tmp_path / "explore_local_1"

    def fake_exchange(req, on_started=None):
        if on_started:
            on_started()
        ctx = req["context"]
        receipt = dsh_executor._file_receipt(
            {"call": "c1", "path": str(read_file), "text": "# Draft notes\n", "at": "2026-12-02T08:00:00+00:00"},
            ctx,
        )
        (exp_dir / "computer-observations.json").write_text(dumps({receipt["evidence_id"]: receipt}))
        return {
            "state": "complete",
            "result": {
                "summary": "Peeked at draft.md and spotted a neat idea.",
                "findings": ["Draft has a clear outline."],
                "sources": [{"url": locator, "title": "draft.md"}],
                "open_questions": [],
                "suggested_share": "你的草稿挺有意思，不过标题可以再狠一点。",
                "perspective": "mixed",
                "topic_tags": ["workspace"],
            },
            "receipt": {"native_session_id": "s1", "native_turn_id": "t1", "model": dsh_executor.MODEL},
        }

    report = dsh_executor.run_exploration(
        {"topic": "peek draft", "mode": "computer", "watch_roots": [str(tmp_path)]},
        exp_dir,
        exchange=fake_exchange,
        workspace_roots=[str(tmp_path)],
    )
    assert report["state"] == "complete", report
    assert report["capabilities"]["computer"] is True
    assert len(report.get("computer_observations") or []) == 1
    assert report["result"]["sources"][0]["url"] == str(read_file)
    assert report["result"]["sources"][0]["receipt"]["adapter"] == "kin-computer-reader-v1"


def test_moment_intimacy_block_stays_compact_and_non_repetitive(tmp_path):
    from kin_mind import drives, energy, moment
    from kin_mind.companion_view import CompanionView, companion_scope

    engine, mind, _, _ = _setup(tmp_path)
    energy.configure(mind, {"enabled": True, "initial": 80, "night_penalty": 0})
    drives.configure(mind, {"enabled": True, "intimacy_initial": 92})
    src = engine.receive(SourceInput(namespace="chat", key="style-1", scope=SCOPE, text="私密相处时直接点", authority="explicit", occurred_at=mind.clock()))["id"]
    mind.configure_behavior({
        "command_id": "style-1",
        "agent_version": "synthetic-v1",
        "expected_revision": mind.read()["revision"],
        "style": "affectionate-direct",
        "evidence_ids": [src],
        "reason": "owner private preference",
    })
    view = mind.read()
    with companion_scope(CompanionView(mind.engine, mind.scope, "person:person_a", "owner-chat")):
        owner_block = moment.current(mind, view, record=False)
    # Compact non-overlapping intimacy block: omits style["context"] when INVITE is already emitted.
    assert "色色值 92/100。" in owner_block
    assert moment.INVITE in owner_block
    assert "亲昵互动：" in owner_block
    assert "不受日常一两句的限制" not in owner_block
    assert len(owner_block) < 260
    # When intimacy is calm (not invited), style context is included once.
    drives.configure(mind, {"intimacy_threshold": 98})
    with companion_scope(CompanionView(mind.engine, mind.scope, "person:person_a", "owner-chat")):
        calm_block = moment.current(mind, mind.read(), record=False)
    assert moment.INVITE not in calm_block
    assert "亲昵互动：" in calm_block and "不受日常一两句的限制" in calm_block


def test_appraisal_concern_projection_keeps_creation_timestamps_and_prompts_prevent_stale_followups():
    from kin_mind.appraisal import SYSTEM

    ctx = {
        "stimulus": "idle-review",
        "state": {
            "scope": {"tenant": "t"},
            "revision": 3,
            "dimensions": {},
            "desires": [],
            "concerns": [
                {
                    "id": "concern_1",
                    "kind": "care",
                    "topic": "今天天气转凉",
                    "content": "记得提醒多穿一件",
                    "status": "active",
                    "intensity": 40,
                    "revision": 2,
                    "needs_review": False,
                    "created_at": "2026-12-01T00:54:00+00:00",
                    "updated_at": "2026-12-02T09:05:00+00:00",
                    "created_local_time": "2026-12-01 08:54",
                    "updated_local_time": "2026-12-02 17:05",
                }
            ],
        },
    }
    projected = _appraisal_context(ctx)
    c = projected["state"]["concerns"][0]
    assert c["created_at"] == "2026-12-01T00:54:00+00:00"
    assert c["updated_at"] == "2026-12-02T09:05:00+00:00"
    assert c["created_local_time"] == "2026-12-01 08:54"
    assert c["updated_local_time"] == "2026-12-02 17:05"
    assert "created_local_time" in SYSTEM and "自然翻篇" in SYSTEM
    assert "悬案 finding" in HISTORY_SYSTEM
    assert "一次性的小不适" in person_impressions.IMPRESSION_SYSTEM


def test_moment_low_energy_names_kin_reply_and_host_read_supports_recipient_scope(tmp_path):
    from kin_mind import host, moment

    assert "kin_reply" in moment.ENERGY["low"]
    assert "choose_reply" not in moment.ENERGY["low"]
    assert "read" in host.RECIPIENT_ACTIONS

    # Deferred reply desire created for a secondary contact is visible when `read` passes recipient_person_id.
    engine, mind, memory, _ = _setup(tmp_path)
    config = {"root": str(engine.db.root), "scope": SCOPE.model_dump(), "session_id": "owner-chat", "agent_version": "synthetic-v1"}
    owner_src = engine.receive(SourceInput(
        namespace="chat", key="pref-auto", scope=SCOPE, text="闲聊时回不回由你自己定", authority="explicit",
        occurred_at=mind.clock(), metadata={"role": "user", "host_event": "message", "speaker_person_id": "person:person_a"},
    ))["id"]
    memory.habits.update({
        "command_id": "auto-1", "expected_revision": 0, "evidence_ids": [owner_src],
        "preferences": {"reply_choice": "autonomous"}, "reason": "owner enabled autonomous reply choice",
    })
    friend_msg = host.dispatch(config, "ingest", {
        "id": "feishu:friend-1", "text": "周末一起喝咖啡吗", "at": mind.clock(),
        "speaker_person_id": "person:friend_b", "recipient_person_id": "person:friend_b",
        "conversation_key": "feishu:friend_b", "channel": "feishu",
    })
    assert friend_msg["source_id"]
    deferred = host.dispatch(config, "reply-choice", {
        "input_id": "feishu:friend-1", "action": "defer", "reason": "待会儿看日程再回",
        "retry_after_seconds": 600, "recipient_person_id": "person:friend_b", "conversation_key": "feishu:friend_b",
    })
    owner_page = host.dispatch(config, "read", {"projection": "page"})
    friend_page = host.dispatch(config, "read", {
        "projection": "page", "recipient_person_id": "person:friend_b", "conversation_key": "feishu:friend_b",
    })
    assert all(d["id"] != deferred["desire_id"] for d in owner_page["state"]["desires"])
    assert any(d["id"] == deferred["desire_id"] for d in friend_page["state"]["desires"])


def test_intimacy_context_kv_cache_prefix_stability_and_owner_scope(tmp_path):
    import json
    from kin_mind import appraisal, drives, energy, moment, recipient
    from kin_mind.companion_view import CompanionView, companion_scope

    engine, mind, _, clock = _setup(tmp_path)
    energy.configure(mind, {"enabled": True, "initial": 80, "night_penalty": 0})
    drives.configure(mind, {"enabled": True, "intimacy_initial": 82})

    # Mid-high (82): INVITE without INVITE_PEAK; peak (>=90 after advancing clock): INVITE + INVITE_PEAK.
    with companion_scope(CompanionView(mind.engine, mind.scope, "person:person_a", "owner-chat")):
        mid_block = moment.current(mind, mind.read(), record=False)
    assert moment.INVITE in mid_block and moment.INVITE_PEAK not in mid_block

    clock[0] += timedelta(hours=8)
    with companion_scope(CompanionView(mind.engine, mind.scope, "person:person_a", "owner-chat")):
        peak_block = moment.current(mind, mind.read(), record=False)
    assert moment.INVITE in peak_block and moment.INVITE_PEAK in peak_block

    # Appraisal context keeps intimacy_context ONLY for owner and strictly inside volatile state_delta
    # so the cached static prefix (block 0) stays byte-identical as intimacy changes.
    base_state = {
        "scope": {"tenant": "t"},
        "agent_version": "synthetic-v1",
        "revision": 4,
        "dimensions": {},
        "desires": [],
        "concerns": [],
        "energy_context": {"enabled": True, "value": 80, "tier": "normal"},
        "intimacy_context": {"value": 75, "threshold": 70.0, "high": True, "cooldown_until": None},
    }
    with recipient.target_scope(None, recipient.person_a):
        p1 = _appraisal_context({"stimulus": "idle-review", "state": base_state})
        p2 = _appraisal_context({
            "stimulus": "idle-review",
            "state": {**base_state, "intimacy_context": {**base_state["intimacy_context"], "value": 100}},
        })
    assert p1["state"]["intimacy_context"]["value"] == 75
    assert p2["state"]["intimacy_context"]["value"] == 100

    b1 = appraisal.DeepSeek._appraisal_user_blocks(json.dumps(p1, ensure_ascii=False))
    b2 = appraisal.DeepSeek._appraisal_user_blocks(json.dumps(p2, ensure_ascii=False))
    assert b1[0]["text"] == b2[0]["text"], "intimacy_context drift must not invalidate static prefix block[0]"
    assert "intimacy_context" not in b1[0]["text"]
    delta_keys = list(json.loads(b1[1]["text"])["state_delta"].keys())
    assert delta_keys.index("intimacy_context") == delta_keys.index("energy_context") + 1

    with recipient.target_scope(None, "person:friend_b"):
        other = _appraisal_context({"stimulus": "idle-review", "state": base_state})
    assert "intimacy_context" not in other["state"]
    assert "intimacy_context" not in drives.without_intimacy(base_state)

