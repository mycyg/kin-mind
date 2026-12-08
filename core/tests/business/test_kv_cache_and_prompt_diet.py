"""Action-lane KV prefix unity across stimuli and volatile block[1] slimming."""
import json

from kin_mind import appraisal as A
from kin_mind.appraisal import DeepSeek


def test_action_wire_prefix_is_byte_identical_across_idle_interaction_and_delivery():
    ds = DeepSeek("https://api.deepseek.com", "deepseek-chat")
    ds.audit_sections = {"next_move", "trait_decisions", "trait_observations", "expression_intent"}
    ds.timed_concerns = True
    ds.sealing = True
    policy = {"instructions": "Synthetic persona instructions."}
    base_state = {
        "scope": {"world": "w"},
        "revision": 5,
        "dimensions": {},
        "desires": [],
        "concerns": [],
    }

    ctx_idle = {
        "state": base_state,
        "stimulus": "idle-review",
        "operational_only": True,
        "recipient_targets": {"person:person_a": {"calendar": "today"}},
        "workspace_activity": {"roots": ["/w"], "writable": True, "recent_files": [{"rel": "a.md"}]},
        "external_context": {"items": [{"bridge": "status", "label": "状态", "text": "在线"}]},
        "autonomy_context": {"semantic_actions": True, "plans": {"plans": []}, "play": {"bored": True}},
    }
    ctx_inter = {
        "state": base_state,
        "stimulus": "interaction-batch",
        "operational_only": True,
        "autonomy_context": {"semantic_actions": True, "plans": {"plans": []}},
    }
    ctx_deliv = {
        "state": base_state,
        "stimulus": "delivery",
        "operational_only": True,
        "autonomy_context": {"semantic_actions": True, "plans": {"plans": []}},
    }

    ds.required_sections = ("next_move",)
    sch_idle, peeled_idle = ds._wire_schema(ctx_idle)
    sys_idle, dyn_idle = ds._system_parts(ctx_idle, policy)

    ds.required_sections = ()
    sch_inter, peeled_inter = ds._wire_schema(ctx_inter)
    sys_inter, dyn_inter = ds._system_parts(ctx_inter, policy)
    sch_deliv, _ = ds._wire_schema(ctx_deliv)
    sys_deliv, _ = ds._system_parts(ctx_deliv, policy)

    assert peeled_idle is True and peeled_inter is False
    assert json.dumps(sch_idle) == json.dumps(sch_inter) == json.dumps(sch_deliv)
    assert sys_idle == sys_inter == sys_deliv

    # Conditional prompts moved into dynamic_guidance (after block[0]), keeping block[0] identical.
    assert A.WORKSPACE_ACTIVITY_PROMPT in dyn_idle
    assert A.EXTERNAL_CONTEXT_PROMPT in dyn_idle
    assert A.CALENDAR_CHANGES_PROMPT in dyn_idle
    assert A.WORKSPACE_ACTIVITY_PROMPT not in sys_idle
    assert A.EXTERNAL_CONTEXT_PROMPT not in sys_idle

    b_idle = DeepSeek._appraisal_user_blocks(json.dumps(A._appraisal_context(ctx_idle), ensure_ascii=False), guidance=dyn_idle)
    b_inter = DeepSeek._appraisal_user_blocks(json.dumps(A._appraisal_context(ctx_inter), ensure_ascii=False), guidance=dyn_inter)
    assert b_idle[0] == b_inter[0]
    assert len(b_idle) == 2 and "turn_guidance" in json.loads(b_idle[1]["text"])
    assert A.WORKSPACE_ACTIVITY_PROMPT.strip() in json.loads(b_idle[1]["text"])["turn_guidance"]


