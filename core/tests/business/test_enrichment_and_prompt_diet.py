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
