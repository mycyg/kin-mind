"""Synthetic WeChat bridge reads, exploration sources and work-only appraisal context."""

import json
from datetime import datetime, timedelta, timezone
from unittest.mock import Mock
from uuid import UUID

import pytest
from eventmem.core import Engine
from eventmem.core.db import dumps
from eventmem.core.models import Scope, SourceInput
from eventmem.core.read_policy import origin_of
from eventmem.core.retrieval import tokens
from kin_mind import appraisal
from kin_mind import dsh_executor as dsh
from kin_mind.exploration import Citation, Explorations, Findings
from kin_mind.memory import MemoryContinuity
from kin_mind.source_ledger import (
    build_ledger,
    rejection_counts,
    valid_source_receipt,
    valid_wechat_receipt,
    verify_citations,
)
from kin_mind.state import DesireChange, Mind

EVENT = "wechat://event/wxev_demo"
UNREAD = "wechat://event/wxev_fake"
PULSE = {"active_events": [{"event_id": "wxev_demo", "title": "样稿校对", "status": "active"}]}
CONTEXT = {"execution_id": "explore_demo", "attempt": 1}
READ = {"call": "read-1", "locator": EVENT, "title": "样稿校对", "text": "图表标题待核对",
        "at": "2026-10-10T12:00:00+00:00"}


def findings(url):
    return {"summary": "校对中", "findings": ["待核对图表标题"], "open_questions": [],
            "sources": [{"title": "样稿校对", "url": url}]}


@pytest.mark.parametrize("url", [EVENT, "wechat://thread/wxconv_1/10:1..10:20", "wechat://file/wxconv_1/msg-2.1"])
def test_wechat_locator_is_preserved_exactly(url):
    assert Citation(url=url, title="sample").url == url


@pytest.mark.parametrize("url", [
    "wechat://bad", "wechat://event/../escape", "wechat://file/conv/..", "wechat://thread//range",
    "wechat://event/", "wechat://event/id?key=value", "wechat://event/" + "x" * 201,
])
def test_malformed_locator_cannot_be_cited_or_attested(url):
    with pytest.raises(ValueError):
        Citation(url=url, title="sample")
    assert dsh._wechat_receipt({**READ, "locator": url}, CONTEXT)["state"] == "failed"


def test_only_current_successful_bridge_reads_back_citations_and_evidence_ids():
    valid = dsh._wechat_receipt(READ, CONTEXT)
    assert valid_wechat_receipt(valid, **CONTEXT)
    invalid = [None, {**valid, "adapter": []}] + [
        {**valid, key: value} for key, value in (
            ("state", "failed"), ("execution_id", "another"), ("attempt", 2), ("attempt", True),
            ("adapter", "kin-computer-reader-v1"), ("tool", "web_fetch"), ("evidence_id", "wechat_ab"),
            ("version", " "), ("version", 3), ("locator", "wechat://event/../escape"), ("observed_at", ""),
        )
    ]
    assert not any(valid_wechat_receipt(r, **CONTEXT) for r in invalid)
    assert build_ledger({}, wechat_observations=[valid]) == []
    ledger = build_ledger({}, wechat_observations=[valid, *invalid], **CONTEXT)
    entry, = ledger
    assert entry["basis"] == "wechat" and entry["state"] == "observed"
    assert entry["version"] == valid["version"] and entry["recorded_at"] == READ["at"]
    backed = Findings(**findings(EVENT), evidence_map={"1": [valid["evidence_id"], EVENT]})
    assert verify_citations(backed, ledger) == ([], [])
    fake = Findings(**findings(UNREAD), evidence_map={"1": ["wechat_ab"]})
    assert verify_citations(fake, ledger) == ([UNREAD], ["wechat_ab"])
    assert rejection_counts(fake, ledger)["evidence_map"] == {"id-shape": 1}


def relay_exchange(monkeypatch, directory, topic, answer):
    """Stub just the HTTP transport so the real exchange writes the host's receipt file."""
    connection = Mock()
    connection.getresponse.return_value.status = 200
    connection.getresponse.return_value.read.return_value = dumps(answer).encode()
    monkeypatch.setattr(dsh.http.client, "HTTPConnection", Mock(return_value=connection))
    monkeypatch.setattr(dsh, "credential", lambda relay: "synthetic")

    def exchange(request, on_started=None):
        return dsh._exchange({"endpoint": "http://relay.invalid"}, request, topic, directory,
                             lambda: False, on_started)

    return exchange


