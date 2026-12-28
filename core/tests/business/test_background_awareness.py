"""Background awareness across appraisal, host, exploration, executor, and play (synthetic data only)."""

from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone

import pytest

from eventmem.core import Engine
from eventmem.core.db import dumps
from eventmem.core.models import Scope, SourceInput
from eventmem.core.retrieval import tokens

from kin_mind import appraisal, dsh_executor, host, model_view, play
from kin_mind.appraisal import (
    EXTERNAL_CONTEXT_PROMPT,
    WECHAT_EVENTS_PULSE_PROMPT,
    WECHAT_RECENT_CHATS_PROMPT,
    Appraisal,
    Appraisals,
    DeepSeek,
    compact_external_context,
    compact_wechat_recent_chats,
    inner_life_prompts,
)
from kin_mind.exploration import Explorations
from kin_mind.memory import MemoryContinuity
from kin_mind.state import DesireChange, Mind

SCOPE = Scope(project="synthetic-awareness", persona="Kin")
PULSE = {"active_events": [{"event_id": "wxev_demo", "title": "样稿校对", "status": "ongoing"}]}
RECENT_CHATS = {
    "synced_at": "2026-12-24T07:00:00+00:00",
    "conversations": [
        {
            "conv_id": "wxconv_alpha01",
            "name": "林星",
            "kind": "dm",
            "tier": "query",
            "linked_person_id": "person:person_a",
            "last_message_at": "2026-12-24T06:55:00+00:00",
            "recent_count_24h": 5,
        },
        {
            "conv_id": "wxconv_beta02",
            "name": "周末小群",
            "kind": "group",
            "tier": "memory",
            "linked_person_id": "group:weekend",
            "last_message_at": "2026-12-24T06:40:00+00:00",
            "recent_count_24h": 12,
        },
    ],
}


def _make_world(tmp_path, start="2026-12-24T07:00:00+00:00"):
    clock = [datetime.fromisoformat(start)]
    engine = Engine(tmp_path / "memory")
    mind = Mind(engine, SCOPE, clock=lambda: clock[0].isoformat())

    def source(key, text=None, *, namespace="synthetic", metadata=None):
        return engine.receive(
            SourceInput(
                namespace=namespace,
                key=key,
                scope=SCOPE,
                text=text or f"Synthetic event {key}",
                authority="explicit",
                occurred_at=mind.clock(),
                extract=False,
                metadata=metadata or {"role": "user", "host_event": "message"},
            )
        )["id"]

    seed = source("init", "Synthetic init")
    mind.initialize(agent_version="test-v1", evidence_ids=[seed])
    memory = MemoryContinuity(mind)
    memory.configure({
        "records": True,
        "semantic": True,
        "semantic_actions": True,
        "operational_lanes": True,
    })
    return engine, mind, memory, clock, source


def _sample_external(count=12, text_len=450):
    return {
        "captured_at": "2026-12-24T07:00:00+00:00",
        "items": [
            {
                "bridge": f"bridge-{i}",
                "label": ["手机状态", "睡眠记录", "心率步数", "家里环境"][i % 4] + f"-{i}",
                "text": f"状态项{i}：" + ("x" * text_len),
                "fetched_at": f"2026-12-24T06:{50 - i:02d}:00+00:00",
            }
            for i in range(count)
        ],
    }


_COUNTER = [0]


def _run_appraisal(mind, source, *stimuli, lane="action", mutate_on_appraise=None):
    jobs = Appraisals(mind)
    _COUNTER[0] += 1
    run_tag = _COUNTER[0]
    for i, stimulus in enumerate(stimuli):
        jobs.enqueue([source(f"stim-{run_tag}-{stimulus}-{i}")], "test-v1", stimulus=stimulus)
    seen = []

    class Capture:
        def appraise(self, context):
            seen.append(context)
            if mutate_on_appraise:
                mutate_on_appraise(context)
            return Appraisal(reason="先记在心里，不急着打扰。"), {"provider": "deepseek", "model": "synthetic"}

    result = jobs.run_one(Capture(), lane=lane)
    return result, seen


@pytest.mark.parametrize(
    "stimulus",
    [
        "idle-review",
        "rhythm-review",
        "plan-review",
        "exploration-result",
        "creation-result",
        "wish-review",
        "expired-wish-review",
    ],
)
def test_external_context_injected_across_background_autonomy_stimuli_with_10_item_cap(tmp_path, stimulus):
    _, mind, _, _, source = _make_world(tmp_path)
    mind.external_context = _sample_external(count=12, text_len=450)
    result, seen = _run_appraisal(mind, source, stimulus)
    assert result["state"] == "complete", result
    ext = seen[0].get("external_context")
    assert ext is not None
    assert ext["captured_at"] == "2026-12-24T07:00:00+00:00"
    assert len(ext["items"]) == 10
    assert all(len(item["text"]) <= 400 for item in ext["items"])
    assert "家里环境/设备状态" in EXTERNAL_CONTEXT_PROMPT
    assert "explore" in EXTERNAL_CONTEXT_PROMPT and "contact" in EXTERNAL_CONTEXT_PROMPT
    assert inner_life_prompts({"external_context": ext}) == EXTERNAL_CONTEXT_PROMPT


@pytest.mark.parametrize(
    "stimuli",
    [
        ("delivery",),
        (None,),
        ("assistant-result",),
        ("runtime-result",),
        ("idle-review", None),
    ],
)
def test_external_context_skipped_on_delivery_and_interactions(tmp_path, stimuli):
    _, mind, _, _, source = _make_world(tmp_path)
    mind.external_context = _sample_external(count=4, text_len=40)
    result, seen = _run_appraisal(mind, source, *stimuli)
    assert result["state"] == "complete", result
    assert "external_context" not in seen[0]


def test_external_context_skipped_on_memory_enrichment_and_preserves_static_kv_cache(tmp_path):
    _, mind, _, _, source = _make_world(tmp_path)
    mind.external_context = _sample_external(count=3, text_len=40)
    mind.wechat_recent_chats = RECENT_CHATS
    jobs = Appraisals(mind)
    jobs.enqueue([source("enr-1")], "test-v1", stimulus="memory-enrichment")
    seen = []

    class Capture:
        def appraise(self, context):
            seen.append(context)
            return Appraisal(reason="历史归档。"), {"provider": "deepseek", "model": "synthetic"}

    res = jobs.run_one(Capture(), lane="enrichment")
    assert res["state"] == "complete", res
    assert "external_context" not in seen[0]
    assert "wechat_recent_chats" not in seen[0]

    # Static system prefix and block[0] stay byte-identical across external_context / wechat_recent_chats changes.
    ds = DeepSeek("https://api.deepseek.com", "deepseek-chat")
    policy = {"instructions": "Synthetic persona."}
    base_state = {"scope": {"world": "w"}, "revision": 3, "dimensions": {}, "desires": [], "concerns": []}
    ctx_a = {
        "stimulus": "rhythm-review",
        "operational_only": True,
        "state": base_state,
        "external_context": compact_external_context(_sample_external(count=2, text_len=20)),
        "wechat_recent_chats": compact_wechat_recent_chats(RECENT_CHATS),
    }
    ctx_b = {
        **ctx_a,
        "stimulus": "plan-review",
        "external_context": compact_external_context(_sample_external(count=5, text_len=30)),
        "wechat_recent_chats": {
            "synced_at": "2026-12-24T07:10:00+00:00",
            "conversations": [RECENT_CHATS["conversations"][0]],
        },
    }
    sys_a, dyn_a = ds._system_parts(ctx_a, policy)
    sys_b, dyn_b = ds._system_parts(ctx_b, policy)
    assert sys_a == sys_b
    assert EXTERNAL_CONTEXT_PROMPT in dyn_a and WECHAT_RECENT_CHATS_PROMPT in dyn_a
    assert EXTERNAL_CONTEXT_PROMPT not in sys_a and WECHAT_RECENT_CHATS_PROMPT not in sys_a
    b_a = DeepSeek._appraisal_user_blocks(dumps(ctx_a), guidance=dyn_a)
    b_b = DeepSeek._appraisal_user_blocks(dumps(ctx_b), guidance=dyn_b)
    assert b_a[0] == b_b[0]


