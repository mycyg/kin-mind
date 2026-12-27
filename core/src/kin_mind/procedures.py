"""Methods learned from outcomes, with independent replay and freshness gates."""
import json

from eventmem.core.db import Conflict, Missing, digest, dumps
from eventmem.core.models import RecordInput

from . import evidence_refs
from .autonomy_models import ProcedureCandidate

_METHOD_FIELDS = ("applicable_when", "steps", "tools", "environment", "success_criteria", "counterexamples")
_PROCEDURE_STOP_TERMS = frozenset({
    "the", "and", "for", "with", "that", "this", "from", "into", "when", "then",
    "are", "was", "were", "has", "have", "had", "not", "but", "all", "can",
})


def _procedure_terms(text):
    if not isinstance(text, str) or not text.strip():
        return set()
    from .graph import query_terms
    raw = query_terms(text, limit=64)
    filtered = {t for t in raw if len(t) >= 2 and t not in _PROCEDURE_STOP_TERMS}
    return filtered or set(raw)


def _procedure_overlap(procedure, query_term_set):
    fields = " ".join((
        str(procedure.get("title") or ""),
        str(procedure.get("key") or ""),
        str(procedure.get("applicable_when") or ""),
        " ".join(t for t in (procedure.get("tools") or ()) if isinstance(t, str)),
    ))
    return len(query_term_set & _procedure_terms(fields))


def _env_compatible(declared, actual):
    """Subset compatibility: an environment-agnostic procedure (`{}`) matches any execution environment,
    and declared dependencies must match current values exactly."""
    return not any((actual or {}).get(k) != v for k, v in (declared or {}).items())


def _canonical_outcome(outcome):
    if not isinstance(outcome, dict):
        return None
    case_id = outcome.get("case_id")
    source_id = outcome.get("source_id")
    if not isinstance(case_id, str) or not case_id or not isinstance(source_id, str) or not source_id:
        return None
    return {"case_id": case_id, "source_id": source_id}


def _merge_canonical_outcomes(*groups):
    seen = set()
    merged = []
    for group in groups:
        for item in group or ():
            canon = _canonical_outcome(item)
            if not canon:
                continue
            key = (canon["case_id"], canon["source_id"])
            if key not in seen:
                seen.add(key)
                merged.append(canon)
    return merged


def _trial_status(conn, scope, identifier, revision):
    """Only reviewed outcomes count. Retain old keyword/actor matches as history."""
    cases = set()
    for trial_id, case_id, data in conn.execute(
        "SELECT id,case_id,data FROM mind_procedure_trials WHERE scope=? AND procedure_id=? AND revision=?",
        (scope, identifier, revision),
    ):
        if not json.loads(data)["passed"]:
            return "needs_review"
        if not trial_id.startswith(("auto-seed:", "auto-task:", "auto-run:")):
            cases.add(case_id)
    return "active" if len(cases) >= 2 else "candidate"


