"""Shared appraisal/worker context. Memory is read by the assessment fork's own read-only tools."""

import json

from eventmem.core.db import Conflict, Missing, digest, dumps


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


def _owners_recent_dialogue(mind, existing_recent):
    """Compact recent turns from configured owners and active groups missing from `recent_dialogue`."""
    from .companions import is_group, owner_ids
    from .dialogue import recent_dialogue

    seen_sources = {
        t["source_id"] for t in existing_recent
        if isinstance(t, dict) and isinstance(t.get("source_id"), str) and t["source_id"]
    }
    seen_ids = {
        t["id"] for t in existing_recent
        if isinstance(t, dict) and isinstance(t.get("id"), str) and t["id"]
    }
    groups = []
    with mind.engine.db.connect() as conn:
        if conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='mind_runtime_events'").fetchone():
            rows = conn.execute(
                """SELECT json_extract(data,'$.recipient_person_id') AS rid
                   FROM mind_runtime_events
                   WHERE scope=?
                     AND kind IN ('owner-message','assistant-message','delivery')
                     AND json_extract(data,'$.recipient_person_id') LIKE 'group:%'
                   GROUP BY rid
                   ORDER BY MAX(julianday(occurred_at)) DESC, MAX(seq) DESC
                   LIMIT 2""",
                (mind.scope.key(),),
            ).fetchall()
            groups = [row[0] for row in rows if is_group(row[0])]
    targets = list(dict.fromkeys([*owner_ids(mind), *groups]))
    entries = []
    for target in targets:
        remaining = 8 - len(entries)
        if remaining <= 0:
            break
        turns = recent_dialogue(mind, exchanges=3, recipient=target)[-3:]
        missing = []
        for turn in turns:
            sid = turn.get("source_id")
            eid = turn.get("id")
            if (sid and sid in seen_sources) or (eid and eid in seen_ids):
                continue
            text = str(turn.get("text") or "")
            if not text.strip():
                continue
            missing.append((turn, {
                k: v for k, v in {
                    "role": turn.get("role"),
                    "text": text[:260],
                    "occurred_at": turn.get("occurred_at"),
                    "speaker_person_id": turn.get("speaker_person_id"),
                    "recipient_person_id": turn.get("recipient_person_id") or target,
                    "channel": turn.get("channel"),
                    "source_id": sid,
                }.items() if v is not None
            }))
        for turn, compact in missing[-remaining:]:
            if turn.get("source_id"):
                seen_sources.add(turn["source_id"])
            if turn.get("id"):
                seen_ids.add(turn["id"])
            entries.append(compact)
    entries.sort(key=lambda item: (item.get("occurred_at") or "", item.get("source_id") or ""))
    return entries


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
    recent = recent_dialogue(mind)
    owners_recent = _owners_recent_dialogue(mind, recent)
    brief = {"question": question, "goal": plan.get("goal") if plan else question,
            "energy_context": current_energy,
            "motivation": plan.get("motivation") if plan else None,
            "completion": step.get("completion") if step else None,
            "known_evidence": evidence, "missing_or_uncertain": gaps,
            "recent_dialogue": recent,
            **({"owners_recent_dialogue": owners_recent} if owners_recent else {}),
            "previous_explorations": [{k: v for k, v in e.items() if k in {"id", "state", "result", "created_at"} or (plan and step and k == "source_id")} for e in previous],
            "work_history": memory.history("work", query=question, limit=4),
            "share_history": memory.history("share", query=question, limit=4),
            "procedure_candidates": Procedures(mind).read(question, limit=8),
            "plan_ref": {"id": plan["id"], "revision": plan["revision"], "step_id": step["id"]} if plan and step else None,
            "contract": "按给出的来源背景沿选定目标继续，拿不准的地方如实标出；只返回结论、产物与核验结果，不外发消息、不改共同记忆。"}
    if shown is not None:
        # An earlier exploration is shown by its result: the source that result was stored as. The
        # plan's goal and motivation and the step's goal and completion are Kin's words, written
        # from the plan's own evidence: shown by it (CL6-MM-03).
        named = [brief["recent_dialogue"], *([brief["owners_recent_dialogue"]] if "owners_recent_dialogue" in brief else []),
                 brief["work_history"], brief["share_history"], brief["procedure_candidates"],
                 [{"source_id": e["source_id"]} for e in previous if isinstance(e.get("source_id"), str)],
                 (plan or {}).get("evidence") or []]
        unique = {tuple(sorted(ref.items())): ref for ref in [*shown, *read, *sources_named(named)]}
        refs = list(unique.values())
        if since is not None:
            with mind.engine.db.connect() as conn:
                refs = _not_deleted_before(conn, refs, since)
        shown[:] = refs
    return brief


_BRIEF_PROVENANCE_KEYS = frozenset({
    "source_ids", "record_ids", "input_source_ids",
    "shown_sources", "evaluated_sources", "runtime_source_ids",
})
_EVIDENCE_JSON_STRIP_KEYS = _BRIEF_PROVENANCE_KEYS | {"review_receipt"}