def test_compact_wechat_recent_chats_scrubbing_bounds_volatile_order_and_prompts():
    raw = {
        "synced_at": "2026-12-24T07:00:00+00:00",
        "conversations": [
            {
                "conv_id": "wxconv_off_should_drop",
                "name": "未授权会话",
                "kind": "dm",
                "tier": "off",
                "last_message_at": "2026-12-24T06:59:00+00:00",
                "recent_count_24h": 9,
            },
            {
                "conv_id": "wxconv_valid1",
                "name": "wxid_secret01 12345@chatroom 项目讨论",
                "kind": "group",
                "tier": "query",
                "linked_person_id": "group:proj",
                "last_message_at": "2026-12-24T06:55:00+00:00",
                "recent_count_24h": 4,
                "messages": ["raw-unobserved-transcript"],
                "platform_key": "wxid_hidden_key",
            },
            *[
                {
                    "conv_id": f"wxconv_extra_{i}",
                    "name": f"合成会话{i} " + ("长标题" * 20),
                    "kind": "dm",
                    "tier": "query",
                    "linked_person_id": f"person:peer_{i}",
                    "last_message_at": f"2026-12-24T06:{40 - i:02d}:00+00:00",
                    "recent_count_24h": i + 1,
                }
                for i in range(8)
            ],
        ],
    }
    snapshot = dumps(raw)
    compacted = compact_wechat_recent_chats(raw)
    assert dumps(raw) == snapshot, "compact_wechat_recent_chats must not mutate input"
    assert compacted is not None
    assert 1 <= len(compacted["conversations"]) <= 6
    serialized = dumps({"wechat_recent_chats": compacted})
    assert tokens(serialized) <= 260
    lower = serialized.lower()
    assert "wxid_" not in lower and "@chatroom" not in lower
    assert "raw-unobserved-transcript" not in lower and "wxconv_off_should_drop" not in lower
    first = compacted["conversations"][0]
    assert first["conv_id"] == "wxconv_valid1" and first["tier"] == "query"
    assert first["linked_person_id"] == "group:proj"

    # Prompt exactness invariants
    assert inner_life_prompts({}) == ""
    assert inner_life_prompts({"wechat_events_pulse": PULSE}) == WECHAT_EVENTS_PULSE_PROMPT
    assert inner_life_prompts({"wechat_recent_chats": compacted}) == WECHAT_RECENT_CHATS_PROMPT
    assert inner_life_prompts({"external_context": None}) == ""
    assert compact_external_context({"items": []}) is None
    assert compact_wechat_recent_chats({"conversations": []}) is None
    dynamic_prompt = inner_life_prompts(
        {"wechat_recent_chats": compacted}, owner="林星", owners="林星、周扬"
    )
    assert "林星授权的微信会话近期活跃列表" in dynamic_prompt
    assert "林星、周扬" in dynamic_prompt
    assert "小光" not in dynamic_prompt and "主人" not in dynamic_prompt

    # Volatile block ordering invariants (preserving workspace_activity -> wechat_events_pulse -> recent_dialogue
    # and autonomy_delta -> recent_dialogue -> state_delta -> play_context -> wechat_recent_chats -> external_context)
    payload = {
        "context_projection": "affect-decision-v4",
        "state": {"scope": {"world": "w"}, "revision": 5, "desires": []},
        "autonomy_context": {"plans": {"plans": []}, "play": {"boredom": 50}},
        "workspace_activity": {"roots": ["/w"]},
        "wechat_events_pulse": PULSE,
        "recent_dialogue": [{"id": "d1", "text": "hello"}],
        "wechat_recent_chats": compacted,
        "external_context": {"captured_at": "2026-12-24T07:00:00+00:00", "items": [{"bridge": "p", "label": "手机", "text": "在线"}]},
        "clock": {"current_time": "2026-12-24T07:00:00+00:00"},
    }
    blocks = DeepSeek._appraisal_user_blocks(dumps(payload))
    assert len(blocks) == 2
    assert "wechat_recent_chats" not in json.loads(blocks[0]["text"])
    volatile = json.loads(blocks[1]["text"])
    keys = list(volatile.keys())
    assert keys.index("wechat_events_pulse") == keys.index("workspace_activity") + 1
    assert keys.index("wechat_events_pulse") < keys.index("recent_dialogue")
    assert (
        keys.index("autonomy_delta")
        < keys.index("recent_dialogue")
        < keys.index("state_delta")
        < keys.index("play_context")
        < keys.index("wechat_recent_chats")
        < keys.index("external_context")
    )


@pytest.mark.parametrize(
    "stimuli,expected",
    [
        (("idle-review",), True),
        (("rhythm-review",), True),
        (("plan-review",), True),
        (("exploration-result",), True),
        (("creation-result",), True),
        (("wish-review",), False),
        (("delivery",), False),
        ((None,), False),
        (("idle-review", None), False),
    ],
)
def test_wechat_recent_chats_stimulus_gating_in_appraisal(tmp_path, stimuli, expected):
    _, mind, _, _, source = _make_world(tmp_path)
    mind.wechat_recent_chats = RECENT_CHATS
    res, seen = _run_appraisal(mind, source, *stimuli)
    assert res["state"] == "complete", res
    if expected:
        assert "wechat_recent_chats" in seen[0]
        assert len(seen[0]["wechat_recent_chats"]["conversations"]) == 2
    else:
        assert "wechat_recent_chats" not in seen[0]


