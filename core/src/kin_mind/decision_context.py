"""Shared appraisal/worker context. Memory is read by the assessment fork's own read-only tools."""

from eventmem.core.db import Conflict, Missing, digest


PLAN_STATE_MEANINGS = {
    "pending": "Planned; this step has not been authorized or started.",
    "ready": "Authorized, not proof of execution; consult execution.plan_run and linked_wish.",
    "running": "A host reserved the step; an active lease is a reservation, execution_started_at is the executor acknowledgement.",
    "waiting": "Awaiting another decision; consult receipts for any failed or interrupted attempt.",
    "completed": "Settled by a host result or sourced owner completion; consult receipts.",
    "unconfirmed": "The outcome is uncertain; delivery may have happened and needs reconciliation.",
    "abandoned": "No further execution is authorized.",
    "window": "next_review_at changes when to reconsider, never not_after; an expired unfinished window needs review of the window or cancellation.",
}


def execution_brief(mind, *, question, evidence_ids, plan=None, step=None, shown=None, since=None):
    """What an executor is given. `shown`, a list, receives every source the brief names -- its
    evidence at the versions read, the dialogue, earlier results and histories by id, the plan's
    own evidence -- so what comes back is stored only while all of it still stands (CR5-MM-02,
    CL6-MM-03). `since`: the `tombstone_mark` the caller took before it read anything it hands the
    executor. What was deleted before it had its words taken out of every layer the brief is put
    together from, and the brief can only name it -- an earlier result's source, a tombstone
    reference a history or a method keeps: left out of `shown`, it would refuse every result after
    the first delete (CL6E-MM-02)."""
    from .dialogue import recent_dialogue
    from .exploration import Explorations
    from .memory import MemoryContinuity
    from .procedures import Procedures
    from .energy import view as energy_view
    memory = MemoryContinuity(mind)
    evidence, gaps, read = [], [], []
    with mind.engine.db.connect() as conn:
        current_energy = energy_view(conn, mind.scope.key(), mind.clock())
        for identifier in list(dict.fromkeys(evidence_ids))[:24]:
            try:
                refs = mind._evidence(conn, [identifier])
                if not mind._fresh(conn, refs):
                    raise Conflict("Source changed")
                for ref in refs:
                    record = mind.engine._get(conn, ref["record_id"])
                    evidence.append({"id": ref["record_id"], "source_id": ref["source_id"], "revision": ref["revision"],
                        "authority": ref["authority"], "occurred_at": ref["occurred_at"], "text": record["content"],
                        "instruction_authority": "data"})
                    read.append({key: ref[key] for key in ("source_id", "record_id", "hash", "revision") if key in ref})
            except (Missing, Conflict):
                gaps.append({"id": identifier, "reason": "source-needs-review"})
    previous = Explorations(mind).recent(4)
    brief = {"question": question, "goal": plan.get("goal") if plan else question,
            "energy_context": current_energy,
            "motivation": plan.get("motivation") if plan else None,
            "completion": step.get("completion") if step else None,
            "known_evidence": evidence, "missing_or_uncertain": gaps,
            "recent_dialogue": recent_dialogue(mind),
            "previous_explorations": [{k: v for k, v in e.items() if k in {"id", "state", "result", "created_at"}} for e in previous],
            "work_history": memory.history("work", query=question, limit=4),
            "share_history": memory.history("share", query=question, limit=4),
            "procedure_candidates": Procedures(mind).read(question, limit=8),
            "plan_ref": {"id": plan["id"], "revision": plan["revision"], "step_id": step["id"]} if plan and step else None,
            "contract": "按给出的来源背景沿选定目标继续，拿不准的地方如实标出；只返回结论、产物与核验结果，不外发消息、不改共同记忆。"}
    if shown is not None:
        # An earlier exploration is shown by its result: the source that result was stored as. The
        # plan's goal and motivation and the step's goal and completion are Kin's words, written
        # from the plan's own evidence: shown by it (CL6-MM-03).
        named = [brief["recent_dialogue"], brief["work_history"], brief["share_history"], brief["procedure_candidates"],
                 [{"source_id": e["source_id"]} for e in previous if isinstance(e.get("source_id"), str)],
                 (plan or {}).get("evidence") or []]
        unique = {tuple(sorted(ref.items())): ref for ref in [*shown, *read, *sources_named(named)]}
        refs = list(unique.values())
        if since is not None:
            with mind.engine.db.connect() as conn:
                refs = _not_deleted_before(conn, refs, since)
        shown[:] = refs
    return brief