def test_operational_appraisal_context_slims_concerns_decisions_and_rhythm():
    concerns = [
        {
            "id": f"c_{i:02d}",
            "kind": "care",
            "topic": f"topic {i}",
            "content": f"content {i}",
            "status": "active",
            "intensity": 40,
            "revision": 1,
            "needs_review": False,
            "updated_at": f"2026-12-07T00:{i:02d}:00+00:00",
            "evidence_ids": [f"src_{j}" for j in range(10)],
        }
        for i in range(25)
    ]
    decisions = {
        f"exp_{i:02d}": {"decision": "defer", "reason": f"reason {i}", "updated_at": f"2026-12-07T00:{i:02d}:00+00:00"}
        for i in range(12)
    }
    rhythm = {
        "phase": "awake",
        "interactions": {
            "mode": "interaction-led",
            "recent_windows": [{"start": f"2026-12-07T00:{i:02d}:00Z"} for i in range(12)],
        },
    }
    ctx = {
        "stimulus": "idle-review",
        "operational_only": True,
        "autonomy_context": {"semantic_actions": True, "plans": {"plans": []}},
        "state": {
            "scope": {"world": "w"},
            "revision": 2,
            "dimensions": {},
            "desires": [],
            "concerns": concerns,
            "exploration_decisions": decisions,
            "activity_decisions": decisions,
            "rhythm": rhythm,
        },
    }
    proj = A._appraisal_context(ctx)
    st = proj["state"]
    assert len(st["concerns"]) == 12
    assert st["concern_window"] == {"included": 12, "total": 25}
    assert all(len(c["evidence_ids"]) == 4 for c in st["concerns"])
    assert st["concerns"][0]["evidence_ids"] == ["src_6", "src_7", "src_8", "src_9"]
    assert len(st["exploration_decisions"]) == 6
    assert len(st["activity_decisions"]) == 6
    assert len(st["rhythm"]["interactions"]["recent_windows"]) == 4


def test_memory_enrichment_slims_candidates_and_keeps_system_cache_stable():
    ds = DeepSeek("https://api.deepseek.com", "deepseek-chat")
    policy = {"instructions": "Synthetic persona instructions."}
    base_enr = {
        "stimulus": "memory-enrichment",
        "operational_only": False,
        "state": {"scope": {"world": "w"}, "revision": 2},
        "memory_context": {
            "works": [{"id": "w1", "title": "unused in history"}],
            "shares": [{"id": "s1", "text": "unused in history"}],
            "graph_candidates": [
                {"id": "ev_1", "kind": "event", "title": "Ongoing event", "text": "e1", "revision": 1, "source_ids": ["s1", "s2", "s3", "s4", "s5"]},
                {"id": "def_1", "kind": "finding", "title": "Deferred item", "text": "d1", "revision": 1, "share_coverage": {"state": "unshared"}},
                *[
                    {"id": f"f_{i}", "kind": "finding", "title": f"Finding {i}", "text": f"text {i}", "revision": 1, "share_coverage": {"state": "unshared"}}
                    for i in range(20)
                ],
            ],
            "pending_deferrals": [{"event_id": "def_1"}],
            "recent_interaction": [
                {"id": f"r_{i}", "kind": "owner-message", "speaker_person_id": "person:person_a", "occurred_at": f"2026-12-07T00:{i:02d}:00Z", "text": "x" * 300, "extra_meta": "drop"}
                for i in range(15)
            ],
        },
    }
    plain_enr = {**base_enr, "memory_context": {**base_enr["memory_context"], "pending_deferrals": []}}

    # Static system for memory-enrichment stays byte-identical regardless of pending_deferrals.
    sys_plain, dyn_plain = ds._system_parts(plain_enr, policy)
    sys_def, dyn_def = ds._system_parts(base_enr, policy)
    assert sys_plain == sys_def
    assert A.DEFERRED_ROUTES_PROMPT not in sys_def
    assert A.DEFERRED_ROUTES_PROMPT in dyn_def
    assert A.DEFERRED_ROUTES_PROMPT in ds._system(base_enr, policy)

    # _appraisal_context strips works/shares/share_coverage, keeps events + deferred, caps extras & recent_interaction.
    proj = A._appraisal_context(base_enr)
    mc = proj["memory_context"]
    assert mc["works"] == [] and mc["shares"] == []
    ids = [n["id"] for n in mc["graph_candidates"]]
    assert "ev_1" in ids and "def_1" in ids
    assert len(ids) == 14  # 1 event + 1 deferred + 12 extra non-event candidates
    assert all("share_coverage" not in n for n in mc["graph_candidates"])
    ev_node = next(n for n in mc["graph_candidates"] if n["id"] == "ev_1")
    assert ev_node["source_ids"] == ["s3", "s4", "s5"]
    assert len(mc["recent_interaction"]) == 6
    assert all(len(item["text"]) <= 240 and "extra_meta" not in item for item in mc["recent_interaction"])
    assert "recipient_targets" in A.RECIPIENT_TARGETS_PROMPT and "八卦" in A.RECIPIENT_TARGETS_PROMPT


