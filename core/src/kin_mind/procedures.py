"""Methods learned from outcomes, with independent replay and freshness gates."""
import json

from eventmem.core.db import Conflict, Missing, digest, dumps
from eventmem.core.models import RecordInput

from . import evidence_refs
from .autonomy_models import ProcedureCandidate


def _env_compatible(declared, actual):
    """Subset compatibility: an environment-agnostic procedure (`{}`) matches any execution environment,
    and declared dependencies must match current values exactly."""
    return not any((actual or {}).get(k) != v for k, v in (declared or {}).items())


class Procedures:
    def __init__(self, mind):
        self.mind, self.engine, self.scope = mind, mind.engine, mind.scope.key()

    def get(self, conn, identifier):
        row = conn.execute("SELECT data FROM mind_procedures WHERE scope=? AND id=?", (self.scope, identifier)).fetchone()
        if not row:
            raise Missing("Procedure is missing or outside this scope")
        return json.loads(row[0])

    def _save(self, conn, procedure):
        for row in conn.execute("SELECT data FROM records WHERE scope=? AND deleted=0 AND status IN ('active','unverified') "
                                "AND json_extract(data,'$.attributes.procedure_id')=?", (self.scope, procedure["id"])).fetchall():
            old = json.loads(row[0])
            old["status"] = "superseded"
            self.engine._save_revision(conn, old, "procedure-revision", "A new method revision awaits validation")
        procedure["updated_at"] = self.mind.clock()
        conn.execute("INSERT INTO mind_procedures VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET "
                     "revision=excluded.revision,status=excluded.status,updated_at=excluded.updated_at,data=excluded.data",
                     (procedure["id"], self.scope, procedure["revision"], procedure["status"], procedure["updated_at"],
                      dumps(evidence_refs.as_stored(conn, self.scope, "mind_procedures", procedure))))
        conn.execute("INSERT INTO mind_procedure_history VALUES(?,?,?)", (procedure["id"], procedure["revision"],
                                                                          dumps(evidence_refs.as_stored(conn, self.scope, "mind_procedure_history", procedure))))
        refs = procedure["evidence"]
        # Every rule revision has its own ordinary procedure record. Candidates
        # remain unverified; current execution goes through require_current().
        rid = "mem_" + digest([procedure["id"], procedure["revision"]])[:32]
        self.engine._insert(conn, RecordInput(id=rid, scope=self.mind.scope, kind="procedure",
            title=procedure["title"], content=dumps({k: procedure[k] for k in ("applicable_when", "steps", "tools", "environment", "success_criteria", "counterexamples")}),
            source_ids=sorted({r["source_id"] for r in refs}), evidence_ids=sorted({r["record_id"] for r in refs}),
            status="active" if procedure["status"] == "active" else "unverified", confirmation="inferred", generated=True,
            attributes={"procedure_id": procedure["id"], "procedure_revision": procedure["revision"], "execution_gate": "read_procedure_memory"}))

    def _case(self, conn, task_id, work_id=None):
        """One case per piece of work: a task that is a plan run counts as its plan, as the plan run
        itself does, so reruns of one step never make two independent cases (K2-16)."""
        if not task_id:
            return work_id
        row = conn.execute("SELECT plan_id FROM mind_plan_runs WHERE scope=? AND id=?", (self.scope, task_id)).fetchone()
        return row[0] if row else work_id or task_id

    def outcome(self, conn, identifier):
        row = conn.execute("SELECT data FROM mind_plan_runs WHERE scope=? AND id=? AND state='completed'", (self.scope, identifier)).fetchone()
        if row:
            data = json.loads(row[0])
            if data.get("result", {}).get("verified") and data.get("actor") != "contact":
                return {"case_id": data["plan_id"], "source_id": data["result"]["source_id"], "external": False}
        if conn.execute("SELECT 1 FROM sqlite_master WHERE name='mind_runtime_events'").fetchone():
            # The model is shown each event's own host id; the table is keyed by the hashed one.
            # Both resolve to the same row, so citing what was shown is not a forged result.
            # Plain message deliveries are casual chat, never repeatable work procedures.
            scoped = "runtime_" + digest([self.scope, identifier])[:32]
            row = conn.execute("SELECT data FROM mind_runtime_events WHERE scope=? AND id IN (?,?) AND kind IN ('task-result','artifact-created')", (self.scope, identifier, scoped)).fetchone()
            if row:
                data = json.loads(row[0])
                work_id = data.get("work_id")
                if data.get("kind") == "artifact-created":
                    completion = conn.execute("SELECT data FROM mind_runtime_events WHERE scope=? AND kind='task-result' "
                        "AND json_extract(data,'$.task_id')=? AND json_extract(data,'$.verified')=1 ORDER BY seq DESC LIMIT 1",
                        (self.scope, data.get("task_id"))).fetchone()
                    if not completion:
                        raise Conflict("Artifact presence alone does not verify a method outcome")
                    data = json.loads(completion[0])
                from .behavior_chain import settled_task
                if (data.get("kind") == "artifact-created" and data.get("artifact", {}).get("artifact_id")) or (
                    data.get("kind") == "task-result" and data.get("verified") is True and settled_task(conn, self.scope, data)):
                    return {"case_id": self._case(conn, data.get("task_id"), data.get("work_id") or work_id) or identifier,
                            "source_id": data["source_id"], "external": False}
        raise Conflict("Method learning requires an actual verified result")

    def propose(self, conn, proposal, command, receipt, allowed):
        from .plans import AutonomousPlans
        prior = conn.execute("SELECT h.data FROM mind_procedure_history h JOIN mind_procedures p ON p.id=h.id "
            "WHERE p.scope=? AND json_extract(h.data,'$.command_id')=? ORDER BY h.revision DESC LIMIT 1",
            (self.scope, command)).fetchone()
        if prior:
            return json.loads(prior[0])
        p = ProcedureCandidate.model_validate(proposal)
        refs = AutonomousPlans(self.mind)._refs(conn, p.evidence_ids, allowed)
        outcomes = [self.outcome(conn, identifier) for identifier in p.result_ids]
        refs += self.mind._evidence(conn, [o["source_id"] for o in outcomes])
        identifier = p.id or "procedure_" + digest([self.scope, p.key])[:32]
        # Revisions use actual document concurrency, rather than comparing body fingerprints.
        old = conn.execute("SELECT data FROM mind_procedures WHERE scope=? AND id=?", (self.scope, identifier)).fetchone()
        if old:
            previous = json.loads(old[0])
            if previous["command_id"] == command:
                return previous
            if p.expected_revision != previous["revision"]:
                raise Conflict("Procedure changed during evaluation", target=identifier,
                               expected=p.expected_revision, actual=previous["revision"])
        version = (json.loads(old[0])["revision"] + 1) if old else 1
        from . import compat
        result = {**p.model_dump(), "id": identifier, "revision": version, "status": "candidate", "evidence": refs,
                  "command_id": command, "receipt": receipt, "outcomes": outcomes,
                  "agent_version": self.mind._load(conn)["agent_version"], "compat": compat.stamp(self.mind, conn)}
        self._save(conn, result)
        if len({o["case_id"] for o in outcomes}) >= 2:
            self.engine.enqueue("procedure_replay", {"scope": self.mind.scope.model_dump(), "id": identifier, "revision": version},
                "procedure-replay:" + identifier + ":" + str(version), conn=conn, priority=120)
        return result

    def require_current(self, conn, identifier, environment=None):
        from .autonomy_schema import enabled
        if not enabled(conn, self.scope, "procedure_learning"):
            raise Conflict("Procedure learning is disabled")
        p = self.get(conn, identifier)
        if p["status"] != "active" or not self.mind._fresh(conn, p["evidence"]):
            raise Conflict("Procedure needs review")
        # A method holds while what decides behaviour is unchanged, not only until the next
        # deployment (K2-16). One recorded before stamps holds; its environment is checked below.
        if p.get("compat"):
            from . import compat
            if not compat.holds(p["compat"], compat.stamp(self.mind, conn)):
                raise Conflict("Procedure environment needs review")
        if environment is None:
            row = conn.execute("SELECT data FROM settings WHERE key='execution_environment'").fetchone()
            environment = json.loads(row[0]) if row else {}
        if not _env_compatible(p.get("environment"), environment):
            raise Conflict("Procedure dependency version changed", target=identifier)
        failures = conn.execute("SELECT data FROM mind_procedure_trials WHERE scope=? AND procedure_id=? AND revision=?", (self.scope, identifier, p["revision"])).fetchall()
        if any(not json.loads(r[0])["passed"] for r in failures):
            raise Conflict("Procedure has a failed counterexample")
        return p

    def _record_trial(self, conn, *, identifier, revision, trial_id, result_id, passed, environment, verification):
        """A replay verdict on one recorded outcome. A replay reads what already happened and never
        repeats an external effect, so it claims no isolation it does not have (K2-16)."""
        p = self.get(conn, identifier)
        if p["revision"] != revision:
            raise Conflict("Trial ran a different method revision", target=identifier,
                           expected=revision, actual=p["revision"])
        outcome = self.outcome(conn, result_id)
        if not _env_compatible(p.get("environment"), environment) or not self.mind._fresh(conn, p["evidence"]):
            raise Conflict("Trial dependencies are no longer current")
        trial = {"passed": passed, "result_id": result_id, "case_id": outcome["case_id"],
                 "verification": verification, "at": self.mind.clock(), "environment": environment}
        old = conn.execute("SELECT data FROM mind_procedure_trials WHERE scope=? AND id=?", (self.scope, trial_id)).fetchone()
        if old:
            previous = json.loads(old[0])
            if any(previous[k] != trial[k] for k in trial if k != "at"):
                raise Conflict("Trial identity cannot be reused")
            return previous
        conn.execute("INSERT INTO mind_procedure_trials VALUES(?,?,?,?,?,?)", (self.scope, trial_id, identifier, revision, outcome["case_id"], dumps(trial)))
        trials = [json.loads(r[0]) for r in conn.execute("SELECT data FROM mind_procedure_trials WHERE scope=? AND procedure_id=? AND revision=?", (self.scope, identifier, revision))]
        status = "needs_review" if any(not t["passed"] for t in trials) else "active" if len({t["case_id"] for t in trials if t["passed"]}) >= 2 else "candidate"
        if status != p["status"]:
            # Validation state is attached to this content revision; the
            # immutable trial ledger preserves each transition and cause.
            p.update(status=status, validated_at=self.mind.clock())
            conn.execute("UPDATE mind_procedures SET status=?,data=? WHERE id=?",
                         (status, dumps(evidence_refs.as_stored(conn, self.scope, "mind_procedures", p)), identifier))
            rid = "mem_" + digest([identifier, revision])[:32]
            record = self.engine._get(conn, rid)
            record["status"] = "active" if status == "active" else "unverified"
            self.engine._save_revision(conn, record, "procedure-validation", "Independent sourced replay: " + status)
        return trial

    def record_plan_outcome(self, conn, run_id, plan, step, run):
        """Auto-record a verified non-contact autonomous plan run as a trial for matching candidate procedures.

        Allows valid `candidate` procedures to graduate cleanly to `active` once >= 2 distinct
        verified cases pass, without weakening freshness, environment, or counterexample gates.
        """
        from .autonomy_schema import enabled
        if not enabled(conn, self.scope, "procedure_learning"):
            return []
        if run.get("actor") == "contact" or run.get("state") != "completed":
            return []
        result = run.get("result") or {}
        if result.get("verified") is not True or not result.get("source_id"):
            return []
        env_row = conn.execute("SELECT data FROM settings WHERE key='execution_environment'").fetchone()
        environment = json.loads(env_row[0]) if env_row else {}
        explicit_ids = set(
            (run.get("decision") or {}).get("procedure_ids")
            or step.get("procedure_ids")
            or plan.get("procedure_ids")
            or ()
        )
        actor = run.get("actor") or step.get("actor") or ""
        goal_text = f"{plan.get('goal') or ''} {step.get('goal') or ''}".casefold()
        recorded = []
        candidates = conn.execute(
            "SELECT data FROM mind_procedures WHERE scope=? AND status='candidate' ORDER BY updated_at DESC",
            (self.scope,),
        ).fetchall()
        for (raw,) in candidates:
            p = json.loads(raw)
            if not _env_compatible(p.get("environment"), environment) or not self.mind._fresh(conn, p.get("evidence") or ()):
                continue
            matched = p["id"] in explicit_ids
            if not matched:
                tools = {str(t).casefold() for t in (p.get("tools") or ()) if isinstance(t, str)}
                matched = bool(actor and actor.casefold() in tools)
            if not matched and goal_text.strip():
                key_words = [
                    w for w in (p.get("key") or "", p.get("title") or "", p.get("applicable_when") or "")
                    if isinstance(w, str) and len(w.strip()) >= 2
                ]
                matched = any(w.strip().casefold() in goal_text for w in key_words)
            if not matched:
                continue
            try:
                # Seed any already-verified distinct prior outcome(s) attached when the candidate was proposed
                # so this second verified plan run can graduate the candidate cleanly to `active`.
                for prior_rid in p.get("result_ids") or ():
                    if prior_rid == run_id:
                        continue
                    try:
                        prior_outcome = self.outcome(conn, prior_rid)
                    except Conflict:
                        continue
                    if prior_outcome["case_id"] == run["plan_id"]:
                        continue
                    self._record_trial(
                        conn,
                        identifier=p["id"],
                        revision=p["revision"],
                        trial_id="auto-seed:" + digest([p["id"], p["revision"], prior_rid])[:32],
                        result_id=prior_rid,
                        passed=True,
                        environment=environment,
                        verification={"method": "autonomous-plan-run-verified", "seed_result_id": prior_rid},
                    )
                trial = self._record_trial(
                    conn,
                    identifier=p["id"],
                    revision=p["revision"],
                    trial_id="auto-run:" + digest([p["id"], p["revision"], run_id])[:32],
                    result_id=run_id,
                    passed=True,
                    environment=environment,
                    verification={
                        "method": "autonomous-plan-run-verified",
                        "plan_id": plan["id"],
                        "step_id": step["id"],
                        "run_id": run_id,
                    },
                )
                recorded.append({"procedure_id": p["id"], "trial": trial})
            except Conflict:
                continue
        return recorded

    def record_task_outcome(self, conn, event_id, event):
        """Auto-record a verified completed worker `task-result` as a trial for matching candidate procedures."""
        from .autonomy_schema import enabled
        if not enabled(conn, self.scope, "procedure_learning"):
            return []
        if event.get("kind") != "task-result" or event.get("verified") is not True:
            return []
        if event.get("operation_status") != "completed" or not event.get("source_id"):
            return []
        env_row = conn.execute("SELECT data FROM settings WHERE key='execution_environment'").fetchone()
        environment = json.loads(env_row[0]) if env_row else {}
        task_text = f"{event.get('label') or ''} {event.get('text') or ''}".casefold()
        if not task_text.strip():
            return []
        task_case = self._case(conn, event.get("task_id"), event.get("work_id")) or event_id
        recorded = []
        candidates = conn.execute(
            "SELECT data FROM mind_procedures WHERE scope=? AND status='candidate' ORDER BY updated_at DESC",
            (self.scope,),
        ).fetchall()
        for (raw,) in candidates:
            p = json.loads(raw)
            if not _env_compatible(p.get("environment"), environment) or not self.mind._fresh(conn, p.get("evidence") or ()):
                continue
            key_words = [
                w for w in (p.get("key") or "", p.get("title") or "", p.get("applicable_when") or "")
                if isinstance(w, str) and len(w.strip()) >= 2
            ]
            if not any(w.strip().casefold() in task_text for w in key_words):
                continue
            try:
                for prior_rid in p.get("result_ids") or ():
                    if prior_rid in {event_id, event.get("id")}:
                        continue
                    try:
                        prior_outcome = self.outcome(conn, prior_rid)
                    except Conflict:
                        continue
                    if prior_outcome["case_id"] == task_case:
                        continue
                    self._record_trial(
                        conn,
                        identifier=p["id"],
                        revision=p["revision"],
                        trial_id="auto-seed:" + digest([p["id"], p["revision"], prior_rid])[:32],
                        result_id=prior_rid,
                        passed=True,
                        environment=environment,
                        verification={"method": "worker-task-verified", "seed_result_id": prior_rid},
                    )
                trial = self._record_trial(
                    conn,
                    identifier=p["id"],
                    revision=p["revision"],
                    trial_id="auto-task:" + digest([p["id"], p["revision"], event_id])[:32],
                    result_id=event_id,
                    passed=True,
                    environment=environment,
                    verification={"method": "worker-task-verified", "task_id": event.get("task_id") or event_id},
                )
                recorded.append({"procedure_id": p["id"], "trial": trial})
            except Conflict:
                continue
        return recorded

    def read(self, query="", identifier=None, *, limit=12, environment=None):
        with self.engine.db.connect() as conn:
            rows = [self.get(conn, identifier)] if identifier else [json.loads(r[0]) for r in conn.execute(
                "SELECT data FROM mind_procedures WHERE scope=? ORDER BY updated_at DESC,id LIMIT ?", (self.scope, min(100, max(1, limit))))]
            # Supply bounded method candidates to DS; no lexical applicability
            # verdict is manufactured here.
            for p in rows:
                try:
                    self.require_current(conn, p["id"], environment)
                    p["executable"] = True
                except Conflict as e:
                    p.update(executable=False, waiting_reason=str(e))
        return {"procedures": rows, "query": query, "selection": "DeepSeek assesses applicability; this read grants no action"}