def test_recipient_targets_recent_dialogue_lineage_erasure_and_for_model(tmp_path):
    engine, mind, _, _, source = _make_world(tmp_path)
    sid_friend = source(
        "friend-turn",
        "合成朋友说周末去爬山",
        namespace="kin-companion-input",
        metadata={"role": "user", "host_event": "message", "speaker_person_id": "person:friend_b", "recipient_person_id": "person:friend_b"},
    )
    sid_group = source(
        "group-turn",
        "合成群聊说今晚吃火锅",
        namespace="kin-companion-input",
        metadata={"role": "user", "host_event": "message", "speaker_person_id": "person:person_b", "recipient_person_id": "group:weekend"},
    )
    sid_deleted_before = source(
        "deleted-before-turn",
        "早已删除的合成旧句",
        namespace="kin-companion-input",
        metadata={"role": "user", "host_event": "message", "speaker_person_id": "person:friend_b", "recipient_person_id": "person:friend_b"},
    )
    engine.delete(sid_deleted_before)

    mind.unified_targets = {
        "person:friend_b": {
            "person_id": "person:friend_b",
            "name": "苏禾",
            "role": "contact",
            "route": {"conversation_key": "feishu:friend_b"},
            "recent_dialogue": [
                {
                    "role": "user",
                    "text": "合成朋友说周末去爬山",
                    "at": mind.clock(),
                    "speaker_person_id": "person:friend_b",
                    "source_id": sid_friend,
                    "metadata": {"index_only": "must-strip"},
                    "conversation_key": "feishu:secret-route",
                },
                {
                    "role": "user",
                    "text": "早已删除的合成旧句",
                    "at": mind.clock(),
                    "speaker_person_id": "person:friend_b",
                    "source_id": sid_deleted_before,
                },
            ],
        },
        "group:weekend": {
            "person_id": "group:weekend",
            "name": "周末小群",
            "role": "group",
            "route": {"conversation_key": "feishu:group_weekend"},
            "recent_dialogue": [
                {
                    "role": "user",
                    "text": "合成群聊说今晚吃火锅",
                    "at": mind.clock(),
                    "speaker_person_id": "person:person_b",
                    "source_id": sid_group,
                }
            ],
        },
    }

    res, seen = _run_appraisal(mind, source, "idle-review")
    assert res["state"] == "complete", res
    ctx = seen[0]
    # Pre-deleted turn was dropped before reaching the model.
    friend_turns = ctx["recipient_targets"]["person:friend_b"]["recent_dialogue"]
    assert [t["source_id"] for t in friend_turns] == [sid_friend]
    assert "早已删除的合成旧句" not in dumps(ctx)
    # Projection under for_model is completely leak-free and strips index-only/route fields.
    projected = appraisal.appraisal_context(ctx)
    assert model_view.leaks(projected) == []
    proj_turn = projected["recipient_targets"]["person:friend_b"]["recent_dialogue"][0]
    assert proj_turn["source_id"] == sid_friend
    assert "metadata" not in proj_turn and "conversation_key" not in proj_turn

    # Stored queue row tracks both recipient_targets.*.recent_dialogue source_ids in evaluated_sources and evaluated_ids.
    with engine.db.connect() as conn:
        row_data = json.loads(
            conn.execute("SELECT data FROM mind_appraisals WHERE id=?", (res["id"],)).fetchone()[0]
        )
    eval_source_ids = {ref["source_id"] for ref in row_data.get("evaluated_sources") or []}
    assert {sid_friend, sid_group} <= eval_source_ids
    assert {sid_friend, sid_group} <= set(row_data.get("evaluated_ids") or [])

    # Post-commit erasure of sid_friend reaches the stored appraisal row via evaluated_sources / evaluated_ids.
    engine.delete(sid_friend)
    with engine.db.connect() as conn:
        scrubbed_row = conn.execute("SELECT data FROM mind_appraisals WHERE id=?", (res["id"],)).fetchone()[0]
    assert "先记在心里，不急着打扰。" not in scrubbed_row

    # Mid-flight erasure of a recipient_targets.*.recent_dialogue source stops commit and scrubs derived words.
    sid_mid = source(
        "mid-delete-turn",
        "合成敏感词xylophonemarker",
        namespace="kin-companion-input",
        metadata={"role": "user", "host_event": "message", "speaker_person_id": "person:friend_b", "recipient_person_id": "person:friend_b"},
    )
    mind.unified_targets = {
        "person:friend_b": {
            "person_id": "person:friend_b",
            "name": "苏禾",
            "role": "contact",
            "route": {"conversation_key": "feishu:friend_b"},
            "recent_dialogue": [
                {"role": "user", "text": "合成敏感词xylophonemarker", "at": mind.clock(), "source_id": sid_mid}
            ],
        }
    }
    mid_res, _ = _run_appraisal(
        mind,
        source,
        "idle-review",
        mutate_on_appraise=lambda _ctx: engine.delete(sid_mid),
    )
    assert mid_res["state"] != "complete"
    with engine.db.connect() as conn:
        rows = [r[0] for r in conn.execute("SELECT data FROM mind_appraisals")]
    assert all("xylophonemarker" not in r for r in rows)


@pytest.mark.parametrize("legacy_untagged", [False, True])
def test_person_a_recent_dialogue_fallback_when_crowded_out(tmp_path, legacy_untagged):
    _, mind, memory, clock, _ = _make_world(tmp_path)

    def add_exchange(idx, text_u, text_a, *, recipient_id=None, conv_key=None):
        clock[0] += timedelta(minutes=2)
        base = {}
        if recipient_id is not None:
            base["recipient_person_id"] = recipient_id
            base["speaker_person_id"] = recipient_id if not recipient_id.startswith("group:") else "person:person_b"
        if conv_key is not None:
            base["conversation_key"] = conv_key
        memory.ingest({
            "id": f"u-{idx}",
            "kind": "owner-message",
            "text": text_u,
            "at": mind.clock(),
            "channel": "app" if recipient_id in (None, "person:person_a") else "feishu",
            **base,
        })
        clock[0] += timedelta(seconds=30)
        memory.ingest({
            "id": f"a-{idx}",
            "kind": "assistant-message",
            "text": text_a,
            "at": mind.clock(),
            "channel": "app" if recipient_id in (None, "person:person_a") else "feishu",
            **({k: v for k, v in base.items() if k != "speaker_person_id"}),
        })

    # 3 exchanges with person_a first.
    for i in range(1, 4):
        add_exchange(
            f"owner-{i}",
            f"主聊合成消息{i}",
            f"Kin回复主聊{i}",
            recipient_id=None if legacy_untagged else "person:person_a",
            conv_key=None if legacy_untagged else "app:owner",
        )
    # 5 newer exchanges with another contact/group crowd out global recent_dialogue (last 4 exchanges).
    for i in range(1, 6):
        add_exchange(
            f"other-{i}",
            f"联系人合成消息{i}",
            f"Kin回复联系人{i}",
            recipient_id="person:friend_b",
            conv_key="feishu:friend_b",
        )

    from kin_mind.dialogue import recent_dialogue

    raw_global = recent_dialogue(mind)
    assert all("主聊合成消息" not in t["text"] for t in raw_global)

    def source_tick(key):
        clock[0] += timedelta(seconds=5)
        return mind.engine.receive(
            SourceInput(
                namespace="synthetic",
                key=key,
                scope=SCOPE,
                text=key,
                authority="explicit",
                occurred_at=mind.clock(),
                extract=False,
            )
        )["id"]

    res, seen = _run_appraisal(mind, source_tick, "idle-review")
    assert res["state"] == "complete", res
    shown_dialogue = seen[0]["recent_dialogue"]
    texts = [t["text"] for t in shown_dialogue]
    # Latest 2 person_a exchanges (2 and 3) restored, oldest (1) stays out, strictly chronological & deduped.
    assert "主聊合成消息1" not in texts
    assert "主聊合成消息2" in texts and "主聊合成消息3" in texts
    assert "联系人合成消息5" in texts
    timestamps = [(t["occurred_at"], t["seq"]) for t in shown_dialogue]
    assert timestamps == sorted(timestamps)
    source_ids = [t["source_id"] for t in shown_dialogue]
    assert len(source_ids) == len(set(source_ids))

    # Non-crowded case: add a fresh person_a exchange -> fallback does not duplicate or alter global recent_dialogue.
    add_exchange(
        "owner-fresh",
        "主聊最新一句",
        "Kin最新回复",
        recipient_id=None if legacy_untagged else "person:person_a",
        conv_key=None if legacy_untagged else "app:owner",
    )
    res2, seen2 = _run_appraisal(mind, source_tick, "idle-review")
    assert res2["state"] == "complete", res2
    assert seen2[0]["recent_dialogue"] == recent_dialogue(mind)