def test_volatile_block_tiered_stability_ordering_keeps_slow_context_before_ticking_tail():
    base = {
        "context_projection": "affect-decision-v4",
        "stimulus": "idle-review",
        "operational_only": True,
        "clock": {"current_time": "2026-12-08T02:00:00+00:00"},
        "definitions": {"joy": {"label": "开心"}},
        "autonomy_context": {
            "semantic_actions": True,
            "procedures": {"procedures": [{"id": "proc_1", "title": "Steady"}]},
            "plans": {"plans": [{"id": "plan_1", "goal": "Long-running stable plan"}]},
            "initiative_facts": {"hours_quiet": 1.0},
        },
        "memory_context": {
            "conversation_habits": {"revision": 1, "preferences": {}},
            "graph_candidates": [{"id": "ev_1", "kind": "event", "text": "Stable candidate"}],
            "topic_candidates": [{"id": "fam_1", "title": "Stable topic"}],
            "recent_interaction": [{"id": "r_1", "text": "Stable recent"}],
            "cursor": 100,
            "latest_owner_seq": 500,
            "next_review": "2026-12-08T02:20:00+00:00",
        },
        "recent_dreams": [{"id": "dr_1", "text": "A dream about clouds"}],
        "recent_reflections": {"today_count": 1, "entries": [{"id": "ref_1", "text": "Quiet morning"}]},
        "private_role_notes": {"notes": [{"id": "pn_1", "text": "Feeling playful"}]},
        "recent_dialogue": [{"id": "d_1", "role": "user", "text": "Morning chat"}],
        "workspace_activity": {"roots": ["~/Desktop"], "recent_files": [{"rel": "notes.md"}]},
        "recipient_targets": {
            "person:person_a": {
                "name": "小光",
                "concerns": [{"id": "c_a", "content": "Stable target concern"}],
                "recent_dialogue": [{"text": "Hi"}],
                "interaction_timing": {"silence_minutes": 45},
            },
            "person:friend_b": {
                "name": "FriendB",
                "recent_dialogue": [{"text": "Hey there"}],
                "interaction_timing": {"silence_minutes": 360},
            },
        },
        "state": {
            "scope": {"world": "w"},
            "revision": 10,
            "as_of": "2026-12-08T02:00:00+00:00",
            "traits": {"established": [{"id": "t_1", "text": "steady"}]},
            "concerns": [{"id": "c_1", "content": "Stable main concern"}],
            "concern_window": {"included": 1, "total": 1},
            "desires": [{"id": "w_1", "topic": "Stable wish"}],
            "desire_window": {"included": 1, "total": 1},
            "exploration_decisions": {"e_1": {"decision": "defer"}},
            "activity_decisions": {"a_1": {"decision": "share"}},
            "dimensions": {"joy": {"value": 70, "projected_value": 69.5}},
            "rhythm": {"phase": "awake"},
            "interaction_timing": {"silence_minutes": 45},
        },
        "external_context": {"sources": [{"id": "watch", "heart_rate": 72}]},
        "new_evidence": [{"id": "src_1", "text": "Tick 1"}],
    }
    ticked = {
        **base,
        "context_projection": "receipt-settlement-v1",
        "stimulus": "interaction-batch",
        "clock": {"current_time": "2026-12-08T02:45:00+00:00"},
        "autonomy_context": {**base["autonomy_context"], "initiative_facts": {"hours_quiet": 1.75}},
        "memory_context": {**base["memory_context"], "cursor": 101, "latest_owner_seq": 502},
        "recipient_targets": {
            "person:person_a": {**base["recipient_targets"]["person:person_a"], "interaction_timing": {"silence_minutes": 90}},
            "person:friend_b": {**base["recipient_targets"]["person:friend_b"], "interaction_timing": {"silence_minutes": 405}},
        },
        "state": {
            **base["state"],
            "revision": 11,
            "as_of": "2026-12-08T02:45:00+00:00",
            "dimensions": {"joy": {"value": 70, "projected_value": 68.2}},
            "interaction_timing": {"silence_minutes": 90},
        },
        "external_context": {"sources": [{"id": "watch", "heart_rate": 75}]},
        "new_evidence": [{"id": "src_2", "text": "Tick 2"}],
    }

    b1 = DeepSeek._appraisal_user_blocks(json.dumps(base, ensure_ascii=False), guidance="Turn 1 hint")
    b2 = DeepSeek._appraisal_user_blocks(json.dumps(ticked, ensure_ascii=False), guidance="Turn 2 hint")
    assert len(b1) == 2 and len(b2) == 2
    # b0 stays byte-identical even when context_projection & ticking fields change.
    assert b1[0] == b2[0]
    assert "context_projection" not in json.loads(b1[0]["text"])

    t1, t2 = b1[1]["text"], b2[1]["text"]
    # Find exact first diverging character index between b1[1] and b2[1].
    div = next((i for i, (a, b) in enumerate(zip(t1, t2)) if a != b), min(len(t1), len(t2)))
    shared_prefix = t1[:div]
    for stable_marker in (
        "Long-running stable plan",
        "Stable candidate",
        "Stable topic",
        "A dream about clouds",
        "Quiet morning",
        "Feeling playful",
        "Morning chat",
        "notes.md",
        "Stable target concern",
        "Hey there",
        "Stable main concern",
        "Stable wish",
        '"exploration_decisions"',
        '"activity_decisions"',
    ):
        assert stable_marker in shared_prefix, f"Expected {stable_marker!r} inside shared KV prefix before first tick"

    # Ticking fields sit in the tail after slow context.
    for tail_key in ('"memory_cursor"', '"initiative_facts"', '"recipient_timings"', '"new_evidence"', '"context_projection"', '"stimulus"', '"clock"', '"turn_guidance"'):
        assert t1.index(tail_key) > t1.index('"activity_decisions"'), tail_key
    parsed1 = json.loads(t1)
    assert parsed1["recipient_timings"]["person:friend_b"] == {"silence_minutes": 360}
    assert parsed1["initiative_facts"] == {"hours_quiet": 1.0}


