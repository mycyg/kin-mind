import json
import math

import threading

from concurrent.futures import ThreadPoolExecutor

from datetime import timedelta

from types import SimpleNamespace

import pytest

from eventmem.core.db import Conflict

from eventmem.core.jobs import Worker

from eventmem.core.models import RevisionInput, Scope, SourceInput

from eventmem.core.providers import Providers

from kin_mind.graph import GraphAssessment, GraphEdge

from kin_mind.memory import MemoryContinuity

from kin_mind.model_runtime import model_slot

from kin_mind.procedures import Procedures, prepare_replay, recheck_legacy_trials
from kin_mind.appraisal import appraisal_context

from kin_mind.reinforcement import record, strengths

from test_autonomous_plans import env

def test_effective_use_is_deduplicated_across_channels_and_origin(env):
    mind, _, _, clock, initial = env
    with mind.engine.db.connect(write=True) as conn:
        rid = mind._evidence(conn, [initial])[0]["record_id"]
        assert record(conn, mind.scope.key(), rid, "input-1", "user_query", mind.clock())
        assert not record(conn, mind.scope.key(), rid, "input-1", "reply_reference", mind.clock())
        for origin in ("maintenance", "automatic_injection", "candidate", "summary", "planning"):
            assert not record(conn, mind.scope.key(), rid, "background-" + origin, origin, mind.clock())
        first = strengths(conn, mind.scope.key(), [rid], mind.clock())[rid]
        assert first["uses"] == 1 and first["strength"] == math.log(2)
    clock[0] += timedelta(days=30)
    with mind.engine.db.connect(write=True) as conn:
        decayed = strengths(conn, mind.scope.key(), [rid], mind.clock())[rid]
        assert decayed["decayed_uses"] == pytest.approx(.5)
        record(conn, mind.scope.key(), rid, "input-2", "user_query", mind.clock())
        assert strengths(conn, mind.scope.key(), [rid], mind.clock())[rid]["strength"] > first["strength"]

def test_one_plan_cannot_heat_every_step_and_old_trial_cannot_enable_new_weights(env):
    mind, _, _, clock, initial = env
    with mind.engine.db.connect(write=True) as conn:
        rid = mind._evidence(conn, [initial])[0]["record_id"]
        for step in range(6):
            record(conn, mind.scope.key(), rid, f"step-{step}", "verified_task", mind.clock(), {"verified": True, "result_id": str(step), "plan_id": "one-plan"})
        assert strengths(conn, mind.scope.key(), [rid], mind.clock())[rid]["uses"] == 1
        with pytest.raises(Conflict):
            record(conn, mind.scope.key(), rid, "fictional-result", "verified_task", mind.clock())
    from kin_mind.reinforcement import observe

    memory = MemoryContinuity(mind)
    started = mind.clock()
    memory.configure({"usage_reinforcement": True})
    assert memory.settings()["reinforcement_started_at"] == started
    with mind.engine.db.connect(write=True) as conn:
        for _ in range(7):
            observe(conn, mind.scope.key(), mind.clock(), {"nonzero_count": 1})
            clock[0] += timedelta(days=1)
    with pytest.raises(Conflict, match="current replay and owner approval"):
        memory.configure({"reinforcement_ranking": True, "reinforcement_validation": {
            "owner_approved": True, "weight_version": "obsolete", "evaluated_at": mind.clock()}})

def record_trial(methods, **trial):
    """A replay verdict as the replay job records it; the host trial entry is gone (K2-16)."""
    with methods.engine.db.connect(write=True) as conn:
        return methods._record_trial(conn, **trial)

def review_additional_case(methods, candidate, result_id, *, applied=True):
    """Submit an updated proposal and run its queued replay with a synthetic reviewer."""
    mind = methods.mind
    context = appraisal_context({"stimulus": "runtime-result", "autonomy_context": {
        "plans": {"plans": []}, "procedures": {"procedures": [candidate]}}})
    shown = context["autonomy_context"]["procedures"]["procedures"][0]
    proposal = {k: shown[k] for k in ("id", "key", "title", "applicable_when", "steps", "tools",
                                      "environment", "success_criteria", "counterexamples")}
    proposal.update(expected_revision=shown["revision"], result_ids=[*shown["result_ids"], result_id],
                    reason="Review the next result", evidence_ids=candidate["evidence_ids"])
    with mind.engine.db.connect(write=True) as conn:
        refs = mind._evidence(conn, proposal["evidence_ids"])
        updated = methods.propose(conn, proposal, "next-case-" + result_id, {}, refs)
        assert updated["status"] == "candidate"
        job = conn.execute("SELECT payload FROM jobs WHERE kind='procedure_replay' AND json_extract(payload,'$.id')=? "
                           "AND json_extract(payload,'$.revision')=?", (updated["id"], updated["revision"])).fetchone()
        assert job is not None

    class Reviewer:
        def structured(self, name, schema, system, context, **kwargs):
            assert {c["result_id"] for c in context["cases"]} == set(proposal["result_ids"])
            return schema.model_validate({"cases": [
                {"result_id": c["result_id"], "applied": applied or c["result_id"] != result_id,
                 "passed": True, "reason": "Synthetic outcome review"} for c in context["cases"]
            ]}), {"provider": "synthetic"}

    apply = prepare_replay(mind.engine, json.loads(job[0]), Reviewer())
    with mind.engine.db.connect(write=True) as conn:
        apply(conn)
        return methods.get(conn, updated["id"])


