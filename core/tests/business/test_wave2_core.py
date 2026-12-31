"""Wave 2 Core regression tests: recall/queue reliability, appraisal prefix KV-cache &
conflict granularity, DSH executor, multi-recipient parity, Mind P1s, and P2 hygiene.

All fixtures and text are strictly synthetic.
"""
from __future__ import annotations

import json
import socket
import threading
import time
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from types import SimpleNamespace

import httpx
import pytest

from eventmem.core import Engine
from eventmem.core.db import Conflict, digest, dumps, tokenize
from eventmem.core.models import RecallRequest, RecordInput, Scope, SourceInput
from eventmem.core.read_policy import ReadPolicy
from eventmem.core.self_knowledge import ClaimInput, PredictionInput, SelfKnowledge
from kin_mind import (
    adaptive_recall,
    appraisal as A,
    archive_memory,
    autonomy_models,
    behavior_chain,
    chat_tools,
    dialogue,
    dreams,
    drives,
    dsh_executor,
    energy,
    host,
    initiative,
    lifecycle,
    next_move,
    play,
    recall_admission,
    recipient,
    revalidation,
    session_advice,
    traits,
    window_notes,
)
from kin_mind.actions import ActionEvents
from kin_mind.appraisal import (
    APPRAISAL_MODEL,
    FOLLOW_UP,
    RECALL_DONE,
    RECALL_ROUNDS,
    Appraisal,
    Appraisals,
    DeepSeek,
    NextMove,
    Wish,
    WishUpdate,
    _appraisal_context,
)
from kin_mind.autonomy_models import ActionDecision, PlanChange
from kin_mind.companions import person_a, person_b
from kin_mind.context import Contexts
from kin_mind.memory import MemoryAssessment, MemoryContinuity, MemoryNote
from kin_mind.model_lanes import ModelAdmissionWait
from kin_mind.plans import AutonomousPlans
from kin_mind.state import AffectiveEvent, DesireChange, Mind


def _make_env(tmp_path, *, clock_start=None):
    clock = [clock_start or datetime(2026, 10, 15, 4, 0, tzinfo=timezone.utc)]
    engine = Engine(tmp_path / "db")
    scope = Scope(persona="wave2-synthetic")
    mind = Mind(engine, scope, clock=lambda: clock[0].isoformat(timespec="microseconds"))
    memory = MemoryContinuity(mind)

    def add_source(key, text=None, *, authority="explicit", metadata=None, occurred_at=None, namespace="synthetic"):
        return engine.receive(
            SourceInput(
                namespace=namespace,
                key=key,
                scope=scope,
                text=text or f"synthetic source {key}",
                authority=authority,
                occurred_at=occurred_at or mind.clock(),
                extract=False,
                metadata=metadata or {"host_event": "message", "role": "user"},
            )
        )["id"]

    init_sid = add_source("init", "Synthetic init")
    mind.initialize(agent_version="wave2-v1", evidence_ids=[init_sid])
    memory.configure({
        "records": True,
        "semantic": True,
        "context": True,
        "graph": True,
        "sharing": True,
        "semantic_actions": True,
        "autonomous_plans": True,
        "operational_lanes": True,
    })
    return engine, mind, memory, clock, add_source


# ---------------------------------------------------------------------------
# 1. Recall & Queue Reliability P1s
# ---------------------------------------------------------------------------


def test_local_embed_uses_separate_semaphore_from_remote_slots():
    # Exhaust remote LLM recall slots completely; local embed/rerank semaphore must remain free.
    assert adaptive_recall._remote_slots.acquire(blocking=False)
    assert adaptive_recall._remote_slots.acquire(blocking=False)
    try:
        with pytest.raises(TimeoutError, match="capacity"):
            adaptive_recall.bounded(lambda: "remote", 1.0)
        assert adaptive_recall.bounded_local(lambda: "local-ok", 1.0) == "local-ok"
    finally:
        adaptive_recall._remote_slots.release()
        adaptive_recall._remote_slots.release()


def test_adaptive_recall_passes_input_type_query(tmp_path, monkeypatch):
    engine, mind, memory, _, add_source = _make_env(tmp_path)
    add_source("q1", "Synthetic mountain trail notes")
    seen_calls = []

    from eventmem.core import providers as prov_mod
    from eventmem.core import vectors as vec_mod

    def fake_embed(self, texts, role="embedding", **kwargs):
        seen_calls.append((texts, kwargs))
        return [[1.0, 0.0]], "idx-1"

    monkeypatch.setattr(prov_mod.Providers, "embed", fake_embed)
    monkeypatch.setattr(vec_mod.VectorIndex, "search", lambda self, *a, **k: [])
    ctx = Contexts(mind)
    adaptive_recall.AdaptiveRecall(ctx).collect("mountain trail", mode="deep", record=True)
    assert seen_calls and seen_calls[0][1].get("input_type") == "query"


def test_recall_admission_embed_does_not_starve_rerank_deadline(tmp_path, monkeypatch):
    engine, mind, memory, _, add_source = _make_env(tmp_path)
    sid = add_source("r1", "Synthetic lantern festival notes")
    rec_id = engine.source(sid)["record_ids"][0]
    ctx = Contexts(mind)
    adm = recall_admission.Admission(ctx)

    rerank_remaining = []

    def slow_embed(eng, scope, entries, deadline):
        # Consume 80% of the nominal timeout so a shared single deadline would leave < 0.2s for rerank.
        time.sleep(0.42)
        return [[1.0, 0.0] for _ in entries], len(entries)

    def fake_rerank(eng, query, docs, deadline):
        rerank_remaining.append(deadline - time.monotonic())
        return [0.9 for _ in docs]

    monkeypatch.setattr(recall_admission, "embed", slow_embed)
    monkeypatch.setattr(recall_admission, "rerank", fake_rerank)
    settings = {
        "recall_admission_threshold": 0.5,
        "recall_admission_quota": 5,
        "recall_admission_timeout_ms": 500,
        "recall_reranker": True,
        "recall_rerank_threshold": 0.5,
    }
    item = {"id": rec_id, "revision": 1, "text": "Synthetic lantern festival notes"}
    out = adm.run("lantern festival", [(item, "lexical")], settings=settings, seen={}, record=True)
    assert len(out["admitted"]) == 1
    assert out["observation"]["timings"].get("rerank_fallback") is None
    assert rerank_remaining and rerank_remaining[0] >= 0.2


