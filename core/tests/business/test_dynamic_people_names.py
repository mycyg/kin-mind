"""Regression tests for multi-owner (<=3) separation, multi-user dynamic People names, and zero hardcoded names."""
from datetime import datetime, timedelta, timezone
import pytest

from eventmem.core.engine import Engine
from eventmem.core.models import Scope, SourceInput
from kin_mind import companions, dsh_executor, initiative, moment, private_notes, traits
from kin_mind.appraisal import DeepSeek, NativeReview, TraitDecision, inner_life_prompts
from kin_mind.companion_host import dispatch_companion
from kin_mind.companion_view import CompanionView, companion_scope
from kin_mind.continuity import ContinuityConfig
from kin_mind.memory import MemoryContinuity
from kin_mind.plans import AutonomousPlans
from kin_mind.state import AffectiveEvent, Mind

OWNER_A = companions.person_a
CO_OWNER_B = "person:person_b"
CO_OWNER_C = "person:person_c"
FRIEND_D = "person:friend_d"
FAMILY_GROUP = "group:family"


def _make_mind(tmp_path):
    engine = Engine(tmp_path / "db")
    scope = Scope(project="p")
    now = [datetime(2026, 12, 10, 4, 0, tzinfo=timezone.utc)]
    mind = Mind(engine, scope, clock=lambda: now[0].isoformat())
    init_sid = engine.receive(SourceInput(
        namespace="synthetic", key="init", scope=scope, text="Synthetic init",
        authority="explicit", occurred_at=mind.clock(), extract=False,
        metadata={"host_event": "message", "role": "user"},
    ))["id"]
    mind.initialize(agent_version="v1", evidence_ids=[init_sid])
    mem = MemoryContinuity(mind)
    return engine, mind, mem, now


def test_memory_configure_validates_owner_ids_max_3_and_resolves_names(tmp_path):
    engine, mind, mem, _ = _make_mind(tmp_path)

    # Neutral fallback when unconfigured — never hardcoded private names or '主人'.
    assert companions.owner_name(mind) == "用户"
    assert companions.owners_label(mind) == "用户"
    assert companions.owner_ids(mind) == [OWNER_A]
    assert companions.is_owner(mind, OWNER_A) is True
    assert companions.is_owner(mind, CO_OWNER_B) is False

    # Configure 3 owners + 1 contact + 1 group.
    cfg = mem.configure({
        "known_people_names": {
            OWNER_A: "林星",
            CO_OWNER_B: "周扬",
            CO_OWNER_C: "沈墨",
            FRIEND_D: "苏禾",
            FAMILY_GROUP: "周末小群",
        },
        "owner_ids": [OWNER_A, CO_OWNER_B, CO_OWNER_C],
    })
    assert cfg["owner_ids"] == [OWNER_A, CO_OWNER_B, CO_OWNER_C]
    assert companions.owner_name(mind) == "林星"
    assert companions.owners_label(mind) == "林星、周扬、沈墨"
    assert companions.person_name(mind, FRIEND_D) == "苏禾"
    assert companions.person_name(mind, FAMILY_GROUP) == "周末小群"
    assert companions.is_owner(mind, CO_OWNER_B) is True
    assert companions.is_owner(mind, FRIEND_D) is False

    # Reject a 4th owner.
    with pytest.raises(ValueError, match="At most 3 owners|1..3"):
        mem.configure({"owner_ids": [OWNER_A, CO_OWNER_B, CO_OWNER_C, FRIEND_D]})