def propose(env):
    mind, plans, source, clock, initial = env
    memory = MemoryContinuity(mind)
    memory.configure({"procedure_learning": True})
    outcomes = [memory.ingest({"id": "task-outcome-" + str(i), "kind": "task-result", "task_id": "independent-task-" + str(i),
        "at": mind.clock(), "text": "Host verified deterministic computation", "verified": True}) for i in (1, 2)]
    ids = [o["id"] for o in outcomes]
    mind.engine.settings("execution_environment", {"python": "fixture"})
    methods = Procedures(mind)
    with mind.engine.db.connect(write=True) as conn:
        refs = mind._evidence(conn, [initial])
        p = methods.propose(conn, {"key": "repeatable-computation", "title": "Compute a total", "applicable_when": "Inputs are finite numeric rows",
            "steps": ["Validate inputs", "Compute and compare an independent total"], "tools": ["python"], "environment": {"python": "fixture"},
            "success_criteria": "Computed total matches the independent result", "evidence_ids": [initial], "result_ids": ids,
            "reason": "Actual outcomes support a candidate"}, "method-1", {"provider": "deepseek", "reasoning": "high"}, refs)
    return methods, p, ids

def test_methods_need_two_independent_cases_and_failure_revokes_current(env):
    mind, _, source, _, _ = env
    methods, p, ids = propose(env)
    assert methods.read(identifier=p["id"])["procedures"][0]["executable"] is False
    def trial(key, result, passed=True):
        return record_trial(methods, identifier=p["id"], revision=p["revision"], trial_id=key, result_id=result,
            passed=passed, environment=p["environment"], verification="Host replay of a real result")
    trial("one", ids[0])
    trial("same-case-again", ids[0])
    assert not methods.read(identifier=p["id"])["procedures"][0]["executable"]
    trial("independent", ids[1])
    assert methods.read(identifier=p["id"])["procedures"][0]["executable"]
    assert not methods.read(identifier=p["id"], environment={"python": "changed"})["procedures"][0]["executable"]
    trial("counterexample", ids[1], False)
    assert not methods.read(identifier=p["id"])["procedures"][0]["executable"]

@pytest.mark.parametrize("reviewed_cases", [0, 1, 2])
def test_legacy_auto_trials_preserve_history_but_cannot_certify_a_method(env, reviewed_cases):
    methods, p, ids = propose(env)
    for i, rid in enumerate(ids):
        record_trial(methods, identifier=p["id"], revision=p["revision"], trial_id=f"review-{i}",
                     result_id=rid, passed=True, environment=p["environment"], verification="Independent replay")
    with methods.engine.db.connect(write=True) as conn:
        # Recreate an old database in which a keyword match immediately activated the method.
        for i, prefix in enumerate(("auto-seed:", "auto-task:")):
            if i >= reviewed_cases:
                conn.execute("UPDATE mind_procedure_trials SET id=? WHERE id=?", (prefix + str(i), f"review-{i}"))
            else:
                conn.execute("INSERT INTO mind_procedure_trials SELECT scope,?,procedure_id,revision,case_id,data "
                             "FROM mind_procedure_trials WHERE id=?", ("auto-run:" + str(i), f"review-{i}"))
        before = conn.execute("SELECT * FROM mind_procedure_trials ORDER BY id").fetchall()
        recheck_legacy_trials(methods.engine, conn)
        recheck_legacy_trials(methods.engine, conn)
        assert conn.execute("SELECT * FROM mind_procedure_trials ORDER BY id").fetchall() == before
        active = reviewed_cases == 2
        assert methods.get(conn, p["id"])["status"] == ("active" if active else "candidate")
        row = conn.execute("SELECT status FROM records WHERE json_extract(data,'$.attributes.procedure_id')=?",
                           (p["id"],)).fetchone()
        assert row[0] == ("active" if active else "unverified")
    assert methods.read(identifier=p["id"])["procedures"][0]["executable"] is active