def test_window_notes_dialogue_filters_conversation_and_wait_does_not_burn_attempts(tmp_path):
    engine, mind, memory, clock, _ = _make_env(tmp_path)
    t1 = mind.clock()
    memory.ingest({
        "id": "conv-a-1", "kind": "owner-message", "at": t1, "channel": "app",
        "conversation_id": "conv:alpha", "speaker_person_id": person_a, "recipient_person_id": person_a,
        "text": "Alpha conversation message",
    })
    clock[0] += timedelta(minutes=1)
    memory.ingest({
        "id": "conv-b-1", "kind": "owner-message", "at": mind.clock(), "channel": "feishu",
        "conversation_id": "conv:beta", "speaker_person_id": person_b, "recipient_person_id": person_b,
        "text": "Beta conversation message",
    })
    alpha_shown, alpha_turns = window_notes._dialogue(mind, conversation_id="conv:alpha")
    assert [t["text"] for t in alpha_shown] == ["Alpha conversation message"]
    assert alpha_shown[0].get("speaker_person_id") == person_a
    assert alpha_shown[0].get("channel") == "app"

    # Transient ModelAdmissionWait must not consume attempts in window_notes or archive_memory.
    memory.configure({"window_notes": True, "archive_memory": True})
    with engine.db.connect(write=True) as conn:
        for stmt in window_notes.SCHEMA:
            conn.execute(stmt)
        conn.execute(
            "INSERT INTO mind_window_notes VALUES(?,?,?,?,?,?,?,?,?,?)",
            (mind.scope.key(), "wn_1", "conv:alpha", "pending", 0, 0.0, t1, None, t1,
             dumps({"sources": [], "agent_version": "wave2-v1"})),
        )
        conn.executescript(archive_memory.SCHEMA)
        conn.execute(
            "INSERT INTO mind_archive_memory VALUES(?,?,?,?,?,?,?,?,?,?,?)",
            (mind.scope.key(), "desire", "desire_1", 1, "pending", 0, 0.0, t1, None, t1,
             dumps({"summary_input": {"summary": "archived synthetic wish"}})),
        )

    class WaitProvider:
        def structured(self, *args, **kwargs):
            raise ModelAdmissionWait("foreground-priority")

    window_notes.run(mind, WaitProvider())
    with engine.db.connect() as conn:
        wn_row = conn.execute("SELECT state, attempts FROM mind_window_notes WHERE id='wn_1'").fetchone()
    assert wn_row["state"] == "pending" and wn_row["attempts"] == 0

    # Also test archive_memory rollback on ModelAdmissionWait.
    archive_memory.run(mind, WaitProvider())
    with engine.db.connect() as conn:
        am_row = conn.execute("SELECT state, attempts FROM mind_archive_memory WHERE item_id='desire_1'").fetchone()
    assert am_row["state"] == "pending" and am_row["attempts"] == 0


def test_engine_dirty_only_enqueues_active_and_delete_scrubs_list_ids(tmp_path):
    from eventmem.core.models import RevisionInput
    engine, mind, _, _, _ = _make_env(tmp_path)
    scope = mind.scope
    # Unverified record must NOT enqueue dirty or embed jobs.
    unv = engine.add_record(
        RecordInput(scope=scope, kind="fact", status="unverified", title="Draft", content="Synthetic draft"),
        command_id="add-unv",
    )
    with engine.db.connect() as conn:
        assert conn.execute("SELECT 1 FROM dirty WHERE record_id=?", (unv["id"],)).fetchone() is None
        assert conn.execute(
            "SELECT 1 FROM jobs WHERE kind='embed' AND json_extract(payload,'$.record_id')=?",
            (unv["id"],),
        ).fetchone() is None

    # Active record enqueues dirty, and retracting/archiving removes it from dirty without re-embedding.
    act = engine.add_record(
        RecordInput(scope=scope, kind="fact", status="active", title="Live", content="Synthetic live"),
        command_id="add-act",
    )
    with engine.db.connect() as conn:
        assert conn.execute("SELECT 1 FROM dirty WHERE record_id=?", (act["id"],)).fetchone() is not None
    engine.revise(
        act["id"],
        RevisionInput(expected_revision=1, command_id="retract-act", action="retract", reason="no longer active"),
    )
    with engine.db.connect() as conn:
        assert conn.execute("SELECT 1 FROM dirty WHERE record_id=?", (act["id"],)).fetchone() is None

    # Engine.delete must scrub list-valued `ids` in non-erase_history jobs while preserving `erase_history`.
    src = engine.receive(SourceInput(namespace="s", key="del-list", scope=scope, text="secret synthetic token", extract=False))
    rid = engine.source(src["id"])["record_ids"][0]
    with engine.db.connect(write=True) as conn:
        conn.execute(
            "INSERT INTO jobs(id,kind,unique_key,payload,state,available,attempts,error,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
            ("job_list_1", "custom_batch", "custom:list:1", dumps({"ids": [rid, "mem_keep"]}), "pending", 0.0, 0, None, mind.clock(), mind.clock()),
        )
    engine.delete(src["id"])
    with engine.db.connect() as conn:
        job_row = conn.execute("SELECT state, payload FROM jobs WHERE id='job_list_1'").fetchone()
        assert job_row is not None and job_row["state"] == "canceled" and rid not in job_row["payload"]
        assert conn.execute("SELECT COUNT(*) FROM jobs WHERE kind='erase_history' AND state!='canceled'").fetchone()[0] >= 1


def test_usage_reinforcement_works_without_temperature_shadow(tmp_path):
    engine, mind, memory, _, add_source = _make_env(tmp_path)
    sid = add_source("u1", "Synthetic reinforcement note")
    rid = engine.source(sid)["record_ids"][0]
    memory.configure({"usage_reinforcement": True, "temperature_shadow": False})
    with engine.db.connect() as conn:
        settings = memory.settings(conn)
        assert settings["usage_reinforcement"] is True and settings["temperature_shadow"] is False
    # Call prepare_temperature directly via EventLifecycle; it must observe usage without inserting temperature rows.
    lc = lifecycle.EventLifecycle(mind)
    memory.access("sess-1", rid, 1, "used", origin="user_query")
    apply_fn = lc.prepare_temperature()
    with engine.db.connect(write=True) as conn:
        apply_fn(conn)
        assert conn.execute("SELECT COUNT(*) FROM mind_memory_temperature").fetchone()[0] == 0
        obs_count = conn.execute("SELECT COUNT(*) FROM mind_strength_observations WHERE scope=?", (mind.scope.key(),)).fetchone()[0]
        assert conn.execute("SELECT origin FROM mind_reinforcement WHERE scope=? AND identifier=?",
                            (mind.scope.key(), rid)).fetchone()[0] == "user_query"
        assert conn.execute("SELECT json_extract(data,'$.nonzero_count') FROM mind_strength_observations WHERE scope=?",
                            (mind.scope.key(),)).fetchone()[0] == 1
    assert obs_count >= 1


def test_fts5_tokenize_deduplicates_ascii_keeps_compound_and_cjk():
    tokens_out = tokenize("hello world camelCase snake_case 今天天气").split()
    assert tokens_out.count("hello") == 1
    assert tokens_out.count("world") == 1
    assert "camelcase" in tokens_out and "camel" in tokens_out and "case" in tokens_out
    assert "snake_case" in tokens_out and "snake" in tokens_out
    assert any("今天" in t or "天气" in t for t in tokens_out)


# ---------------------------------------------------------------------------
# 2. Action Appraisal Token Cost & Prefix KV-Cache Overhaul
# ---------------------------------------------------------------------------