def _strip_provenance_keys(value, keys):
    if isinstance(value, list):
        return [_strip_provenance_keys(item, keys) for item in value]
    if isinstance(value, dict):
        return {k: _strip_provenance_keys(v, keys) for k, v in value.items() if k not in keys}
    return value


def _contains_any_key(value, keys):
    if isinstance(value, list):
        return any(_contains_any_key(item, keys) for item in value)
    if isinstance(value, dict):
        return any(k in keys or _contains_any_key(v, keys) for k, v in value.items())
    return False


def model_brief(brief):
    """Return a model-facing copy of an execution brief with bulky internal provenance arrays
    stripped from work/share histories and JSON-encoded runtime evidence texts."""
    if not isinstance(brief, dict):
        return brief
    out = dict(brief)
    for section in ("work_history", "share_history"):
        history = out.get(section)
        if isinstance(history, dict) and isinstance(history.get("items"), list):
            out[section] = {
                **history,
                "items": [_strip_provenance_keys(item, _BRIEF_PROVENANCE_KEYS) for item in history["items"]],
            }
    if isinstance(out.get("known_evidence"), list):
        cleaned = []
        for item in out["known_evidence"]:
            if isinstance(item, dict) and isinstance(item.get("text"), str) and item["text"].lstrip().startswith("{"):
                try:
                    parsed = json.loads(item["text"])
                except ValueError:
                    parsed = None
                if isinstance(parsed, dict) and _contains_any_key(parsed, _EVIDENCE_JSON_STRIP_KEYS):
                    cleaned.append({**item, "text": dumps(_strip_provenance_keys(parsed, _EVIDENCE_JSON_STRIP_KEYS))})
                    continue
            cleaned.append(dict(item) if isinstance(item, dict) else item)
        out["known_evidence"] = cleaned
    return out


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


class SourceGraph:
    """One scoped snapshot. Cache edges across items so a bad branch can be excluded
    without losing independent items or reading a shared ancestor twice."""
    def __init__(self, conn, scope):
        self.conn, self.scope = conn, scope
        self.edges, self.namespaces, self.artifacts, self.runs = {}, {}, {}, {}

    def _edges(self, identifier):
        conn = self.conn
        if conn.execute("SELECT 1 FROM tombstones WHERE key=?", (identifier,)).fetchone():
            return None
        if identifier.startswith("src_"):
            row = conn.execute("SELECT namespace,data FROM sources WHERE id=? AND scope=? AND deleted=0",
                               (identifier, self.scope)).fetchone()
            if not row:
                return None
            self.namespaces[identifier] = row["namespace"]
            parents = set()
            derived = json.loads(row["data"]).get("derived_from", [])
            if not isinstance(derived, list):
                return None
            for ref in derived:
                keys = [ref] if isinstance(ref, str) else [
                    ref[k] for k in ("record_id", "source_id") if isinstance(ref, dict) and ref.get(k)]
                if not keys or not all(isinstance(k, str) and k for k in keys):
                    return None
                parents.update(keys)
            root = "mem_" + digest([identifier, "root"])[:32]
            if conn.execute("SELECT 1 FROM records WHERE id=?", (root,)).fetchone():
                parents.add(root)
            return parents
        row = conn.execute("SELECT parent_id FROM records WHERE id=? AND scope=? AND deleted=0",
                           (identifier, self.scope)).fetchone()
        if not row:
            return None
        parents = {r[0] for r in conn.execute("SELECT source_id FROM evidence WHERE record_id=? UNION "
            "SELECT evidence_id FROM dependencies WHERE record_id=?", (identifier, identifier))}
        if row[0]:
            parents.add(row[0])
        return parents or None

    def resolve(self, ids):
        pending, visited, sources = set(ids), set(), set()
        while pending:
            key = pending.pop()
            if key in visited:
                continue
            visited.add(key)
            if key not in self.edges:
                if len(self.edges) >= 65536:
                    return None
                self.edges[key] = self._edges(key)
            if self.edges[key] is None:
                return None
            pending.update(self.edges[key] - visited)
            if key in self.namespaces:
                sources.add(key)
        return sources if sources or not visited else None

    def named(self, value):
        keys = {ref[k] for ref in sources_named(value) for k in ("source_id", "record_id") if ref.get(k)}
        stack = [value]
        while stack:
            item = stack.pop()
            if isinstance(item, list):
                stack.extend(item)
            elif isinstance(item, dict):
                stack.extend(v for v in item.values() if isinstance(v, (dict, list)))
                for field in ("source_id", "record_id", "artifact_source_id"):
                    if isinstance(item.get(field), str) and item[field]:
                        keys.add(item[field])
                if isinstance(item.get("id"), str) and item["id"].startswith(("src_", "mem_")):
                    keys.add(item["id"])
                for field in ("runtime_source_ids", "input_source_ids", "rests_on"):
                    keys.update(k for k in item.get(field) or [] if isinstance(k, str) and k.startswith(("src_", "mem_")))
                # A past receipt may only point to the original run. Read its
                # recorded inputs, without stretching an isolated artifact to all siblings.
                rid = item.get("run_id")
                if isinstance(rid, str) and rid.startswith("plan_run_") and "actor" not in item:
                    if rid not in self.runs:
                        row = self.conn.execute("SELECT data FROM mind_plan_runs WHERE id=? AND scope=?",
                                                (rid, self.scope)).fetchone()
                        if row:
                            run = json.loads(row[0])
                            result = run.get("result") or {}
                            self.runs[rid] = set()
                            self.runs[rid] = self.named([{"source_ids": run.get("source_ids", [])},
                                run.get("shown"), result.get("evaluated_sources"), result.get("artifacts")])
                        else:
                            self.runs[rid] = {rid}
                    keys.update(self.runs[rid])
                # Older manifests may only identify the version, without inline sources.
                aid = item.get("artifact_id")
                if isinstance(aid, str) and not item.get("artifact_source_id") and "source_ids" not in item:
                    if aid not in self.artifacts:
                        row = self.conn.execute("SELECT scope,data FROM mind_memory_nodes WHERE id=? AND kind='artifact'",
                                                (aid,)).fetchone()
                        self.artifacts[aid] = (json.loads(row["data"]).get("source_ids", [])
                                               if row and row["scope"] == self.scope else [aid])
                    keys.update(self.artifacts[aid])
        return keys


