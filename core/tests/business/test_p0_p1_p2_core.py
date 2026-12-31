"""Core coverage for P0-1 (report_private_moment), P0-2 (cross-recipient exploration & DSH
unified review), P1-1 (play interests & boredom relief), P1-2 (sharing prompts), and
P2 (structured calendar_changes). Synthetic fixtures only."""
from datetime import datetime, timedelta, timezone
import json

import pytest

from eventmem.core import Engine
from eventmem.core.models import Scope, SourceInput
from kin_mind import (
    appraisal as appraisal_mod,
    chat_tools,
    dreams,
    drives,
    energy,
    host,
    play,
    recipient,
)
from kin_mind.actions import ActionEvents
from kin_mind.appraisal import (
    Appraisal,
    Appraisals,
    CALENDAR_CHANGES_PROMPT,
    DeepSeek,
    RECIPIENT_TARGETS_PROMPT,
    appraisal_schema,
)
from kin_mind.autonomy_models import ActionDecision, CalendarChange, PlanChange, validate_calendar_change
from kin_mind.companions import Companions, FAMILY as GROUP, person_a as OWNER, person_b as OTHER
from kin_mind.exploration import Explorations
from kin_mind.exploration_decisions import SharingDecision
from kin_mind.memory import MemoryContinuity
from kin_mind.plans import AutonomousPlans
from kin_mind.state import DesireChange, Mind
from kin_mind.strict_schema import STRICT_KEYWORDS, decode, strict_schema


SCOPE = Scope(persona="synthetic-p012")


def _init_env(tmp_path, *, clock_start=None):
    engine = Engine(tmp_path / "db")
    clock = [clock_start] if clock_start is not None else None
    mind = Mind(engine, SCOPE, **({"clock": lambda: clock[0].isoformat(timespec="microseconds")} if clock is not None else {}))
    memory = MemoryContinuity(mind)

    def add_source(key, text="synthetic note"):
        return engine.receive(
            SourceInput(
                namespace="kin-owner-input",
                key=key,
                scope=SCOPE,
                text=text,
                authority="explicit",
                occurred_at=mind.clock(),
                extract=False,
                metadata={"role": "user", "host_event": "message"},
            )
        )["id"]

    init_sid = add_source("init", "synthetic start")
    mind.initialize(agent_version="synthetic-v1", evidence_ids=[init_sid])
    memory.configure({
        "records": True,
        "semantic": True,
        "semantic_actions": True,
        "autonomous_plans": True,
        "operational_lanes": True,
    })
    cfg = {
        "root": str(engine.db.root),
        "scope": SCOPE.model_dump(),
        "agent_version": "synthetic-v1",
        "session_id": "s-p012",
        "exploration_backend": "dsh",
        "exploration_stop_file": str(tmp_path / "state" / "stop"),
        "exploration_directory": str(tmp_path / "explorations"),
    }
    return mind, memory, clock, add_source, cfg


def _ingest_msg(memory, mind, key, *, person=OWNER, conversation="owner-chat", kind="p2p"):
    return memory.ingest({
        "id": key,
        "kind": "owner-message",
        "text": "synthetic message " + key,
        "at": mind.clock(),
        "recipient_person_id": person,
        "speaker_person_id": OTHER if person == GROUP else person,
        "conversation_key": conversation,
        "conversation_kind": kind,
    })


def _verified_receipt(mind):
    return {
        "provider": "deepseek",
        "model": "synthetic",
        "reasoning": "high",
        "request_id": "req-synthetic",
        "recorded_at": mind.clock(),
    }