def test_queued_method_replay_and_source_correction_are_fenced(env):
    mind, _, _, _, initial = env
    methods, p, ids = propose(env)
    class Reviewer:
        def structured(self, name, schema, system, context, **kwargs):
            assert name == "replay_procedure" and len(context["cases"]) == 2
            return schema.model_validate({"cases": [{"result_id": c["result_id"], "applied": True, "passed": True, "reason": "Actual receipt meets criteria"} for c in context["cases"]]}), {"provider": "deepseek", "reasoning": "high"}
    apply = prepare_replay(mind.engine, {"scope": mind.scope.model_dump(), "id": p["id"], "revision": p["revision"]}, Reviewer())
    with mind.engine.db.connect(write=True) as conn:
        apply(conn)
        rid = mind._evidence(conn, [initial])[0]["record_id"]
    assert methods.read(identifier=p["id"])["procedures"][0]["executable"]
    mind.engine.revise(rid, RevisionInput(command_id="correct-source", expected_revision=1, action="correct", content="The original method had a failed assumption", reason="Sourced correction"))
    assert not methods.read(identifier=p["id"])["procedures"][0]["executable"]
    with mind.engine.db.connect(write=True) as conn, pytest.raises(Conflict):
        apply(conn)

def test_conflict_job_rechecks_model_seen_target_at_commit(tmp_path, monkeypatch):
    from eventmem.core import Engine
    engine = Engine(tmp_path / "conflict")
    scope = Scope(project="synthetic-conflict")
    def source(key, text):
        sid = engine.receive(SourceInput(namespace="conflict-test", key=key, text=text, scope=scope))["id"]
        return engine.source(sid)["record_ids"][0]
    target = source("target", "Launch status pending")
    candidate = source("candidate", "Launch status complete")
    def model(_provider, role, _instruction, payload):
        assert role == "conflict" and target in {item["id"] for item in payload["existing"]}
        return {"relations": [{"id": target, "relation": "refutes", "reason": "Model saw pending"}]}
    monkeypatch.setattr(Providers, "json", model)
    job = {"kind": "conflict", "payload": json.dumps({"record_id": candidate})}
    stale_apply = Worker(engine).prepare(job)
    engine.revise(target, RevisionInput(expected_revision=1, command_id="correct-target", action="correct", content="Launch status complete"))
    with engine.db.connect(write=True) as conn:
        with pytest.raises(Conflict, match="evidence changed"):
            stale_apply(conn)
        assert not conn.execute("SELECT 1 FROM relations WHERE subject=? AND object=?", (candidate, target)).fetchone()
    current_apply = Worker(engine).prepare(job)
    with engine.db.connect(write=True) as conn:
        current_apply(conn)
        assert conn.execute("SELECT predicate FROM relations WHERE subject=? AND object=?", (candidate, target)).fetchone()[0] == "refutes"

def test_inferred_graph_refutation_reviews_method_once(env):
    mind, _, source, _, _ = env
    methods, method, outcomes = propose(env)
    graph = MemoryContinuity(mind).graph
    class Reviewer:
        def structured(self, name, schema, system, context, **kwargs):
            return schema.model_validate({"cases": [{"result_id": case["result_id"], "applied": True, "passed": True,
                "reason": "Earlier outcome passed"} for case in context["cases"]]}), {"provider": "synthetic"}
    for index, result_id in enumerate(outcomes):
        record_trial(methods, identifier=method["id"], revision=method["revision"], trial_id=f"initial-{index}",
            result_id=result_id, passed=True, environment=method["environment"], verification="Host verified independent case")
    assert methods.read(identifier=method["id"])["procedures"][0]["executable"]
    queued_apply = prepare_replay(mind.engine, {"scope": mind.scope.model_dump(), "id": method["id"],
        "revision": method["revision"]}, Reviewer())
    contrary_source = source("new-method-counterexample")
    with mind.engine.db.connect(write=True) as conn:
        rid = conn.execute("SELECT id FROM records WHERE json_extract(data,'$.attributes.procedure_id')=?", (method["id"],)).fetchone()[0]
        refuter = mind._evidence(conn, [contrary_source])[0]["record_id"]
        refs = mind._evidence(conn, [contrary_source])
        proposal = GraphAssessment(edges=[GraphEdge(subject=refuter, object=rid, relation="refutes",
            evidence_ids=[contrary_source], reason="Model proposes a possible counterexample")])
        thought = GraphAssessment(edges=[proposal.edges[0].model_copy(update={"basis": "internal_thought"})])
        graph.apply(conn, thought, refs, "unverified-thought", {})
        assert methods.get(conn, method["id"])["status"] == "active"
        graph.apply(conn, proposal, refs, "assessment-1", {})
        first = mind.engine._get(conn, rid)
        assert first["status"] == "unverified"
        with pytest.raises(Conflict, match="needs review"):
            queued_apply(conn)
    pending = methods.read(identifier=method["id"])["procedures"][0]
    assert pending["status"] == "needs_review" and not pending["executable"]
    reviewed = MemoryContinuity(mind).ingest({"id": "reviewed-case", "kind": "task-result", "task_id": "reviewed-case",
        "at": mind.clock(), "text": "Host replayed the counterexample conditions", "verified": True})
    record_trial(methods, identifier=method["id"], revision=method["revision"], trial_id="reviewed-counterexample",
        result_id=reviewed["id"], passed=True, environment=method["environment"],
        verification="Host checked the new conditions")
    with mind.engine.db.connect(write=True) as conn:
        with pytest.raises(Conflict, match="Procedure changed during replay"):
            queued_apply(conn)
        before = mind.engine._get(conn, rid)["revision"]
        repeated = GraphAssessment(edges=[proposal.edges[0].model_copy(update={"reason": "Same source, paraphrased model claim"})])
        graph.apply(conn, repeated, refs, "assessment-2", {})
        assert mind.engine._get(conn, rid)["revision"] == before
    assert methods.read(identifier=method["id"])["procedures"][0]["executable"]