@pytest.mark.parametrize("url", [EVENT, UNREAD])
def test_exchange_seals_only_the_item_read_by_the_helper(tmp_path, monkeypatch, url):
    directory = tmp_path / CONTEXT["execution_id"]
    topic = {"mode": "computer", "wechat_events_pulse": PULSE}
    numbers = iter([UUID(int=i) for i in range(1, 4)])
    monkeypatch.setattr(dsh, "uuid4", lambda: next(numbers))
    text = READ["text"] * 400
    answer = {"state": "complete", "session": "synthetic", "text": dumps(findings(url)),
              "wechat_reads": [{**READ, "text": text}, {**READ, "call": "read-2", "locator": UNREAD, "text": " "}]}
    report = dsh.run_exploration(topic, directory, exchange=relay_exchange(monkeypatch, directory, topic, answer))
    assert report["capabilities"]["wechat_archive"] is True
    assert report["rejected_tool_receipts"]["wechat"] == 1
    assert report["source_ledger"] == {"observed": 1}
    observed, = report["wechat_observations"]
    evidence_id = "wechat_" + UUID(int=1).hex
    stored = json.loads((directory / "wechat-observations.json").read_text())
    assert len(stored) == 2 and stored[evidence_id] == observed
    assert stored["wechat_" + UUID(int=2).hex]["version"] is None
    assert observed == {**CONTEXT, "evidence_id": evidence_id, "version": UUID(int=1).hex, "state": "observed",
                        "locator": EVENT, "targets": ["wxev_demo"], "title": READ["title"], "adapter": "kin-wechat-reader-v1",
                        "tool": "read_wechat_archive", "observed_at": READ["at"], "excerpt": text[:dsh.EXCERPT_CHARS]}
    assert observed["excerpt"] == text[:dsh.EXCERPT_CHARS]
    if url == UNREAD:
        assert report["state"] == "failed" and report["reason"] == "unbacked-citation"
        assert report["result"] is None
    else:
        assert report["state"] == "complete"
        sealed = report["result"]["sources"][0]["receipt"]
        assert valid_source_receipt(sealed, **CONTEXT)
        assert sealed["locator"] == EVENT and sealed["evidence_id"] == evidence_id
        assert sealed["basis"] == "wechat" and sealed["version"] == observed["version"]


def test_old_receipt_keeps_its_exact_version_and_id():
    old = {**CONTEXT, "evidence_id": "wechat_" + "a" * 32, "version": "b" * 64, "state": "observed",
           "locator": EVENT, "title": READ["title"], "excerpt": READ["text"], "observed_at": READ["at"],
           "adapter": "kin-wechat-reader-v1", "tool": "read_wechat_archive"}
    assert valid_wechat_receipt(old, **CONTEXT)
    entry, = build_ledger({}, wechat_observations=[old], **CONTEXT)
    assert (entry["evidence_id"], entry["version"]) == (old["evidence_id"], old["version"])
    assert verify_citations(Findings(**findings(EVENT), evidence_map={"1": [old["evidence_id"]]}), [entry]) == ([], [])


@pytest.mark.parametrize("kind,field,extra,locator", [
    ("wechat", "wechat_reads", {}, EVENT),
    ("computer", "file_reads", {"path": "/example/draft.txt"}, "/example/draft.txt"),
    ("web", "reads", {"url": "https://example.invalid/demo", "status": 200}, "https://example.invalid/demo"),
])
def test_host_replays_original_capture_and_separates_independent_reads(tmp_path, monkeypatch, kind, field, extra, locator):
    directory = tmp_path / CONTEXT["execution_id"]
    directory.mkdir()
    path = directory / f"{kind}-observations.json"
    path.write_text(dumps({"fake": {"evidence_id": kind + "_" + "f" * 32, "version": "forged"}}))
    numbers = iter([UUID(int=i) for i in range(1, 4)])
    monkeypatch.setattr(dsh, "uuid4", lambda: next(numbers))
    read = {**READ, **extra}
    answer = {"state": "complete", "session": "synthetic", "text": dumps({**findings(EVENT), "sources": []}),
              field: [read, read, {**read, "call": "read-2", "revision": 17}]}
    topic = {"mode": "computer"}
    send = relay_exchange(monkeypatch, directory, topic, answer)

    def replay(request, on_started):
        first = send(request, on_started)
        original = json.loads(path.read_text())
        path.write_text("{}")
        assert send(request, on_started) == first
        assert json.loads(path.read_text()) == original
        path.write_text("{}")
        return first

    report = dsh.run_exploration(topic, directory, exchange=replay, web={"enabled": True}, workspace_roots=[tmp_path])
    assert report["state"] == "complete"
    assert [(row["evidence_id"], row["locator"], row["version"]) for row in report[kind + "_observations"]] == [
        (kind + "_" + UUID(int=1).hex, locator, UUID(int=1).hex), (kind + "_" + UUID(int=2).hex, locator, "17")]


def test_pulse_and_helper_workspace_cannot_stand_in_for_a_bridge_read(tmp_path, monkeypatch):
    directory = tmp_path / CONTEXT["execution_id"]
    directory.mkdir()
    forged = dsh._wechat_receipt(READ, CONTEXT)
    (directory / "wechat-observations.json").write_text(dumps({forged["evidence_id"]: forged}))
    topic = {"mode": "computer", "wechat_events_pulse": PULSE}
    canceled = dsh.run_exploration(topic, directory, exchange=pytest.fail, canceled=lambda: True)
    assert canceled["state"] == "preempted" and "wechat_observations" not in canceled
    answer = {"state": "complete", "session": "synthetic", "text": dumps(findings(EVENT))}
    report = dsh.run_exploration(topic, directory, exchange=relay_exchange(monkeypatch, directory, topic, answer))
    assert report["reason"] == "unbacked-citation"
    assert "wechat_observations" not in report and "wechat" not in report["rejected_tool_receipts"]


def test_guide_is_conditional_and_archive_can_be_available_without_a_pulse(tmp_path):
    assert dsh.WECHAT_EXPLORE_GUIDE not in dsh.exploration_prompt({}, budget_seconds=5)
    assert dsh.WECHAT_EXPLORE_GUIDE in dsh.exploration_prompt({"wechat_events_pulse": PULSE}, budget_seconds=5)

    def exchange(request, on_started=None):
        assert dsh.WECHAT_EXPLORE_GUIDE in request["system"]
        assert "kin_wechat_query" in request["system"] and ".kin-wechat-cli" not in request["system"]
        return {"state": "waiting", "reason": "owner-preempted"}

    result = dsh.run_exploration({}, tmp_path, exchange=exchange, wechat_archive_enabled=True)
    assert result["capabilities"]["wechat_archive"] is True
    assert "wechat_observations" not in result


