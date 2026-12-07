"""Writable background computer exploration stays opt-in and propagates cleanly through Core."""
from kin_mind.appraisal import (
    WORKSPACE_ACTIVITY_PROMPT,
    WORKSPACE_ACTIVITY_WRITABLE_HINT,
    inner_life_prompts,
)
from kin_mind.dsh_executor import (
    WORKSPACE_GUIDE,
    WORKSPACE_WRITABLE_GUIDE,
    exploration_capabilities,
    exploration_prompt,
)


def test_workspace_writable_capabilities_and_prompts():
    caps_ro = exploration_capabilities({"agent_version": "v1"}, workspace_roots=["/w"])
    assert caps_ro["capabilities"]["computer"]["mode"] == "workspace-read-only"
    assert caps_ro["capabilities"]["ui_permissions"]["local_write"] is False

    caps_rw = exploration_capabilities({"agent_version": "v1"}, workspace_roots=["/w"], workspace_writable=True)
    assert caps_rw["capabilities"]["computer"]["mode"] == "workspace-read-write"
    assert caps_rw["capabilities"]["ui_permissions"]["local_write"] is True
    assert caps_rw["capabilities"]["ui_permissions"]["local_reversible"] is True

    # Appraisal inner-life prompt keeps read-only text by default and appends writable guidance only when writable=True.
    ro_prompt = inner_life_prompts({"workspace_activity": {"roots": ["/w"], "recent_files": []}})
    rw_prompt = inner_life_prompts({"workspace_activity": {"roots": ["/w"], "writable": True, "recent_files": []}})
    assert WORKSPACE_ACTIVITY_PROMPT in ro_prompt
    assert WORKSPACE_ACTIVITY_WRITABLE_HINT not in ro_prompt
    assert WORKSPACE_ACTIVITY_PROMPT in rw_prompt
    assert WORKSPACE_ACTIVITY_WRITABLE_HINT in rw_prompt

    # Exploration helper prompt switches to WORKSPACE_WRITABLE_GUIDE when workspace_writable=True.
    p_ro = exploration_prompt({"mode": "computer", "topic": "peek", "capabilities": {"computer": True}}, budget_seconds=60)
    p_rw = exploration_prompt(
        {"mode": "computer", "topic": "peek", "workspace_writable": True, "capabilities": {"computer": True, "workspace_writable": True}},
        budget_seconds=60,
    )
    assert WORKSPACE_GUIDE in p_ro and WORKSPACE_WRITABLE_GUIDE not in p_ro
    assert WORKSPACE_WRITABLE_GUIDE in p_rw
