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