def test_appraisal_removes_duplicate_plans_and_session_recent_dialogue(tmp_path):
    engine, mind, memory, _, add_source = _make_env(tmp_path)
    sid = add_source("dup-check", "Synthetic owner message about weekend list")
    memory.ingest({
        "id": "turn-1", "kind": "owner-message", "at": mind.clock(), "channel": "app",
        "text": "Synthetic owner message about weekend list", "source_id": sid,
    })
    plans = AutonomousPlans(mind)
    plans.manage({
        "command_id": "plan-a",
        **PlanChange(action="create", key="goal-a", goal="Owner goal", motivation="Owner asked",
                     reason="Clear", evidence_ids=[sid],
                     steps=[{"id": "do", "actor": "contact", "goal": "Follow up", "completion": "Accepted"}]).model_dump(),
    })
    with recipient.target_scope(mind, person_b):
        plans.manage({
            "command_id": "plan-b",
            **PlanChange(action="create", key="goal-b", recipient_person_id=person_b, goal="Friend goal",
                         motivation="Friend asked", reason="Clear", evidence_ids=[sid],
                         steps=[{"id": "do", "actor": "contact", "goal": "Reply", "completion": "Accepted"}]).model_dump(),
        })
    mind.unified_targets = {
        person_a: {"person_id": person_a, "route": {"conversation_key": "chat:a"}, "wishes": []},
        person_b: {"person_id": person_b, "route": {"conversation_key": "chat:b"}, "wishes": []},
    }
    captured = {}

    class CapturingReviewer:
        def appraise(self, context):
            captured["raw"] = context
            captured["projected"] = _appraisal_context(context)
            return Appraisal(
                reason="Checked session and plans",
                session_advice=session_advice.SessionAdvice(
                    action="keep",
                    reason="Verified quote",
                    findings=[session_advice.SessionFinding(
                        sourceId="turn-1", kind="context-degradation",
                        quote="weekend list", reason="Owner mentioned list",
                    )],
                ),
            ), {"provider": "deepseek", "model": APPRAISAL_MODEL, "reasoning": "high"}

    jobs = Appraisals(mind, session_context={"id": "snap-1", "binding": {"generation": 1}, "evidence": [], "recent": []})
    jobs.enqueue([sid], "wave2-v1")
    result = jobs.run_one(CapturingReviewer())
    assert result["state"] == "complete", result
    # person_a's plans are referenced via plans_ref rather than duplicated in recipient_targets.
    assert "plans" not in captured["projected"]["recipient_targets"][person_a]
    assert captured["projected"]["recipient_targets"][person_a]["plans_ref"] == "autonomy_context.plans"
    assert len(captured["projected"]["autonomy_context"]["plans"]["plans"]) == 1
    # person_b still carries its own plans list.
    assert len(captured["projected"]["recipient_targets"][person_b]["plans"]) == 1
    # session_context.recent does not duplicate turn-1 from recent_dialogue, yet advice_record accepted it!
    assert all(r.get("id") != "turn-1" for r in captured["projected"]["session_context"]["recent"])
    assert any(r.get("id") == "turn-1" for r in captured["projected"]["recent_dialogue"])


def test_appraisal_user_blocks_static_prefix_cache_control_and_volatile_tail(tmp_path, monkeypatch):
    engine, mind, memory, clock, add_source = _make_env(tmp_path)
    monkeypatch.setenv("KIN_TEST_W2_KEY", "synthetic")
    sent_requests = []

    def respond(request):
        sent_requests.append(json.loads(request.content))
        return httpx.Response(200, json={
            "id": f"msg-{len(sent_requests)}", "model": APPRAISAL_MODEL, "stop_reason": "tool_use",
            "usage": {"input_tokens": 500, "output_tokens": 30},
            "content": [{"type": "tool_use", "name": "submit_appraisal", "input": {"reason": "ok"}}],
        })

    provider = DeepSeek("https://api.deepseek.com", APPRAISAL_MODEL, "KIN_TEST_W2_KEY",
                        transport=httpx.MockTransport(respond))
    provider.engine = engine

    base_state = mind.read()
    ctx1 = {
        "state": {**base_state, "revision": 10, "as_of": "2026-10-15T04:00:00+00:00"},
        "definitions": {"mood": {"label": "mood"}},
        "clock": dialogue.clock_context("2026-10-15T04:00:00+00:00"),
        "autonomy_context": {
            "semantic_actions": True,
            "plans": {"plans": [{"id": "plan_1", "goal": "Stable goal", "status": "active", "steps": []}]},
            "procedures": {"procedures": []},
            "initiative_facts": {"hours_quiet": 1.0},
        },
        "new_evidence": [{"id": "src_" + "a" * 32, "text": "Turn one message", "metadata": {}}],
        "recent_dialogue": [{"id": "d1", "role": "user", "text": "Turn one"}],
        "stimulus": "owner-message",
    }
    ctx2 = {
        **ctx1,
        "state": {**base_state, "revision": 11, "as_of": "2026-10-15T05:30:00+00:00"},
        "clock": dialogue.clock_context("2026-10-15T05:30:00+00:00"),
        "autonomy_context": {
            **ctx1["autonomy_context"],
            "initiative_facts": {"hours_quiet": 2.5},
        },
        "new_evidence": [{"id": "src_" + "b" * 32, "text": "Turn two message", "metadata": {}}],
        "recent_dialogue": [{"id": "d2", "role": "user", "text": "Turn two"}],
        "stimulus": "idle-review",
    }
    provider.appraise(ctx1)
    provider.appraise(ctx2)
    b1 = sent_requests[0]["messages"][0]["content"]
    b2 = sent_requests[1]["messages"][0]["content"]
    assert isinstance(b1, list) and len(b1) == 2
    assert b1[0]["cache_control"] == {"type": "ephemeral"}
    # Static prefix block MUST be byte-for-byte identical across turns despite clock/revision/evidence changes!
    assert b1[0] == b2[0]
    assert "clock" not in json.loads(b1[0]["text"])
    assert "clock" in json.loads(b1[1]["text"]) and "clock" in json.loads(b2[1]["text"])
    assert b1[1]["text"] != b2[1]["text"]


def test_multi_round_recall_keeps_tools_identical_and_refuses_post_budget_calls(tmp_path, monkeypatch):
    engine, mind, _, _, add_source = _make_env(tmp_path)
    monkeypatch.setenv("KIN_TEST_W2_KEY", "synthetic")
    sent = []
    step = [0]

    def respond(request):
        body = json.loads(request.content)
        sent.append(body)
        idx = step[0]
        step[0] += 1
        # Ask for recall_memory for RECALL_ROUNDS + 1 times (one stubborn call past budget), then submit.
        if idx <= RECALL_ROUNDS:
            content = [
                {"type": "thinking", "thinking": "check", "signature": f"sig-{idx}"},
                {"type": "tool_use", "id": f"toolu_{idx}", "name": "recall_memory", "input": {"query": f"q{idx}"}},
            ]
        else:
            content = [
                {"type": "thinking", "thinking": "done", "signature": f"sig-{idx}"},
                {"type": "tool_use", "id": f"toolu_{idx}", "name": "submit_appraisal", "input": {"reason": "submitted"}},
            ]
        return httpx.Response(200, json={
            "id": f"msg-{idx}", "model": APPRAISAL_MODEL, "stop_reason": "tool_use",
            "usage": {"input_tokens": 500, "output_tokens": 30}, "content": content,
        })

    provider = DeepSeek("https://api.deepseek.com", APPRAISAL_MODEL, "KIN_TEST_W2_KEY",
                        timeout=600, transport=httpx.MockTransport(respond))
    provider.engine = engine
    jobs = Appraisals(mind)
    jobs.enqueue([add_source("r-loop", "Check recall rounds")], "wave2-v1")
    res = jobs.run_one(provider)
    assert res["state"] == "complete", res
    assert len(sent) == RECALL_ROUNDS + 2
    # Every single round kept the EXACT same tools list for KV prefix caching!
    tool_lists = [[t["name"] for t in req["tools"]] for req in sent]
    assert all(tl == ["submit_appraisal", "recall_memory", "read_memory"] for tl in tool_lists)
    # The stubborn post-budget tool call was refused cleanly via tool_result is_error.
    last_user_blocks = sent[-1]["messages"][-1]["content"]
    refusal = next(b for b in last_user_blocks if b.get("type") == "tool_result")
    assert refusal["is_error"] is True
    assert json.loads(refusal["content"])["error"] == "recall-budget-exhausted"