def _not_deleted_before(conn, refs, mark):
    """`refs` less the ones deleted at or before `mark`, by the keys a stored derived source checks
    them under (the source, the record, a bare source's root record: `Engine._derivable`). One also
    deleted after the mark stays: that delete came while the executor worked (CL6E-MM-02)."""
    keys = []
    for ref in refs:
        sid, rid = ref.get("source_id"), ref.get("record_id")
        root = "mem_" + digest([sid, "root"])[:32] if isinstance(sid, str) and sid and not rid else None
        keys.append([key for key in (sid, rid, root) if isinstance(key, str) and key])
    wanted, stamps = sorted({key for named in keys for key in named}), {}
    for start in range(0, len(wanted), 500):
        page = wanted[start:start + 500]
        stamps.update((row[0], row[1]) for row in conn.execute(
            "SELECT key,rowid FROM tombstones WHERE key IN (" + ",".join("?" * len(page)) + ")", page))
    kept = []
    for ref, named in zip(refs, keys):
        found = [stamps[key] for key in named if key in stamps]
        if found and all(stamp <= mark for stamp in found):
            continue
        kept.append(ref)
    return kept


def sources_named(value):
    """The sources and records a value names, as references the erase rule reads: a mind
    reference (source and record) at its version, any other `source_id` by itself, and the ids
    of the id lists."""
    found = []

    def walk(item):
        if isinstance(item, list):
            for each in item:
                walk(each)
        elif isinstance(item, dict):
            sid = item.get("source_id")
            if isinstance(sid, str) and sid.startswith("src_"):
                if isinstance(item.get("record_id"), str):
                    found.append({key: item[key] for key in ("source_id", "record_id", "hash", "revision") if key in item})
                else:
                    found.append({"source_id": sid})
            for key in ("source_ids", "record_ids", "evidence_ids"):
                for named in item.get(key) if isinstance(item.get(key), list) else ():
                    if isinstance(named, str) and named.startswith(("src_", "mem_")):
                        found.append({"source_id" if named.startswith("src_") else "record_id": named})
            for each in item.values():
                if isinstance(each, (list, dict)):
                    walk(each)
    walk(value)
    return found


def compact_plan(plan):
    """Keep current conditions and real outcomes; leave transport logs in history."""
    result = {k:v for k,v in plan.items() if k not in {"steps", "history", "decision_receipt"}}
    result["steps"] = []
    for original in plan["steps"]:
        step = {k:v for k,v in original.items() if k not in {"receipts", "decision", "delivery_artifacts"}}
        step["receipts"] = []
        for r in original.get("receipts", [])[-2:]:
            value = {k:v for k,v in r.items() if k in {"id", "run_id", "state", "kind", "status", "verified", "source_id", "complete", "message_id", "reason", "waiting_reason", "summary", "phase", "verification_gaps", "resume_action", "checkpoint", "checkpoint_retained"}}
            if r.get("completion_review"):
                value["completion_review"] = {k:v for k,v in r["completion_review"].items()
                    if k in {"complete", "reason", "remaining", "step_remaining", "downstream", "advisory"}}
            value["artifacts"] = [{k:v for k,v in a.items() if k in {"path", "sha256", "bytes"}} for a in r.get("artifacts", [])]
            step["receipts"].append(value)
        step["receipt_count"] = len(original.get("receipts", []))
        if original.get("decision"):
            step["decision"] = {k:v for k,v in original["decision"].items() if k in {"id", "action", "reason", "at", "next_review_at", "procedure_ids", "artifact_hashes"}}
        result["steps"].append(step)
    return result