def _create_explore_desire(mind, source_id, *, person=OTHER, topic="synthetic-craft", content="look into synthetic paper craft"):
    with recipient.target_scope(mind, person):
        rev = mind.read()["revision"]
        expires = (datetime.fromisoformat(mind.clock()) + timedelta(days=3)).isoformat(timespec="microseconds")
        created = mind.manage_desire(
            DesireChange(
                command_id=f"cmd-exp-{person}-{topic}",
                agent_version="synthetic-v1",
                expected_revision=rev,
                evidence_ids=[source_id],
                action="create",
                kind="explore",
                topic=topic,
                content=content,
                strength=75,
                expires_at=expires,
                completion="Record exploration summary",
                reason="curious about a craft idea",
            )
        )
    with mind.engine.db.connect(write=True) as conn:
        state = mind._load(conn)
        state["desires"][created["desire_id"]]["decision_receipt"] = _verified_receipt(mind)
        mind._save(conn, state)
    return created["desire_id"]


# ---------------------------------------------------------------------------
# P0-1: report_private_moment exposed via chat-tools and enforced by owner_private()
# ---------------------------------------------------------------------------


def test_p0_1_report_private_moment_exposed_and_enforced_through_chat_tools(tmp_path):
    mind, memory, _, _, cfg = _init_env(tmp_path)
    assert "report_private_moment" in chat_tools.CHAT_TOOLS
    listed = host.dispatch(cfg, "chat-tools", {})
    names = {tool["name"] for tool in listed["tools"]}
    assert "report_private_moment" in names

    drives.configure(mind, {"enabled": True, "intimacy_initial": 80})
    own_1 = _ingest_msg(memory, mind, "own-1", person=OWNER, conversation="owner-chat")
    own_2 = _ingest_msg(memory, mind, "own-2", person=OWNER, conversation="owner-chat")
    other_msg = _ingest_msg(memory, mind, "other-1", person=OTHER, conversation="other-chat")
    group_msg = _ingest_msg(memory, mind, "group-1", person=GROUP, conversation="family", kind="group")
    elsewhere = _ingest_msg(memory, mind, "own-other-chat", person=OWNER, conversation="owner-alt")

    # Reject unscoped, other recipient, group, wrong conversation, and foreign input_id
    for req in (
        {"name": "report_private_moment", "arguments": {"input_id": own_1["source_id"], "outcome": "satisfied"}},
        {"name": "report_private_moment", "arguments": {"input_id": other_msg["source_id"], "outcome": "satisfied"},
         "recipient_person_id": OTHER, "conversation_key": "other-chat"},
        {"name": "report_private_moment", "arguments": {"input_id": group_msg["source_id"], "outcome": "satisfied"},
         "recipient_person_id": GROUP, "conversation_key": "family"},
        {"name": "report_private_moment", "arguments": {"input_id": elsewhere["source_id"], "outcome": "satisfied"},
         "recipient_person_id": OWNER, "conversation_key": "owner-chat"},
        {"name": "report_private_moment", "arguments": {"input_id": other_msg["source_id"], "outcome": "satisfied"},
         "recipient_person_id": OWNER, "conversation_key": "owner-chat"},
    ):
        denied = host.dispatch(cfg, "chat-tool", req)
        assert denied["isError"] is True, req
    with mind.engine.db.connect() as conn:
        assert drives.view(conn, mind.scope.key(), mind.clock(), private=True)["intimacy"]["value"] == 80

    # Accept DSH source_id (src_...) in owner's private chat and dedupe against input_id
    ok = host.dispatch(cfg, "chat-tool", {
        "name": "report_private_moment",
        "arguments": {"input_id": own_1["source_id"], "outcome": "satisfied"},
        "recipient_person_id": OWNER,
        "conversation_key": "owner-chat",
    })
    assert not ok.get("isError"), ok
    payload = json.loads(ok["content"][0]["text"])
    assert payload["state"] == "recorded" and payload["outcome"] == "satisfied"
    assert payload["intimacy"]["value"] == drives.DEFAULTS["intimacy_after_release"]

    dup = host.dispatch(cfg, "chat-tool", {
        "name": "report_private_moment",
        "arguments": {"input_id": "own-1", "outcome": "satisfied"},
        "recipient_person_id": OWNER,
        "conversation_key": "owner-chat",
    })
    assert not dup.get("isError"), dup
    assert json.loads(dup["content"][0]["text"])["state"] == "duplicate"

    # Declined outcome records cooldown using input_id directly
    dec = host.dispatch(cfg, "chat-tool", {
        "name": "report_private_moment",
        "arguments": {"input_id": "own-2", "outcome": "declined"},
        "recipient_person_id": OWNER,
        "conversation_key": "owner-chat",
    })
    assert not dec.get("isError"), dec
    dec_payload = json.loads(dec["content"][0]["text"])
    assert dec_payload["state"] == "recorded" and dec_payload["outcome"] == "declined"
    assert dec_payload["intimacy"]["cooldown_until"] is not None