def test_delivery_dynamic_guidance_and_safe_proposal_normalization():
    import pytest
    from pydantic import ValidationError

    ds = DeepSeek("https://api.deepseek.com", "deepseek-chat")
    policy = {"instructions": "Synthetic persona instructions."}
    idle_ctx = {"stimulus": "idle-review", "operational_only": True, "state": {"scope": {"world": "w"}}}
    deliv_ctx = {"stimulus": "delivery", "operational_only": True, "state": {"scope": {"world": "w"}}}
    sys_idle, dyn_idle = ds._system_parts(idle_ctx, policy)
    sys_deliv, dyn_deliv = ds._system_parts(deliv_ctx, policy)
    assert sys_idle == sys_deliv
    assert A.DELIVERY_GUIDANCE in dyn_deliv and A.DELIVERY_GUIDANCE not in dyn_idle

    # Safe wire coercions turn common DeepSeek quirks into valid Appraisal without triggering repair_appraisal.
    normalized = A._normalize_raw_proposal({
        "reason": "Quiet check-in",
        "understanding": "null",
        "rhythm": {},
        "expression_intent": "",
        "next_move": '{"move": "quiet", "reason": "resting"}',
        "habits": "none",
        "next_review_minutes": "45",
    })
    parsed = A.Appraisal.model_validate(normalized)
    assert parsed.understanding is None
    assert parsed.rhythm is None
    assert parsed.expression_intent is None
    assert parsed.next_move is not None and parsed.next_move.move == "quiet"
    assert parsed.next_review_minutes == 45

    parsed_float = A.Appraisal.model_validate(A._normalize_raw_proposal({"reason": "ok", "next_review_minutes": 30.0}))
    assert parsed_float.next_review_minutes == 30
    parsed_none = A.Appraisal.model_validate(A._normalize_raw_proposal({"reason": "ok", "next_review_minutes": None}))
    assert parsed_none.next_review_minutes == 20

    # Structural mismatches and invalid numbers MUST still fail validation so repair_appraisal catches them.
    for bad in (
        {"reason": "bad list", "understanding": []},
        {"reason": "bad float", "next_review_minutes": 1.5},
        {"reason": "bad bool", "next_review_minutes": True},
        {"reason": "bad zero", "next_review_minutes": 0},
    ):
        with pytest.raises(ValidationError):
            A.Appraisal.model_validate(A._normalize_raw_proposal(bad))


def test_structured_preserve_order_keeps_event_digest_records_before_mutating_event():
    payload_v1 = {
        "scope": {"world": "w"},
        "records": [{"id": "mem_1", "text": "Long immutable evidence body " * 20}],
        "noncurrent_records": [],
        "unavailable_record_ids": [],
        "correction_relations": [],
        "event": {"id": "ev_1", "title": "Event", "text": "Version 1 summary"},
    }
    payload_v2 = {
        **payload_v1,
        "event": {"id": "ev_1", "title": "Event", "text": "Version 2 updated summary"},
    }
    s1 = A._dumps_tiered(A._OrderedMap(payload_v1))
    s2 = A._dumps_tiered(A._OrderedMap(payload_v2))
    assert s1.index('"records"') < s1.index('"event"')
    div = next(i for i, (a, b) in enumerate(zip(s1, s2)) if a != b)
    assert "Long immutable evidence body" in s1[:div]