@pytest.fixture
def world(tmp_path):
    mind = Mind(Engine(tmp_path / "memory"), Scope(persona="synthetic-reader"))

    def source(key):
        return mind.engine.receive(SourceInput(namespace="synthetic", key=key, scope=mind.scope,
            authority="explicit", text=key, metadata={"role": "user", "host_event": "message"}))["id"]

    mind.initialize(agent_version="test-v1", evidence_ids=[source("setup")])
    return mind, source


@pytest.mark.parametrize("target", ["computer", "knowledge"])
def test_exploration_stores_only_verified_observations_and_routes_pulse_to_computer(world, tmp_path, monkeypatch, target):
    mind, source = world
    mind.manage_desire(DesireChange(command_id="wish", agent_version="test-v1", expected_revision=1,
        evidence_ids=[source("question")], action="create", kind="explore", exploration_target=target,
        content="Check the draft", topic="synthetic", strength=80, reason="Review requested",
        expires_at=(datetime.now(timezone.utc) + timedelta(days=1)).isoformat(), completion="Report"))
    numbers = iter([UUID(int=i) for i in range(1, 10)])
    monkeypatch.setattr(dsh, "uuid4", lambda: next(numbers))
    seen = []

    def runner(executable, topic, directory, **options):
        seen.append((topic, options))
        reads = []
        if target == "computer":
            from kin_mind.wechat_archive import service
            store = service._archive(mind.engine.db.root)
            cid = store.register_conversations([{"platform_key": "synthetic", "kind": "group", "display_name": "demo"}])[0].internal_id
            store.set_tier(cid, "memory")
            with store._connect() as db:
                db.execute("""INSERT INTO wx_events(id,conv_id,title,summary,conv_ids_json)
                              VALUES('wxev_demo',?,'fixture','excerpt',?)""", (cid, dumps([cid])))
            original = service.observe(mind.engine, mind.scope, {"event_id": "wxev_demo", "text": READ["text"]},
                                       session=directory.name)
            reads.append({**READ, "source_ids": original["source_ids"]})
        answer = {"state": "complete", "session": "synthetic",
                  "text": dumps(findings(EVENT) if target == "computer" else {**findings(EVENT), "sources": []}),
                  "wechat_reads": reads}
        output = dsh.run_exploration(topic, directory, exchange=relay_exchange(monkeypatch, directory, topic, answer),
                                     continuation={"attempt": 1}, **options)
        stale = dsh._wechat_receipt({**READ, "text": "unverified"}, {"execution_id": directory.name, "attempt": 1})
        output.setdefault("wechat_observations", []).append(stale)
        return output

    report = Explorations(mind).run(None, tmp_path / "jobs", "test-v1", runner=runner,
                                    model=dsh.MODEL, workspace_roots=[tmp_path], wechat_events_pulse=PULSE)
    assert report["state"] == "complete", report
    topic, options = seen[0]
    assert "unverified" not in dumps(report)
    if target == "knowledge":
        assert "wechat_events_pulse" not in topic and "wechat_events_pulse" not in options
        assert not report["observation_ids"] and "wechat_observations" not in report
        return
    assert topic["wechat_events_pulse"] == options["wechat_events_pulse"] == PULSE
    sid, = report["observation_ids"]
    receipt, = report["wechat_observations"]
    assert receipt["evidence_id"] == "wechat_" + UUID(int=1).hex
    assert receipt["version"] == UUID(int=1).hex
    assert report["result"]["sources"][0]["receipt"]["evidence_id"] == receipt["evidence_id"]
    assert READ["text"] not in (tmp_path / "jobs" / report["id"] / "wechat-observations.json").read_text()
    stored = mind.engine.source(sid)
    assert stored["namespace"] == "kin-wechat-observation" and receipt["source_ids"] == [sid]
    assert stored["key"] != receipt["evidence_id"] and stored["metadata"]["targets"] == ["wxev_demo"]
    assert origin_of(stored["namespace"]) == stored["evidence_label"] == "observation"
    assert stored["authority"] == "document" and stored["extract"] is False
    assert stored["session"] == report["id"] and stored["metadata"]["host_event"] == "wechat-observation"
    assert stored["metadata"]["knowledge_basis"] == "external_source"
    assert {"source_id": sid} in mind.engine.source(report["source_id"])["derived_from"]
    assert json.loads(mind.engine.source(sid, content=True).read_text()) == [
        {"event_id": "wxev_demo", "text": READ["text"]}]
    assert receipt["excerpt"] == READ["text"] and receipt["locator"] == EVENT


def test_pulse_only_changes_the_volatile_block_after_workspace_activity():
    base = {"state": {"scope": {"world": "w"}}, "workspace_activity": {"roots": ["demo"]},
            "recent_dialogue": [], "clock": "tick"}
    assert appraisal.inner_life_prompts({}) == ""
    assert appraisal.inner_life_prompts(base) == appraisal.WORKSPACE_ACTIVITY_PROMPT
    assert appraisal.inner_life_prompts({"wechat_events_pulse": PULSE}) == appraisal.WECHAT_EVENTS_PULSE_PROMPT
    plain = appraisal.DeepSeek._appraisal_user_blocks(dumps(base))
    with_pulse = appraisal.DeepSeek._appraisal_user_blocks(dumps({**base, "wechat_events_pulse": PULSE}))
    assert len(plain) == len(with_pulse) == 2 and plain[0] == with_pulse[0]
    volatile = json.loads(with_pulse[1]["text"])
    assert volatile["wechat_events_pulse"] == PULSE
    assert list(volatile).index("wechat_events_pulse") == list(volatile).index("workspace_activity") + 1
    assert list(volatile).index("wechat_events_pulse") < list(volatile).index("recent_dialogue")