def test_appraisal_and_companion_targets_separate_primary_co_owner_and_contact(tmp_path):
    engine, mind, mem, _ = _make_mind(tmp_path)
    mem.configure({
        "known_people_names": {
            OWNER_A: "林星",
            CO_OWNER_B: "周扬",
            FRIEND_D: "苏禾",
            FAMILY_GROUP: "周末小群",
        },
        "owner_ids": [OWNER_A, CO_OWNER_B],
    })

    targets = dispatch_companion(engine, {"scope": mind.scope.model_dump()}, "companion-targets", {
        "routes": {
            OWNER_A: {"person_id": OWNER_A, "conversation_key": "app", "channel": "app"},
            CO_OWNER_B: {"person_id": CO_OWNER_B, "conversation_key": "feishu:b", "channel": "feishu"},
            FRIEND_D: {"person_id": FRIEND_D, "conversation_key": "feishu:d", "channel": "feishu"},
            FAMILY_GROUP: {"person_id": FAMILY_GROUP, "conversation_key": "feishu:g", "channel": "feishu"},
        }
    })
    assert targets[OWNER_A]["name"] == "林星" and targets[OWNER_A]["role"] == "owner"
    assert targets[CO_OWNER_B]["name"] == "周扬" and targets[CO_OWNER_B]["role"] == "owner"
    assert targets[FRIEND_D]["name"] == "苏禾" and targets[FRIEND_D]["role"] == "contact"
    assert targets[FAMILY_GROUP]["name"] == "周末小群" and targets[FAMILY_GROUP]["role"] == "group"

    provider = DeepSeek("https://api.deepseek.com", "deepseek-chat")
    provider._mind = mind
    provider.owner_name = companions.owner_name(mind)
    provider.owners_label = companions.owners_label(mind)

    ctx = {
        "stimulus": "idle-review",
        "recipient_targets": targets,
        "workspace_activity": {"roots": ["/tmp/demo"], "writable": True},
        "wechat_events_pulse": {"active_events": []},
        "external_context": {"battery": 88},
        "recent_dreams": [{"id": "d1"}],
        "diary_replies": [{"reply_id": "src_1"}],
        "autonomy_context": {
            "play": {"bored": True},
            "initiative_facts": {"anniversaries_today": []},
        },
    }

    # Primary owner review: gets intimacy for 林星, host workspace/WeChat for 林星, and joint owners 林星、周扬.
    sys_a, dyn_a = provider._system_parts(ctx, None)
    assert "记清林星、周扬和身边其他人各自是谁" in sys_a
    assert "和林星独处时留意 state.intimacy_context" in sys_a
    assert "林星电脑里刚折腾的活" in sys_a
    assert "林星允许你探头看看" in dyn_a
    assert "林星授权你留意的微信工作事件脉络" in dyn_a
    assert "惦记林星、周扬" in dyn_a
    assert "主人" not in sys_a and "主人" not in dyn_a
    assert "小光" not in sys_a and "小光" not in dyn_a

    # Co-owner review: NO adult intimacy guidance, explicit default label includes person:person_b（周扬）.
    with companion_scope(CompanionView(engine, mind.scope, CO_OWNER_B, "feishu:b")):
        sys_b, dyn_b = provider._system_parts(ctx, None)
    assert "state.intimacy_context" not in sys_b
    assert "本轮默认对象是 person:person_b（周扬）" in dyn_b
    assert "如果是给林星、周扬或其他联系人的" in dyn_b

    # NativeReview also injects joint owners label.
    nr = NativeReview("https://api.deepseek.com", "deepseek-chat")
    nr._mind = mind
    nr.owner_name = companions.owner_name(mind)
    nr.owners_label = companions.owners_label(mind)
    nr_sys = nr._system(ctx, None)
    assert "你可以决定找林星、周扬、某个联系人、群聊或者干脆保持安静" in nr_sys
    assert "主人" not in nr_sys