def prepare_replay(engine, payload, provider=None):
    """Replay separate recorded outcomes; never repeat an external side effect."""
    from pydantic import Field
    from eventmem.core.models import Model, Scope
    from eventmem.core.providers import NotConfigured
    from .appraisal import DeepSeek
    from .autonomy_schema import enabled
    from .state import Mind
    class CaseReview(Model):
        result_id: str
        passed: bool
        reason: str = Field(min_length=1, max_length=1200)
    class ReplayReview(Model):
        cases: list[CaseReview] = Field(min_length=2, max_length=16)
    mind = Mind(engine, Scope.model_validate(payload["scope"]))
    methods = Procedures(mind)
    with engine.db.connect() as conn:
        if not enabled(conn, mind.scope.key(), "procedure_learning"):
            raise NotConfigured("Procedure learning is disabled")
        p = methods.get(conn, payload["id"])
        if p["revision"] != payload["revision"] or not mind._fresh(conn, p["evidence"]):
            raise Conflict("Procedure evidence changed before replay", target=payload["id"],
                           expected=payload["revision"], actual=p["revision"])
        if p["status"] == "needs_review":
            raise Conflict("Procedure needs review before replay", target=p["id"])
        outcomes = {i: methods.outcome(conn, i) for i in p["result_ids"]}
        if len({o["case_id"] for o in outcomes.values()}) < 2:
            raise Conflict("Need independent result cases")
    evidence = [{"result_id": i, **o, "text": engine.source(o["source_id"], content=True).read_text()} for i, o in outcomes.items()]
    provider = provider or DeepSeek.from_engine(engine, role="memoryMaintenance")
    provider.background = True
    provider.timeout = 150
    verdict, receipt = provider.structured("replay_procedure", ReplayReview,
        "逐项用给定的真实结果检验候选方法。核对适用条件、步骤、成功标准、工具/环境版本、失败反例和实际回执；光听起来合理或摘要重复不算通过。每个 result_id 都要有结论。这是隔离回放，只做检验不外发或修改人设，不输出内部推理。",
        {"procedure": p, "cases": evidence},
        judgment={"scope": mind.scope.key(), "type": "procedure-replay", "goal": p["id"],
                  "completion": "每项已记录结果都有独立回放结论",
                  "obligation_version": p["revision"]},
        depends_on=[p["id"], *p["result_ids"], *(e["record_id"] for e in p["evidence"]),
                    *(o["source_id"] for o in outcomes.values())])
    if {c.result_id for c in verdict.cases} != set(outcomes) or len(verdict.cases) != len(outcomes):
        raise Conflict("Procedure replay omitted or duplicated an outcome")
    def apply(conn):
        current = methods.get(conn, p["id"])
        if current["status"] == "needs_review":
            raise Conflict("Procedure needs review before replay", target=p["id"])
        if current != p or not mind._fresh(conn, p["evidence"]):
            raise Conflict("Procedure changed during replay", target=p["id"],
                           expected=p["revision"], actual=current["revision"])
        # A review transition can change status without changing method content.
        # Reject any verdict prepared before that transition.
        for c in verdict.cases:
            methods._record_trial(conn, identifier=p["id"], revision=p["revision"], trial_id=digest([p["id"], p["revision"], c.result_id]),
                result_id=c.result_id, passed=c.passed, environment=p["environment"],
                verification={"reason": c.reason, "decision_receipt": receipt, "method": "independent-recorded-outcome-replay"})
    return apply