@pytest.mark.parametrize("target", ["play", "computer", "knowledge"])
def test_exploration_routes_external_context_and_wechat_recent_chats_by_target(tmp_path, target):
    _, mind, _, _, source = _make_world(tmp_path)
    mind.manage_desire(
        DesireChange(
            command_id=f"wish-{target}",
            agent_version="test-v1",
            expected_revision=mind.read()["revision"],
            evidence_ids=[source(f"clue-{target}")],
            action="create",
            kind="explore",
            exploration_target=target,
            topic=f"合成探索-{target}",
            content="顺手看看背景线索",
            strength=75,
            expires_at=(datetime.now(timezone.utc) + timedelta(days=1)).isoformat(),
            completion="整理发现",
            reason="synthetic",
        )
    )

    ext_with_url = {
        "captured_at": "2026-12-24T07:00:00+00:00",
        "items": [
            {
                "bridge": "phone-status",
                "label": "手机状态",
                "text": "在线 https://example.invalid/from-external " + ("a" * 350),
                "fetched_at": "2026-12-24T06:59:00+00:00",
            },
            *_sample_external(count=11, text_len=350)["items"],
        ],
    }
    raw_chats = {
        "synced_at": "2026-12-24T07:00:00+00:00",
        "conversations": [
            *RECENT_CHATS["conversations"],
            {"conv_id": "wxconv_off99", "name": "wxid_blocked", "kind": "dm", "tier": "off"},
        ],
    }
    captured = {}

    def runner(_exe, topic, directory, **options):
        captured["topic"] = topic
        captured["options"] = options

        def fake_exchange(req, on_started=None):
            captured["prompt"] = req["system"]
            if on_started:
                on_started()
            return {
                "state": "complete",
                "result": {
                    "summary": "合成探索完成",
                    "findings": ["看到了一些线索"],
                    "sources": [],
                    "open_questions": [],
                    "suggested_share": None,
                },
                "receipt": {"native_session_id": "s1", "native_turn_id": "t1", "model": dsh_executor.MODEL},
            }

        return dsh_executor.run_exploration(
            topic,
            directory,
            exchange=fake_exchange,
            owner="林星",
            owners="林星、周扬",
            **{k: v for k, v in options.items() if k in {"web", "workspace_roots", "workspace_writable", "wechat_events_pulse", "wechat_archive_enabled", "continuation", "on_started"}},
        )

    report = Explorations(mind).run(
        None,
        tmp_path / f"jobs-{target}",
        "test-v1",
        runner=runner,
        model=dsh_executor.MODEL,
        workspace_roots=[tmp_path] if target == "computer" else (),
        wechat_archive_enabled=True,
        wechat_events_pulse=PULSE,
        wechat_recent_chats=raw_chats,
        external_context=ext_with_url,
    )
    assert report["state"] == "complete", report
    topic = captured["topic"]
    options = captured["options"]
    prompt = captured["prompt"]

    # external_context is passed as read-only background (10 items, <=300 chars each) and NEVER enters citables/shown.
    assert "external_context" in topic
    assert len(topic["external_context"]["items"]) == 10
    assert all(len(item["text"]) <= 300 for item in topic["external_context"]["items"])
    assert "external_context" in prompt and "不要把 external_context 写进 sources 引用" in prompt
    assert "https://example.invalid/from-external" not in dumps(report["evaluated_sources"])

    # Attempting to cite a URL that only appeared in external_context must be rejected by verify_citations.
    from kin_mind.exploration import Findings
    from kin_mind.source_ledger import build_ledger, verify_citations

    ledger = build_ledger(topic, execution_id=report["id"], attempt=1)
    bad = Findings(
        summary="s",
        findings=["f"],
        open_questions=[],
        sources=[{"url": "https://example.invalid/from-external", "title": "ext"}],
    )
    rejected, _ = verify_citations(bad, ledger)
    assert rejected == ["https://example.invalid/from-external"]

    if target == "knowledge":
        assert "wechat_events_pulse" not in topic and "wechat_events_pulse" not in options
        assert "wechat_recent_chats" not in topic and "wechat_archive_enabled" not in options
        assert report["capabilities"].get("wechat_archive") is not True
        assert "kin_wechat_query" not in prompt
    elif target == "play":
        assert "wechat_events_pulse" not in topic
        assert "wechat_recent_chats" in topic
        assert options.get("wechat_archive_enabled") is True
        assert report["capabilities"]["wechat_archive"] is True
        assert "wxconv_off99" not in dumps(topic["wechat_recent_chats"])
        assert "kin_wechat_query" in prompt and "tier=\"query\"" in prompt
        assert "external_context" in play.PLAY_GUIDE and "wechat_recent_chats" in play.PLAY_GUIDE
        assert "你的生活首先属于你自己" in play.PROMPT
    else:
        assert topic["wechat_events_pulse"] == PULSE
        assert "wechat_recent_chats" in topic
        assert options.get("wechat_archive_enabled") is True
        assert report["capabilities"]["wechat_archive"] is True
        assert "kin_wechat_query" in prompt


def test_host_dispatch_enables_computer_capability_and_forwards_awareness_for_wechat_recent_chats(tmp_path, monkeypatch):
    _, mind, _, _, source = _make_world(tmp_path)
    mind.manage_desire(
        DesireChange(
            command_id="wish-wx-recent-only",
            agent_version="test-v1",
            expected_revision=mind.read()["revision"],
            evidence_ids=[source("wx-recent-clue")],
            action="create",
            kind="explore",
            exploration_target="computer",
            topic="翻看授权微信近况",
            content="去授权微信里看看近期活跃的 query 会话",
            strength=80,
            expires_at=(datetime.now(timezone.utc) + timedelta(days=1)).isoformat(),
            completion="核对近况",
            reason="synthetic",
        )
    )
    cfg = {
        "root": str(tmp_path / "memory"),
        "scope": SCOPE.model_dump(),
        "agent_version": "test-v1",
        "exploration_backend": "dsh",
        "exploration_stop_file": str(tmp_path / "stop"),
        "exploration_directory": str(tmp_path / "jobs"),
    }

    # Without wechat_recent_chats or roots, computer exploration is disabled at prepare-exploration.
    blocked = host.dispatch(cfg, "prepare-exploration", {"workspace_roots": [], "wechat_archive_enabled": False})
    assert blocked["state"] != "ready"

    # With wechat_recent_chats (even with wechat_archive_enabled=False and no workspace_roots), prepare-exploration is ready!
    ready = host.dispatch(
        cfg,
        "prepare-exploration",
        {"workspace_roots": [], "wechat_archive_enabled": False, "wechat_recent_chats": RECENT_CHATS},
    )
    assert ready["state"] == "ready"

    # host.dispatch("explore") forwards external_context, wechat_recent_chats, and wechat_archive_enabled to Explorations.run.
    forwarded = {}

    def fake_prepare(_cfg, _engine, **_kw):
        return {"state": "ready", "executable": None, "model": dsh_executor.MODEL, "budget_seconds": 60, "runner": lambda *a, **k: {}}

    def fake_run(self, *args, **kwargs):
        forwarded.update(kwargs)
        return {"state": "complete"}

    monkeypatch.setattr(dsh_executor, "prepare_dsh_exploration", fake_prepare)
    monkeypatch.setattr(Explorations, "run", fake_run)
    ext = _sample_external(count=2, text_len=30)
    out = host.dispatch(cfg, "explore", {"wechat_recent_chats": RECENT_CHATS, "external_context": ext})
    assert out == {"state": "complete"}
    assert forwarded["wechat_recent_chats"] == RECENT_CHATS
    assert forwarded["external_context"] == ext
    assert forwarded["wechat_archive_enabled"] is True