def test_background_model_slots_are_shared_and_foreground_bypasses(env):
    mind, _, _, _, _ = env
    provider = SimpleNamespace(engine=mind.engine, background=True)
    barrier, release = threading.Barrier(3), threading.Event()
    def hold():
        with model_slot(provider, "background-test"):
            barrier.wait(timeout=5)
            release.wait(5)
    with ThreadPoolExecutor(max_workers=2) as pool:
        futures = [pool.submit(hold) for _ in range(2)]
        barrier.wait(timeout=5)
        try:
            with pytest.raises(RuntimeError, match="capacity"):
                with model_slot(provider, "third-background"):
                    pass
            with model_slot(SimpleNamespace(engine=mind.engine, background=False), "foreground", default="foreground") as lease:
                assert lease is not None and lease.lane == "foreground"
        finally:
            release.set()
        for f in futures:
            f.result()
    with mind.engine.db.connect() as conn:
        assert conn.execute("SELECT COUNT(*) FROM mind_model_leases").fetchone()[0] == 0


def test_plain_chat_delivery_is_rejected_as_procedure_outcome(env):
    mind, _, _, _, initial = env
    memory = MemoryContinuity(mind)
    memory.configure({"procedure_learning": True})
    delivery = memory.ingest({
        "id": "delivery-chat-1", "kind": "delivery", "delivery_id": "deliv-1",
        "state": "accepted", "message_id": "msg-1", "at": mind.clock(),
        "text": "普通聊天回复已送达",
    })
    methods = Procedures(mind)
    with mind.engine.db.connect(write=True) as conn:
        refs = mind._evidence(conn, [initial])
        with pytest.raises(Conflict, match="verified result"):
            methods.propose(conn, {
                "key": "chat-sop", "title": "闲聊回应流程", "applicable_when": "日常聊天",
                "steps": ["回复一句话"], "tools": [], "environment": {},
                "success_criteria": "收到 accepted 回执", "evidence_ids": [initial],
                "result_ids": [delivery["id"]], "reason": "尝试把聊天回执当流程",
            }, "method-chat-1", {"provider": "synthetic"}, refs)