def claim_provenance(mind, claim, shown):
    plan, run, step, brief = (claim[k] for k in ("plan", "run", "step", "brief"))
    stripped, rejected = [], set()
    with mind.engine.db.connect() as conn:
        graph = SourceGraph(conn, mind.scope.key())
        required = [plan["evidence"], run["decision"]["evidence"]]
        aborted = {"input_source_ids": [], "sensitive_source_ids": [], "requires_erasable_storage": False,
                   "anomalous_required_evidence": True}
        if graph.resolve(graph.named(required)) is None:
            return aborted

        def clean(items, label):
            kept = []
            for item in items:
                ids = graph.named(item)
                if graph.resolve(ids) is None:
                    rejected.update(ids)
                    stripped.append(label)
                else:
                    kept.append(item)
            return kept

        for key, value in brief.items():
            if isinstance(value, list):
                brief[key] = clean(value, key)
            elif isinstance(value, dict):
                for field in ("items", "procedures"):
                    if isinstance(value.get(field), list):
                        value[field] = clean(value[field], key)
                if graph.resolve(graph.named(value)) is None:
                    stripped.append(key)
                    brief[key] = {}
        for saved in plan["steps"]:
            for field in ("receipts", "delivery_artifacts"):
                if field in saved:
                    saved[field] = clean(saved[field], field)
        # The selected step is also present in the returned plan. Never let a second
        # projection reintroduce a discarded receipt or an unrelated anomalous step.
        plan["steps"] = clean(plan["steps"], "steps")
        if step not in plan["steps"]:
            return aborted
        roots = graph.named([run, plan, step, brief])
        inputs = graph.resolve(roots)
        if inputs is None:
            return aborted
        shown[:] = clean([r for r in shown if not (graph.named(r) & (rejected - roots))], "shown")
        inputs.update(graph.resolve(graph.named(shown)))
        for entry in brief.get("previous_explorations", []):
            entry.pop("source_id", None)
        sensitive = sorted(s for s in inputs if graph.namespaces[s] == "kin-wechat-observation")
        return {"input_source_ids": sorted(inputs), "sensitive_source_ids": sensitive,
                "requires_erasable_storage": bool(sensitive),
                **({"stripped_anomalous_items": stripped} if stripped else {})}


def compact_plan(plan):
    """Keep current conditions and real outcomes; leave transport logs in history."""
    result = {k:v for k,v in plan.items() if k not in {"steps", "history", "decision_receipt"}}
    result["steps"] = []
    for original in plan["steps"]:
        step = {k:v for k,v in original.items() if k not in {"receipts", "decision", "delivery_artifacts"}}
        step["receipts"] = []
        for r in original.get("receipts", [])[-2:]:
            value = {k:v for k,v in r.items() if k in {"id", "run_id", "state", "kind", "status", "verified", "source_id", "complete", "message_id", "reason", "failure_code", "waiting_reason", "summary", "phase", "verification_gaps", "resume_action", "checkpoint", "checkpoint_retained"}}
            if r.get("review_gaps"):
                value["verification_gaps"] = [*r.get("verification_gaps", []), *r["review_gaps"]]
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


def appraisal_procedure(proc, *, reviewing_result=False):
    """Include the method when matching a new result, without model receipts or audit traces."""
    if not isinstance(proc, dict):
        return proc
    review_candidate = reviewing_result and proc.get("status") == "candidate"
    if proc.get("status") == "active" or review_candidate:
        keys = ("id", "key", "title", "revision", "status", "executable", "applicable_when",
                "steps", "success_criteria", "tools", "counterexamples", "updated_at")
        if review_candidate:
            keys += ("environment", "result_ids")
        result = {k: proc[k] for k in keys if k in proc}
        if review_candidate and isinstance(result.get("result_ids"), list) and proc.get("not_applied_result_ids"):
            rejected = set(proc["not_applied_result_ids"])
            result["result_ids"] = [rid for rid in result["result_ids"] if rid not in rejected]
        return result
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