def test_wechat_recent_chats_validation_is_fail_closed_for_untiered_or_missing_conv_id(tmp_path):
    malformed_samples = [
        {"conversations": [{"conv_id": "wxconv_no_tier", "name": "无tier会话"}]},
        {"conversations": [{"conv_id": "wxconv_none_tier", "name": "空tier会话", "tier": None}]},
        {"conversations": [{"conv_id": "wxconv_empty_tier", "name": "空串tier", "tier": ""}]},
        {"conversations": [{"conv_id": "wxconv_off", "name": "关闭会话", "tier": "off"}]},
        {"conversations": [{"conv_id": "wxconv_bad", "name": "未知tier", "tier": "admin"}]},
        {"conversations": [{"name": "缺id会话", "tier": "query"}]},
        {"conversations": [{"conv_id": "   ", "name": "空白id", "tier": "query"}]},
        {"conversations": [{"conv_id": "wxid_raw_leak", "name": "原始wxid", "tier": "query"}]},
    ]
    for sample in malformed_samples:
        assert compact_wechat_recent_chats(sample) is None, sample
        assert dsh_executor.WECHAT_EXPLORE_GUIDE not in dsh_executor.exploration_prompt(
            {"wechat_recent_chats": sample}, budget_seconds=60
        )

    # Even under heavy token pressure, every surviving entry keeps both conv_id and tier.
    crowded = {
        "synced_at": "2026-12-24T07:00:00+00:00",
        "conversations": [
            {
                "conv_id": f"wxconv_tight_{i}",
                "name": "超长合成会话名称" * 20,
                "kind": "group",
                "tier": "query" if i % 2 == 0 else "memory",
                "linked_person_id": f"person:peer_{i}",
                "last_message_at": "2026-12-24T06:55:00+00:00",
                "recent_count_24h": 10 + i,
            }
            for i in range(6)
        ],
    }
    compacted = compact_wechat_recent_chats(crowded)
    assert compacted is not None
    assert tokens(dumps({"wechat_recent_chats": compacted})) <= 260
    assert all(c.get("conv_id") and c.get("tier") in {"query", "memory"} for c in compacted["conversations"])

    # Host prepare-exploration and dsh_executor.run_exploration must NOT enable capabilities on malformed snapshots.
    _, mind, _, _, source = _make_world(tmp_path)
    mind.manage_desire(
        DesireChange(
            command_id="wish-fail-closed",
            agent_version="test-v1",
            expected_revision=mind.read()["revision"],
            evidence_ids=[source("fail-closed-clue")],
            action="create",
            kind="explore",
            exploration_target="computer",
            topic="核对失败关闭边界",
            content="检查未授权或缺少字段的会话快照",
            strength=80,
            expires_at=(datetime.now(timezone.utc) + timedelta(days=1)).isoformat(),
            completion="确认关闭",
            reason="synthetic",
        )
    )
    cfg = {
        "root": str(tmp_path / "memory"),
        "scope": SCOPE.model_dump(),
        "agent_version": "test-v1",
        "exploration_backend": "dsh",
        "exploration_stop_file": str(tmp_path / "stop"),
        "exploration_directory": str(tmp_path / "jobs"),
    }
    for bad in malformed_samples:
        prep = host.dispatch(
            cfg,
            "prepare-exploration",
            {"workspace_roots": [], "wechat_archive_enabled": False, "wechat_recent_chats": bad},
        )
        assert prep["state"] != "ready", bad
        run_res = Explorations(mind).run(
            None,
            tmp_path / "jobs-bad",
            "test-v1",
            runner=lambda *a, **k: pytest.fail("must not dispatch runner"),
            workspace_roots=(),
            wechat_archive_enabled=False,
            wechat_recent_chats=bad,
        )
        assert run_res["state"] != "complete", bad
        report = dsh_executor.run_exploration(
            {"wechat_recent_chats": bad},
            tmp_path / "exec-bad",
            exchange=lambda _req, on_started=None: {"state": "waiting", "reason": "owner-preempted"},
        )
        assert "wechat_archive" not in report["capabilities"], bad