def test_procedure_read_surfaces_older_relevant_candidates_and_preserves_active(env):
    """Older workflow candidates buried behind >12 newer unrelated candidates surface when
    `query` lexically matches `(title, key, applicable_when, tools)`, while `active`
    procedures stay prioritized and read stays strictly read-only."""
    mind, _, _, clock, initial = env
    memory = MemoryContinuity(mind)
    memory.configure({"procedure_learning": True})
    mind.engine.settings("execution_environment", {})
    methods = Procedures(mind)

    def make_result(idx, text):
        clock[0] += timedelta(minutes=1)
        return memory.ingest({
            "id": f"work:surf-{idx}:result", "kind": "task-result", "task_id": f"surf-{idx}",
            "at": mind.clock(), "text": text, "verified": True, "operation_status": "completed",
        })

    # 1. One older active procedure (created earliest)
    r_act1 = make_result(1, "Completed synthetic invoice export one")
    r_act2 = make_result(2, "Completed synthetic invoice export two")
    with mind.engine.db.connect(write=True) as conn:
        refs = mind._evidence(conn, [initial])
        active_proc = methods.propose(conn, {
            "key": "invoice-export", "title": "Synthetic invoice export",
            "applicable_when": "exporting monthly invoice CSV", "steps": ["Load rows", "Write CSV"],
            "tools": ["python"], "environment": {}, "success_criteria": "Valid CSV file",
            "evidence_ids": [initial], "result_ids": [r_act1["id"], r_act2["id"]],
            "reason": "Verified invoice export workflow",
        }, "cmd-active-1", {"provider": "synthetic"}, refs)
    record_trial(methods, identifier=active_proc["id"], revision=active_proc["revision"],
                 trial_id="t-act-1", result_id=r_act1["id"], passed=True,
                 environment={}, verification="Synthetic review")
    record_trial(methods, identifier=active_proc["id"], revision=active_proc["revision"],
                 trial_id="t-act-2", result_id=r_act2["id"], passed=True,
                 environment={}, verification="Synthetic review")

    # 2. Two older genuine workflow candidates (one English, one Chinese)
    r_old_en = make_result(3, "Audited synthetic telemetry schema with sqlite")
    r_old_zh = make_result(4, "整理季度排版周报并核对指标口径")
    with mind.engine.db.connect(write=True) as conn:
        refs = mind._evidence(conn, [initial])
        old_en = methods.propose(conn, {
            "key": "telemetry-schema-audit", "title": "Telemetry schema audit",
            "applicable_when": "verifying sqlite telemetry schema drift",
            "steps": ["Inspect columns", "Compare snapshot"], "tools": ["sqlite3"],
            "environment": {}, "success_criteria": "Schema diff verified",
            "evidence_ids": [initial], "result_ids": [r_old_en["id"]],
            "reason": "Reusable schema audit workflow",
        }, "cmd-old-en", {"provider": "synthetic"}, refs)
        clock[0] += timedelta(minutes=1)
        old_zh = methods.propose(conn, {
            "key": "weekly-layout-check", "title": "季度周报排版核对",
            "applicable_when": "整理周报并核对指标口径与排版",
            "steps": ["核对口径", "检查排版"], "tools": ["docx"],
            "environment": {}, "success_criteria": "指标与排版无误",
            "evidence_ids": [initial], "result_ids": [r_old_zh["id"]],
            "reason": "可复用排版核对流程",
        }, "cmd-old-zh", {"provider": "synthetic"}, refs)

    # 3. Bury all three behind 15 newer unrelated candidates
    for idx in range(15):
        res = make_result(10 + idx, f"Unrelated synthetic note {idx}")
        with mind.engine.db.connect(write=True) as conn:
            refs = mind._evidence(conn, [initial])
            methods.propose(conn, {
                "key": f"unrelated-note-{idx}", "title": f"Unrelated doodle {idx}",
                "applicable_when": f"casual doodle number {idx}",
                "steps": [f"Draft note {idx}"], "tools": [], "environment": {},
                "success_criteria": "Note written",
                "evidence_ids": [initial], "result_ids": [res["id"]],
                "reason": "Unrelated recent candidate",
            }, f"cmd-unrel-{idx}", {"provider": "synthetic"}, refs)

    # Empty query: active procedure is still preserved at slot 0; buried older candidates fall outside top 12.
    plain = methods.read(query="", limit=12)
    assert plain["selection"] == "DeepSeek assesses applicability; this read grants no action"
    assert len(plain["procedures"]) == 12
    assert plain["procedures"][0]["id"] == active_proc["id"]
    assert plain["procedures"][0]["status"] == "active"
    plain_ids = {p["id"] for p in plain["procedures"]}
    assert old_en["id"] not in plain_ids and old_zh["id"] not in plain_ids

    # English query surfaces the buried telemetry candidate while preserving active_proc at slot 0.
    en_view = methods.read(query="Finished sqlite3 telemetry schema drift check", limit=12)
    assert en_view["selection"] == "DeepSeek assesses applicability; this read grants no action"
    assert len(en_view["procedures"]) == 12
    assert en_view["procedures"][0]["id"] == active_proc["id"]
    assert en_view["procedures"][1]["id"] == old_en["id"]
    assert all("score" not in p and "relevance" not in p for p in en_view["procedures"])

    # Chinese query surfaces the buried Chinese candidate while preserving active_proc at slot 0.
    zh_view = methods.read(query="刚做完季度周报排版与指标口径核对", limit=12)
    assert len(zh_view["procedures"]) == 12
    assert zh_view["procedures"][0]["id"] == active_proc["id"]
    assert zh_view["procedures"][1]["id"] == old_zh["id"]