def test_multi_owner_anniversaries_attribute_each_owner_and_exclude_contacts(tmp_path):
    engine, mind, mem, clock = _make_mind(tmp_path)
    mem.configure({
        "known_people_names": {OWNER_A: "林星", CO_OWNER_B: "周扬", FRIEND_D: "苏禾"},
        "owner_ids": [OWNER_A, CO_OWNER_B],
    })
    day_ago_7 = (clock[0] - timedelta(days=7)).isoformat()

    def record_msg(key, text, speaker, topic):
        src = engine.receive(SourceInput(
            namespace="kin-owner-input" if speaker == OWNER_A else "kin-companion-input",
            key=key, scope=mind.scope, text=text, authority="explicit", occurred_at=day_ago_7,
            metadata={"host_event": "message", "role": "user",
                      "speaker_person_id": speaker, "recipient_person_id": speaker},
        ))
        return src["id"]

    sid_a = record_msg("m-a", "今天去看海", OWNER_A, "林星看海")
    sid_b = record_msg("m-b", "晚霞很好看", CO_OWNER_B, "周扬晚霞")
    sid_d = record_msg("m-d", "顺路喝奶茶", FRIEND_D, "苏禾奶茶")

    mem.configure({"anniversaries": True})
    mind.configure_continuity(ContinuityConfig(
        command_id="cont-1", agent_version="v1", expected_revision=mind.read()["revision"],
        evidence_ids=[sid_a], features={"interpretation": True}, reason="enable",
    ))
    for idx, (sid, topic) in enumerate([(sid_a, "看海约定"), (sid_b, "晚霞散步"), (sid_d, "顺路奶茶")]):
        mind.record(AffectiveEvent(
            command_id=f"aff-{idx}", agent_version="v1", expected_revision=mind.read()["revision"],
            evidence_ids=[sid], reason="milestone",
            understanding={"meaning": topic, "topic": topic, "importance": 85,
                           "confidence": 0.9, "basis": "explicit", "evidence_ids": [sid]},
        ))

    with engine.db.connect() as conn:
        found = initiative.anniversaries_today(conn, mind, clock[0].isoformat())
    by_speaker = {item["speaker_person_id"]: item for item in found}
    assert set(by_speaker.keys()) == {OWNER_A, CO_OWNER_B}
    assert by_speaker[OWNER_A]["speaker_name"] == "林星" and by_speaker[OWNER_A]["topic"] == "看海约定"
    assert by_speaker[CO_OWNER_B]["speaker_name"] == "周扬" and by_speaker[CO_OWNER_B]["topic"] == "晚霞散步"

    # Demoting CO_OWNER_B back to a contact invalidates _MOMENTS_CACHE and excludes CO_OWNER_B.
    mem.configure({"owner_ids": [OWNER_A]})
    with engine.db.connect() as conn:
        after = initiative.anniversaries_today(conn, mind, clock[0].isoformat())
    assert [item["speaker_name"] for item in after] == ["林星"]