def appraise(world, pulse, *stimuli):
    mind, source = world
    MemoryContinuity(mind).configure({"records": True, "semantic": True, "semantic_actions": True,
                                      "operational_lanes": True})
    mind.wechat_events_pulse = pulse
    jobs = appraisal.Appraisals(mind)
    for i, stimulus in enumerate(stimuli):
        jobs.enqueue([source(f"review-{i}")], "test-v1", stimulus=stimulus)
    seen = []

    class Reader:
        def appraise(self, context):
            seen.append(context)
            return appraisal.Appraisal(reason="暂时没有需要跟进的事"), {"provider": "deepseek", "model": "synthetic"}

    result = jobs.run_one(Reader())
    assert result["state"] == "complete", result
    return seen[0]


@pytest.mark.parametrize("stimulus", ["idle-review", "plan-review", "creation-result", "exploration-result"])
def test_only_sanitized_work_event_fields_reach_background_reviews(world, stimulus):
    pulse = {"active_events": [{
        "event_id": "wxev_sample", "status": "active", "title": "wxid_test " + "a" * 100,
        "summary": "123@chatroom " + "b" * 220, "open_items": ["wxid_item " + "c" * 100] * 5,
        "related_files": ["wxid_file.txt", "draft.txt", "a", "b", "c"],
        "conv_names": ["123@CHATROOM", "wxid_", "@chatroom", "other"],
        "messages": ["raw-message"], "platform_key": "wxid_hidden",
    }], "secret": "raw-message"}
    context = appraise(world, pulse, stimulus)
    shown = context["wechat_events_pulse"]
    visible = dumps(shown).lower()
    assert "wxid_" not in visible and "@chatroom" not in visible and "raw-message" not in visible
    assert tokens(dumps({"wechat_events_pulse": shown})) <= 300
    event, = shown["active_events"]
    assert event["event_id"] == "wxev_sample" and event["status"] == "active"
    assert len(event["title"]) <= 80 and len(event["summary"]) <= 180
    assert 0 < len(event["open_items"]) <= 4 and max(map(len, event["open_items"])) <= 80
    assert 0 < len(event["related_files"]) <= 4 and 0 < len(event["conv_names"]) <= 3
    assert "wxid_test" in pulse["active_events"][0]["title"]


def test_pulse_caps_event_count_and_serialized_tokens_even_for_dense_text():
    small = {"active_events": [{"title": str(i)} for i in range(9)]}
    assert appraisal.compact_wechat_pulse(small)["active_events"] == small["active_events"][:6]
    large = {"active_events": [{"title": "核对表格" * 30, "summary": "检查图表" * 100,
                                "open_items": ["需要核对" * 30] * 6} for _ in range(8)]}
    shown = appraisal.compact_wechat_pulse(large)
    assert 1 <= len(shown["active_events"]) <= 6
    assert tokens(dumps({"wechat_events_pulse": shown})) <= 300


def test_pulse_sanitizes_latest_progress_and_drops_it_before_any_event_fields():
    event, = PULSE["active_events"]
    raw = "已确认 wxid_demo 123@chatroom " + "a" * 110
    shown = appraisal.compact_wechat_pulse({"active_events": [{**event, "latest_progress": raw}]})
    progress = shown["active_events"][0]["latest_progress"]
    assert progress.startswith("已确认") and len(progress) == 100
    assert "wxid_" not in progress and "@chatroom" not in progress

    first = {**event, "summary": "核对图表及页码", "conv_names": ["编辑", "校对"]}
    second = {"event_id": "wxev_next", "title": "提交样稿", "summary": "已核对全部图表，等待合并。"}
    crowded = {"active_events": [{**first, "latest_progress": "🧩" * 78}, second]}
    assert tokens(dumps({"wechat_events_pulse": crowded})) > 300
    compact = appraisal.compact_wechat_pulse(crowded)
    assert compact == {"active_events": [first, second]}
    assert tokens(dumps({"wechat_events_pulse": compact})) <= 300


@pytest.mark.parametrize("stimuli", [(None,), ("idle-review", None), ("wish-review",)])
def test_ordinary_interaction_even_when_merged_with_idle_review_gets_no_pulse(world, stimuli):
    context = appraise(world, PULSE, *stimuli)
    if len(stimuli) > 1:
        assert context["stimulus"] == "interaction-batch"
    assert "wechat_events_pulse" not in context
    assert appraisal.WECHAT_EVENTS_PULSE_PROMPT not in appraisal.inner_life_prompts(context)