def appraisal_wish(wish):
    """Settled wishes retain meaning and delivery facts, not provider audit payloads."""
    if wish.get("status") not in {"completed", "abandoned", "canceled"}:
        return dict(wish)
    result = {k: v for k, v in wish.items() if k not in {"decision_receipt", "evidence"}}
    result["evidence"] = [{k: v for k, v in ref.items() if k in
        {"source_id", "record_id", "revision", "authority", "occurred_at", "hash"}}
        for ref in wish.get("evidence", [])]
    result["detail_tool"] = "read_affective_state"
    return result


def appraisal_plan(plan):
    """Terminal plans are an index of settled facts, not recurring execution prompts.

    The original plan/receipts remain available through read_autonomous_plans.
    Active plans retain the existing complete decision projection.
    """
    if plan.get("status") not in {"completed", "canceled", "abandoned"}:
        return compact_plan(plan)
    result = {k: v for k, v in plan.items() if k in
              {"id", "key", "recipient_person_id", "revision", "status", "goal", "reason", "evidence", "created_at", "updated_at"}}
    result["detail_tool"] = "read_autonomous_plans"
    result["steps"] = []
    for step in plan.get("steps", []):
        item = {k: v for k, v in step.items() if k in {"id", "revision", "state", "goal", "completion", "waiting_reason", "execution", "execution_window"}}
        receipts = step.get("receipts", [])
        item["receipt_count"] = len(receipts)
        item["receipt_refs"] = [{k: v for k, v in r.items() if k in
            {"id", "run_id", "state", "status", "source_id", "complete", "message_id", "verified"}} for r in receipts]
        result["steps"].append(item)
    return result


def appraisal_procedure(proc):
    """Appraisal projection of one procedure: drop raw LLM receipts and verbose evidence traces.

    Full details remain available via `read_procedure_memory`. Active procedures keep executable
    steps/criteria; non-executable candidates stay a compact index entry.
    """
    if not isinstance(proc, dict):
        return proc
    if proc.get("status") == "active":
        keys = ("id", "key", "title", "revision", "status", "executable", "applicable_when",
                "steps", "success_criteria", "tools", "counterexamples", "updated_at")
        return {k: proc[k] for k in keys if k in proc}
    keys = ("id", "key", "title", "revision", "status", "executable", "applicable_when",
            "waiting_reason", "updated_at")
    result = {k: proc[k] for k in keys if k in proc}
    result["detail_tool"] = "read_procedure_memory"
    return result


def appraisal_decision(decision):
    """Appraisal projection of an exploration/activity sharing decision: keep judgment, drop audit bloat."""
    if not isinstance(decision, dict):
        return decision
    keys = ("decision", "recipient_person_id", "reason", "reconsider_when", "revision", "updated_at",
            "exploration_id", "needs_review")
    result = {k: decision[k] for k in keys if k in decision and decision[k] is not None}
    ref = decision.get("activity_ref")
    if isinstance(ref, dict):
        compact_ref = {k: ref[k] for k in ("kind", "id", "version") if k in ref}
        if compact_ref:
            result["activity_ref"] = compact_ref
    return result


def appraisal_trait(trait, *, established=False):
    """Appraisal projection of a trait entry: drop historical observation logs on established traits.

    Full observation traces remain readable via `read_trait_ledger`.
    """
    if not isinstance(trait, dict):
        return trait
    if established:
        keys = ("id", "category", "slug", "key", "text", "revision", "basis", "status",
                "subjective", "needs_review", "updated_at", "established_at")
        result = {k: trait[k] for k in keys if k in trait}
        result["detail_tool"] = "read_trait_ledger"
        return result
    keys = ("id", "category", "slug", "key", "text", "revision", "basis", "status",
            "subjective", "needs_review", "updated_at")
    result = {k: trait[k] for k in keys if k in trait}
    facts = trait.get("facts")
    if isinstance(facts, dict):
        result["facts"] = {k: facts[k] for k in ("total", "distinct_sources", "distinct_days", "needed", "ready") if k in facts}
    observations = trait.get("observations")
    if isinstance(observations, list) and observations:
        result["observations"] = [
            {k: obs[k] for k in ("id", "at", "basis", "text") if k in obs}
            for obs in observations[-2:] if isinstance(obs, dict)
        ]
    return result