def invalidate_source(engine, conn, record):
    if not conn.execute("SELECT 1 FROM sqlite_master WHERE name='mind_procedures'").fetchone():
        return
    # Preserve content and trial history; current execution must revalidate.
    changed = conn.execute("UPDATE mind_procedures SET status='needs_review',data=json_set(data,'$.status','needs_review','$.invalidation','source-version-changed') "
        "WHERE status IN ('candidate','active') AND EXISTS(SELECT 1 FROM json_each(mind_procedures.data,'$.evidence') e "
        "WHERE json_extract(e.value,'$.record_id')=? AND json_extract(e.value,'$.revision')<>?) RETURNING id", (record["id"], record["revision"])).fetchall()
    for method in changed:
        for row in conn.execute("SELECT data FROM records WHERE deleted=0 AND status='active' AND json_extract(data,'$.attributes.procedure_id')=?", (method[0],)).fetchall():
            derived = json.loads(row[0])
            derived["status"] = "unverified"
            engine._save_revision(conn, derived, "procedure-invalidated", "Underlying evidence changed")


def invalidate_relation(engine, conn, scope, record_ids, relation_id):
    """A new inferred counterexample requires review, not a failed trial."""
    if not conn.execute("SELECT 1 FROM sqlite_master WHERE name='mind_procedures'").fetchone():
        return
    for rid in set(record_ids):
        row = conn.execute("SELECT json_extract(data,'$.attributes.procedure_id') AS method, "
                           "json_extract(data,'$.attributes.procedure_revision') AS revision "
                           "FROM records WHERE id=? AND scope=? AND kind='procedure' "
                           "AND status IN ('active','unverified') AND deleted=0", (rid, scope)).fetchone()
        if not row or not row["method"]:
            continue
        changed = conn.execute("UPDATE mind_procedures SET status='needs_review', "
            "data=json_set(data,'$.status','needs_review','$.invalidation','inferred-refutes','$.review_relation_id',?) "
            "WHERE scope=? AND id=? AND revision=? AND status IN ('candidate','active') RETURNING id",
            (relation_id, scope, row["method"], row["revision"])).fetchone()
        if not changed:
            continue
        for active in conn.execute("SELECT data FROM records WHERE id=? AND status='active' AND deleted=0", (rid,)).fetchall():
            derived = json.loads(active[0])
            derived["status"] = "unverified"
            engine._save_revision(conn, derived, "procedure-invalidated", "Inferred counterexample needs review")