def test_compact_followup_projections_trim_unrelated_memory():
    cited_src = "src_" + "1" * 32
    other_src = "src_" + "2" * 32
    base = {
        "state": {"scope": {"persona": "x"}, "revision": 3, "dimensions": {}, "desires": [], "concerns": []},
        "new_evidence": [{"id": cited_src, "text": "Delivery receipt", "metadata": {}}],
        "memory_context": {
            "graph_candidates": [
                {"id": "graph_keep", "kind": "event", "text": "Cited", "source_ids": [cited_src]},
                {"id": "graph_drop", "kind": "event", "text": "Unrelated", "source_ids": [other_src]},
            ],
            "topic_candidates": [{"id": "fam_1", "title": "Unrelated", "members": [{"id": "mem_" + "9" * 32}]}],
            "works": [{"id": "work_drop", "source_id": other_src}],
            "shares": [
                {"id": "share_keep", "source_id": cited_src},
                {"id": "share_drop", "source_id": other_src},
            ],
            "pending_events": [],
        },
    }
    for stimulus, expected_proj in (
        ("delivery", "receipt-settlement-v1"),
        (FOLLOW_UP, "held-sections-v1"),
        ("wish-review", "wish-review-v1"),
    ):
        proj = _appraisal_context({**base, "stimulus": stimulus})
        assert proj["context_projection"] == expected_proj
        mc = proj["memory_context"]
        assert [n["id"] for n in mc["graph_candidates"]] == ["graph_keep"]
        assert mc["topic_candidates"] == []
        assert mc["works"] == []
        assert [s["id"] for s in mc["shares"]] == ["share_keep"]


def test_appraisal_inputs_changed_granularity_and_revalidation_tier_a(tmp_path):
    engine, mind, memory, _, add_source = _make_env(tmp_path)
    sid1 = add_source("g1", "Synthetic first input")
    sid2 = add_source("g2", "Synthetic unrelated wish")
    jobs = Appraisals(mind)
    jobs.enqueue([sid1], "wave2-v1", stimulus="idle-review")

    # 1) Non-wish proposal must commit cleanly even when an unrelated desire is added during appraisal!
    class MoodOnlyReviewer:
        def appraise(self, context):
            mind.manage_desire(DesireChange(
                command_id="concurrent-other-wish", agent_version="wave2-v1",
                expected_revision=mind.read()["revision"], evidence_ids=[sid2],
                action="create", kind="explore", content="Unrelated explore", topic="other",
                strength=60, expires_at="2026-10-16T04:00:00+00:00",
                completion="Result recorded", reason="Unrelated",
            ))
            return Appraisal(reason="Just updating mood", values={"curiosity": 65}), {
                "provider": "deepseek", "model": APPRAISAL_MODEL, "reasoning": "high",
            }

    res = jobs.run_one(MoodOnlyReviewer())
    assert res["state"] == "complete", res

    # 2) Revalidation Tier A ignores untouched desire shifts when the stored proposal has no wishes/concerns.
    old_manifest = {
        "version": "appraisal-manifest-v1",
        "judgment": {"type": "idle-review", "lane": "action", "stimulus": "idle-review"},
        "valid_until": "2026-10-15T12:00:00+00:00",
        "policy": {}, "request": {}, "owner": {"owner_epoch": 1},
        "roots": {"r1": ["s1", 1]}, "targets": {}, "sources": {},
        "classes": {"desires": {"#window": {"shown": 0, "total": 0}}},
    }
    new_manifest = {
        **old_manifest,
        "classes": {"desires": {
            "#window": {"shown": 1, "total": 1},
            "desire_other": {"revision": 1, "status": "wanted"},
        }},
    }
    stored = revalidation.Stored("reuse", {"reason": "Mood only", "values": {"curiosity": 65}}, {}, [], [], "m1", {}, 0, None, False)
    decision = revalidation._decide(jobs, object(), stored, old_manifest, new_manifest,
                                    {"manifest_rebase": True, "appraisal_reuse": True, "appraisal_revalidation": True}, stale=[])
    assert decision.tier == "A", decision


# ---------------------------------------------------------------------------
# 3. DSH Executor & Multi-Recipient Parity
# ---------------------------------------------------------------------------