def test_traits_moment_private_notes_plans_and_exploration_prompts_use_live_people_names(tmp_path):
    engine, mind, mem, _ = _make_mind(tmp_path)
    mem.configure({
        "known_people_names": {OWNER_A: "林星", CO_OWNER_B: "周扬"},
        "owner_ids": [OWNER_A, CO_OWNER_B],
    })

    # 1. Traits consolidation prompt uses all configured owners.
    mem.configure({"autonomous_plans": True, "records": True, "semantic": True})
    ledger = traits.Traits(mind)
    src = engine.receive(SourceInput(
        namespace="kin-owner-input", key="t-1", scope=mind.scope, text="我喜欢手冲咖啡",
        authority="explicit", occurred_at=mind.clock(),
        metadata={"host_event": "message", "role": "user", "speaker_person_id": OWNER_A},
    ))
    with engine.db.connect(write=True) as conn:
        for i in range(4):
            ledger.decide(
                conn,
                [TraitDecision(
                    action="propose", basis="self_preference", category="expression_habits",
                    slug=f"pref-{i}", key=f"表达{i}", text=f"喜欢用轻松的短句聊天 {i}",
                )],
                f"cmd-tr-{i}", {"provider": "deepseek", "reasoning": "high"},
                mind._evidence(conn, [src["id"]]), f"evt-tr-{i}",
            )
    captured_systems = []

    class CaptureProvider:
        def structured(self, tool, model_cls, system, payload, max_tokens=4096):
            captured_systems.append(system)
            return model_cls(groups=[], fade_ids=[]), {"provider": "deepseek"}

    ledger.consolidate(CaptureProvider(), force=True)
    assert captured_systems
    assert "好让林星、周扬和你在日常相处里看到的画像清爽自然、不重复" in captured_systems[0]
    assert "不要把你和林星、周扬真正独特的品味" in captured_systems[0]

    # 2. moment.current(): primary owner gets intimacy with 林星; co-owner gets NO intimacy.
    from kin_mind import drives as _drives
    _drives.configure(mind, {"enabled": True, "intimacy_initial": 92.0})
    view = {"dimensions": {"flirtation": {"value": 80, "baseline": 58, "needs_review": False}}, "continuity": {"activation": "active"}}
    with companion_scope(CompanionView(engine, mind.scope, OWNER_A, "app")):
        primary_block = moment.current(mind, view, record=False)
    with companion_scope(CompanionView(engine, mind.scope, CO_OWNER_B, "feishu:b")):
        co_owner_block = moment.current(mind, view, record=False)
    assert "很想和林星亲热色色" in primary_block
    assert "亲热色色" not in co_owner_block and "色色值" not in co_owner_block

    # 3. Private notes use active recipient on read() and all owners on appraisal_context().
    pn = private_notes.PrivateNotes(mind)
    with companion_scope(CompanionView(engine, mind.scope, CO_OWNER_B, "feishu:b")):
        read_b = pn.read()
    assert "周扬要是好奇我当时怎么想" in read_b["notice"]
    ctx_pn = pn.appraisal_context()
    assert "林星、周扬要是好奇我当时怎么想" in ctx_pn["notice"]

    # 4. Exploration prompts: play uses joint owners; computer/wechat uses primary owner.
    play_prompt = dsh_executor.exploration_prompt(
        {"mode": "play", "goal": "逛逛"}, budget_seconds=60,
        owner=companions.owner_name(mind), owners=companions.owners_label(mind),
    )
    assert "逗乐林星、周扬或身边联系人" in play_prompt
    ws_prompt = dsh_executor.exploration_prompt(
        {"mode": "computer", "watch_roots": ["/tmp/demo"], "capabilities": {"computer": True, "wechat_archive": True}},
        budget_seconds=60, owner=companions.owner_name(mind), owners=companions.owners_label(mind),
    )
    assert "林星允许你探头看看" in ws_prompt and "核对林星授权的微信资料" in ws_prompt

    # 5. Plans defer_owner_task uses active requester name (周扬 under person_b scope).
    src_b = engine.receive(SourceInput(
        namespace="kin-companion-input", key="task-b", scope=mind.scope, text="帮我整理这份清单",
        authority="explicit", occurred_at=mind.clock(),
        metadata={"host_event": "message", "role": "user", "speaker_person_id": CO_OWNER_B, "recipient_person_id": CO_OWNER_B},
    ))
    with companion_scope(CompanionView(engine, mind.scope, CO_OWNER_B, "feishu:b")):
        deferred = AutonomousPlans(mind).defer_owner_task({
            "task_id": "t-co-owner",
            "goal": "整理清单",
            "reason": "稍后整理",
            "input_ids": [src_b["id"]],
        })
        assert deferred["state"] == "created"
        plan = AutonomousPlans(mind).read(limit=10)["plans"][0]
    assert plan["motivation"] == "周扬交给我的事，我决定晚点再做"
    assert plan["steps"][0]["goal"] == "回到周扬交给我的事：整理清单"

    # 6. inner_life_prompts default fallback has zero hardcoded names.
    default_inner = inner_life_prompts({"recent_dreams": [{}], "diary_replies": [{}], "workspace_activity": {"roots": ["/x"]}})
    assert "主人" not in default_inner and "小光" not in default_inner