# ---------------------------------------------------------------------------
# P0-2: Cross-recipient exploration execution & DSH unified review
# ---------------------------------------------------------------------------


def _fake_runner(checks, executable, brief, workdir, **kwargs):
    checks.append(kwargs["canceled"]())
    return {
        "state": "complete",
        "executor": "dsh-helper",
        "partial": False,
        "result": {
            "summary": "Found neat synthetic paper-folding patterns.",
            "findings": ["Modular folds hold shape without glue."],
            "open_questions": [],
            "sources": [],
            "mood": "fun",
            "new_interests": ["origami"],
        },
    }


def test_p0_2_non_owner_standalone_explore_executes_and_preserves_recipient(tmp_path):
    mind, _, _, add_source, cfg = _init_env(tmp_path)
    sid = add_source("other-curiosity", "SyntheticFriend mentioned paper folding")
    desire_id = _create_explore_desire(mind, sid, person=OTHER, topic="paper-folding")

    candidate = ActionEvents(mind).exploration_candidate()
    assert candidate["state"] == "ready"
    assert candidate["desire"]["id"] == desire_id
    assert candidate["desire"]["recipient_person_id"] == OTHER

    prep = host.dispatch(cfg, "prepare-exploration", {})
    assert prep["state"] == "ready"
    assert prep["desire"]["id"] == desire_id
    assert prep["desire"]["recipient_person_id"] == OTHER

    checks = []
    run = Explorations(mind).run(
        "dsh-helper",
        tmp_path / "explorations",
        "synthetic-v1",
        runner=lambda *a, **kw: _fake_runner(checks, *a, **kw),
    )
    assert checks == [False], "valid non-owner exploration must not be canceled by _stop_when"
    assert run["state"] == "complete", run
    with mind.engine.db.connect() as conn:
        saved = mind._load(conn)["desires"][desire_id]
        assert saved["status"] == "completed"
        assert saved["recipient_person_id"] == OTHER
        ann = Companions(mind.engine, mind.scope).annotation(conn, run["source_id"])
        assert ann and ann["recipient_person_id"] == OTHER