@pytest.mark.parametrize("target", ["play", "computer"])
def test_exploration_recent_chats_enforces_live_archive_and_erasure_lineage(tmp_path, target):
    from kin_mind.wechat_archive import service

    engine, mind, _, _, source = _make_world(tmp_path)
    root = engine.db.root
    store = service._archive(root)
    cid_live, cid_off, cid_purged = [
        c.internal_id
        for c in store.register_conversations([
            {"platform_key": "syn_live_peer", "kind": "p2p", "display_name": "合成好友甲"},
            {"platform_key": "syn_off_peer", "kind": "p2p", "display_name": "未授权好友乙"},
            {"platform_key": "syn_purged_peer", "kind": "p2p", "display_name": "已清理好友丙"},
        ])
    ]
    store.set_tier(cid_live, "query")
    store.set_tier(cid_off, "off")
    store.set_tier(cid_purged, "query")
    service.purge(root, engine=engine, scope=mind.scope, conv_id=cid_purged)

    def add_wish(key):
        mind.manage_desire(
            DesireChange(
                command_id=f"wish-{target}-{key}",
                agent_version="test-v1",
                expected_revision=mind.read()["revision"],
                evidence_ids=[source(f"clue-{target}-{key}")],
                action="create",
                kind="explore",
                exploration_target=target,
                topic=f"微信近况-{key}",
                content=f"检查 {key}",
                strength=80,
                expires_at=(datetime.now(timezone.utc) + timedelta(days=1)).isoformat(),
                completion="完成",
                reason="synthetic",
            )
        )

    def clear_action_events():
        with engine.db.connect(write=True) as db:
            db.execute("UPDATE mind_action_events SET state='complete' WHERE kind='exploration-result'")

    # 1. Pre-run stale snapshot containing an off or purged conversation is rejected before entering topic.
    for label, bad_cid in (("off", cid_off), ("purged", cid_purged)):
        add_wish(f"stale-{label}")
        stale_snapshot = {
            "synced_at": "2026-12-24T07:00:00+00:00",
            "conversations": [
                {"conv_id": bad_cid, "name": "陈旧快照", "kind": "p2p", "tier": "query"},
            ],
        }
        seen = {}

        def runner_stale(_exe, topic, _dir, **options):
            seen["topic"] = topic
            return {"state": "complete", "result": {"summary": "无微信背景", "findings": [], "sources": [], "open_questions": []}}

        out = Explorations(mind).run(
            None,
            tmp_path / f"jobs-stale-{target}-{label}",
            "test-v1",
            runner=runner_stale,
            workspace_roots=[tmp_path] if target == "computer" else (),
            wechat_recent_chats=stale_snapshot,
            wechat_archive_dir=root,
        )
        assert out["state"] == "complete", out
        assert "wechat_recent_chats" not in seen["topic"]
        assert not out["observation_ids"]
        clear_action_events()

    # 2. Mid-run purge (or tier='off' revoke) withholds report even when helper made zero kin_wechat_query calls.
    live_snapshot = {
        "synced_at": "2026-12-24T07:00:00+00:00",
        "conversations": [
            {"conv_id": cid_live, "name": "合成好友甲", "kind": "p2p", "tier": "query", "recent_count_24h": 3},
        ],
    }
    for action_kind in ("revoke", "purge"):
        store.set_tier(cid_live, "query")
        add_wish(f"mid-{action_kind}")
        leaked_marker = f"midleaked{action_kind}marker"

        def runner_mid(_exe, topic, _dir, **options):
            assert topic.get("wechat_recent_chats") is not None
            assert topic["wechat_recent_chats"]["conversations"][0]["conv_id"] == cid_live
            if action_kind == "revoke":
                service.set_tier(root, cid_live, "off")
            else:
                service.purge(root, engine=engine, scope=mind.scope, conv_id=cid_live)
            return {"state": "complete", "result": {"summary": leaked_marker, "findings": [leaked_marker], "sources": [], "open_questions": []}}

        failed = Explorations(mind).run(
            None,
            tmp_path / f"jobs-mid-{target}-{action_kind}",
            "test-v1",
            runner=runner_mid,
            workspace_roots=[tmp_path] if target == "computer" else (),
            wechat_recent_chats=live_snapshot,
            wechat_archive_dir=root,
        )
        assert failed["state"] == "failed" and failed["result"] is None, failed
        assert leaked_marker not in dumps(failed)
        with engine.db.connect() as db:
            stored_row = db.execute("SELECT data FROM mind_explorations WHERE id=?", (failed["id"],)).fetchone()[0]
        assert leaked_marker not in stored_row
        clear_action_events()

    # 3. Post-commit purge erases derived exploration report that saw wechat_recent_chats without calling kin_wechat_query.
    cid_post = store.register_conversations([
        {"platform_key": "syn_post_peer", "kind": "p2p", "display_name": "合成好友丁"},
    ])[0].internal_id
    store.set_tier(cid_post, "query")
    post_snapshot = {
        "synced_at": "2026-12-24T07:00:00+00:00",
        "conversations": [
            {"conv_id": cid_post, "name": "合成好友丁", "kind": "p2p", "tier": "query", "recent_count_24h": 2},
        ],
    }
    add_wish("post-purge")
    post_marker = "postpurgederivedmarker"

    def runner_post(_exe, topic, _dir, **options):
        assert topic["wechat_recent_chats"]["conversations"][0]["conv_id"] == cid_post
        return {"state": "complete", "result": {"summary": post_marker, "findings": [post_marker], "sources": [], "open_questions": []}}

    completed = Explorations(mind).run(
        None,
        tmp_path / f"jobs-post-{target}",
        "test-v1",
        runner=runner_post,
        workspace_roots=[tmp_path] if target == "computer" else (),
        wechat_recent_chats=post_snapshot,
        wechat_archive_dir=root,
    )
    assert completed["state"] == "complete", completed
    assert len(completed["observation_ids"]) == 1
    obs_sid = completed["observation_ids"][0]
    assert {"source_id": obs_sid} in engine.source(completed["source_id"])["derived_from"]

    purged = service.purge(root, engine=engine, scope=mind.scope, conv_id=cid_post)
    assert completed["source_id"] in purged["deleted_source_ids"]
    with engine.db.connect() as db:
        row_after = db.execute("SELECT data FROM mind_explorations WHERE id=?", (completed["id"],)).fetchone()[0]
    assert post_marker not in row_after


def test_compact_external_context_preserves_bounded_changes_and_omits_empty(tmp_path):
    raw_with_changes = {
        "captured_at": "2026-12-28T03:00:00+00:00",
        "changes": [
            "  家里状态更新：\n  客厅灯已打开  ",
            "",
            "   ",
            12345,
            "手机状态更新：" + ("a" * 200),
            "手表心率变化：72 -> 86",
            "步数更新：6200 步",
            "空调模式变化：制热 24℃",
            "门窗传感器：玄关门已关",
            "超出上限的第7条变更",
        ],
        "items": [
            {"bridge": "home", "label": "家里概览", "text": "客厅 23℃，灯光已开", "fetched_at": "2026-12-28T02:59:00+00:00"},
        ],
    }
    compacted = compact_external_context(raw_with_changes)
    assert compacted is not None
    assert len(compacted["changes"]) == 6
    assert compacted["changes"][0] == "家里状态更新： 客厅灯已打开"
    assert len(compacted["changes"][1]) == 160
    assert "超出上限的第7条变更" not in compacted["changes"]

    # Empty or whitespace-only changes list is omitted cleanly.
    no_changes = compact_external_context({
        "captured_at": "2026-12-28T03:00:00+00:00",
        "changes": ["", "   ", None],
        "items": raw_with_changes["items"],
    })
    assert no_changes is not None and "changes" not in no_changes

    # Flows through idle-review appraisal while preserving KV static block[0] identity.
    _, mind, _, _, source = _make_world(tmp_path)
    mind.external_context = raw_with_changes
    res, seen = _run_appraisal(mind, source, "idle-review")
    assert res["state"] == "complete", res
    assert seen[0]["external_context"]["changes"] == compacted["changes"]

    base = {
        "context_projection": "affect-decision-v4",
        "state": {"scope": {"world": "w"}},
        "external_context": no_changes,
    }
    changed = {**base, "external_context": compacted}
    b1 = DeepSeek._appraisal_user_blocks(dumps(base))
    b2 = DeepSeek._appraisal_user_blocks(dumps(changed))
    assert b1[0] == b2[0]
    assert json.loads(b2[1]["text"])["external_context"]["changes"] == compacted["changes"]