def test_sync_does_not_block_concurrent_reads_pending_purge_or_mid_sync_purge(tmp_path):
    import sqlite3
    import threading
    import time

    from kin_mind.wechat_archive import service
    from kin_mind.wechat_archive.store import WeChatArchiveStore

    source_db = tmp_path / "synthetic-source.sqlite3"
    with sqlite3.connect(source_db) as db:
        db.executescript("""
            CREATE TABLE conversations(username TEXT PRIMARY KEY, remark TEXT, type INTEGER);
            CREATE TABLE messages(msg_svr_id TEXT PRIMARY KEY, local_id INTEGER, talker TEXT,
                create_time INTEGER, sender TEXT, is_send INTEGER, type INTEGER, content TEXT);
            INSERT INTO conversations VALUES('chat_syn_group@chatroom', '合成项目群', 2);
            INSERT INTO messages VALUES('m1', 1, 'chat_syn_group@chatroom', 1700000100, '成员甲', 0, 1, '合成样稿第一轮核对完成');
        """)
    cfg = {"enabled": True, "adapter": "wxr_sqlite", "db_path": str(source_db), "backfill_days": 3650}
    found = service.discover(tmp_path, cfg)["conversations"]
    conv_id = found[0]["conv_id"]
    service.set_tier(tmp_path, conv_id, "memory")

    in_propose = threading.Event()
    release_propose = threading.Event()
    sync_error = []

    def slow_propose(episodes, _candidates):
        in_propose.set()
        release_propose.wait(timeout=10)
        return {
            "create_events": [{
                "episode_ids": [episodes[0]["episode_id"]],
                "title": "合成样稿核对",
                "summary": "第一轮核对完成",
                "status": "ongoing",
                "progress_note": "首轮核对",
            }],
            "update_events": [],
            "skip_episode_ids": [],
            "merge_events": [],
        }

    def run_sync():
        try:
            service.sync(tmp_path, cfg, force_eventize=True, propose_fn=slow_propose, now_ts=1700005000)
        except Exception as exc:  # noqa: BLE001 - inspect in main thread
            sync_error.append(exc)

    worker = threading.Thread(target=run_sync, daemon=True)
    worker.start()
    assert in_propose.wait(timeout=5), "sync never reached propose_fn"
    try:
        started = time.monotonic()
        st = service.status(tmp_path, cfg)
        pending = service.purge(tmp_path, op="pending")
        listed = service.query(tmp_path, {"op": "list", "include_off": True})
        events = service.query(tmp_path, {"op": "events"})
        elapsed = time.monotonic() - started
        assert elapsed < 1.5, f"concurrent read/pending-purge stalled for {elapsed:.2f}s"
        assert st["stats"]["messages_indexed"] == 1
        assert pending == {"pending": []}
        assert len(listed["conversations"]) == 1
        assert events == {"events": []}

        # A purge arriving mid-LLM-proposal must complete immediately without blocking,
        # and the late LLM proposal must not resurrect any event for the purged chat.
        purge_started = time.monotonic()
        purged = service.purge(tmp_path, conv_id=conv_id)
        assert time.monotonic() - purge_started < 1.5
        assert purged["purged"] is True
    finally:
        release_propose.set()
        worker.join(timeout=10)

    # Late propose_fn commit must reject the purged episode rather than resurrecting it.
    assert sync_error and isinstance(sync_error[0], ValueError)
    assert service.query(tmp_path, {"op": "events"}) == {"events": []}
    assert WeChatArchiveStore(tmp_path).list_conversations() == []


def test_computer_exploration_allows_wechat_only_and_supports_actionable_work(world, tmp_path):
    mind, source = world
    caps_default = dsh.exploration_capabilities({"agent_version": "test"})
    assert caps_default["capabilities"]["computer"]["available"] is False
    caps_wx = dsh.exploration_capabilities({"agent_version": "test"}, wechat_archive_enabled=True)
    assert caps_wx["capabilities"]["computer"]["available"] is True
    assert caps_wx["capabilities"]["computer"]["mode"] == "wechat-read-only"
    assert caps_wx["capabilities"]["wechat_archive"]["available"] is True

    valid_with_work = Findings.model_validate({
        **findings(EVENT),
        "actionable_work": "根据微信口径新建样稿核对表副本",
    })
    assert valid_with_work.actionable_work == "根据微信口径新建样稿核对表副本"
    assert Findings.model_validate(findings(EVENT)).actionable_work is None

    mind.manage_desire(DesireChange(
        command_id="wish:wx-only", agent_version="test-v1", expected_revision=mind.read()["revision"],
        evidence_ids=[source("wx-clue")], action="create", kind="explore", topic="核对微信工作线索",
        content="去授权微信里核对样稿讨论背景", exploration_target="computer", strength=80,
        expires_at=(datetime.now(timezone.utc) + timedelta(days=1)).isoformat(), completion="核对背景",
        reason="sample",
    ))
    from test_wechat_events import GROUP, _memory
    from kin_mind.wechat_archive import service

    store = _memory(mind.engine.db.root)
    store.ensure_event_schema()
    with store._connect() as db:
        db.execute("""INSERT INTO wx_events(id,conv_id,title,summary,conv_ids_json)
                      VALUES('wxev_demo',?,'fixture','excerpt',?)""", (GROUP, dumps([GROUP])))
    observed = service.observe(mind.engine, mind.scope, {"event_id": "wxev_demo", "text": READ["text"]})
    seen = {}

    def runner(_exe, topic, _workdir, **options):
        seen["topic"] = topic
        seen["options"] = options
        return {"state": "complete", "result": {**findings(EVENT), "actionable_work": "生成核对表"},
                "wechat_observations": [dsh._wechat_receipt(
                    {**READ, "source_ids": observed["source_ids"]}, {"execution_id": _workdir.name, "attempt": 1})]}

    out = Explorations(mind).run(
        "dsh", tmp_path / "explore", "test-v1", runner=runner,
        workspace_roots=(), wechat_archive_enabled=True,
    )
    assert out["state"] == "complete"
    assert out["observation_ids"] == observed["source_ids"] and len(out["observation_ids"]) == 1
    assert seen["options"].get("wechat_archive_enabled") is True
    assert out["result"]["actionable_work"] == "生成核对表"