def recheck_legacy_trials(engine, conn):
    """Withdraw unsupported activations without discarding the method or its trial history."""
    affected = conn.execute(
        "SELECT DISTINCT p.scope,p.id,p.revision FROM mind_procedures p JOIN mind_procedure_trials t "
        "ON t.scope=p.scope AND t.procedure_id=p.id AND t.revision=p.revision "
        "WHERE p.status='active' AND t.id GLOB 'auto-*'"
    ).fetchall()
    for scope, identifier, revision in affected:
        status = _trial_status(conn, scope, identifier, revision)
        if status == "active":
            continue
        conn.execute("UPDATE mind_procedures SET status=?,data=json_remove(json_set(data,'$.status',?),'$.validated_at') "
                     "WHERE scope=? AND id=? AND revision=?", (status, status, scope, identifier, revision))
        rid = "mem_" + digest([identifier, revision])[:32]
        row = conn.execute("SELECT data FROM records WHERE id=? AND scope=? AND deleted=0 AND status='active'",
                           (rid, scope)).fetchone()
        if row:
            record = json.loads(row[0])
            record["status"] = "unverified"
            engine._save_revision(conn, record, "procedure-validation", "Insufficient independently reviewed cases")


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
        has_events = conn.execute("SELECT 1 FROM sqlite_master WHERE name='mind_runtime_events'").fetchone()
        row = conn.execute("SELECT data FROM mind_plan_runs WHERE scope=? AND id=? AND state='completed'", (self.scope, identifier)).fetchone()
        if row:
            data = json.loads(row[0])
            if data.get("result", {}).get("verified") and data.get("actor") != "contact":
                # A creation run points at its first artifact. Its completion event holds the work summary and review.
                source_id = data["result"]["source_id"]
                if has_events:
                    completion = conn.execute(
                        "SELECT json_extract(data,'$.source_id') FROM mind_runtime_events WHERE scope=? AND id=? "
                        "AND kind='task-result' AND json_extract(data,'$.task_id')=? AND json_extract(data,'$.verified')=1",
                        (self.scope, "runtime_" + digest([self.scope, identifier + ":result"])[:32], identifier),
                    ).fetchone()
                    if completion and completion[0]:
                        source_id = completion[0]
                return {"case_id": data["plan_id"], "source_id": source_id, "external": False}
        if has_events:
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
        identifier = p.id or "procedure_" + digest([self.scope, p.key])[:32]
        # Revisions use actual document concurrency, rather than comparing body fingerprints.
        old = conn.execute("SELECT data FROM mind_procedures WHERE scope=? AND id=?", (self.scope, identifier)).fetchone()
        previous = json.loads(old[0]) if old else None
        if previous:
            if previous["command_id"] == command:
                return previous
            if p.expected_revision != previous["revision"]:
                raise Conflict("Procedure changed during evaluation", target=identifier,
                               expected=p.expected_revision, actual=previous["revision"])
        dumped = p.model_dump()
        result_ids = list(dict.fromkeys(p.result_ids))
        carried_rejected = []
        carried_rejected_outcomes = []
        outcomes = None
        if previous and all(previous.get(k) == dumped.get(k) for k in _METHOD_FIELDS):
            carried_rejected = list(previous.get("not_applied_result_ids") or [])
            carried_rejected_outcomes = _merge_canonical_outcomes(previous.get("not_applied_outcomes"))
            if carried_rejected or carried_rejected_outcomes:
                rejected_set = set(carried_rejected)
                resolved_rejected = list(carried_rejected_outcomes)
                for old_rid in carried_rejected:
                    try:
                        resolved_rejected.append(self.outcome(conn, old_rid))
                    except Conflict:
                        pass
                carried_rejected_outcomes = _merge_canonical_outcomes(resolved_rejected)
                rejected_keys = {(o["case_id"], o["source_id"]) for o in carried_rejected_outcomes}
                rejected_sources = {o["source_id"] for o in carried_rejected_outcomes}
                kept_ids, kept_outcomes = [], []
                for rid in result_ids:
                    if rid in rejected_set:
                        continue
                    o = self.outcome(conn, rid)
                    if (o["case_id"], o["source_id"]) in rejected_keys or o["source_id"] in rejected_sources:
                        continue
                    kept_ids.append(rid)
                    kept_outcomes.append(o)
                if not kept_ids:
                    raise Conflict("Method learning requires an actual verified result")
                if len(kept_ids) != len(result_ids):
                    result_ids = kept_ids
                    prev_ids = set(previous.get("result_ids") or ())
                    prev_outcome_keys = {
                        (o["case_id"], o["source_id"])
                        for o in (previous.get("outcomes") or ())
                        if isinstance(o, dict) and o.get("case_id") and o.get("source_id")
                    }
                    if (all(rid in prev_ids or (o["case_id"], o["source_id"]) in prev_outcome_keys
                            for rid, o in zip(kept_ids, kept_outcomes))
                            and previous.get("title") == dumped.get("title")):
                        return previous
                outcomes = kept_outcomes
        if outcomes is None:
            outcomes = [self.outcome(conn, rid) for rid in result_ids]
        refs += self.mind._evidence(conn, [o["source_id"] for o in outcomes])
        version = (previous["revision"] + 1) if previous else 1
        from . import compat
        result = {**dumped, "result_ids": result_ids, "id": identifier, "revision": version, "status": "candidate",
                  "evidence": refs, "command_id": command, "receipt": receipt, "outcomes": outcomes,
                  **({"not_applied_result_ids": carried_rejected} if carried_rejected else {}),
                  **({"not_applied_outcomes": carried_rejected_outcomes} if carried_rejected_outcomes else {}),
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
        if _trial_status(conn, self.scope, identifier, p["revision"]) != "active":
            raise Conflict("Procedure needs review")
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
        status = _trial_status(conn, self.scope, identifier, revision)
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

    def read(self, query="", identifier=None, *, limit=12, environment=None):
        cap = min(100, max(1, limit))
        q_terms = _procedure_terms(query) if not identifier else set()
        with self.engine.db.connect() as conn:
            if identifier:
                rows = [self.get(conn, identifier)]
            elif q_terms:
                rows = [json.loads(r[0]) for r in conn.execute(
                    "SELECT data FROM mind_procedures WHERE scope=? "
                    "ORDER BY CASE WHEN status='active' THEN 0 ELSE 1 END, updated_at DESC, id",
                    (self.scope,),
                )]
                indexed = list(enumerate(rows))
                indexed.sort(key=lambda pair: (
                    0 if pair[1].get("status") == "active" else 1,
                    -_procedure_overlap(pair[1], q_terms),
                    pair[0],
                ))
                rows = [pair[1] for pair in indexed[:cap]]
            else:
                rows = [json.loads(r[0]) for r in conn.execute(
                    "SELECT data FROM mind_procedures WHERE scope=? "
                    "ORDER BY CASE WHEN status='active' THEN 0 ELSE 1 END, updated_at DESC, id LIMIT ?",
                    (self.scope, cap),
                )]
            # Supply bounded method candidates to DS; no lexical applicability
            # verdict is manufactured here.
            for p in rows:
                p.pop("not_applied_outcomes", None)
                try:
                    self.require_current(conn, p["id"], environment)
                    p["executable"] = True
                except Conflict as e:
                    p.update(executable=False, waiting_reason=str(e))
        return {"procedures": rows, "query": query, "selection": "DeepSeek assesses applicability; this read grants no action"}


def prepare_replay(engine, payload, provider=None):
    """Replay separate recorded outcomes; never repeat an external side effect."""
    from pydantic import Field, StrictBool
    from eventmem.core.models import Model, Scope
    from eventmem.core.providers import NotConfigured
    from .appraisal import DeepSeek
    from .autonomy_schema import enabled
    from .state import Mind
    class CaseReview(Model):
        result_id: str
        applied: StrictBool
        passed: StrictBool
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
        "逐项核对实际回执。只有证据表明执行了该方法的关键步骤才填 applied=true。仅提及、明确未用、工具相同或任务完成均不足以证明采用。确实采用后，再按适用条件、工具环境、反例和成功标准判断 passed。reason 写明依据。每个 result_id 都要有结论。这是隔离回放，只做检验不外发或修改人设，不输出内部推理。",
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
        applied_cases = [c for c in verdict.cases if c.applied]
        rejected = [c for c in verdict.cases if not c.applied]
        if rejected:
            # Prune rejected outcomes and their exclusive evidence dependencies before recording
            # trials so `p` stays an immutable pre-replay snapshot and any validation transition
            # writes clean `records`/`revisions` without rejected dependencies.
            scope_key = mind.scope.key()
            latest = dict(current)
            rejected_ids = [c.result_id for c in rejected]
            rejected_set = set(rejected_ids)
            old_ids = list(latest.get("result_ids") or [])
            old_outcomes = list(latest.get("outcomes") or [])
            latest["result_ids"] = [rid for rid in old_ids if rid not in rejected_set]
            if len(old_outcomes) == len(old_ids):
                latest["outcomes"] = [o for rid, o in zip(old_ids, old_outcomes) if rid not in rejected_set]
            else:
                latest["outcomes"] = [outcomes[rid] for rid in latest["result_ids"] if rid in outcomes]
            prior_rejected = list(latest.get("not_applied_result_ids") or [])
            latest["not_applied_result_ids"] = list(dict.fromkeys([*prior_rejected, *rejected_ids]))
            rejected_outcomes = _merge_canonical_outcomes(
                latest.get("not_applied_outcomes"),
                [outcomes[rid] for rid in rejected_ids if rid in outcomes],
            )
            if rejected_outcomes:
                latest["not_applied_outcomes"] = rejected_outcomes
            explicit_ids = set(latest.get("evidence_ids") or ())
            surviving_sources = {
                o["source_id"] for o in latest["outcomes"]
                if isinstance(o, dict) and isinstance(o.get("source_id"), str)
            }
            rejected_sources = {
                outcomes[rid]["source_id"]
                for rid in rejected_ids
                if rid in outcomes and isinstance(outcomes[rid].get("source_id"), str)
            }
            latest["evidence"] = [
                ref for ref in (latest.get("evidence") or [])
                if not (
                    isinstance(ref, dict)
                    and ref.get("source_id") in rejected_sources
                    and ref.get("source_id") not in surviving_sources
                    and ref.get("record_id") not in explicit_ids
                    and ref.get("source_id") not in explicit_ids
                )
            ]
            conn.execute(
                "UPDATE mind_procedures SET data=? WHERE scope=? AND id=?",
                (dumps(evidence_refs.as_stored(conn, scope_key, "mind_procedures", latest)), scope_key, p["id"]),
            )
            rid = "mem_" + digest([p["id"], p["revision"]])[:32]
            rec_row = conn.execute(
                "SELECT data FROM records WHERE id=? AND scope=? AND deleted=0",
                (rid, scope_key),
            ).fetchone()
            if rec_row:
                record = json.loads(rec_row[0])
                new_source_ids = sorted({
                    r["source_id"] for r in latest["evidence"]
                    if isinstance(r, dict) and isinstance(r.get("source_id"), str)
                })
                new_evidence_ids = sorted({
                    r["record_id"] for r in latest["evidence"]
                    if isinstance(r, dict) and isinstance(r.get("record_id"), str)
                })
                if record.get("source_ids") != new_source_ids or record.get("evidence_ids") != new_evidence_ids:
                    record["source_ids"] = new_source_ids
                    record["evidence_ids"] = new_evidence_ids
                    conn.execute(
                        "UPDATE records SET data=? WHERE id=? AND scope=? AND deleted=0",
                        (dumps(record), rid, scope_key),
                    )
                    conn.execute("DELETE FROM evidence WHERE record_id=?", (rid,))
                    for sid in new_source_ids:
                        conn.execute("INSERT OR IGNORE INTO evidence VALUES(?,?)", (rid, sid))
                    conn.execute("DELETE FROM dependencies WHERE record_id=?", (rid,))
                    for eid in new_evidence_ids:
                        conn.execute("INSERT OR IGNORE INTO dependencies VALUES(?,?)", (rid, eid))
        for c in applied_cases:
            # A method not demonstrated in the result is neither a success nor a counterexample.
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
