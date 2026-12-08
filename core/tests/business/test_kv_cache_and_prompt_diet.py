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