@pytest.mark.parametrize("change", ["purge", "off", "delete_one", "missing_ids", "keep"])
def test_exploration_reuses_all_query_observations_or_discards_late_output(world, tmp_path, change):
    from test_wechat_events import GROUP, NOW, PEER, PRIVATE, _memory, _message

    from kin_mind.wechat_archive import service

    mind, source = world
    root = mind.engine.db.root
    store = _memory(root)
    store.register_conversations([{"platform_key": PEER, "display_name": "other", "kind": "p2p"}])
    store.set_tier(PRIVATE, "query")
    marker = "discardedwxexcerpt"
    for cid in (GROUP, PRIVATE):
        store.upsert_messages(cid, [_message(1, NOW, marker if cid == GROUP else "other", conv_id=cid)])
    mind.manage_desire(DesireChange(command_id="wish", agent_version="test-v1", expected_revision=1,
        evidence_ids=[source("question")], action="create", kind="explore", exploration_target="computer",
        content="Review", topic="synthetic", strength=80, reason="Review requested",
        expires_at=(datetime.now(timezone.utc) + timedelta(days=1)).isoformat(), completion="Report"))
    origins = {}
    observed_after = []

    def runner(executable, topic, directory, **options):
        result = service.query(root, {"op": "search", "record_observation": True,
                                      "config": {"_scope": mind.scope.model_dump()}}, engine=mind.engine)
        origins.update({o["conv_id"]: o["source_id"] for o in result["observations"]})
        read = {**READ, "locator": f"wechat://thread/{GROUP}/latest", "text": dumps(result["hits"])}
        if change != "missing_ids":
            read["observation_source_ids"] = result["source_ids"]
        receipt = dsh._wechat_receipt(read, {"execution_id": directory.name, "attempt": 1})
        if change == "purge":
            service.purge(root, engine=mind.engine, scope=mind.scope, conv_id=GROUP)
        elif change == "off":
            service.set_tier(root, GROUP, "off")
        elif change == "delete_one":
            mind.engine.delete(origins[GROUP])
        if change in {"purge", "off"}:
            observed_after.append(service.observe(mind.engine, mind.scope, {"hits": result["hits"]})["source_ids"])
        return {"state": "complete", "result": {**findings(read["locator"]), "summary": marker},
                "wechat_observations": [receipt], "checkpoint": {"partial_findings": marker}}

    result = Explorations(mind).run(None, tmp_path / "jobs", "test-v1", runner=runner, wechat_archive_enabled=True)
    with mind.engine.db.connect() as db:
        live = {r[0] for r in db.execute("SELECT id FROM sources WHERE namespace='kin-wechat-observation' AND deleted=0")}
        stored = db.execute("SELECT data FROM mind_explorations WHERE id=?", (result["id"],)).fetchone()[0]
    assert set(origins) == {GROUP, PRIVATE}
    if change in {"purge", "off"}:
        assert observed_after == [[]]
    assert live == (set(origins.values()) - ({origins[GROUP]} if change in {"purge", "delete_one"} else set()))
    if change == "keep":
        assert result["state"] == "complete" and set(result["observation_ids"]) == live
        assert live <= {ref.get("source_id") for ref in mind.engine.source(result["source_id"])["derived_from"]}
        deleted = service.purge(root, engine=mind.engine, scope=mind.scope, conv_id=GROUP)
        assert result["source_id"] in deleted["deleted_source_ids"]
        with mind.engine.db.connect() as db:
            assert marker not in db.execute("SELECT data FROM mind_explorations WHERE id=?", (result["id"],)).fetchone()[0]
    else:
        assert result["state"] == "failed" and result["result"] is None
        assert result["error"] == "exploration-inputs-changed" and result["inputs_withheld"]
        assert marker not in stored + dumps(result) + mind.engine.source(result["source_id"], content=True).read_text()


def test_held_checkpoint_revalidates_wechat_before_resumed_report(world, tmp_path):
    from test_wechat_events import GROUP, NOW, _memory, _message

    from kin_mind.wechat_archive import service

    mind, source = world
    root = mind.engine.db.root
    store = _memory(root)
    marker = "checkpointfixture"
    store.upsert_messages(GROUP, [_message(1, NOW, marker)])
    mind.manage_desire(DesireChange(command_id="resume", agent_version="test-v1", expected_revision=1,
        evidence_ids=[source("question")], action="create", kind="explore", exploration_target="computer",
        content="Review", topic="synthetic", strength=80, reason="Review requested",
        expires_at=(datetime.now(timezone.utc) + timedelta(days=1)).isoformat(), completion="Report"))

    def runner(executable, topic, directory, **options):
        if options.get("continuation"):
            service.purge(root, engine=mind.engine, scope=mind.scope, conv_id=GROUP)
            return {"state": "complete", "result": {**findings(EVENT), "summary": marker}}
        result = service.query(root, {"op": "thread", "conv_id": GROUP, "record_observation": True,
                                      "config": {"_scope": mind.scope.model_dump()}}, engine=mind.engine)
        receipt = dsh._wechat_receipt({**READ, "locator": f"wechat://thread/{GROUP}/latest",
                                      "source_ids": result["source_ids"], "text": marker},
                                     {"execution_id": directory.name, "attempt": 1})
        return {"state": "preempted", "wechat_observations": [receipt],
                "checkpoint": {"attempt": 1, "partial_findings": {"summary": marker}, "gaps": [marker]}}

    runner.wants_continuation = True
    explorer = Explorations(mind)
    first = explorer.run(None, tmp_path / "jobs", "test-v1", runner=runner, wechat_archive_enabled=True)
    assert first["state"] == "preempted" and first["checkpoint"]["wechat_source_ids"] == first["observation_ids"]
    with mind.engine.db.connect(write=True) as db:
        db.execute("UPDATE mind_action_events SET state='complete' WHERE kind='exploration-result'")
    second = explorer.run(None, tmp_path / "jobs", "test-v1", runner=runner, wechat_archive_enabled=True)
    assert second["state"] == "failed" and second["result"] is None and marker not in dumps(second), second
    with mind.engine.db.connect() as db:
        assert all(marker not in row[0] for row in db.execute("SELECT data FROM mind_explorations"))