def test_reviewing_result_covers_exploration_result_and_plan_review_and_builds_compact_query():
    """`exploration-result` and `plan-review` set `reviewing_result=True` in `appraisal_context`
    and `_procedure_read_query` extracts compact task/plan queries only on result turns."""
    from kin_mind.appraisal import _procedure_read_query

    candidate = {
        "id": "procedure_test_1",
        "key": "report-audit",
        "title": "Synthetic report audit",
        "revision": 1,
        "status": "candidate",
        "executable": False,
        "applicable_when": "auditing synthetic reports",
        "steps": ["Read input", "Verify output"],
        "tools": ["python"],
        "environment": {},
        "success_criteria": "Verified output",
        "counterexamples": [],
        "result_ids": ["work:w1:t1"],
        "updated_at": "2026-12-01T08:00:00+00:00",
    }

    for stim in ("runtime-result", "creation-result", "exploration-result", "plan-review"):
        projected = appraisal_context({
            "stimulus": stim,
            "autonomy_context": {"plans": {"plans": []}, "procedures": {"procedures": [candidate]}},
            "new_evidence": [],
        })
        proc = projected["autonomy_context"]["procedures"]["procedures"][0]
        assert proc["result_ids"] == ["work:w1:t1"], f"{stim} must expose candidate result_ids"
        assert proc["steps"] == ["Read input", "Verify output"], f"{stim} must expose candidate steps"

    # Merged batch carrying an exploration-result or internal-plan-review host_event also sets reviewing_result=True
    for host_event in ("task-result", "exploration-result", "internal-plan-review"):
        merged = appraisal_context({
            "stimulus": "internal-batch",
            "autonomy_context": {"plans": {"plans": []}, "procedures": {"procedures": [candidate]}},
            "new_evidence": [{"id": "src_1", "metadata": {"host_event": host_event}, "text": "Synthetic result"}],
        })
        assert merged["autonomy_context"]["procedures"]["procedures"][0]["result_ids"] == ["work:w1:t1"]

    # Non-result idle-review keeps candidate compact (detail_tool only, no result_ids/steps)
    idle = appraisal_context({
        "stimulus": "idle-review",
        "autonomy_context": {"plans": {"plans": []}, "procedures": {"procedures": [candidate]}},
        "new_evidence": [{"id": "src_idle", "metadata": {"host_event": "internal-idle-review"}, "text": "idle"}],
    })
    idle_proc = idle["autonomy_context"]["procedures"]["procedures"][0]
    assert "result_ids" not in idle_proc and "steps" not in idle_proc
    assert idle_proc["detail_tool"] == "read_procedure_memory"

    # Compact query helper: empty on idle/plain chat (KV-cache friendly), populated on result/plan reviews.
    assert _procedure_read_query("idle-review", {"idle-review"}, [{"metadata": {"host_event": "internal-idle-review"}, "text": "idle"}]) == ""
    assert _procedure_read_query("interaction-batch", {"interaction-batch"}, [{"metadata": {"host_event": "message"}, "text": "Synthetic greeting"}]) == ""

    q_task = _procedure_read_query(
        "interaction-batch",
        {"interaction-batch"},
        [
            {"metadata": {"host_event": "message"}, "text": "Unrelated chat text"},
            {"metadata": {"host_event": "task-result"}, "text": json.dumps({"label": "Telemetry schema audit", "text": "Verified sqlite columns"})},
        ],
    )
    assert "Telemetry schema audit" in q_task and "Unrelated chat text" not in q_task

    q_plan = _procedure_read_query(
        "plan-review",
        {"plan-review"},
        [{"metadata": {"host_event": "internal-plan-review"}, "text": json.dumps({"kind": "plan-review", "reason": "step completed"})}],
        shown_plans={"plans": [{
            "id": "plan_1", "goal": "Quarterly layout verification",
            "steps": [{"id": "s1", "state": "completed", "goal": "Check formatting", "receipts": [{"summary": "Verified docx layout"}]}],
        }]},
        plan_targets=[{"event_id": "ev_1", "plan_id": "plan_1"}],
    )
    assert "Quarterly layout verification" in q_plan and "Verified docx layout" in q_plan