def test_p0_2_non_owner_plan_linked_explore_executes_and_settles_plan(tmp_path):
    mind, _, _, add_source, _ = _init_env(tmp_path)
    mind.unified_targets = {
        OWNER: {"route": {"conversation_key": "chat:owner"}},
        OTHER: {"route": {"conversation_key": "chat:other"}},
    }
    sid = add_source("other-plan-src", "SyntheticFriend asked to compare travel guides")
    plans = AutonomousPlans(mind)

    class Reviewer:
        def __init__(self, proposal):
            self.proposal = proposal

        def appraise(self, context):
            return self.proposal, _verified_receipt(mind)

    jobs = Appraisals(mind)
    jobs.enqueue([sid], "synthetic-v1", origin="reflection", stimulus="idle-review")
    done = jobs.run_one(
        Reviewer(
            Appraisal(
                reason="Create and schedule OTHER's exploration plan",
                plan_changes=[
                    PlanChange(
                        action="create",
                        key="synthetic-park-routes",
                        recipient_person_id=OTHER,
                        goal="Compare synthetic park routes",
                        motivation="Help plan an outing",
                        reason="Clear request from SyntheticFriend",
                        evidence_ids=[sid],
                        steps=[{"id": "research", "actor": "explore", "goal": "Check trail lengths", "completion": "Summary"}],
                    )
                ],
                action_decisions=[
                    ActionDecision(
                        plan_id="synthetic-park-routes",
                        recipient_person_id=OTHER,
                        step_id="research",
                        expected_revision=1,
                        action="execute",
                        reason="Ready to explore",
                        evidence_ids=[sid],
                    )
                ],
            )
        )
    )
    assert done["state"] == "complete", done
    with recipient.target_scope(mind, OTHER):
        plan_id = plans.read()["plans"][0]["id"]
        linked_ids = plans.sync_wishes()
    assert len(linked_ids) == 1
    desire_id = linked_ids[0]

    # Unscoped owner runner must pick up OTHER's plan-linked explore desire and settle OTHER's plan
    candidate = ActionEvents(mind).exploration_candidate()
    assert candidate["state"] == "ready"
    assert candidate["desire"]["id"] == desire_id
    assert candidate["desire"]["recipient_person_id"] == OTHER
    assert candidate["desire"]["plan_id"] == plan_id

    checks = []
    run = Explorations(mind).run(
        "dsh-helper",
        tmp_path / "explorations",
        "synthetic-v1",
        runner=lambda *a, **kw: _fake_runner(checks, *a, **kw),
    )
    assert checks == [False], "valid non-owner exploration must not be canceled by _stop_when"
    assert run["state"] == "complete", run
    with recipient.target_scope(mind, OTHER):
        settled_plan = plans.read(plan_id)["plans"][0]
        assert settled_plan["recipient_person_id"] == OTHER
        assert settled_plan["steps"][0]["state"] == "completed"
    with mind.engine.db.connect() as conn:
        saved = mind._load(conn)["desires"][desire_id]
        assert saved["status"] == "completed"
        assert saved["recipient_person_id"] == OTHER


def test_p0_2_review_due_writes_single_unified_wake_file_and_skips_dsh_secondary_idle(tmp_path):
    mind, memory, clock, add_source, cfg = _init_env(tmp_path)
    # 1) Seed a legacy unmixed pending idle-review for OTHER -> DSH review-due supersedes it and queues no new idle-review
    sid_idle = add_source("other-idle-src", "SyntheticFriend prior context")
    with recipient.target_scope(mind, OTHER):
        legacy_idle = Appraisals(mind).enqueue([sid_idle], "synthetic-v1", origin="reflection", stimulus="idle-review")

    host.dispatch(cfg, "review-due", {"recipient_person_id": OTHER, "conversation_key": "other-chat"})

    with mind.engine.db.connect() as conn:
        rows = {
            r["id"]: (r["state"], json.loads(r["data"]))
            for r in conn.execute("SELECT id, state, data FROM mind_appraisals WHERE scope=?", (mind.scope.key(),)).fetchall()
        }
        assert rows[legacy_idle["id"]][0] == "superseded"
        other_pending_idle = [
            rid for rid, (st, d) in rows.items()
            if st == "pending" and d.get("stimulus") == "idle-review" and d.get("recipient_person_id") == OTHER
        ]
        assert other_pending_idle == []

    # 2) A real interaction appraisal for OTHER (distinct source) stays pending across secondary review-due
    sid_real = add_source("other-real-msg", "SyntheticFriend said hello")
    with recipient.target_scope(mind, OTHER):
        real_msg = Appraisals(mind).enqueue([sid_real], "synthetic-v1", origin="event", stimulus="owner-message")
    due = host.dispatch(cfg, "review-due", {"recipient_person_id": OTHER, "conversation_key": "other-chat"})
    assert due["action"] is True
    with mind.engine.db.connect() as conn:
        state_now = conn.execute("SELECT state FROM mind_appraisals WHERE id=?", (real_msg["id"],)).fetchone()[0]
        assert state_now == "pending"

    # 3) Ready explore desire for OTHER writes ONLY the single unified mind-exploration-request.json
    _create_explore_desire(mind, sid_real, person=OTHER, topic="star-charts")
    host.dispatch(cfg, "review-due", {"recipient_person_id": OTHER, "conversation_key": "other-chat"})
    wake_dir = tmp_path / "state"
    wake_files = sorted(p.name for p in wake_dir.glob("mind-exploration-request*.json"))
    assert wake_files == ["mind-exploration-request.json"]