def test_compact_wechat_recent_chats_preserves_and_gracefully_drops_latest_preview(monkeypatch):
    single = {
        "synced_at": "2026-12-28T03:00:00+00:00",
        "conversations": [
            {
                "conv_id": "wxconv_preview01",
                "name": "林星",
                "kind": "p2p",
                "tier": "query",
                "linked_person_id": "person:person_a",
                "last_message_at": "2026-12-28T02:55:00+00:00",
                "recent_count_24h": 4,
                "latest_preview": "林星：今晚想吃热汤面 wxid_secret 123@chatroom",
            },
        ],
    }
    compacted = compact_wechat_recent_chats(single)
    assert compacted is not None
    serialized = dumps({"wechat_recent_chats": compacted})
    assert tokens(serialized) <= 260
    assert "wxid_" not in serialized.lower() and "@chatroom" not in serialized.lower()
    preview = compacted["conversations"][0].get("latest_preview", "")
    assert preview and len(preview) <= 48 and "今晚想吃热汤面" in preview

    # Crowded multi-chat input stays <= 260 tokens, keeps conversations, and drops previews first if tight.
    crowded = {
        "synced_at": "2026-12-28T03:00:00+00:00",
        "conversations": [
            {
                "conv_id": f"wxconv_crowd_{i}",
                "name": f"合成群{i}",
                "kind": "group",
                "tier": "query" if i % 2 == 0 else "memory",
                "last_message_at": "2026-12-28T02:55:00+00:00",
                "recent_count_24h": 5 + i,
                "latest_preview": f"成员{i}：" + ("很长很长的合成聊天内容预览" * 4),
            }
            for i in range(6)
        ],
    }
    crowded_out = compact_wechat_recent_chats(crowded)
    assert crowded_out is not None
    assert 1 <= len(crowded_out["conversations"]) <= 6
    assert tokens(dumps({"wechat_recent_chats": crowded_out})) <= 260
    assert all(c.get("conv_id") and c.get("tier") in {"query", "memory"} for c in crowded_out["conversations"])

    # With a realistic tokenizer (~3 chars/token), multi-conversation snapshots keep full previews <= 48 chars.
    import eventmem.core.retrieval as retrieval
    monkeypatch.setattr(retrieval, "tokens", lambda text: max(1, len(text) // 3))
    multi = {
        "synced_at": "2026-12-28T03:00:00+00:00",
        "conversations": [
            {**RECENT_CHATS["conversations"][0], "latest_preview": "林星：方案刚发你了，晚上帮我瞄一眼"},
            {**RECENT_CHATS["conversations"][1], "latest_preview": "周扬：周末去公园看展吗，带上相机" + ("哈哈" * 20)},
        ],
    }
    multi_out = compact_wechat_recent_chats(multi)
    assert multi_out is not None and len(multi_out["conversations"]) == 2
    assert multi_out["conversations"][0]["latest_preview"] == "林星：方案刚发你了，晚上帮我瞄一眼"
    assert len(multi_out["conversations"][1]["latest_preview"]) <= 48


@pytest.mark.parametrize("target", ["play", "computer", "knowledge"])
def test_external_tools_enabled_wires_capability_prompt_helper_body_and_external_reads(tmp_path, monkeypatch, target):
    from unittest.mock import Mock

    caps_off = dsh_executor.exploration_capabilities({"agent_version": "test-v1"})
    assert "external_status" not in caps_off["capabilities"]
    caps_on = dsh_executor.exploration_capabilities({"agent_version": "test-v1"}, external_tools_enabled=True)
    assert caps_on["capabilities"]["external_status"] == {"available": True}

    # Prompt guidance is conditional on capabilities.external_status and respects dynamic owner names.
    prompt_off = dsh_executor.exploration_prompt({"mode": target, "capabilities": {}}, budget_seconds=60, owner="林星")
    prompt_on = dsh_executor.exploration_prompt(
        {"mode": target, "capabilities": {"external_status": True}}, budget_seconds=60, owner="林星"
    )
    assert "kin_external_status" not in prompt_off
    assert "kin_external_status" in prompt_on
    assert "查看林星授权的外部实时状态" in prompt_on
    assert "不要把 kin_external_status 的结果当成网页来源写进 sources 引用" in prompt_on

    # End-to-end host.dispatch("explore") -> Explorations.run -> dsh_executor._exchange with external_tools_enabled.
    _, mind, _, _, source = _make_world(tmp_path)
    mind.manage_desire(
        DesireChange(
            command_id=f"wish-ext-{target}",
            agent_version="test-v1",
            expected_revision=mind.read()["revision"],
            evidence_ids=[source(f"ext-clue-{target}")],
            action="create",
            kind="explore",
            exploration_target=target,
            topic=f"外部状态核对-{target}",
            content="顺手看看外部状态变化",
            strength=80,
            expires_at=(datetime.now(timezone.utc) + timedelta(days=1)).isoformat(),
            completion="整理发现",
            reason="synthetic",
        )
    )
    ext_payload = {
        "captured_at": "2026-12-28T03:00:00+00:00",
        "changes": ["家里状态更新：客厅灯已打开"],
        "items": [{"bridge": "home", "label": "家里概览", "text": "客厅 23℃，灯光已开", "fetched_at": "2026-12-28T02:59:00+00:00"}],
    }
    sent_bodies = []

    def relay_runner(external_reads_payload, sources_in_answer):
        def _run(_exe, topic, directory, **options):
            connection = Mock()
            answer = {
                "state": "complete",
                "session": f"sess-{target}",
                "text": dumps({
                    "summary": "看了下家里和手机状态",
                    "findings": ["客厅灯刚打开"],
                    "sources": sources_in_answer,
                    "open_questions": [],
                    "suggested_share": None,
                }),
                "external_reads": external_reads_payload,
            }

            def capture_request(_method, _path, body, _headers):
                sent_bodies.append(json.loads(body.decode("utf-8")))

            connection.request.side_effect = capture_request
            connection.getresponse.return_value.status = 200
            connection.getresponse.return_value.read.return_value = dumps(answer).encode()
            monkeypatch.setattr(dsh_executor.http.client, "HTTPConnection", Mock(return_value=connection))
            monkeypatch.setattr(dsh_executor, "credential", lambda _relay: "synthetic")

            def exchange(req, on_started=None):
                return dsh_executor._exchange(
                    {"endpoint": "http://relay.invalid"}, req, topic, directory, lambda: False, on_started
                )

            return dsh_executor.run_exploration(
                topic, directory, exchange=exchange, owner="林星", owners="林星、周扬", **options
            )

        return _run

    sample_reads = [
        {
            "call": "ext-1",
            "op": "call",
            "bridge": "home",
            "tool": "api",
            "endpoint": "brief",
            "text": "客厅 23℃，灯光已开 https://example.invalid/not-citable",
            "at": "2026-12-28T03:00:10+00:00",
        },
        # Duplicate call should deduplicate cleanly; malformed entry should be ignored without failing.
        {
            "call": "ext-1",
            "op": "call",
            "bridge": "home",
            "tool": "api",
            "endpoint": "brief",
            "text": "客厅 23℃，灯光已开 https://example.invalid/not-citable",
            "at": "2026-12-28T03:00:10+00:00",
        },
        {"bad": "missing-op"},
        "not-a-dict",
    ]
    report = Explorations(mind).run(
        None,
        tmp_path / f"jobs-ext-{target}",
        "test-v1",
        runner=relay_runner(sample_reads, []),
        model=dsh_executor.MODEL,
        workspace_roots=[tmp_path] if target == "computer" else (),
        external_context=ext_payload,
        external_tools_enabled=True,
    )
    assert report["state"] == "complete", report
    assert report["capabilities"]["external_status"] is True
    assert sent_bodies[-1]["external_status"] is True
    assert "kin_external_status" in sent_bodies[-1]["prompt"]
    assert "家里状态更新：客厅灯已打开" in sent_bodies[-1]["prompt"]
    assert len(report["external_reads"]) == 1
    assert report["external_reads"][0]["bridge"] == "home"
    assert report["external_reads"][0]["endpoint"] == "brief"

    # A URL appearing only in external_reads cannot back a Findings citation.
    ledger = dsh_executor.build_ledger(
        {"capabilities": {"external_status": True}}, execution_id=report["id"], attempt=1
    )
    bad = dsh_executor.Findings(
        summary="s",
        findings=["f"],
        open_questions=[],
        sources=[{"url": "https://example.invalid/not-citable", "title": "ext"}],
    )
    rejected, _ = dsh_executor.verify_citations(bad, ledger)
    assert rejected == ["https://example.invalid/not-citable"]

    # When external_tools_enabled=False, _exchange passes external_status=False and ignores external_reads cleanly.
    report_off = dsh_executor.run_exploration(
        {"mode": target, "topic": "off-check"},
        tmp_path / f"jobs-ext-off-{target}",
        exchange=lambda req, on_started=None: dsh_executor._exchange(
            {"endpoint": "http://relay.invalid"}, req, {"mode": target, "topic": "off-check"},
            tmp_path / f"jobs-ext-off-{target}", lambda: False, on_started
        ),
        external_tools_enabled=False,
    )
    assert report_off["state"] == "complete", report_off
    assert "external_status" not in report_off["capabilities"]
    assert "external_reads" not in report_off
    assert sent_bodies[-1]["external_status"] is False

    # When external_tools_enabled=False, host.dispatch("explore") does not enable external_status.
    cfg = {
        "root": str(tmp_path / "memory"),
        "scope": SCOPE.model_dump(),
        "agent_version": "test-v1",
        "exploration_backend": "dsh",
        "exploration_stop_file": str(tmp_path / "stop"),
        "exploration_directory": str(tmp_path / "jobs-host"),
    }
    forwarded = {}

    def fake_prepare(_cfg, _engine, **_kw):
        return {"state": "ready", "executable": None, "model": dsh_executor.MODEL, "budget_seconds": 60, "runner": lambda *a, **k: {}}

    def fake_run(self, *args, **kwargs):
        forwarded.clear()
        forwarded.update(kwargs)
        return {"state": "complete"}

    monkeypatch.setattr(dsh_executor, "prepare_dsh_exploration", fake_prepare)
    monkeypatch.setattr(Explorations, "run", fake_run)
    host.dispatch(cfg, "explore", {"external_tools_enabled": True, "external_context": ext_payload})
    assert forwarded.get("external_tools_enabled") is True
    host.dispatch(cfg, "explore", {"external_context": ext_payload})
    assert "external_tools_enabled" not in forwarded


def test_heartbeat_prompt_balance_and_play_interest_view_diversity(tmp_path):
    # Prompt balance invariants across inner-life templates with dynamic names (no hardcoded owner or '主人').
    ctx = {
        "workspace_activity": {"roots": ["/w"], "recent_files": [{"rel": "notes.md"}]},
        "wechat_events_pulse": PULSE,
        "wechat_recent_chats": RECENT_CHATS,
        "external_context": {"captured_at": "2026-12-28T03:00:00Z", "items": [{"bridge": "p", "label": "手机", "text": "在线"}]},
        "autonomy_context": {"play": {"bored": True, "interests": []}},
    }
    rendered = inner_life_prompts(ctx, owner="林星", owners="林星、周扬")
    assert "主人" not in rendered and "小光" not in rendered
    assert "你的生活首先属于你自己" in rendered
    assert "next_move 写 rest" in rendered
    assert 'exploration_target="computer"' in rendered
    assert "latest_preview" in rendered
    assert "kin_external_status" in rendered
    assert "changes" in rendered
    assert "一旦有画面" not in rendered and "安静留白" in rendered
    assert "kin_external_status" not in play.PROMPT
    assert "kin_external_status" not in play.PLAY_GUIDE
    play_only = inner_life_prompts({"autonomy_context": {"play": {"bored": True, "interests": []}}}, owner="林星", owners="林星、周扬")
    assert "kin_external_status" not in play_only and "单纯记在心里、安静留白也很好" in play_only
    assert "设计美学" in rendered and "pause/wait" in rendered and "resume" in rendered
    assert "灵感不限来源" in rendered and "林星的工作" in rendered
    assert "设计美学" in play.PLAY_GUIDE and "做到一半的手作" in play.PLAY_GUIDE and "审美品味" in play.PLAY_GUIDE

    for mode in ("play", "knowledge", "computer"):
        exp_prompt = dsh_executor.exploration_prompt({"mode": mode, "capabilities": {}}, budget_seconds=60, owner="林星")
        assert "视觉风格、配色排版、动效音效或交互工艺细节" in exp_prompt

    ds = DeepSeek("https://api.deepseek.com", "deepseek-chat")
    sys_idle, dyn_creation = ds._system_parts({"stimulus": "creation-result", "operational_only": True}, None)
    assert "多步手作或复杂创作就像真实手作台" in sys_idle and "pause" in sys_idle and "resume" in sys_idle
    assert "审美喜好" in sys_idle
    assert "做的作品" in dyn_creation and "断点续做" in dyn_creation and "审美" in dyn_creation
    assert "主人" not in sys_idle and "主人" not in dyn_creation

    # Play interest view reserves up to 2 slots for chat/persona interests when exploration trivia fills the list.
    _, mind, _, _, source = _make_world(tmp_path)
    sid = source("interest-diversity")
    with mind.engine.db.connect(write=True) as conn:
        conn.execute(play.SCHEMA)
        for i in range(12):
            play._save(conn, mind.scope.key(), {
                "id": f"int_exp_{i}",
                "topic": f"奇闻话题{i}",
                "strength": 70.0 + i,
                "as_of": mind.clock(),
                "last_engaged_at": mind.clock(),
                "source": "exploration",
                "created_at": mind.clock(),
                "source_ids": [sid],
            })
        for idx, (src_kind, topic, strength) in enumerate([
            ("persona", "摄影手作", 42.0),
            ("chat", "咖啡豆风味", 31.0),
            ("chat", "旧唱片店", 28.0),
        ]):
            play._save(conn, mind.scope.key(), {
                "id": f"int_nonexp_{idx}",
                "topic": topic,
                "strength": strength,
                "as_of": mind.clock(),
                "last_engaged_at": mind.clock(),
                "source": src_kind,
                "created_at": mind.clock(),
                "source_ids": [sid],
            })
    shown = play.context(mind)["interests"]
    assert len(shown) == play.SHOWN == 8
    shown_topics = [item["topic"] for item in shown]
    assert "摄影手作" in shown_topics and "咖啡豆风味" in shown_topics
    # Reserved non-exploration slots preserve relative priority order (stronger first, not reversed).
    assert shown_topics[-2:] == ["摄影手作", "咖啡豆风味"]
    assert sum(1 for item in shown if item["source"] == "exploration") == 6