@pytest.mark.parametrize("status", ["resolved", "archived"])
def test_exploration_allows_resolved_and_archived_wechat_events(world, tmp_path, status):
    from test_wechat_events import GROUP, _memory

    from kin_mind.wechat_archive import service

    mind, source = world
    root = mind.engine.db.root
    store = _memory(root)
    store.ensure_event_schema()
    event_id = f"wxev_{status}_hist"
    with store._connect() as db:
        db.execute(
            """INSERT INTO wx_events(id,conv_id,title,summary,status,conv_ids_json)
               VALUES(?,?,?,?,?,?)""",
            (event_id, GROUP, f"历史事件-{status}", "已完成归档", status, dumps([GROUP])),
        )
    mind.manage_desire(DesireChange(
        command_id=f"wish-{status}", agent_version="test-v1", expected_revision=1,
        evidence_ids=[source("question")], action="create", kind="explore", exploration_target="computer",
        content="Review historical event", topic="synthetic", strength=80, reason="Check history",
        expires_at=(datetime.now(timezone.utc) + timedelta(days=1)).isoformat(), completion="Report",
    ))

    def runner(executable, topic, directory, **options):
        queried = service.query(
            root,
            {"op": "event_detail", "event_id": event_id, "record_observation": True,
             "config": {"_scope": mind.scope.model_dump()}},
            engine=mind.engine,
        )
        locator = f"wechat://event/{event_id}"
        receipt = dsh._wechat_receipt(
            {**READ, "locator": locator, "title": queried["event"]["title"],
             "text": dumps(queried["event"]), "source_ids": queried["source_ids"]},
            {"execution_id": directory.name, "attempt": 1},
        )
        return {"state": "complete", "result": findings(locator), "wechat_observations": [receipt]}

    report = Explorations(mind).run(None, tmp_path / "jobs", "test-v1", runner=runner, wechat_archive_enabled=True)
    assert report["state"] == "complete", report
    assert report["result"] is not None
    assert len(report["observation_ids"]) == 1


def test_standalone_observe_rejects_tombstoned_message_after_reauthorize(world):
    from test_wechat_events import GROUP, NOW, _memory, _message

    from kin_mind.wechat_archive import service

    mind, _ = world
    root = mind.engine.db.root
    store = _memory(root)
    store.upsert_messages(GROUP, [_message(7, NOW, "synthetic-secret-msg", conv_id=GROUP)])
    stale_query = service.query(
        root,
        {"op": "thread", "conv_id": GROUP, "config": {"_scope": mind.scope.model_dump()}},
        engine=mind.engine,
    )
    assert len(stale_query["messages"]) == 1
    service.purge(root, engine=mind.engine, scope=mind.scope, conv_id=GROUP)
    service.set_tier(root, GROUP, "query")
    reobserved = service.observe(mind.engine, mind.scope, stale_query, session="late-observe")
    assert reobserved == {"source_ids": [], "observations": []}
    # Un-indexed temporary history message read before purge is also rejected after re-authorization.
    stale_history = {"conv_id": GROUP, "messages": [{"conv_id": GROUP, "msg_id": "wxmsg_unindexed_hist", "text": "old-history"}]}
    assert service.observe(mind.engine, mind.scope, stale_history, session="late-history") == {"source_ids": [], "observations": []}
    # A freshly synced message after re-authorization is accepted.
    store.upsert_messages(GROUP, [_message(8, NOW + 60, "fresh-post-purge", conv_id=GROUP)])
    fresh_query = service.query(root, {"op": "thread", "conv_id": GROUP, "config": {"_scope": mind.scope.model_dump()}}, engine=mind.engine)
    assert len(service.observe(mind.engine, mind.scope, fresh_query, session="fresh-observe")["source_ids"]) == 1
    with mind.engine.db.connect() as db:
        count = db.execute("SELECT count(*) FROM sources WHERE namespace='kin-wechat-observation' AND deleted=0").fetchone()[0]
    assert count == 1