def test_p0_2_deepseek_system_prompt_carries_recipient_targets_and_default_warning(tmp_path):
    mind, _, _, _, _ = _init_env(tmp_path)
    provider = DeepSeek("https://api.deepseek.com/v1", "deepseek-chat")
    ctx = {
        "stimulus": "idle-review",
        "recipient_targets": {
            OWNER: {"name": "小光", "calendar": []},
            OTHER: {"name": "SyntheticFriend", "calendar": []},
        },
    }
    owner_prompt = provider._system(ctx, None)
    assert RECIPIENT_TARGETS_PROMPT.strip() in owner_prompt
    assert "本轮默认对象是" not in owner_prompt

    with recipient.target_scope(mind, OTHER):
        other_prompt = provider._system(ctx, None)
    assert RECIPIENT_TARGETS_PROMPT.strip() in other_prompt
    assert f"本轮默认对象是 {OTHER}" in other_prompt


# ---------------------------------------------------------------------------
# P1-1: Play interest unblocking & boredom relief rebalance
# ---------------------------------------------------------------------------


def test_p1_1_play_full_list_eviction_and_boredom_relief_rebalance(tmp_path):
    mind, _, clock, add_source, _ = _init_env(tmp_path, clock_start=datetime.now(timezone.utc) + timedelta(minutes=1))
    sid = add_source("play-seed", "chat about hobbies")
    play.configure(mind, {"enabled": True, "max_interests": 4})

    def read_interests():
        with mind.engine.db.connect() as conn:
            cfg = play.config(conn)
            return {entry["topic"]: entry for entry in play.interests(conn, mind.scope.key(), mind.clock(), cfg)}

    # Initialize mind_interests table and fill all 4 slots with exploration entries
    with mind.engine.db.connect(write=True) as conn:
        conn.execute(play.SCHEMA)
        for idx, (topic, strength) in enumerate([
            ("core-hobby", 55.0),
            ("tech-sub-a", 30.0),
            ("tech-sub-b", 30.0),
            ("tech-sub-c", 30.0),
        ]):
            play._save(conn, mind.scope.key(), {
                "id": f"int_seed_{idx}",
                "topic": topic,
                "strength": strength,
                "as_of": mind.clock(),
                "last_engaged_at": mind.clock(),
                "source": "exploration",
                "created_at": mind.clock(),
                "source_ids": [sid],
            })

    # A fresh chat topic (CHAT_STRENGTH = 28.0) must displace a <50 exploration slot, keeping >=50 safe
    with mind.engine.db.connect(write=True) as conn:
        play.from_chat(conn, mind, ["ceramic-glaze"], [sid])
    topics_after = read_interests()
    assert "ceramic-glaze" in topics_after
    assert topics_after["ceramic-glaze"]["strength"] == play.CHAT_STRENGTH == 28.0
    assert "core-hobby" in topics_after

    # Secondary exploration tags use NEW_TAG_STRENGTH (24.0), weaker than CHAT_STRENGTH (28.0)
    assert play.NEW_TAG_STRENGTH < play.CHAT_STRENGTH < play.NEW_STRENGTH
    with mind.engine.db.connect(write=True) as conn:
        play.after_activity(
            conn,
            mind,
            "brand-new-fun",
            {"enjoyment": "fun", "new_interests": ["minor-subtag"]},
            [sid],
        )
    topics_after_act = read_interests()
    assert "brand-new-fun" in topics_after_act
    assert topics_after_act["brand-new-fun"]["strength"] == play.NEW_STRENGTH
    assert "minor-subtag" not in topics_after_act  # 24.0 < 28.0, cannot evict chat or 30.0 entries

    # High-commitment exploration entries (>= EXPLORATION_REPLACE_CAP = 50.0) are protected from chat eviction
    with mind.engine.db.connect(write=True) as conn:
        conn.execute("DELETE FROM mind_interests WHERE scope=?", (mind.scope.key(),))
        for idx in range(4):
            play._save(conn, mind.scope.key(), {
                "id": f"int_hi_{idx}",
                "topic": f"deep-interest-{idx}",
                "strength": 55.0,
                "as_of": mind.clock(),
                "last_engaged_at": mind.clock(),
                "source": "exploration",
                "created_at": mind.clock(),
                "source_ids": [sid],
            })
        play.from_chat(conn, mind, ["passing-remark"], [sid])
    assert "passing-remark" not in read_interests()

    # Boredom relief defaults and runtime effect
    assert drives.DEFAULTS["boredom_relief"]["reply"] == 2.5
    assert drives.DEFAULTS["boredom_relief"]["contact"] == 1.0
    drives.configure(mind, {"enabled": True, "boredom_initial": 40.0})
    energy.activity(mind, {"kind": "reply", "activity_id": "reply-1"})
    with mind.engine.db.connect() as conn:
        assert drives.view(conn, mind.scope.key(), mind.clock())["boredom"]["value"] == 37.5
    energy.activity(mind, {"kind": "contact", "activity_id": "contact-1"})
    with mind.engine.db.connect() as conn:
        assert drives.view(conn, mind.scope.key(), mind.clock())["boredom"]["value"] == 36.5