def test_rejected_not_applied_outcome_blocks_alternate_internal_ids(env, tmp_path):
    """After a result is rejected (`applied=False`), attempting to resubmit the same receipt via
    any alternate valid internal ID — hashed `runtime_<digest>`, an `artifact-created` event
    pointing to the same `task-result`, or `plan_run` id vs `<run_id>:result` in either direction —
    is blocked and never enqueues a replay job."""
    from eventmem.core.db import digest
    from kin_mind.decision_context import appraisal_procedure
    from test_autonomous_plans import create as create_plan, decide as decide_plan

    mind, plans, source, clock, initial = env
    memory = MemoryContinuity(mind)
    memory.configure({
        "records": True, "semantic": True, "autonomous_plans": True,
        "creative_execution": True, "procedure_learning": True,
    })
    mind.engine.settings("execution_environment", {})
    methods = Procedures(mind)
    scope_key = mind.scope.key()

    case1 = memory.ingest({
        "id": "work:alt-1", "kind": "task-result", "task_id": "alt-1",
        "at": mind.clock(), "text": "Executed synthetic checklist case 1.",
        "verified": True, "operation_status": "completed",
    })
    other = memory.ingest({
        "id": "work:other", "kind": "task-result", "task_id": "other",
        "at": mind.clock(), "text": "Only checked index; did not apply checklist.",
        "verified": True, "operation_status": "completed",
    })
    art_file = tmp_path / "other.md"
    art_file.write_text("Synthetic output artifact for other task.\n", encoding="utf-8")
    art_other = memory.ingest({
        "id": "art:other", "kind": "artifact-created", "task_id": "other",
        "at": mind.clock(), "text": "Synthetic output artifact for other task.",
        "artifact": {"artifact_id": "art-other-1", "path": str(art_file)},
    })
    hashed_other = "runtime_" + digest([scope_key, "work:other"])[:32]
    hashed_art_other = "runtime_" + digest([scope_key, "art:other"])[:32]
    assert other["id"] == hashed_other
    assert art_other["id"] == hashed_art_other

    with mind.engine.db.connect() as conn:
        assert methods.outcome(conn, "work:other") == methods.outcome(conn, hashed_other)
        assert methods.outcome(conn, "work:other") == methods.outcome(conn, "art:other")
        assert methods.outcome(conn, "work:other") == methods.outcome(conn, hashed_art_other)

    base_fields = {
        "key": "alt-id-blocking-method",
        "title": "Synthetic alt-id checklist",
        "applicable_when": "verifying synthetic checklist items",
        "steps": ["Inspect rows", "Confirm counts"],
        "tools": ["python"],
        "environment": {},
        "success_criteria": "Counts match",
        "counterexamples": [],
    }
    with mind.engine.db.connect(write=True) as conn:
        refs = mind._evidence(conn, [initial])
        proc = methods.propose(conn, {
            **base_fields, "evidence_ids": [initial], "result_ids": [case1["id"]],
            "reason": "Initial verified case",
        }, "alt-cmd-1", {"provider": "synthetic"}, refs)

    # Reject raw `work:other` as applied=False.
    rejected = review_additional_case(methods, proc, "work:other", applied=False)
    assert rejected["status"] == "candidate"
    assert rejected["result_ids"] == [case1["id"]]
    assert rejected["not_applied_result_ids"] == ["work:other"]
    assert rejected["not_applied_outcomes"] == [{"case_id": "other", "source_id": other["source_id"]}]
    shown = appraisal_procedure(rejected, reviewing_result=True)
    assert shown["result_ids"] == [case1["id"]]
    assert "not_applied_outcomes" not in shown and "not_applied_result_ids" not in shown

    def replay_job_count(conn, pid):
        return conn.execute(
            "SELECT COUNT(*) FROM jobs WHERE kind='procedure_replay' AND json_extract(payload,'$.id')=?",
            (pid,),
        ).fetchone()[0]

    # Every alternate ID for `work:other` must be blocked both alone (Conflict) and alongside case1 (no-op).
    with mind.engine.db.connect(write=True) as conn:
        refs = mind._evidence(conn, [initial])
        jobs_before = replay_job_count(conn, rejected["id"])
        for idx, alt_id in enumerate((hashed_other, "art:other", hashed_art_other)):
            with pytest.raises(Conflict, match="verified result"):
                methods.propose(conn, {
                    **base_fields, "id": rejected["id"], "expected_revision": rejected["revision"],
                    "evidence_ids": [initial], "result_ids": [alt_id],
                    "reason": f"Attempt solo resubmission via {alt_id}",
                }, f"alt-solo-{idx}", {"provider": "synthetic"}, refs)
            noop = methods.propose(conn, {
                **base_fields, "id": rejected["id"], "expected_revision": rejected["revision"],
                "evidence_ids": [initial], "result_ids": [case1["id"], alt_id],
                "reason": f"Attempt paired resubmission via {alt_id}",
            }, f"alt-pair-{idx}", {"provider": "synthetic"}, refs)
            assert noop["revision"] == rejected["revision"]
            assert noop["result_ids"] == [case1["id"]]
        assert replay_job_count(conn, rejected["id"]) == jobs_before

    # Also test `plan_run` id (`run2`) vs its completion event (`run2 + ":result"` & hashed form),
    # and the reverse direction (`run3 + ":result"` rejected -> `run3` blocked).
    def make_completed_run(tag):
        res_src = source(f"alt-run-{tag}")
        decide_plan(env, create_plan(env, actor="create", key=f"alt-plan-{tag}"))
        claimed = plans.claim("create", f"worker-{tag}")["run"]
        plans.settle(
            claimed["id"], f"worker-{tag}", claimed["fence"],
            state="completed", result={"verified": True, "source_id": res_src, "summary": f"run {tag} done"},
        )
        raw_result_id = claimed["id"] + ":result"
        completion = memory.ingest({
            "id": raw_result_id, "kind": "task-result", "task_id": claimed["id"],
            "at": mind.clock(), "verified": True, "operation_status": "completed",
            "text": f"Completed plan run {tag} without using checklist.",
        })
        return claimed["id"], raw_result_id, completion["id"]

    run2, run2_result, hashed_run2_result = make_completed_run("two")
    assert hashed_run2_result == "runtime_" + digest([scope_key, run2_result])[:32]
    with mind.engine.db.connect() as conn:
        assert methods.outcome(conn, run2) == methods.outcome(conn, run2_result)
        assert methods.outcome(conn, run2) == methods.outcome(conn, hashed_run2_result)

    rejected2 = review_additional_case(methods, rejected, run2, applied=False)
    assert rejected2["result_ids"] == [case1["id"]]
    assert set(rejected2["not_applied_result_ids"]) == {"work:other", run2}
    with mind.engine.db.connect(write=True) as conn:
        refs = mind._evidence(conn, [initial])
        jobs_before = replay_job_count(conn, rejected2["id"])
        for idx, alt_id in enumerate((run2_result, hashed_run2_result)):
            with pytest.raises(Conflict, match="verified result"):
                methods.propose(conn, {
                    **base_fields, "id": rejected2["id"], "expected_revision": rejected2["revision"],
                    "evidence_ids": [initial], "result_ids": [alt_id],
                    "reason": f"Attempt solo run2 alias {alt_id}",
                }, f"alt-run2-solo-{idx}", {"provider": "synthetic"}, refs)
            noop = methods.propose(conn, {
                **base_fields, "id": rejected2["id"], "expected_revision": rejected2["revision"],
                "evidence_ids": [initial], "result_ids": [case1["id"], alt_id],
                "reason": f"Attempt paired run2 alias {alt_id}",
            }, f"alt-run2-pair-{idx}", {"provider": "synthetic"}, refs)
            assert noop["revision"] == rejected2["revision"]
            assert noop["result_ids"] == [case1["id"]]
        assert replay_job_count(conn, rejected2["id"]) == jobs_before

    # Reverse direction: reject `run3:result`, then attempt to resubmit `run3` (and hashed form).
    run3, run3_result, hashed_run3_result = make_completed_run("three")
    rejected3 = review_additional_case(methods, rejected2, run3_result, applied=False)
    assert rejected3["result_ids"] == [case1["id"]]
    with mind.engine.db.connect(write=True) as conn:
        refs = mind._evidence(conn, [initial])
        jobs_before = replay_job_count(conn, rejected3["id"])
        for idx, alt_id in enumerate((run3, hashed_run3_result)):
            with pytest.raises(Conflict, match="verified result"):
                methods.propose(conn, {
                    **base_fields, "id": rejected3["id"], "expected_revision": rejected3["revision"],
                    "evidence_ids": [initial], "result_ids": [alt_id],
                    "reason": f"Attempt solo {alt_id} after run3:result rejected",
                }, f"alt-run3-solo-{idx}", {"provider": "synthetic"}, refs)
            noop = methods.propose(conn, {
                **base_fields, "id": rejected3["id"], "expected_revision": rejected3["revision"],
                "evidence_ids": [initial], "result_ids": [case1["id"], alt_id],
                "reason": f"Attempt paired {alt_id} after run3:result rejected",
            }, f"alt-run3-pair-{idx}", {"provider": "synthetic"}, refs)
            assert noop["revision"] == rejected3["revision"]
            assert noop["result_ids"] == [case1["id"]]
        assert replay_job_count(conn, rejected3["id"]) == jobs_before

    # Submitting a genuinely new verified case alongside rejected alternate IDs strips only the
    # rejected alternates, preserves `not_applied_*`, and graduates cleanly to `active`.
    case2 = memory.ingest({
        "id": "work:alt-2", "kind": "task-result", "task_id": "alt-2",
        "at": mind.clock(), "text": "Executed synthetic checklist case 2.",
        "verified": True, "operation_status": "completed",
    })
    with mind.engine.db.connect(write=True) as conn:
        refs = mind._evidence(conn, [initial])
        updated = methods.propose(conn, {
            **base_fields, "id": rejected3["id"], "expected_revision": rejected3["revision"],
            "evidence_ids": [initial],
            "result_ids": [case1["id"], case2["id"], hashed_other, run2_result, run3],
            "reason": "Second genuine case plus stale rejected aliases",
        }, "alt-cmd-graduate", {"provider": "synthetic"}, refs)
        assert updated["result_ids"] == [case1["id"], case2["id"]]
        assert set(updated["not_applied_result_ids"]) == {"work:other", run2, run3_result}
        assert len(updated["not_applied_outcomes"]) == 3
        job = conn.execute(
            "SELECT payload FROM jobs WHERE kind='procedure_replay' AND json_extract(payload,'$.id')=? "
            "AND json_extract(payload,'$.revision')=?",
            (updated["id"], updated["revision"]),
        ).fetchone()
        assert job is not None

    class GradReviewer:
        def structured(self, name, schema, system, context, **kwargs):
            assert {c["result_id"] for c in context["cases"]} == {case1["id"], case2["id"]}
            return schema.model_validate({"cases": [
                {"result_id": c["result_id"], "applied": True, "passed": True, "reason": "Verified genuine case"}
                for c in context["cases"]
            ]}), {"provider": "synthetic"}

    apply_grad = prepare_replay(mind.engine, json.loads(job[0]), GradReviewer())
    with mind.engine.db.connect(write=True) as conn:
        apply_grad(conn)
        final_proc = methods.get(conn, updated["id"])
        assert final_proc["status"] == "active"
        assert methods.require_current(conn, updated["id"])["status"] == "active"