def test_exploration_tracks_pulse_and_list_observations_for_erasure(world, tmp_path, monkeypatch):
    from test_wechat_events import GROUP, _memory

    from kin_mind.wechat_archive import service

    mind, source = world
    root = mind.engine.db.root
    store = _memory(root)
    store.ensure_event_schema()
    with store._connect() as db:
        db.execute(
            """INSERT INTO wx_events(id,conv_id,title,summary,status,conv_ids_json)
               VALUES('wxev_pulse_live',?,'脉搏事件','进行中核对','ongoing',?)""",
            (GROUP, dumps([GROUP])),
        )
    live_pulse = {"active_events": [{"event_id": "wxev_pulse_live", "title": "脉搏事件", "status": "ongoing"}]}

    # Case 1: Pulse event purged mid-run withholds exploration output even when helper made zero bridge calls.
    mind.manage_desire(DesireChange(
        command_id="wish-pulse-purge", agent_version="test-v1", expected_revision=1,
        evidence_ids=[source("q-pulse")], action="create", kind="explore", exploration_target="computer",
        content="Check pulse", topic="synthetic", strength=80, reason="Pulse check",
        expires_at=(datetime.now(timezone.utc) + timedelta(days=1)).isoformat(), completion="Report",
    ))

    pulses = []

    def runner_purge_pulse(executable, topic, directory, **options):
        pulses.append(topic.get("wechat_events_pulse"))
        service.purge(root, engine=mind.engine, scope=mind.scope, event_id="wxev_pulse_live")
        return {"state": "complete", "result": {**findings(EVENT), "summary": "pulseleaked", "sources": []}}

    failed = Explorations(mind).run(
        None, tmp_path / "jobs1", "test-v1", runner=runner_purge_pulse,
        workspace_roots=[tmp_path], wechat_events_pulse=live_pulse,
    )
    assert failed["state"] == "failed" and failed["result"] is None
    assert pulses == [live_pulse]
    assert failed["error"] == "exploration-inputs-changed" and failed["inputs_withheld"]
    assert "pulseleaked" not in dumps(failed)

    # Case 2: Non-citable list read still binds source_ids to derived_from without making wechat://list citable.
    with mind.engine.db.connect(write=True) as db:
        db.execute("UPDATE mind_action_events SET state='complete' WHERE kind='exploration-result'")
    service.set_tier(root, GROUP, "query")
    mind.manage_desire(DesireChange(
        command_id="wish-list-dep", agent_version="test-v1", expected_revision=mind.read()["revision"],
        evidence_ids=[source("q-list")], action="create", kind="explore", exploration_target="computer",
        content="Check groups", topic="synthetic", strength=80, reason="List check",
        expires_at=(datetime.now(timezone.utc) + timedelta(days=1)).isoformat(), completion="Report",
    ))
    list_marker = "listderivedexcerpt"
    list_reads = []

    def runner_list(executable, topic, directory, **options):
        queried = service.query(
            root,
            {"op": "list", "record_observation": True, "config": {"_scope": mind.scope.model_dump()}},
            engine=mind.engine,
        )
        list_read = {
            "call": "read-list", "locator": f"wechat://list/{GROUP}", "title": "demo",
            "text": dumps(queried), "at": READ["at"], "source_ids": queried["source_ids"],
        }
        answer = {"state": "complete", "session": "synthetic",
                  "text": dumps({**findings(EVENT), "summary": list_marker, "sources": []}),
                  "wechat_reads": [list_read]}
        out = dsh.run_exploration(topic, directory, exchange=relay_exchange(monkeypatch, directory, topic, answer), **options)
        list_reads.append((out, queried["source_ids"]))
        return out

    completed = Explorations(mind).run(
        None, tmp_path / "jobs2", "test-v1", runner=runner_list, model=dsh.MODEL, wechat_archive_enabled=True,
    )
    assert completed["state"] == "complete", completed
    (out, source_ids), = list_reads
    assert "wechat_observations" not in out
    assert source_ids and out["wechat_source_ids"] == source_ids
    assert "wechat" not in out["rejected_tool_receipts"]
    purged = service.purge(root, engine=mind.engine, scope=mind.scope, conv_id=GROUP)
    assert completed["source_id"] in purged["deleted_source_ids"]
    with mind.engine.db.connect() as db:
        row = db.execute("SELECT data FROM mind_explorations WHERE id=?", (completed["id"],)).fetchone()[0]
    assert list_marker not in row


def test_stale_pulse_with_closed_event_is_not_injected_into_exploration(world, tmp_path):
    from test_wechat_events import GROUP, _memory

    mind, source = world
    root = mind.engine.db.root
    store = _memory(root)
    store.ensure_event_schema()
    with store._connect() as db:
        db.execute(
            """INSERT INTO wx_events(id,conv_id,title,summary,status,conv_ids_json)
               VALUES('wxev_closed_pulse',?,'已结束议题','已闭环','resolved',?)""",
            (GROUP, dumps([GROUP])),
        )
    stale_pulse = {"active_events": [{"event_id": "wxev_closed_pulse", "title": "已结束议题", "status": "ongoing"}]}
    mind.manage_desire(DesireChange(
        command_id="wish-stale-pulse", agent_version="test-v1", expected_revision=1,
        evidence_ids=[source("q-stale")], action="create", kind="explore", exploration_target="computer",
        content="Check workspace", topic="synthetic", strength=80, reason="Workspace check",
        expires_at=(datetime.now(timezone.utc) + timedelta(days=1)).isoformat(), completion="Report",
    ))
    seen = {}

    def runner(executable, topic, directory, **options):
        seen["topic"] = topic
        seen["options"] = options
        return {"state": "complete", "result": {**findings(EVENT), "sources": []}}

    out = Explorations(mind).run(
        None, tmp_path / "jobs", "test-v1", runner=runner,
        workspace_roots=[tmp_path], wechat_events_pulse=stale_pulse,
    )
    assert out["state"] == "complete"
    assert "wechat_events_pulse" not in seen["topic"]
    assert "wechat_events_pulse" not in seen["options"]