# ---------------------------------------------------------------------------
# P1-2: Balanced, non-scripted sharing prompts
# ---------------------------------------------------------------------------


def test_p1_2_sharing_guidance_present_and_non_scripted():
    assert "不用每个梦都讲" in dreams.RECENT_DREAMS_PROMPT
    assert "例行问候" in dreams.RECENT_DREAMS_PROMPT
    assert "不强求每次都分享" in appraisal_mod.SYSTEM
    assert "例行问候" in appraisal_mod.SYSTEM
    decision_desc = SharingDecision.model_json_schema()["properties"]["decision"].get("description", "")
    assert "share" in decision_desc and "defer" in decision_desc


# ---------------------------------------------------------------------------
# P2: Structured calendar_changes schema, validation, and appraisal integration
# ---------------------------------------------------------------------------


def test_p2_calendar_change_schema_and_validation():
    schema = appraisal_schema()
    assert "calendar_changes" in schema["properties"]
    strict = strict_schema(schema)
    cal_def = strict["$defs"]["CalendarChange"]
    assert set(cal_def) <= STRICT_KEYWORDS
    assert cal_def["additionalProperties"] is False
    assert set(cal_def["required"]) == set(cal_def["properties"])
    decoded = decode(
        schema,
        {"reason": "plan day", "calendar_changes": [{"kind": "daily_plan", "action": "add", "id": None, "text": "Read book", "day": None, "from_day": None, "to_day": None, "time": "14:00", "weekdays": None, "at": None, "recipient_person_id": None, "target": None, "remind_before_minutes": 10}]},
    )
    parsed = Appraisal.model_validate(decoded)
    assert len(parsed.calendar_changes) == 1 and parsed.calendar_changes[0].text == "Read book"

    now_iso = "2026-09-20T18:30:00+00:00"  # 2026-09-21 02:30 Asia/Singapore
    allowed = {OWNER, OTHER, GROUP}

    for purpose in ("period", "other"):
        cycle = CalendarChange(kind="cycle", action="add", text="Tracker", purpose=purpose)
        assert validate_calendar_change(cycle, now_iso=now_iso)["purpose"] == purpose
    undo = {"kind": "cycle", "action": "unlog", "id": "cy-1", "day": "2026-09-20"}
    assert validate_calendar_change(undo, now_iso=now_iso) == undo

    # daily_plan add defaults day to Asia/Singapore today and recipient to "own"
    dp = validate_calendar_change(
        CalendarChange(kind="daily_plan", action="add", text="Sketch a small watercolor", time="15:00", remind_before_minutes=15),
        now_iso=now_iso,
        allowed_recipients=allowed,
    )
    assert dp == {
        "kind": "daily_plan",
        "action": "add",
        "day": "2026-09-21",
        "text": "Sketch a small watercolor",
        "time": "15:00",
        "recipient_person_id": "own",
        "target": "own",
        "remind_before_minutes": 15,
    }

    # daily_plan complete & remove require id
    assert validate_calendar_change(
        CalendarChange(kind="daily_plan", action="complete", id="dp-1"), now_iso=now_iso
    ) == {"kind": "daily_plan", "action": "complete", "id": "dp-1"}
    assert validate_calendar_change(
        CalendarChange(kind="reminder", action="remove", id="rem-1"), now_iso=now_iso
    ) == {"kind": "reminder", "action": "remove", "id": "rem-1"}

    # mark add with single day and range
    mk = validate_calendar_change(
        CalendarChange(kind="mark", action="add", from_day="2026-10-01", to_day="2026-10-03", text="Autumn break"),
        now_iso=now_iso,
    )
    assert mk == {"kind": "mark", "action": "add", "from_day": "2026-10-01", "to_day": "2026-10-03", "text": "Autumn break"}

    # reminder add: target="owner" backward compat maps to person:person_a
    rem_owner = validate_calendar_change(
        CalendarChange(kind="reminder", action="add", at="2026-09-22T09:00:00+08:00", text="Bring umbrella", target="owner", remind_before_minutes=30),
        now_iso=now_iso,
        allowed_recipients=allowed,
    )
    assert rem_owner["recipient_person_id"] == OWNER and rem_owner["target"] == "owner"
    assert rem_owner["remind_before_minutes"] == 30

    # reminder add for another bound recipient / group keeps recipient_person_id and omits target
    rem_other = validate_calendar_change(
        CalendarChange(kind="reminder", action="add", at="2026-09-22T18:00", text="Check train time", recipient_person_id=OTHER),
        now_iso=now_iso,
        allowed_recipients=allowed,
    )
    assert rem_other["recipient_person_id"] == OTHER and "target" not in rem_other

    rem_group = validate_calendar_change(
        CalendarChange(kind="reminder", action="add", at="2026-09-22T19:00", text="Weekend dinner", recipient_person_id=GROUP),
        now_iso=now_iso,
        allowed_recipients=allowed,
    )
    assert rem_group["recipient_person_id"] == GROUP

    # routine add deduplicates & sorts weekdays
    rt = validate_calendar_change(
        CalendarChange(kind="routine", action="add", text="Water desk plant", time="09:30", weekdays=[5, 1, 5]),
        now_iso=now_iso,
    )
    assert rt == {"kind": "routine", "action": "add", "text": "Water desk plant", "time": "09:30", "weekdays": [1, 5]}

    # Rejections
    bad_cases = [
        CalendarChange(kind="reminder", action="unlog", id="rem-1", day="2026-09-20"),
        CalendarChange(kind="cycle", action="unlog", id="cy-1"),
        CalendarChange(kind="reminder", action="complete", id="rem-1"),
        CalendarChange(kind="daily_plan", action="remove", id=None),
        CalendarChange(kind="daily_plan", action="add", text="   "),
        CalendarChange(kind="daily_plan", action="add", text="No clock", remind_before_minutes=10),
        CalendarChange(kind="mark", action="add", from_day="2026-10-05", to_day="2026-10-01", text="Backwards"),
        CalendarChange(kind="reminder", action="add", at="2026-09-22", text="Date only"),
        CalendarChange(kind="reminder", action="add", at="2026-09-22T10:00", text="Conflict", recipient_person_id=OTHER, target="owner"),
        CalendarChange(kind="reminder", action="add", at="2026-09-22T10:00", text="Unbound", recipient_person_id="person:unknown_guest"),
        CalendarChange(kind="routine", action="add", text="No time"),
        CalendarChange(kind="routine", action="add", text="Bad weekday", time="09:00", weekdays=[0, 8]),
    ]
    for bad in bad_cases:
        with pytest.raises(ValueError):
            validate_calendar_change(bad, now_iso=now_iso, allowed_recipients=allowed)