def test_dsh_executor_start_after_connect_reasons_usage_and_raw_repair(tmp_path):
    topic = {"question": "synthetic", "topic": "synthetic", "known_evidence": [], "source_ids": []}

    # (a) Unreachable port -> on_started NOT called, reason preserved as helper-unreachable.
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    closed_port = sock.getsockname()[1]
    sock.close()

    def make_engine(port):
        state = tmp_path / f"state-{port}"
        (state / "credentials").mkdir(parents=True, exist_ok=True)
        (state / "credentials" / "kin-bridge.env").write_text("RESPONSES_RELAY_API_KEY=synthetic-key\n")
        (state / "model-config.json").write_text(json.dumps({
            "version": 1,
            "providers": {"kin": {
                "id": "kin", "baseUrl": f"http://127.0.0.1:{port}/v1",
                "protocol": "anthropic-messages", "credentialFile": "kin-bridge.env", "models": ["task"],
            }},
            "roleProfiles": {"memoryRecall": {"providerId": "kin", "model": "task"}},
        }))
        return SimpleNamespace(model_config_file=state / "model-config.json", db=SimpleNamespace(root=tmp_path))

    started_calls = []
    prep_dead = dsh_executor.prepare_dsh_exploration({}, make_engine(closed_port))
    rep_dead = prep_dead["runner"](None, topic, tmp_path / "dead", budget_seconds=10,
                                   on_started=lambda: started_calls.append("started"))
    assert started_calls == []
    assert rep_dead["state"] == "failed" and rep_dead["reason"] == "helper-unreachable"

    # (b) HTTP 500 -> helper-refused preserved.
    mode = ["refuse"]

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            self.rfile.read(int(self.headers["content-length"]))
            if mode[0] == "refuse":
                self.send_response(500)
                self.send_header("content-length", "2")
                self.end_headers()
                self.wfile.write(b"{}")
                return
            if mode[0] == "usage":
                findings = {"summary": "ok", "findings": ["f1"], "open_questions": [], "evidence_map": None, "sources": []}
                payload = json.dumps({
                    "state": "complete", "session": "s-usage",
                    "text": json.dumps(findings),
                    "usage": {"input_tokens": 120, "output_tokens": 40},
                }).encode()
            else:
                payload = json.dumps({
                    "state": "complete", "session": "s-prose",
                    "text": "Plain prose without json wrapper",
                }).encode()
            self.send_response(200)
            self.send_header("content-length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def log_message(self, *args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server.daemon_threads = True
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        eng = make_engine(server.server_port)
        prep_refuse = dsh_executor.prepare_dsh_exploration({}, eng)
        rep_refuse = prep_refuse["runner"](None, topic, tmp_path / "refuse", budget_seconds=10)
        assert rep_refuse["reason"] == "helper-refused"

        # (c) Usage propagated to receipt.
        mode[0] = "usage"
        rep_usage = prep_refuse["runner"](None, topic, tmp_path / "usage", budget_seconds=10)
        assert rep_usage["state"] == "complete"
        assert rep_usage["usage"]["status"] == "reported"
        assert rep_usage["usage"]["total"] == {"input_tokens": 120, "output_tokens": 40}

        # (d) Non-JSON helper text goes raw to repair() without {"text": ...} double-wrapping.
        mode[0] = "prose"
        repair_inputs = []

        def fake_repair(raw_text, ledger, timeout=30):
            repair_inputs.append(raw_text)
            return {"summary": "repaired", "findings": ["fixed"], "open_questions": [], "evidence_map": None, "sources": []}, {"ok": True}

        prep_prose = dsh_executor.prepare_dsh_exploration({}, eng, repair=fake_repair)
        rep_prose = prep_prose["runner"](None, topic, tmp_path / "prose", budget_seconds=10)
        assert rep_prose["state"] == "complete"
        assert repair_inputs == ["Plain prose without json wrapper"]
    finally:
        server.shutdown()


def test_multi_recipient_parity_expired_wish_unified_crossings_and_anniversary(tmp_path):
    engine, mind, memory, clock, add_source = _make_env(tmp_path)
    sid = add_source("mr-1", "Friend message")
    # Create an expired wish belonging ONLY to person_b.
    with recipient.target_scope(mind, person_b):
        mind.manage_desire(DesireChange(
            command_id="b-exp", agent_version="wave2-v1",
            expected_revision=mind.read()["revision"], evidence_ids=[sid],
            action="create", kind="contact", content="Check in with friend", topic="friend-topic",
            strength=70, expires_at=(clock[0] + timedelta(hours=1)).isoformat(),
            completion="Accepted", reason="Friend check-in",
        ))
    clock[0] += timedelta(hours=2)

    # Under person_a alone, actions.crossings() must NOT grab person_b's expired wish!
    actions = ActionEvents(mind)
    actions.crossings()
    with engine.db.connect() as conn:
        a_events = conn.execute("SELECT id, data FROM mind_action_events WHERE kind='expired-wish-review'").fetchall()
    assert a_events == []

    # Under unified=True review-due, host runs crossings() across ALL recipients including person_b!
    cfg = {
        "root": str(tmp_path / "db"), "scope": mind.scope.model_dump(), "agent_version": "wave2-v1",
        "companion": {"shared_session": True},
        "exploration_stop_file": str(tmp_path / "stop"), "exploration_directory": str(tmp_path / "jobs"),
    }
    host.dispatch(cfg, "review-due", {"unified_targets": {person_a: {}, person_b: {}}})
    with engine.db.connect() as conn:
        b_events = [json.loads(r[0]) for r in conn.execute(
            "SELECT data FROM mind_action_events WHERE kind='expired-wish-review'"
        ).fetchall()]
    assert len(b_events) == 1 and b_events[0]["recipient_person_id"] == person_b

    # Anniversary moments(): exclude non-owner speaker/recipient messages and cache across calls.
    owner_sid = add_source("ann-owner", "Memorable day with owner", metadata={
        "host_event": "message", "role": "user", "speaker_person_id": person_a, "recipient_person_id": person_a,
    })
    friend_sid = add_source("ann-friend", "Chat with friend", metadata={
        "host_event": "message", "role": "user", "speaker_person_id": person_b, "recipient_person_id": person_b,
    })
    from kin_mind.continuity import ContinuityConfig
    mind.configure_continuity(ContinuityConfig(
        command_id="cont-ann", agent_version="wave2-v1", expected_revision=mind.read()["revision"],
        evidence_ids=[owner_sid], features={"interpretation": True}, reason="enable",
    ))
    mind.record(AffectiveEvent(
        command_id="aff-friend", agent_version="wave2-v1", expected_revision=mind.read()["revision"],
        evidence_ids=[friend_sid], reason="friend chat",
        understanding={"meaning": "Friend talked", "topic": "friend-only", "importance": 90,
                       "confidence": 0.9, "basis": "explicit", "evidence_ids": [friend_sid]},
    ))
    mind.record(AffectiveEvent(
        command_id="aff-owner", agent_version="wave2-v1", expected_revision=mind.read()["revision"],
        evidence_ids=[owner_sid], reason="owner chat",
        understanding={"meaning": "Owner shared milestone", "topic": "owner-milestone", "importance": 85,
                       "confidence": 0.9, "basis": "explicit", "evidence_ids": [owner_sid]},
    ))
    with engine.db.connect() as conn:
        m1 = initiative.moments(conn, mind)
        m2 = initiative.moments(conn, mind)
    assert [m["topic"] for m in m1] == ["owner-milestone"]
    assert m1 == m2


# ---------------------------------------------------------------------------
# 4. Remaining Mind P1s
# ---------------------------------------------------------------------------


def test_page_projection_reads_live_action_schedule_next_review(tmp_path):
    engine, mind, memory, _, _ = _make_env(tmp_path)
    stale_time = "2026-09-01T00:00:00+00:00"
    live_time = "2026-10-15T06:00:00+00:00"
    with engine.db.connect(write=True) as conn:
        recipient.save_cursor(conn, mind.scope.key(), "mind_semantic_cursor", seq=1, next_at=stale_time, data={})
        recipient.save_cursor(conn, mind.scope.key(), "mind_action_schedule", seq=1, next_at=live_time, data={})
    cfg = {
        "root": str(tmp_path / "db"), "scope": mind.scope.model_dump(), "agent_version": "wave2-v1",
        "exploration_stop_file": str(tmp_path / "stop"), "exploration_directory": str(tmp_path / "jobs"),
    }
    page = host.dispatch(cfg, "read", {"projection": "page"})
    assert page["memory"]["review"] == live_time


def test_desktop_and_app_channels_release_owner_reply_contact_wait(tmp_path):
    for channel in ("app", "desktop"):
        engine, mind, memory, clock, add_source = _make_env(tmp_path / channel)
        sid = add_source("w-src", "Start")
        created = mind.manage_desire(DesireChange(
            command_id="wait-wish", agent_version="wave2-v1",
            expected_revision=mind.read()["revision"], evidence_ids=[sid],
            action="create", kind="contact", content="Wait for owner reply", topic="check",
            strength=70, expires_at=(clock[0] + timedelta(hours=12)).isoformat(),
            completion="Accepted", reason="Wait",
        ))
        mind.manage_desire(DesireChange(
            command_id="wait-mark", agent_version="wave2-v1",
            expected_revision=mind.read()["revision"], evidence_ids=[sid],
            action="wait", desire_id=created["desire_id"], reason="Wait for owner",
            wait_condition="owner_reply",
        ))
        clock[0] += timedelta(minutes=10)
        add_source("reply-" + channel, "I am here", namespace="kin-owner-input", metadata={
            "host_event": "message", "role": "user", "channel": channel, "recipient_person_id": person_a,
        })
        res = mind.reconsider_contacts(owner_epoch="epoch-1")
        assert res["state"] == "resumed" and created["desire_id"] in res["resumed"]


def test_traits_consolidate_migrates_observations_safely(tmp_path):
    engine, mind, _, clock, add_source = _make_env(tmp_path)
    s1 = add_source("t1", "Owner noted preference one")
    s2 = add_source("t2", "Owner noted preference two")
    ledger = traits.Traits(mind)
    at = mind.clock()
    t_keep_id, t_abs_id = "trait_keep_1", "trait_abs_2"
    with engine.db.connect(write=True) as conn:
        conn.executescript(traits.SCHEMA)
        for tid, txt, sid in ((t_keep_id, "Likes quiet walks", s1), (t_abs_id, "Enjoys peaceful strolls", s2)):
            doc = {
                "id": tid, "category": "interests", "slug": tid, "text": txt, "status": "candidate",
                "revision": 1, "basis": "self_preference", "updated_at": at, "created_at": at,
                "evidence": [{"source_id": sid, "record_id": engine.source(sid)["record_ids"][0]}],
                "observation_refs": [f"obs_{tid}"], "owner_sources": [sid], "text_evidence_ids": [sid],
            }
            conn.execute("INSERT INTO mind_traits VALUES(?,?,?,?,?,?,?)", (tid, mind.scope.key(), "interests", "candidate", 1, at, dumps(doc)))
        # Insert one unique observation on absorbed trait AND one colliding episode_key observation.
        conn.execute(
            "INSERT INTO mind_trait_observations(id,scope,trait_id,class,polarity,episode_key,root_key,at,state,data) VALUES(?,?,?,?,?,?,?,?,?,?)",
            ("obs_k_dup", mind.scope.key(), t_keep_id, "owner_statement", "support", "ep_shared", "root_1", at, "active",
             dumps({"id": "obs_k_dup", "trait_id": t_keep_id, "evidence_ids": [s1]})),
        )
        conn.execute(
            "INSERT INTO mind_trait_observations(id,scope,trait_id,class,polarity,episode_key,root_key,at,state,data) VALUES(?,?,?,?,?,?,?,?,?,?)",
            ("obs_a_dup", mind.scope.key(), t_abs_id, "owner_statement", "support", "ep_shared", "root_1", at, "active",
             dumps({"id": "obs_a_dup", "trait_id": t_abs_id, "evidence_ids": [s1]})),
        )
        conn.execute(
            "INSERT INTO mind_trait_observations(id,scope,trait_id,class,polarity,episode_key,root_key,at,state,data) VALUES(?,?,?,?,?,?,?,?,?,?)",
            ("obs_a_uniq", mind.scope.key(), t_abs_id, "owner_statement", "support", "ep_unique", "root_2", at, "active",
             dumps({"id": "obs_a_uniq", "trait_id": t_abs_id, "evidence_ids": [s2]})),
        )

    class FakeProvider:
        def structured(self, name, schema, system, payload, **kwargs):
            return schema.model_validate({
                "groups": [{"category": "interests", "keep_id": t_keep_id, "absorb_ids": [t_abs_id], "text": "喜欢安静散步"}],
                "fade_ids": [],
            }), {"provider": "synthetic", "model": "synthetic"}

    res = ledger.consolidate(FakeProvider(), force=True)
    assert res["merged"] == 1
    with engine.db.connect() as conn:
        keep_obs = [r["id"] for r in conn.execute(
            "SELECT id FROM mind_trait_observations WHERE scope=? AND trait_id=?", (mind.scope.key(), t_keep_id)
        ).fetchall()]
        abs_obs = conn.execute(
            "SELECT COUNT(*) FROM mind_trait_observations WHERE scope=? AND trait_id=?", (mind.scope.key(), t_abs_id)
        ).fetchone()[0]
    assert set(keep_obs) == {"obs_k_dup", "obs_a_uniq"}
    assert abs_obs == 0


def test_plans_synced_wish_expiry_decoupled_from_20m_review(tmp_path):
    engine, mind, _, clock, add_source = _make_env(tmp_path)
    sid = add_source("p-exp", "Synthetic plan request")
    plans = AutonomousPlans(mind)
    created = plans.manage({
        "command_id": "plan-ttl",
        **PlanChange(action="create", key="ttl-plan", goal="Follow up", motivation="Asked",
                     reason="Clear", evidence_ids=[sid],
                     steps=[{"id": "step1", "actor": "contact", "goal": "Send update", "completion": "Accepted"}]).model_dump(),
    })
    # Omit next_review_at -> defaults to +20m, yet synced wish must get >= 12h TTL floor!
    with engine.db.connect(write=True) as conn:
        allowed = mind._evidence(conn, [sid])
        plans.decide(
            conn,
            ActionDecision(plan_id=created["id"], step_id="step1", expected_revision=1,
                           action="execute", reason="Ready now", evidence_ids=[sid]),
            "dec-ttl",
            {"provider": "deepseek", "model": APPRAISAL_MODEL, "request_id": "req-ttl", "reasoning": "high",
             "agent_version": "wave2-v1", "verified_at": mind.clock()},
            allowed,
        )
    plans.sync_wishes()
    wishes = [d for d in mind.read()["desires"] if d.get("plan_id") == created["id"]]
    assert len(wishes) == 1
    ttl = datetime.fromisoformat(wishes[0]["expires_at"]) - clock[0]
    assert ttl >= timedelta(hours=12)


def test_next_move_steps_scoped_by_plan_id(tmp_path):
    engine, mind, _, _, add_source = _make_env(tmp_path)
    sid = add_source("nm-src", "Two plans")
    plans = AutonomousPlans(mind)
    p1 = plans.manage({
        "command_id": "p1",
        **PlanChange(action="create", key="plan-1", goal="First", motivation="m", reason="r", evidence_ids=[sid],
                     steps=[{"id": "return", "actor": "contact", "goal": "Return 1", "completion": "c"}]).model_dump(),
    })
    p2 = plans.manage({
        "command_id": "p2",
        **PlanChange(action="create", key="plan-2", goal="Second", motivation="m", reason="r", evidence_ids=[sid],
                     steps=[{"id": "return", "actor": "contact", "goal": "Return 2", "completion": "c"}]).model_dump(),
    })
    with engine.db.connect() as conn:
        open_steps = next_move._steps(conn, mind.scope.key())
        assert (p1["id"], "return") in open_steps and (p2["id"], "return") in open_steps
        state = mind._load(conn)
        bound = next_move._binding(
            conn, mind, state,
            NextMove(move="quiet", reason="Checking plan 2", step_ref=f"{p2['id']}/return"),
            {"decisions": [], "wishes": [], "owner_requests": []}, "evt_1", mind.clock(),
        )
    assert bound["step"]["plan_id"] == p2["id"] and bound["step"]["id"] == "return"


def test_enrichment_softens_unrecognized_about_ids_with_warning(tmp_path):
    engine, mind, memory, _, add_source = _make_env(tmp_path)
    sid = add_source("enr-soft", "Synthetic enrichment observation about stargazing")
    jobs = Appraisals(mind)
    job = jobs.enqueue([sid], "wave2-v1", origin="reflection", stimulus="memory-enrichment")

    class SoftAboutModel:
        def appraise(self, context):
            return Appraisal(
                reason="Organize memory",
                memory=MemoryAssessment(notes=[
                    MemoryNote(key="stargaze", title="Stargazing", content="Observed stargazing note",
                               evidence_ids=[sid], about_ids=["mem_" + "f" * 32, sid]),
                ]),
            ), {"provider": "deepseek", "model": APPRAISAL_MODEL, "reasoning": "high"}

    res = jobs.run_one(SoftAboutModel(), job_id=job["id"])
    assert res["state"] == "complete", res
    with engine.db.connect() as conn:
        row = conn.execute("SELECT data FROM records WHERE json_extract(data,'$.attributes.key')='stargaze'").fetchone()
        assert row is not None
        attrs = json.loads(row[0])["attributes"]
        assert attrs["about_ids"] == [sid]
        assert attrs["about_ids_dropped_count"] == 1
        dropped_metric = conn.execute("SELECT COUNT(*) FROM metrics WHERE name='memory_about_id_dropped'").fetchone()[0]
        assert dropped_metric >= 1


# ---------------------------------------------------------------------------
# 5. Core P2 Hygiene
# ---------------------------------------------------------------------------


def test_drives_dynamic_energy_tier_and_deduct_before_engaged(tmp_path):
    engine, mind, _, clock, _ = _make_env(tmp_path)
    energy.configure(mind, {"enabled": True, "initial": 85, "night_penalty": 0, "costs": {"reply": 40}})
    drives.configure(mind, {"enabled": True, "boredom_per_hour": 10.0, "boredom_high_energy_factor": 2.0})
    with engine.db.connect(write=True) as conn:
        # Deducting 40 drops energy from high to normal before engaged() reads it.
        assert energy.view(conn, mind.scope.key(), mind.clock())["tier"] == "high"
        energy.record(conn, mind, "reply", "act-1")
        row = json.loads(conn.execute("SELECT data FROM mind_drive_state WHERE scope=?", (mind.scope.key(),)).fetchone()[0])
    assert row["energy_tier"] == "normal"
    # Even if energy drops/rises later without a drives write, drives.view() reads energy tier dynamically.
    energy.configure(mind, {"recovery_per_hour": 45})
    clock[0] += timedelta(hours=1)
    with engine.db.connect() as conn:
        v = drives.view(conn, mind.scope.key(), mind.clock())
        assert energy.view(conn, mind.scope.key(), mind.clock())["tier"] == "high"
    assert v["boredom"]["value"] == pytest.approx(row["boredom"]["value"] + 20, abs=0.01)


def test_play_energy_floor_obsolete_and_retire_host_waits_digest_unique(tmp_path):
    assert "energy_floor" not in play.DEFAULTS
    assert "energy_floor" in play.OBSOLETE
    engine, mind, _, _, add_source = _make_env(tmp_path)
    assert play.configure(mind, {"energy_floor": 15})["state"] == "configured"
    # Retire host waits twice on the same wish id across two revisions -> no history PK collision!
    sid = add_source("rhw", "Host wait seed")
    created = mind.manage_desire(DesireChange(
        command_id="w-rhw", agent_version="wave2-v1", expected_revision=mind.read()["revision"],
        evidence_ids=[sid], action="create", kind="contact", content="Ping", topic="ping",
        strength=70, expires_at="2026-10-16T04:00:00+00:00", completion="Accepted", reason="Test",
    ))
    cfg = {
        "root": str(tmp_path / "db"), "scope": mind.scope.model_dump(), "agent_version": "wave2-v1",
        "exploration_stop_file": str(tmp_path / "stop"), "exploration_directory": str(tmp_path / "jobs"),
    }
    for _ in range(2):
        with engine.db.connect(write=True) as conn:
            st = mind._load(conn)
            st["desires"][created["desire_id"]]["status"] = "waiting"
            st["desires"][created["desire_id"]]["contact_wait"] = {"condition": "time", "decided_by": "host"}
            mind._save(conn, st)
        assert host.dispatch(cfg, "recover", {})["state"] == "recovered"
    with engine.db.connect() as conn:
        cnt = conn.execute("SELECT COUNT(*) FROM mind_events WHERE kind='contact-recovery'").fetchone()[0]
    assert cnt == 2


def test_behavior_chain_cross_offset_timestamp_comparison(tmp_path):
    engine, mind, _, _, add_source = _make_env(tmp_path)
    # Prediction at 2027-01-15T04:00:00+00:00; outcome at 2027-01-15T12:05:00+08:00 (= 04:05Z, AFTER prediction).
    # Outcome at 2027-01-15T11:55:00+08:00 (= 03:55Z, BEFORE prediction, even though string "11:55" > "04:00"!).
    base_sid = add_source("bc-base", "Base claim", occurred_at="2027-01-15T03:00:00+00:00")
    earlier_plus8 = add_source("bc-early", "Earlier in +08", occurred_at="2027-01-15T11:55:00+08:00")
    later_plus8 = add_source("bc-late", "Later in +08", occurred_at="2027-01-15T12:05:00+08:00")
    # Advance clock past both timestamps.
    mind.clock = lambda: "2027-01-15T05:00:00+00:00"
    from kin_mind import compat as compat_mod
    with engine.db.connect() as conn:
        cur_compat = compat_mod.stamp(mind, conn, mind._load(conn))
    sk = SelfKnowledge(engine, mind.scope, clock=lambda: "2027-01-15T04:00:00+00:00")
    claim = sk.claim(ClaimInput(
        command_id="c1", aspect="style", context="chat", agent_version="wave2-v1",
        claim="Synthetic claim", basis="hypothesis", evidence_ids=[engine.source(base_sid)["record_ids"][0]],
    ), compat=cur_compat)
    pred = sk.predict(PredictionInput(
        command_id="p1", claim_id=claim["id"], expected_revision=1,
        case_id="case-1", behavior="Synthetic predicted behavior",
        information="Synthetic baseline context", probability=0.7,
    ), compat=cur_compat)
    with engine.db.connect(write=True) as conn:
        state = mind._load(conn)
        # SourceInput normalizes timestamps. Restore offset-bearing rows for the comparison.
        conn.executemany("UPDATE sources SET occurred_at=? WHERE id=?", [
            ("2027-01-15T11:55:00+08:00", earlier_plus8), ("2027-01-15T12:05:00+08:00", later_plus8)])
        early_ref = mind._evidence(conn, [earlier_plus8])
        late_ref = mind._evidence(conn, [later_plus8])
        commit_early = SimpleNamespace(
            mind=mind, conn=conn, state=state, event_id="ev-early",
            value=[SimpleNamespace(prediction_id=pred["id"], outcome="confirmed",
                                   result_ids=[], evidence_ids=[earlier_plus8], reason="too early")],
            sources=early_ref,
        )
        assert early_ref[0]["occurred_at"].endswith("+08:00") and late_ref[0]["occurred_at"].endswith("+08:00")
        with pytest.raises(Conflict, match="later than the prediction") as exc:
            behavior_chain.commit_outcomes(commit_early)
        assert exc.value.code == "outcome-not-later"
        commit_late = SimpleNamespace(
            mind=mind, conn=conn, state=state, event_id="ev-late",
            value=[SimpleNamespace(prediction_id=pred["id"], outcome="confirmed",
                                   result_ids=[], evidence_ids=[later_plus8], reason="genuinely later")],
            sources=late_ref,
        )
        behavior_chain.commit_outcomes(commit_late)
    with engine.db.connect() as conn:
        row, = conn.execute("""SELECT data FROM records WHERE deleted=0
            AND json_extract(data,'$.attributes.self_knowledge.entry')='assessment'
            AND json_extract(data,'$.attributes.self_knowledge.prediction_id')=?""", (pred["id"],))
    assessment = json.loads(row[0])
    assert assessment["attributes"]["self_knowledge"]["outcome"] is True
    assert assessment["source_ids"] == [later_plus8]
    assert assessment["content"] == "genuinely later"


def test_configured_timezone_helper_respected(tmp_path, monkeypatch):
    monkeypatch.setenv("KIN_TIMEZONE", "UTC")
    assert dialogue.default_timezone() == "UTC"
    # 2026-10-15T17:00:00+00:00 is Oct 15 in UTC, but Oct 16 in Asia/Singapore (+08:00).
    assert traits.local_day("2026-10-15T17:00:00+00:00") == "2026-10-15"
    assert initiative.local_day("2026-10-15T17:00:00+00:00").isoformat() == "2026-10-15"
    assert dreams.night_start("2026-10-15T17:00:00+00:00").tzinfo.key == "UTC"
    cal = autonomy_models.validate_calendar_change(
        {"kind": "daily_plan", "action": "add", "text": "Plan item"},
        now_iso="2026-10-15T17:00:00+00:00",
    )
    assert cal["day"] == "2026-10-15"
    assert "00:00" in dialogue.clock_context("2026-10-15T17:00:00+00:00")["local_time"]


def test_chat_tools_caches_fastmcp_server(tmp_path, monkeypatch):
    engine, mind, _, _, _ = _make_env(tmp_path)
    builds = []
    import eventmem.core.mcp as mcp_mod
    real_create = mcp_mod.create_mcp

    def counting_create(eng):
        builds.append(eng)
        return real_create(eng)

    monkeypatch.setattr(mcp_mod, "create_mcp", counting_create)
    chat_tools._SERVERS.pop(engine, None)
    s1 = chat_tools._server(engine)
    s2 = chat_tools._server(engine)
    assert s1 is s2 and len(builds) == 1


def test_quiet_marks_active_includes_graph_part_of_members(tmp_path):
    engine, mind, memory, _, add_source = _make_env(tmp_path)
    s_parent = add_source("qp-parent", "Parent event")
    s_child = add_source("qp-child", "Child detail")
    r_child = engine.source(s_child)["record_ids"][0]
    with engine.db.connect(write=True) as conn:
        parent = memory.graph._put(conn, {
            "id": "graph_parent", "kind": "event", "title": "Parent", "text": "Parent event",
            "source_ids": [s_parent], "evidence": memory.graph.proof(conn, [s_parent]), "basis": "explicit",
        })
        child = memory.graph._put(conn, {
            "id": "graph_child", "kind": "event", "title": "Child", "text": "Child detail",
            "source_ids": [s_child], "evidence": memory.graph.proof(conn, [s_child]), "basis": "explicit",
        })
        conn.execute(
            "INSERT INTO mind_graph_edges(id,scope,subject,object,predicate,layer,revision,state,data) VALUES(?,?,?,?,?,?,?,?,?)",
            ("edge_part", mind.scope.key(), child["id"], parent["id"], "part_of", "event", 1, "active", dumps({"state": "active"})),
        )
    memory.configure({"recall_quiet_marks": True})
    qm = recall_admission.QuietMarks(mind)
    qm.change({"command_id": "qm-1", "item_id": parent["id"], "quiet": True, "reason": "owner asked"}, actor="console")
    with engine.db.connect() as conn:
        active = qm.active(conn)
    assert parent["id"] in active
    assert child["id"] in active
    assert r_child in active


def test_retrieval_filters_stale_vector_revisions_before_graph_expansion_and_read_policy_self_envelope(tmp_path, monkeypatch):
    engine, mind, _, _, _ = _make_env(tmp_path)
    scope = mind.scope
    r1 = engine.add_record(RecordInput(scope=scope, kind="fact", title="Alpha", content="Unique anchor alpha"), command_id="r1")
    r2 = engine.add_record(RecordInput(scope=scope, kind="fact", title="Beta", content="Linked neighbor beta"), command_id="r2")
    with engine.db.connect(write=True) as conn:
        engine._relation(conn, r1["id"], "related_to", r2["id"], {"basis": "inferred"})
    # Bump r1 revision to 2 so a vector hit with revision=1 is stale!
    from eventmem.core.models import RevisionInput
    engine.revise(
        r1["id"],
        RevisionInput(expected_revision=1, command_id="rev-r1", action="correct",
                      content="Updated anchor gamma", reason="update"),
    )

    from eventmem.core import vectors as vec_mod

    class FakeVectorIndex:
        def __init__(self, eng, idx):
            pass

        def search(self, *a, **k):
            return [{"id": r1["id"], "revision": 1, "score": 0.99}]

    monkeypatch.setattr(vec_mod, "VectorIndex", FakeVectorIndex)
    from eventmem.core.retrieval import candidates
    items, trace, _ = candidates(
        engine,
        RecallRequest(query="unrelated query xyz", scope=scope, mode="fast", limit=10,
                      vector=[1.0, 0.0], index="idx-1"),
    )
    # Stale vector hit must be filtered BEFORE graph expansion so r2 is NOT dragged in via graph!
    assert r1["id"] not in trace["channels"].get("vector", [])
    assert r2["id"] not in trace["channels"].get("graph", [])
    assert any(f["id"] == r1["id"] and f["reason"] == "stale_vector_revision" for f in trace["filtered"])

    # ReadPolicy.present_source must use self.envelope(text) with custom prefixes.
    policy = ReadPolicy.load(engine, scope, "experience_recall")
    policy._snapshot = policy._snapshot._replace(prefixes=("CUSTOM_ENVELOPE:",))
    labeled = policy.present_source({"id": "src_" + "0" * 32, "namespace": "synthetic", "authority": "explicit"},
                                    text="CUSTOM_ENVELOPE: synthetic control")
    assert labeled["evidence_class"] == "host_envelope"
