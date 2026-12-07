"""External read-only bridge context stays KV-cache-friendly and bounded in idle-review."""
import json

from kin_mind.appraisal import DeepSeek, EXTERNAL_CONTEXT_PROMPT, inner_life_prompts


def test_external_context_prompt_and_volatile_block_cache_stability():
    # Absent external_context leaves prompt untouched.
    assert inner_life_prompts({}) == ""

    sample = {
        "captured_at": "2026-12-07T01:00:00Z",
        "items": [
            {"bridge": "status", "label": "设备状态", "text": "电量 85%，息屏，勿扰已开"},
        ],
    }
    assert inner_life_prompts({"external_context": sample}) == EXTERNAL_CONTEXT_PROMPT

    ds = DeepSeek("https://api.deepseek.com", "deepseek-chat")
    sys_without = ds._system({"stimulus": "idle-review", "operational_only": True}, None)
    sys_with = ds._system({"stimulus": "idle-review", "operational_only": True, "external_context": sample}, None)
    assert EXTERNAL_CONTEXT_PROMPT not in sys_without
    assert EXTERNAL_CONTEXT_PROMPT in sys_with

    # external_context lives in volatile block[1], keeping static block[0] byte-identical across updates.
    base = {
        "context_projection": "affect-decision-v4",
        "state": {"scope": {"world": "w"}},
        "external_context": sample,
    }
    mutated = {
        **base,
        "external_context": {
            "captured_at": "2026-12-07T01:15:00Z",
            "items": [
                {"bridge": "status", "label": "设备状态", "text": "电量 90%，亮屏"},
                {"bridge": "health", "label": "近期睡眠", "text": "2026-12-06..2026-12-07 暂无同步记录（切勿推测缺失或未发生）"},
            ],
        },
    }
    b1 = DeepSeek._appraisal_user_blocks(json.dumps(base, ensure_ascii=False))
    b2 = DeepSeek._appraisal_user_blocks(json.dumps(mutated, ensure_ascii=False))
    assert b1[0] == b2[0]
    assert "external_context" not in json.loads(b1[0]["text"])
    assert "external_context" in json.loads(b1[1]["text"])
    assert len(json.loads(b2[1]["text"])["external_context"]["items"]) == 2