def test_p2_calendar_changes_appraisal_integration_and_item_isolation(tmp_path):
    mind, _, _, add_source, _ = _init_env(tmp_path)
    mind.unified_targets = {
        OWNER: {"route": {"conversation_key": "chat:owner"}, "calendar": [{"id": "dp-old", "kind": "daily", "text": "Read book"}]},
        OTHER: {"route": {"conversation_key": "chat:other"}, "calendar": []},
    }

    # Prompt gating: offered on idle-review, omitted on delivery/session-maintenance/memory-enrichment
    ds = DeepSeek("https://api.deepseek.com/v1", "deepseek-chat")
    assert CALENDAR_CHANGES_PROMPT.strip() in ds._system({"stimulus": "idle-review", "recipient_targets": mind.unified_targets}, None)
    for blocked_stimulus in ("delivery", "session-maintenance", "memory-enrichment"):
        assert CALENDAR_CHANGES_PROMPT.strip() not in ds._system({"stimulus": blocked_stimulus, "recipient_targets": mind.unified_targets}, None)

    class Reviewer:
        def __init__(self, proposal):
            self.proposal = proposal

        def appraise(self, context):
            return self.proposal, {"provider": "deepseek", "model": "synthetic", "reasoning": "high"}

    sid = add_source("cal-trigger", "morning reflection")
    jobs = Appraisals(mind)
    jobs.enqueue([sid], "synthetic-v1", origin="reflection", stimulus="idle-review")
    proposal = Appraisal(
        reason="Sketch a light plan and note a reminder while testing malformed isolation",
        calendar_changes=[
            CalendarChange(kind="daily_plan", action="add", text="Read two chapters", time="14:00", remind_before_minutes=10),
            CalendarChange(kind="reminder", action="add", at="2026-09-21T09:00:00+08:00", text="Send notes", recipient_person_id=OTHER),
            CalendarChange(kind="mark", action="add", from_day="2026-09-25", text="Mid-autumn lantern walk"),
            CalendarChange(kind="daily_plan", action="remove", id=None),  # malformed -> isolated refusal
        ],
    )
    done = jobs.run_one(Reviewer(proposal))
    assert done["state"] == "complete", done
    assert "follow_up_id" not in done["result"]

    returned = done["result"].get("calendar_changes")
    assert isinstance(returned, list) and len(returned) == 3
    assert returned[0]["kind"] == "daily_plan" and returned[0]["recipient_person_id"] == "own"
    assert returned[1]["kind"] == "reminder" and returned[1]["recipient_person_id"] == OTHER
    assert returned[2]["kind"] == "mark" and returned[2]["from_day"] == "2026-09-25"

    rejected = done["result"].get("rejected_sections") or []
    assert len(rejected) == 1
    assert rejected[0]["section"] == "calendar_changes" and rejected[0]["index"] == 3

    # Committed mind_events row records the same validated calendar_changes
    event_id = done["result"]["event_id"]
    with mind.engine.db.connect() as conn:
        ev_row = conn.execute("SELECT data FROM mind_events WHERE id=?", (event_id,)).fetchone()
        assert ev_row is not None
        assert json.loads(ev_row[0])["request"]["calendar_changes"] == returned

    # Delivery reviews never apply or emit calendar_changes
    sid_del = add_source("delivery-only", "delivery receipt")
    jobs.enqueue([sid_del], "synthetic-v1", origin="interaction", stimulus="delivery")
    del_done = jobs.run_one(
        Reviewer(
            Appraisal(
                reason="Delivery receipt only",
                calendar_changes=[CalendarChange(kind="daily_plan", action="add", text="Should not emit on delivery")],
            )
        ),
        lane="action",
    )
    assert del_done["state"] == "complete", del_done
    assert "calendar_changes" not in del_done["result"]
