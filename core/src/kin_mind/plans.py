"""Versioned plans, semantic decisions and fenced host execution.

An appraisal may arrange or authorize work. Only a host result can settle a
Kin step. Owner participation remains a separate, sourced semantic decision.
"""
from __future__ import annotations

import json
import re
import time
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

from eventmem.core.db import Conflict, Missing, digest, dumps

from . import evidence_refs, liveness, recipient
from .autonomy_models import ActionDecision, PlanChange
from .autonomy_schema import enabled, optimized
from .model_runtime import verified_decision
from .state import project, timestamp


def local_time(value, *, mind=None, zone=None):
    if value is None:
        return None
    dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if dt.tzinfo is None:
        from .dialogue import configured_zoneinfo
        tz = ZoneInfo(zone) if isinstance(zone, str) else (zone or configured_zoneinfo(mind))
        dt = dt.replace(tzinfo=tz)
    return dt.isoformat()


def receipt_ids(step):
    # Append-only owner responses are identified by their stored row position.
    return [r.get("id") or r.get("run_id") or f"{step['id']}:receipt:{index}"
            for index, r in enumerate(step.get("receipts", []))]


def fence(entry):
    # A newer decision or an execution always changes at least one of these.
    return entry and {k: entry[k] for k in ("revision", "state", "decision_id")}


def artifact_id(value, parent, index):
    return value.get("artifact_id") or value.get("id") or f"{parent}:artifact:{index}"


# Why a ready step may no longer run as decided; each asks for a review, not for a retry.
REVIEW_REASONS = {"configuration-changed", "new-owner-evidence", "source-needs-review", "missed-window-review-required",
                  "window-review-required", "procedure-needs-review", "trait-needs-review", "activity-needs-review"}
# Ledger marker: the review that took this reason finished without being able to show the plan.
UNSHOWN = "unshown:"
# A creation the host held off before anything ran -- no fork, another creation in its slot, a
# release freeze: its step is ready again on the same decision (at most HELD_OFF_RETRIES times) and
# the run is not one of the day's creations (play.left).
HELD_OFF = ("not-started", "creation-slot-busy", "dispatch-frozen")
HELD_OFF_RETRIES = 3


STOP_REASONS = {"owner-stop", "plan-changed", "lease-lost", "host-closing", "creation-lease-aborted"}
EXECUTOR_CODE = re.compile(r"[a-z0-9][a-z0-9-]{0,79}")
_STEP_RECEIPT_KEYS = (
    "id", "kind", "status", "reason", "failure_code", "waiting_reason",
    "summary", "verified", "phase", "produced_at", "source_id",
    "checkpoint", "checkpoint_retained", "completion_review",
    "verification_gaps", "review_gaps", "resume_action", "native_receipt",
    "partial", "complete", "message_id", "open_questions",
)


def _derived_source_refs(conn, scope, source_ids):
    """Map live derived source id -> set of direct `src_...` parent IDs from non-empty `derived_from`."""
    mapping = {}
    for start in range(0, len(source_ids), 500):
        page = source_ids[start:start + 500]
        marks = ",".join("?" * len(page))
        for row in conn.execute(
            f"SELECT id,data FROM sources WHERE scope=? AND deleted=0 AND id IN ({marks})",
            [scope, *page],
        ).fetchall():
            derived = json.loads(row["data"]).get("derived_from")
            if not isinstance(derived, list) or not derived:
                continue
            parents = set()
            for ref in derived:
                if isinstance(ref, str) and ref.startswith("src_") and ref != row["id"]:
                    parents.add(ref)
                elif isinstance(ref, dict):
                    sid = ref.get("source_id")
                    if isinstance(sid, str) and sid.startswith("src_") and sid != row["id"]:
                        parents.add(sid)
            if parents:
                mapping[row["id"]] = parents
    return mapping


def _minimal_erasure_sources(conn, scope, source_ids, *, threshold=64):
    """Keep a minimal subset of `source_ids` whose forward erasure closure covers every ID.
    Non-`src_` IDs (e.g. `mem_...`) are always preserved alongside the reduced `src_` frontier."""
    deduped = list(dict.fromkeys(s for s in source_ids if isinstance(s, str) and s))
    src_ids = [s for s in deduped if s.startswith("src_")]
    other_ids = [s for s in deduped if not s.startswith("src_")]
    if len(src_ids) <= threshold:
        return deduped
    id_set = set(src_ids)
    covered = set()
    for parents in _derived_source_refs(conn, scope, src_ids).values():
        covered.update(parents & id_set)
    frontier = [s for s in src_ids if s not in covered] or src_ids
    return [*frontier, *other_ids]


_PLAN_ARTIFACT_EXCERPT_CHARS = 2000


def _compact_step_artifact(conn, scope, artifact):
    if not isinstance(artifact, dict):
        return artifact
    drop = {"evaluated_sources"}
    if artifact.get("per_artifact_provenance") is not True:
        drop.add("source_ids")
    compact = {k: v for k, v in artifact.items() if k not in drop}
    # Multi-file creations can carry large code/HTML excerpts on mind_plan_runs; keep a bounded
    # preview on mind_plans / mind_plan_history while preserving `excerpt` for erasure checks.
    insp = compact.get("inspection")
    if isinstance(insp, dict) and isinstance(insp.get("excerpt"), str) and len(insp["excerpt"]) > _PLAN_ARTIFACT_EXCERPT_CHARS:
        compact["inspection"] = {
            **insp,
            "excerpt": insp["excerpt"][:_PLAN_ARTIFACT_EXCERPT_CHARS],
            "excerpt_complete": False,
        }
    if artifact.get("per_artifact_provenance") is not True:
        return compact
    own_sources = compact.get("source_ids")
    if isinstance(own_sources, list) and len(own_sources) > 64:
        art_sid = compact.get("artifact_source_id")
        remaining = list(dict.fromkeys(s for s in own_sources if isinstance(s, str) and s))
        if isinstance(art_sid, str) and art_sid.startswith("src_"):
            covered = _derived_source_refs(conn, scope, [art_sid]).get(art_sid, set())
            if covered:
                remaining = [s for s in remaining if s not in covered]
        reduced = _minimal_erasure_sources(conn, scope, remaining, threshold=0) if remaining else []
        if reduced:
            compact["source_ids"] = reduced
        else:
            compact.pop("source_ids", None)
    return compact


def _compact_step_receipt(conn, scope, run_id, state, result):
    """Compact step receipt stored on `mind_plans` / `mind_plan_history`. Full provenance stays
    on `mind_plan_runs` (resolved by `SourceGraph` via `run_id`), while keeping verified minimal
    erasure anchors so `erasure.scrub` reaches every derived word."""
    receipt = {"run_id": run_id, "state": state}
    for key in _STEP_RECEIPT_KEYS:
        if key in result:
            receipt[key] = result[key]
    if isinstance(result.get("artifacts"), list):
        receipt["artifacts"] = [_compact_step_artifact(conn, scope, a) for a in result["artifacts"]]
    anchor_inputs = list(dict.fromkeys(
        s for s in (*(result.get("source_ids") or ()), *(result.get("runtime_source_ids") or ()))
        if isinstance(s, str) and s
    ))
    if anchor_inputs:
        cover_candidates = []
        own_sid = receipt.get("source_id")
        if isinstance(own_sid, str) and own_sid.startswith("src_"):
            cover_candidates.append(own_sid)
        for art in (result.get("artifacts") or ()):
            if (isinstance(art, dict) and art.get("per_artifact_provenance") is not True
                    and isinstance(art.get("artifact_source_id"), str)
                    and art["artifact_source_id"].startswith("src_")):
                if art["artifact_source_id"] not in cover_candidates:
                    cover_candidates.append(art["artifact_source_id"])
        # Collapse any anchor inputs strictly covered by live derived artifact/receipt sources.
        cover_refs = _derived_source_refs(conn, scope, cover_candidates) if cover_candidates else {}
        remaining_src = {s for s in anchor_inputs if s.startswith("src_")}
        used_covers = []
        for cid in cover_candidates:
            hits = remaining_src & cover_refs.get(cid, set())
            if hits:
                remaining_src -= hits
                if cid != own_sid:
                    used_covers.append(cid)
                if not remaining_src:
                    break
        remaining = [s for s in anchor_inputs if (not s.startswith("src_")) or s in remaining_src]
        reduced = _minimal_erasure_sources(conn, scope, remaining, threshold=0) if remaining else []
        anchors = list(dict.fromkeys([*used_covers, *reduced]))
        if isinstance(own_sid, str):
            anchors = [s for s in anchors if s != own_sid]
        if anchors:
            receipt["source_ids"] = anchors
    return receipt


def review_interruption(intent, reason):
    return {"verified": False, "phase": "needs_verification", "waiting_reason": reason,
            "resume_action": "review-existing-artifacts", "artifacts": intent.get("artifacts", []),
            "runtime_source_ids": intent.get("runtime_source_ids", [])}


def owner_origin(plan, step):
    """Work 用户甲 handed over or put off: never counted against Kin's day, never capped."""
    return bool(step.get("owner_request_id")) or str(plan.get("key") or "").startswith("deferred-task:")


class AutonomousPlans:
    def __init__(self, mind):
        self.mind, self.engine, self.scope = mind, mind.engine, mind.scope.key()

    def get(self, conn, identifier):
        row = conn.execute("SELECT data FROM mind_plans WHERE scope=? AND " + recipient.predicate() + " AND id=?", (self.scope, identifier)).fetchone()
        if not row:
            raise Missing("Plan is missing or outside this scope")
        return json.loads(row[0])

    def _row(self, conn, table, value):
        """A plan table's row as it is written: its references kept to what their readers read once
        the plans are marked (evidence_refs); exactly `dumps(value)` otherwise."""
        return dumps(evidence_refs.as_stored(conn, self.scope, table, value))

    def _save(self, conn, plan, command):
        plan["updated_at"] = self.mind.clock()
        conn.execute("INSERT INTO mind_plans VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET "
                     "revision=excluded.revision,status=excluded.status,next_review=excluded.next_review,updated_at=excluded.updated_at,data=excluded.data",
                     (plan["id"], self.scope, plan["revision"], plan["status"], plan.get("next_review_at"), plan["updated_at"],
                      self._row(conn, "mind_plans", plan)))
        conn.execute("INSERT INTO mind_plan_history VALUES(?,?,?,?)", (plan["id"], plan["revision"], command,
                                                                        self._row(conn, "mind_plan_history", plan)))
        self.engine.db.bump(conn)

    @staticmethod
    def _finish(plan):
        """Completed once every step is. A wish decision still on a step (an abandon that ended the
        plan) is settled by sync_wishes once more; only such plans are read back (K2-21)."""
        if plan["status"] != "active" or not all(s["state"] in {"completed", "abandoned"} for s in plan["steps"]):
            return
        plan["status"] = "completed"
        if any(s["actor"] in {"contact", "explore"} and s.get("decision") for s in plan["steps"]):
            plan["wish_sync"] = "pending"

    def owner_epoch(self, conn):
        if not conn.execute("SELECT 1 FROM sqlite_master WHERE name='mind_runtime_events'").fetchone():
            return 0
        return conn.execute("SELECT COALESCE(MAX(seq),0) FROM mind_runtime_events WHERE scope=? AND kind='owner-message' "
                            "AND COALESCE(json_extract(data,'$.historical'),0)=0 AND " + recipient.predicate(), (self.scope,)).fetchone()[0]

    def _target(self, conn, plan_id):
        row = conn.execute("SELECT id FROM mind_plans WHERE scope=? AND " + recipient.predicate() + " AND (id=? OR json_extract(data,'$.key')=?)", (self.scope, plan_id, plan_id)).fetchone()
        return self.get(conn, row[0] if row else plan_id)

    def basis(self, plan, step, epoch):
        """Actual task dependencies and document revisions, without comparing content."""
        by_id = {s["id"]: s for s in plan["steps"]}
        return {
            "dependencies": [[i, by_id[i]["revision"], by_id[i]["state"], receipt_ids(by_id[i])] if i in by_id else [i, None, None, None]
                             for i in step.get("depends_on", [])],
            "receipts": receipt_ids(step),
            "evidence": [[r["record_id"], r["revision"]] for r in plan.get("evidence", [])], "owner_epoch": epoch}

    def _entry(self, plan, epoch):
        return {"revision": plan["revision"], "steps": {s["id"]: {"revision": s["revision"], "state": s["state"],
            "decision_id": s.get("decision", {}).get("id"), "strength": s.get("strength"),
            "delivery_artifacts": [artifact_id(a, s["id"], index) for index, a in enumerate(s.get("delivery_artifacts", []))],
            "basis": self.basis(plan, s, epoch)} for s in plan["steps"]}}

    def manifest(self, conn, plans):
        """The host's record of the plan view a decision-maker was actually shown."""
        epoch = self.owner_epoch(conn)
        return {"owner_epoch": epoch, "plans": {p["id"]: self._entry(p, epoch) for p in plans}}

    def refresh_view(self, conn, view, plan, command):
        """Decisions that follow the evaluation's own plan change are made against that revision.

        An idempotent create that wrote nothing vouches for nothing the model was not shown.
        Without a recorded view the revision check alone applies, as before.
        """
        if view.get("owner_epoch") is not None and conn.execute("SELECT 1 FROM mind_plan_history WHERE id=? AND revision=? AND command_id=?",
                                                               (plan["id"], plan["revision"], command)).fetchone():
            # The owner epoch stays the one the model saw, not the one at commit.
            view["plans"][plan["id"]] = self._entry(plan, view["owner_epoch"])

    def _refs(self, conn, ids, allowed=None):
        refs = self.mind._evidence(conn, ids)
        if not refs or not self.mind._fresh(conn, refs):
            raise Conflict("Plan evidence needs review")
        if allowed is not None:
            # Two different faults used to share one message: evidence this evaluation
            # never saw is the proposal's own (the host decides it alone), while evidence
            # that moved since it was supplied is a version the next attempt can read.
            manifest = {r["record_id"]: r["revision"] for r in allowed}
            outside = next((r for r in refs if r["record_id"] not in manifest), None)
            if outside:
                raise Conflict("Plan uses evidence not supplied to this evaluation", target=outside["record_id"])
            moved = next((r for r in refs if manifest[r["record_id"]] != r["revision"]), None)
            if moved:
                raise Conflict("Plan evidence changed after it was supplied", target=moved["record_id"],
                               expected=manifest[moved["record_id"]], actual=moved["revision"])
        return refs

    def recipient_for(self, conn, id=None, recipient_person_id=None):
        """Stable identities keep their stored owner, including legacy X plans.

        A key is only meaningful inside a recipient context; it never resolves an
        existing plan across recipients. Explicit ownership is not a migration.
        """
        if id:
            row = conn.execute("SELECT data FROM mind_plans WHERE scope=? AND id=?", (self.scope, id)).fetchone()
            if row:
                from .companions import person_a
                owner = json.loads(row[0]).get("recipient_person_id", person_a)
                if recipient_person_id is not None and recipient_person_id != owner:
                    raise Conflict("A plan's recipient cannot be changed", target=id,
                                   expected=owner, actual=recipient_person_id)
                return owner
        return recipient_person_id or recipient.current()

    def change(self, conn, proposal, command, *, allowed=None, receipt=None):
        p = PlanChange.model_validate(proposal)
        person = self.recipient_for(conn, p.id if p.action != "create" else None, p.recipient_person_id)
        with recipient.target_scope(self.mind, person):
            return self._change(conn, p, command, allowed=allowed, receipt=receipt)

    def _change(self, conn, p, command, *, allowed=None, receipt=None):
        refs = self._refs(conn, p.evidence_ids, allowed)
        if p.desire_id:
            linked = self.mind._load(conn)["desires"].get(p.desire_id)
            if not linked or not recipient.belongs(linked):
                raise Missing("Linked wish belongs to another recipient or is unavailable")
        identifier = p.id or "plan_" + digest(recipient.key([self.scope, p.desire_id or p.key]))[:32]
        if p.action == "create":
            existing = conn.execute("SELECT data FROM mind_plans WHERE id=? AND scope=?", (identifier, self.scope)).fetchone()
            if existing:
                found=json.loads(existing[0])
                if not recipient.belongs(found):raise Missing("Plan belongs to another recipient")
                return found
            from .dialogue import configured_timezone
            plan = {"recipient_person_id": recipient.current(), "id": identifier, "key": p.key, "revision": 1, "status": "active", "created_at": self.mind.clock(),
                    "desire_id": p.desire_id, "steps": [], "timezone": configured_timezone(self.mind, conn=conn)}
        else:
            plan = self.get(conn, identifier)
            if plan["revision"] != p.expected_revision:
                raise Conflict("Plan changed during evaluation", target=identifier,
                               expected=p.expected_revision, actual=plan["revision"])
            if plan["status"] in {"canceled", "completed"}:
                raise Conflict("Terminal plans preserve their history; create a new goal")
            plan["revision"] += 1
        if p.action == "pause":
            plan["status"] = "paused"
        elif p.action == "cancel":
            plan["status"] = "canceled"
        elif p.action == "resume":
            plan["status"] = "active"
        for key in ("goal", "motivation"):
            if getattr(p, key) is not None:
                plan[key] = getattr(p, key)
        if p.steps is not None:
            previous = {s["id"]: s for s in plan["steps"]}
            updated = []
            for s in p.steps:
                definition = s.model_dump()
                if definition.get("activity_ref"):
                    if s.actor != "contact":
                        raise Conflict("Only contact plan steps link an activity sharing reference")
                    from .activities import validate_activity_ref
                    definition["activity_ref"] = validate_activity_ref(self.mind, definition["activity_ref"], conn=conn)
                definition.update(not_before=local_time(s.not_before, zone=plan["timezone"]),
                                  not_after=local_time(s.not_after, zone=plan["timezone"]))
                if s.not_before and s.not_after and timestamp(definition["not_before"]) >= timestamp(definition["not_after"]):
                    raise ValueError("Time window must end after it begins")
                old = previous.get(s.id)
                if old and old["state"] in {"running", "completed", "unconfirmed"}:
                    if any(old.get(k) != v for k, v in definition.items()):
                        raise Conflict("Executed or reserved steps cannot be overwritten")
                    updated.append(old)
                else:
                    # The host's links outlive a new definition: the wish this step already carries
                    # stays its wish, so a revision never grows a second one for it (K2-05).
                    links = {k: old[k] for k in ("desire_id", "strength", "delivery_artifacts") if old and k in old and definition.get(k) is None}
                    updated.append({**definition, **links, "state": old.get("state", "pending") if old else "pending",
                                    "revision": old.get("revision", 0) + 1 if old else 1,
                                    "owner_status": old.get("owner_status", "proposed") if old else "proposed",
                                    "receipts": old.get("receipts", []) if old else []})
            removed = set(previous) - {s.id for s in p.steps}
            if any(previous[i]["state"] in {"running", "completed", "unconfirmed"} for i in removed):
                raise Conflict("Keep executed steps in plan history")
            plan["steps"] = updated
        review_at = local_time(p.next_review_at, zone=plan["timezone"])
        if not review_at or timestamp(review_at) <= timestamp(self.mind.clock()):
            # As when omitted: review this revision now. A time already past may have fired
            # before, and a due review wakes only once per distinct time.
            review_at = self.mind.clock()
        plan.update(evidence=refs, reason=p.reason, next_review_at=review_at,
                    agent_version=self.mind._load(conn)["agent_version"], decision_receipt=receipt,
                    last_reviewed_owner_epoch=self.owner_epoch(conn))
        # Any plan revision revokes all prior execution permissions, not results.
        for step in plan["steps"]:
            step.pop("decision", None)
        self._save(conn, plan, command)
        return plan

    def manage(self, request):
        command = request["command_id"]
        raw = PlanChange.model_validate({k: v for k, v in request.items() if k != "command_id"})
        with self.engine.db.connect(write=True) as conn:
            person = self.recipient_for(conn, raw.id if raw.action != "create" else None, raw.recipient_person_id)
            with recipient.target_scope(self.mind, person):
                key = "plan_command_" + digest(recipient.key([self.scope, command]))[:32]
                prior = conn.execute("SELECT result FROM commands WHERE id=?", (key,)).fetchone()
                if prior:
                    return json.loads(prior[0])
                plan = self.change(conn, raw, command)
                conn.execute("INSERT INTO commands VALUES(?,?,?)", (key, "", dumps(plan)))
                return plan

    def defer_owner_task(self, request):
        """N10, the plan side. An owner task Kin chose to do later becomes her own plan: the router
        has released the work lock, and at her `not_before` the plan comes up for her review, where
        she decides whether and how to return to it. Its source is 用户甲's own message.

        Answers, each distinguishable by the router (WS3, CR-MIND-03):
        - {"state": "created", "planId"}, with "due": "now" when its time has already passed;
        - {"state": "retry", "reason"}: a passing failure (the owner's input not yet in memory);
          the router tries again on its own schedule and alone decides when to stop;
        - {"state": "needs-kin", "reason", "permanent": true}: this deferral can never be a plan
          here. The router keeps that and tells Kin once, in her next turn; nothing here tells
          her a second time."""
        task_id = str(request.get("task_id") or "").strip()
        # The router names the task by what was asked (`request`); `goal` is the same field.
        goal = str(request.get("goal") or request.get("request") or "").strip()
        reason = str(request.get("reason") or "").strip() or goal
        try:
            not_before = local_time(request.get("not_before"), mind=self.mind)
        except (TypeError, ValueError):
            not_before = None
        if not task_id or not goal:
            raise ValueError("A deferred task needs its task_id and goal")
        # A time already past (the hand-over came late) or none at all is due now: the plan is made
        # and reviewed at once rather than refused (CR-MIND-03).
        future = bool(not_before and timestamp(not_before) > timestamp(self.mind.clock()))
        # The router passes its own input ids; a source id passes as it is.
        named = [str(i) for i in [*(request.get("evidence_ids") or []), *(request.get("input_ids") or [])]]
        evidence = []
        with self.engine.db.connect() as conn:
            if not enabled(conn, self.scope, "autonomous_plans"):
                return self._refused("autonomous-plans-disabled")
            # Asked again after the plan was made (the router lost its receipt): the same plan,
            # even when its time has passed in between and the change would read differently.
            made = conn.execute("SELECT data FROM mind_plans WHERE id=? AND scope=?",
                                ("plan_" + digest(recipient.key([self.scope, "deferred-task:" + task_id]))[:32], self.scope)).fetchone()
            if made:
                plan = json.loads(made[0])
                if not recipient.belongs(plan):raise Missing("Deferred plan belongs to another recipient")
                return {"state": "created", "planId": plan["id"], "plan_id": plan["id"], "revision": plan["revision"]}
            inputs = bool(conn.execute("SELECT 1 FROM sqlite_master WHERE name='mind_reply_inputs'").fetchone())
            for identifier in named:
                row = conn.execute("SELECT source_id FROM mind_reply_inputs WHERE scope=? AND id=?",
                                   (self.scope, identifier)).fetchone() if inputs else None
                if row:
                    evidence.append(row[0])
                elif identifier.startswith("src_"):
                    evidence.append(identifier)
        evidence = list(dict.fromkeys(evidence))[:24]
        if not evidence:
            # The owner's input may not have reached memory yet: it passes with time.
            return {"state": "retry", "reason": "owner-source-unavailable"}
        from .companions import person_name
        requester = person_name(self.mind, recipient.current())
        try:
            plan = self.manage({
                "command_id": "defer-task:" + task_id, "action": "create", "key": "deferred-task:" + task_id,
                "goal": goal, "motivation": f"{requester}交给我的事，我决定晚点再做", "reason": reason,
                "evidence_ids": evidence, "next_review_at": not_before if future else None,
                "steps": [{"id": "return", "actor": "contact", "goal": f"回到{requester}交给我的事：" + goal,
                           "completion": "我已回到这件事，并如实说明做到哪一步",
                           **({"not_before": not_before} if future else {}), "owner_request_id": task_id}]})
        except Conflict as error:
            return self._refused("plan-refused:conflict", error)
        except Missing as error:
            return self._refused("plan-refused:missing", error)
        except ValueError as error:
            return self._refused("plan-refused:invalid", error)
        return {"state": "created", "planId": plan["id"], "plan_id": plan["id"], "revision": plan["revision"],
                **({} if future else {"due": "now"})}

    @staticmethod
    def _refused(reason, error=None):
        """A deferral that can never become a plan here: a stable code, never retried."""
        return {"state": "needs-kin", "reason": reason, "permanent": True,
                **({"detail": str(error)[:160]} if error is not None else {})}

    def decide(self, conn, proposal, command, receipt, allowed, *, unchanged_view=False, rebased=False):
        """unchanged_view: the caller proved the step and its basis equal the view the model was shown.
        rebased: that proof, not the model's stale expected_revision, fenced this decision."""
        d = ActionDecision.model_validate(proposal)
        if not verified_decision(receipt):
            raise Conflict("Autonomous action requires a verified assessment decision")
        plan = self._target(conn, d.plan_id)
        if plan["revision"] != d.expected_revision or plan["status"] != "active":
            raise Conflict("Decision plan revision is no longer active", target=plan["id"],
                           expected=d.expected_revision, actual=plan["revision"])
        refs = self._refs(conn, d.evidence_ids, allowed)
        step = next((s for s in plan["steps"] if s["id"] == d.step_id), None)
        if not step or step["state"] in {"running", "completed", "unconfirmed", "abandoned"}:
            raise Conflict("Step is not available for this decision")
        available_artifacts, legacy_aliases = {}, {}
        for saved in plan["steps"]:
            if saved["state"] != "completed":
                continue
            for receipt_index, result in enumerate(saved["receipts"]):
                if not result.get("verified"):
                    continue
                parent = result.get("id") or result.get("run_id") or f"{saved['id']}:receipt:{receipt_index}"
                for index, artifact in enumerate(result.get("artifacts", [])):
                    identifier = artifact_id(artifact, parent, index)
                    available_artifacts[identifier] = {**{k: v for k, v in artifact.items() if k != "sha256"}, "artifact_id": identifier}
                    if artifact.get("sha256"):
                        legacy_aliases[artifact["sha256"]] = identifier
        selected = [legacy_aliases.get(identifier, identifier) for identifier in d.artifact_ids]
        if selected and (step["actor"] != "contact" or set(selected) - set(available_artifacts)):
            raise Conflict("Delivery selection requires host-verified artifacts from completed steps")
        artifacts = [available_artifacts[identifier] for identifier in dict.fromkeys(selected)]
        version, epoch = self.mind._load(conn)["agent_version"], self.owner_epoch(conn)
        stored = step.get("decision") or {}
        record_only = (unchanged_view and d.action == "wait" and step["state"] == "waiting" and stored.get("action") == "wait"
                       and (d.strength is None or d.strength == step.get("strength"))
                       and [a["artifact_id"] for a in artifacts] == [artifact_id(a, step["id"], index) for index, a in enumerate(step.get("delivery_artifacts", []))]
                       and d.procedure_ids == stored.get("procedure_ids", []) and d.conditions_met == stored.get("conditions_met", [])
                       and optimized(conn, self.scope, "plan_review_record_only"))
        now = timestamp(self.mind.clock())
        review_at = local_time(d.next_review_at, zone=plan["timezone"]) or (now + timedelta(minutes=20)).isoformat()
        if timestamp(review_at) <= now:
            # A due review wakes once per distinct time. A time already past may be one that has
            # fired, which would leave this plan without any due review: treat it as omitted.
            # The decision and the audit row keep the model's own value.
            review_at = (now + timedelta(minutes=20)).isoformat()
        if rebased and plan.get("next_review_at") and timestamp(plan["next_review_at"]) < timestamp(review_at):
            # This decision never saw the intervening revision; it cannot postpone that revision's
            # review. For an execute decision whose step and basis are proven unchanged, do not clamp
            # back to <= now, or waiting_reason() immediately blocks claim() with "review-due".
            if timestamp(plan["next_review_at"]) > now:
                review_at = plan["next_review_at"]
            elif d.action != "execute":
                review_at = self.mind.clock()
        if record_only:
            # The same wait again is a review, not a new plan revision: nothing another
            # evaluation holds is invalidated, and the stored decision stays current.
            previous = plan.get("next_review_at")
            plan.update(next_review_at=review_at, last_reviewed_owner_epoch=epoch, agent_version=version)
            self._record_review(conn, plan, command, "unchanged-wait", {"step_id": step["id"], "step_revision": step["revision"],
                "decision_id": stored.get("id"), "decision": d.model_dump(), "evidence": refs, "receipt": receipt, "owner_epoch": epoch,
                "agent_version": version, "previous_next_review_at": previous, "next_review_at": review_at, "rebased": rebased})
            return plan
        step["delivery_artifacts"] = artifacts
        if d.action.startswith("owner_"):
            if step["actor"] != "owner" or not any(r["authority"] == "explicit" and r.get("metadata", {}).get("role") == "user" for r in refs):
                raise Conflict("Owner participation requires actual owner evidence")
            step["owner_status"] = d.action.removeprefix("owner_")
            step["state"] = {"owner_accepted": "waiting", "owner_completed": "completed", "owner_declined": "abandoned"}[d.action]
            step["receipts"].append({"kind": "owner_response", "status": step["owner_status"], "evidence": refs, "decision_receipt": receipt})
        elif d.action == "abandon":
            step["state"] = "abandoned"
        elif d.action == "wait":
            step["state"] = "waiting"
        elif step["actor"] == "owner":
            raise Conflict("The host cannot execute on the owner's behalf")
        else:
            # Preconditions are semantic context for the assessment, not exact-text tokens.
            # waiting_reason still checks actual dependencies, sources and time windows.
            from .procedures import Procedures
            for pid in d.procedure_ids:
                Procedures(self.mind).require_current(conn, pid)
            step["state"] = "ready"
        plan["revision"] += 1
        step["revision"] += 1
        if d.strength is not None:
            step["strength"] = d.strength
        step["decision"] = {**d.model_dump(), "id": "decision_" + digest([command, plan["id"], step["id"]])[:32],
                            "plan_revision": plan["revision"], "step_revision": step["revision"], "evidence": refs,
                            "owner_epoch": epoch, "receipt": receipt, "at": self.mind.clock(),
                            "agent_version": version}
        plan["last_reviewed_owner_epoch"] = epoch
        plan["next_review_at"] = review_at
        # The configuration this plan was last decided under.
        plan["agent_version"] = version
        if (receipt or {}).get("compat"):
            plan["compat_key"] = receipt["compat"]["key"]
        # Other independent decisions are re-fenced to this atomic plan revision.
        for other in plan["steps"]:
            if other.get("decision"):
                other["decision"]["plan_revision"] = plan["revision"]
        self._finish(plan)
        self._save(conn, plan, command)
        return plan

    def _record_review(self, conn, plan, command, kind, detail):
        """A review that is not a revision: no history row, whose key is (id, revision)."""
        conn.execute("UPDATE mind_plans SET next_review=?,data=? WHERE id=?", (plan.get("next_review_at"), self._row(conn, "mind_plans", plan), plan["id"]))
        conn.execute("INSERT INTO mind_plan_reviews VALUES(?,?,?,?,?,?,?)",
                     (plan["id"], command, self.scope, kind, plan["revision"], self.mind.clock(), self._row(conn, "mind_plan_reviews", detail)))
        self.engine.db.bump(conn)

    def decide_batch(self, conn, decisions, command, receipt, allowed, view, *, version=None, job_id=None):
        """Apply one evaluation's decisions against the plan view it was actually shown.

        A decision whose step or basis moved after that view is held, never raised: the
        rest of the evaluation commits and one coalesced review asks again. command is
        the prefix of each decision's command ID.
        """
        shown, bases, held, reviews = (view or {}).get("plans", {}), {}, [], {}
        for index, decision in enumerate(decisions):
            d = ActionDecision.model_validate(decision)
            plan = self._target(conn, d.plan_id)
            base = bases.get(plan["id"])
            if base is None:
                # Every decision of this batch is judged against the same pre-batch plan, so an
                # earlier decision of the batch is not mistaken for someone else's change.
                base = bases[plan["id"]] = {"expected": d.expected_revision, "revision": plan["revision"],
                                            "steps": self._entry(plan, self.owner_epoch(conn))["steps"]}
            elif d.expected_revision != base["expected"]:
                raise Conflict("Inconsistent plan decision base revision", target=plan["id"],
                               expected=base["expected"], actual=d.expected_revision)
            stale = base["expected"] != base["revision"]
            seen, actual = shown.get(plan["id"], {}).get("steps", {}).get(d.step_id), base["steps"].get(d.step_id)
            if plan["status"] != "active":
                code = "plan-inactive"
            elif not seen:
                # No host record of what was shown: only an exact revision is proof, as before.
                code = "view-missing" if stale else None
            elif fence(seen) != fence(actual):
                code = "step-touched"
            elif seen["basis"] != actual["basis"]:
                code = "basis-changed"
            else:
                code = None
            if code:
                held.append({"plan_id": plan["id"], "step_id": d.step_id, "code": code,
                             "expected": {"plan_revision": d.expected_revision, "step": fence(seen), "basis": seen and seen["basis"]},
                             "actual": {"plan_revision": base["revision"], "status": plan["status"], "step": fence(actual), "basis": actual and actual["basis"]}})
                if plan["status"] == "active":
                    reviews.setdefault(plan["id"], []).append({"step_id": d.step_id, "code": code})
                continue
            self.decide(conn, d.model_copy(update={"expected_revision": plan["revision"]}), command + str(index), receipt, allowed,
                        unchanged_view=bool(seen), rebased=stale)
        if reviews:
            from .actions import ActionEvents
            actions = ActionEvents(self.mind)
            for identifier, codes in reviews.items():
                # Only a review that has yet to read the plan can carry the question: this evaluation's
                # own event is about to finish, and a running one may have read the plan before this commit.
                if not self._review_in_flight(conn, identifier, exclude_job=job_id)[1]:
                    self._emit_review(conn, actions, self.get(conn, identifier), [identifier, "held", command], "held-decision",
                                      version or self.mind._load(conn)["agent_version"], held=codes)
        return held

    def register_review(self, conn, plan_ids, command, receipt, version=None):
        """A completed review saw these plans under this configuration (its compat key).

        Held or absent decisions must not leave the plan recorded under a configuration that
        has already reviewed it; the wake-up ledger only keeps that from waking a review twice.
        """
        from . import compat
        version, registered = version or self.mind._load(conn)["agent_version"], []
        key = ((receipt or {}).get("compat") or compat.stamp(self.mind, conn))["key"]
        for identifier in plan_ids:
            row = conn.execute("SELECT data FROM mind_plans WHERE scope=? AND " + recipient.predicate() + " AND id=? AND status='active'", (self.scope, identifier)).fetchone()
            plan = json.loads(row[0]) if row else None
            if not plan or plan.get("compat_key") == key:
                continue
            previous = plan.get("compat_key")
            plan.update(agent_version=version, compat_key=key)
            self._record_review(conn, plan, command, "version-seen", {"previous_compat_key": previous, "compat_key": key,
                                                                     "agent_version": version, "receipt": receipt})
            registered.append(identifier)
        return registered

    def retire_answered_reviews(self, conn, plan_ids, *, before, answered_by, keep_jobs=()):
        """K2-04: a plan review that read these plans answered the reviews queued for them before
        it read them. Those that have not started are retired instead of paying for the same review
        again; their wake-up reasons stay answered, by this review."""
        retired = []
        jobs = conn.execute("SELECT 1 FROM sqlite_master WHERE name='mind_appraisals'").fetchone()
        for row in conn.execute("SELECT id,data,created_at FROM mind_action_events WHERE scope=? AND kind='plan-review' AND state IN ('pending','queued')",
                                (self.scope,)).fetchall():
            data = json.loads(row["data"])
            if data.get("plan_id") not in plan_ids or timestamp(row["created_at"]) > timestamp(before):
                continue
            job = data.get("job_id")
            if job in keep_jobs:
                continue
            if job and jobs:
                current = conn.execute("SELECT state,json_extract(data,'$.frozen_memory_context') IS NOT NULL FROM mind_appraisals WHERE id=?", (job,)).fetchone()
                if current and (current[0] not in {"pending", "batched"} or current[1]):
                    continue
                if current:
                    conn.execute("UPDATE mind_appraisals SET state='superseded',lease=0,data=json_set(data,'$.superseded_by',?) WHERE id=?", (answered_by, job))
            conn.execute("UPDATE mind_action_events SET state='superseded',data=json_set(data,'$.answered_by',?) WHERE id=?", (answered_by, row["id"]))
            retired.append(row["id"])
        return retired

    def _dead_reviews(self, conn, plan_id):
        """Review events of this plan that will never read it; the reasons they answered for are open again.

        drain() sets aside a pending or queued event once its evidence is no longer current, and
        its evaluation can neither load nor commit on that evidence. An evaluation that already
        finished, or was set aside for repair, did answer: its reasons stay answered.
        """
        jobs, dead = conn.execute("SELECT 1 FROM sqlite_master WHERE name='mind_appraisals'").fetchone(), set()
        for row in conn.execute("SELECT id,state,data FROM mind_action_events WHERE scope=? AND kind='plan-review' AND state IN ('pending','queued','needs-review') "
                                "AND json_extract(data,'$.plan_id')=?", (self.scope, plan_id)).fetchall():
            data = json.loads(row["data"])
            state = conn.execute("SELECT state FROM mind_appraisals WHERE id=?", (data["job_id"],)).fetchone() if jobs and data.get("job_id") else None
            if state and state[0] == "needs-repair":
                dead.add(row["id"])
                continue
            if state and state[0] not in {"pending", "running"}:
                continue
            try:
                current = row["state"] != "needs-review" and self.mind._fresh(conn, self.mind._evidence(conn, data.get("evidence_ids", [])))
            except (Conflict, Missing, KeyError):
                current = False
            if not current:
                dead.add(row["id"])
        return dead

    def _review_in_flight(self, conn, plan_id, *, exclude_job=None, dead=None):
        """(event id, unstarted) of this plan's live pending/queued review; (None, False) without one.

        unstarted: its evaluation has yet to read anything (not drained, or its job is pending
        with no context kept from an earlier attempt), so it will see every fact that is true
        now. A running evaluation may have read the plan before that fact. So may a retry that
        keeps its frozen context: it reads the plan again, but still discards its plan decisions
        over any owner message newer than that context. An unstarted review is preferred.
        """
        jobs, started = conn.execute("SELECT 1 FROM sqlite_master WHERE name='mind_appraisals'").fetchone(), None
        dead = self._dead_reviews(conn, plan_id) if dead is None else dead
        for row in conn.execute("SELECT id,data FROM mind_action_events WHERE scope=? AND kind='plan-review' AND state IN ('pending','queued') "
                                "AND json_extract(data,'$.plan_id')=? ORDER BY created_at,id", (self.scope, plan_id)).fetchall():
            if row["id"] in dead:
                continue
            job = json.loads(row["data"]).get("job_id")
            if not job:
                return row["id"], True
            if job == exclude_job:
                continue
            state = conn.execute("SELECT state,json_extract(data,'$.frozen_memory_context') IS NOT NULL FROM mind_appraisals WHERE id=?", (job,)).fetchone() if jobs else None
            if not state or state[0] not in {"pending", "running"}:
                # drain() has yet to close an event whose appraisal finished or was set aside.
                continue
            if state[0] == "pending" and not state[1]:
                return row["id"], True
            started = started or row["id"]
        return started, False

    def _emit_review(self, conn, actions, plan, key, reason, version, **extra):
        # Invalid old evidence is retained in the plan, not passed as
        # authoritative current evidence to the action queue.
        sources = []
        for ref in plan["evidence"]:
            try:
                if self.mind._fresh(conn, self.mind._evidence(conn, [ref["record_id"]])):
                    sources.append(ref["record_id"])
            except (Missing, Conflict):
                pass
        return actions.emit(conn, "plan-review", key, {"plan_id": plan["id"], "plan_revision": plan["revision"], "evidence_ids": sources,
            "agent_version": version, "reason": reason, **extra})

    def waiting_reason(self, conn, plan, step, state=None):
        """`state`: the mind state a pass has already loaded, so a pass over many steps reads it once (K2-21)."""
        if not enabled(conn, self.scope, "autonomous_plans"):
            return "plans-disabled"
        if plan["status"] != "active":
            return "plan-" + plan["status"]
        if step["state"] != "ready":
            return "step-" + step["state"]
        decision = step.get("decision", {})
        if decision.get("action") != "execute" or decision.get("plan_revision") != plan["revision"]:
            return "decision-required"
        if not self.mind.decision_current(conn, decision.get("receipt") or {}, state):
            # What decides behaviour changed since this decision; a deployment alone does not (K1-13).
            return "configuration-changed"
        if decision.get("owner_epoch") != self.owner_epoch(conn):
            return "new-owner-evidence"
        if not self.mind._fresh(conn, plan["evidence"]) or not self.mind._fresh(conn, decision["evidence"]):
            return "source-needs-review"
        if step.get("activity_ref"):
            from .activities import validate_activity_ref
            try:
                validate_activity_ref(self.mind, step["activity_ref"], conn=conn)
            except (Missing, Conflict):
                return "activity-needs-review"
        from .trait_refs import decision_needs_review
        if decision_needs_review(conn, self.scope, plan["id"], step, decision):
            # A trait this decision was taken on has moved. Like a moved source, that asks for one
            # review and not for a retry: the wake-up key names the step and its revision, so the
            # review that answers it consumes it, and a fact that merely stays true wakes nothing.
            return "trait-needs-review"
        now = timestamp(self.mind.clock())
        if timestamp(plan["next_review_at"]) <= now:
            return "review-due"
        if step.get("not_before") and timestamp(step["not_before"]) > now:
            return "time-window-not-open"
        if step.get("not_before") and timestamp(decision["at"]) < timestamp(step["not_before"]):
            return "window-review-required"
        if step.get("not_after") and timestamp(step["not_after"]) <= now:
            return "missed-window-review-required"
        by_id = {s["id"]: s for s in plan["steps"]}
        if any(by_id[i]["state"] != "completed" or not by_id[i]["receipts"] for i in step["depends_on"]):
            return "dependency-unfinished"
        from .procedures import Procedures
        for pid in decision.get("procedure_ids", []):
            try:
                Procedures(self.mind).require_current(conn, pid)
            except (Conflict, Missing):
                return "procedure-needs-review"
        return None

    def review_target(self, job_id):
        """The review event this appraisal answers and the plan it was woken for; None for any other appraisal."""
        with self.engine.db.connect() as conn:
            row = conn.execute("SELECT id,data FROM mind_action_events WHERE scope=? AND kind='plan-review' AND json_extract(data,'$.job_id')=? "
                               "ORDER BY created_at,id LIMIT 1", (self.scope, job_id)).fetchone()
        return {"event_id": row["id"], "plan_id": json.loads(row["data"]).get("plan_id")} if row else None

    def reopen_wakeups(self, conn, target):
        """A review that could not show its own plan answered for nothing: the reasons it took are open again.

        Deleting them would not reopen anything. The same reasons give the same event key, and that
        event exists and is complete. Kept under a marker no event carries, tick() finds them open and
        takes them over, which is an event of its own.
        """
        if not conn.execute("SELECT 1 FROM mind_plans WHERE scope=? AND " + recipient.predicate() + " AND id=?", (self.scope, target["plan_id"])).fetchone():
            return conn.execute("DELETE FROM mind_plan_wakeups WHERE scope=? AND plan_id=?", (self.scope, target["plan_id"])).rowcount
        return conn.execute("UPDATE mind_plan_wakeups SET event_id=? WHERE scope=? AND plan_id=? AND event_id=?",
                            (UNSHOWN + target["event_id"], self.scope, target["plan_id"], target["event_id"])).rowcount

    def read(self, identifier=None, *, status=None, cursor=0, limit=24, history=False, manifest=False, first=None):
        with self.engine.db.connect() as conn:
            if identifier:
                plans = [self.get(conn, identifier)]
            else:
                rows = conn.execute("SELECT data FROM mind_plans WHERE scope=? AND " + recipient.predicate() + " " + ("AND status=? " if status else "AND status IN ('active','paused') ") +
                                    "ORDER BY CASE status WHEN 'active' THEN 0 WHEN 'paused' THEN 1 ELSE 2 END,next_review,id LIMIT ? OFFSET ?", (self.scope, *([status] if status else []), min(100, max(1, limit)), max(0, cursor))).fetchall()
                plans = [json.loads(r[0]) for r in rows]
            taken = len(plans)
            lead = conn.execute("SELECT data FROM mind_plans WHERE scope=? AND " + recipient.predicate() + " AND id=? AND status='active'", (self.scope, first)).fetchone() if first and not identifier else None
            if lead:
                # The plan a review was woken for leads its own view, however many plans are due before it.
                # The window keeps its size, and the cursor counts only plans taken in their usual order.
                usual = [p for p in plans if p["id"] != first]
                rest = usual[:min(100, max(1, limit)) - 1]
                taken, plans = len(rest) + (len(usual) < len(plans)), [json.loads(lead[0]), *rest]
            state = self.mind._load(conn) if plans else None
            for plan in plans:
                plan["needs_review"] = not self.mind._fresh(conn, plan["evidence"])
                for step in plan["steps"]:
                    step["waiting_reason"] = self.waiting_reason(conn, plan, step, state)
                    step["execution"] = self._execution_view(conn, plan, step, state)
                    now = timestamp(self.mind.clock())
                    window = "expired" if step.get("not_after") and timestamp(step["not_after"]) <= now else (
                        "not_open" if step.get("not_before") and timestamp(step["not_before"]) > now else
                        "open" if step.get("not_before") or step.get("not_after") else "unbounded")
                    step["execution_window"] = {"state": window,
                        "review_required": window == "expired" and plan["status"] == "active" and step["state"] not in {"completed", "abandoned"}}
                if history:
                    plan["history"] = [json.loads(r[0]) for r in conn.execute("SELECT data FROM mind_plan_history WHERE id=? ORDER BY revision", (plan["id"],))]
            # Same snapshot as the plans themselves, so it describes exactly what is returned.
            shown = self.manifest(conn, plans) if manifest else None
        # The page size the query used, not the one asked for (K2-07).
        from .decision_context import PLAN_STATE_MEANINGS
        from .dialogue import configured_timezone
        result = {"plans": plans, "state_meanings": PLAN_STATE_MEANINGS,
                  "next_cursor": cursor + taken if len(plans) == min(100, max(1, limit)) and not identifier else None,
                  "timezone": configured_timezone(self.mind)}
        return {**result, "manifest": shown} if manifest else result

    def _execution_view(self, conn, plan, step, state):
        """Read ledger facts without treating a goal, decision or lease as completed work."""
        receipts = step.get("receipts", [])
        run_id = step.get("run_id") or next((r["run_id"] for r in reversed(receipts) if r.get("run_id")), None)
        run = None
        if run_id:
            row = conn.execute("SELECT * FROM mind_plan_runs WHERE scope=? AND plan_id=? AND step_id=? AND id=?",
                               (self.scope, plan["id"], step["id"], run_id)).fetchone()
            run = {"id": run_id, "found": row is not None}
            if row:
                data = json.loads(row["data"])
                run.update(state=row["state"], lease_until=row["lease_until"], fence=row["fence"],
                           lease_status="active" if row["state"] == "running" and row["lease_until"] > time.time() else
                                        "expired" if row["state"] == "running" else "released",
                           claimed_at=data.get("started_at"), execution_started_at=data.get("execution_started_at"),
                           finished_at=data.get("finished_at"), recovery_reason=data.get("reason"),
                           checkpoint_retained=data.get("checkpoint_retained", False))
        did = step.get("desire_id") or (plan.get("desire_id") if len(plan["steps"]) == 1 else None)
        wish = self.mind._desire(conn, state, did) if did else None
        return {**({"host_gate": self.mind.contact_gate(conn)} if step["actor"] == "contact" else {}),
                "plan_run": run,
                "linked_wish": {"id": did, "status": wish.get("status") if wish else None} if did else None,
                "receipt_count": len(receipts),
                "latest_outcome": {k: v for k, v in receipts[-1].items() if k in
                    {"id", "run_id", "state", "status", "complete", "verified", "source_id", "message_id", "reason", "failure_code", "checkpoint_retained"}} if receipts else None}

    def _source_state(self, conn, ref):
        """What freshness of this evidence rests on: a later state of it is a different fact."""
        current = conn.execute("SELECT revision,deleted FROM records WHERE id=? AND scope=?", (ref["record_id"], self.scope)).fetchone()
        # A newer version of the same source leaves the old record untouched, and a validity
        # window ends without any write; the record's own version shows neither.
        newer = conn.execute("SELECT id FROM sources WHERE namespace=? AND source_key=? AND scope=? AND deleted=0 AND id<>? AND received_at>"
                             "(SELECT received_at FROM sources WHERE id=?) ORDER BY received_at DESC,id DESC LIMIT 1",
                             (ref["namespace"], ref["source_key"], self.scope, ref["source_id"], ref["source_id"])).fetchone()
        return [ref["record_id"], list(current) if current else None, newer[0] if newer else None, self.mind._fresh(conn, [ref])]

    def _wakeups(self, conn, plan, epoch, version, state=None):
        """Every reason to look at this plan again that is true now, each as a stable key.

        A key names the fact itself, never the plan revision or a count of reviews: a review
        that leaves the fact as it was must not wake another one.
        """
        reasons = []
        if plan.get("next_review_at") and timestamp(plan["next_review_at"]) <= timestamp(self.mind.clock()):
            reasons.append(["due", plan["next_review_at"]])
        if not self.mind._fresh(conn, plan["evidence"]):
            reasons.append(["sources", [self._source_state(conn, ref) for ref in plan["evidence"]]])
        if plan.get("last_reviewed_owner_epoch") != epoch:
            # A plan may be waiting on 用户甲. The review this wakes is merged into the assessment of
            # the owner's own message in the same tick, so it costs no evaluation of its own (K2-04).
            reasons.append(["owner_epoch", epoch])
        # A deployment no longer wakes every plan (K2-04, K1-13): a ready step whose decision a real
        # configuration change affects names its own reason below (configuration-changed).
        for step in plan["steps"]:
            reason = self.waiting_reason(conn, plan, step, state) if step["state"] == "ready" else None
            if reason in REVIEW_REASONS:
                reasons.append(["step", step["id"], reason, step["revision"]])
        return reasons

    def tick(self, actions):
        """Clock/input changes enqueue one versioned review, never a catch-up send.

        Edge-triggered: a reason wakes a review once, when no review has been started for it.
        A condition that merely stays true after its review wakes nothing.
        """
        emitted = []
        with self.engine.db.connect(write=True) as conn:
            if not enabled(conn, self.scope, "autonomous_plans"):
                return emitted
            current = self.mind._load(conn)
            epoch, version = self.owner_epoch(conn), current["agent_version"]
            for row in conn.execute("SELECT data FROM mind_plans WHERE scope=? AND " + recipient.predicate() + " AND status='active'", (self.scope,)).fetchall():
                plan = json.loads(row[0])
                reasons = self._wakeups(conn, plan, epoch, version, current)
                if not reasons:
                    continue
                answered = dict(conn.execute("SELECT key_digest,event_id FROM mind_plan_wakeups WHERE scope=? AND plan_id=?", (self.scope, plan["id"])).fetchall())
                dead = self._dead_reviews(conn, plan["id"])
                new = [r for r in reasons if answered.get(digest(r)) is None or answered[digest(r)] in dead or answered[digest(r)].startswith(UNSHOWN)]
                review, unstarted = self._review_in_flight(conn, plan["id"], dead=dead)
                if new and not review:
                    # Taking over from a review that never read the plan is an event of its own.
                    taken = sorted({answered[digest(r)] for r in new if digest(r) in answered})
                    review, unstarted = self._emit_review(conn, actions, plan, [plan["id"], "wake", sorted(digest(r) for r in new), taken],
                        "due-or-changed-evidence", version, wakeups=reasons), True
                if new and unstarted:
                    # That review has yet to read the plan, so it sees every reason true now. A running
                    # one may have read it earlier: its reasons stay open and wake a review of their own.
                    for reason in new:
                        conn.execute("INSERT OR REPLACE INTO mind_plan_wakeups VALUES(?,?,?,?,?,?)",
                                     (self.scope, plan["id"], digest(reason), dumps(reason), self.mind.clock(), review))
                if review:
                    emitted.append(review)
        return emitted

    @staticmethod
    def _explicit_scope():
        from .companion_view import ACTIVE_VIEW
        return recipient.OPERATIONAL_TARGET.get() is not None or ACTIVE_VIEW.get() is not None

    @staticmethod
    def _run_recipient(run_data):
        from .companions import person_a
        return run_data.get("recipient_person_id") or person_a

    def claim(self, actor, owner, *, foreground=False, recipient_person_id=None):
        if actor not in {"create", "explore", "contact"}:
            raise ValueError("Only Kin executors can claim a step")
        from contextlib import nullcontext
        from .companions import person_a
        if recipient_person_id in ("all", "any"):
            all_recipients, scope_ctx = True, nullcontext()
        elif recipient_person_id is not None:
            all_recipients, scope_ctx = False, recipient.target_scope(self.mind, recipient_person_id)
        elif self._explicit_scope():
            all_recipients, scope_ctx = False, nullcontext()
        else:
            all_recipients, scope_ctx = True, nullcontext()
        with scope_ctx:
            pred = "" if all_recipients else (" AND " + recipient.predicate())
            with self.engine.db.connect(write=True) as conn:
                if foreground or not enabled(conn, self.scope, "autonomous_plans") or (actor == "create" and not enabled(conn, self.scope, "creative_execution")):
                    return {"state": "waiting", "reason": "foreground-or-feature-disabled"}
                from .model_lanes import foreground_active
                # Machine-wide, like every other yield to the user: a scope isolates data, not attention.
                # Kin's own creation runs beside 用户甲's chat instead (model_lanes.FOREGROUND_EXEMPT).
                if actor != "create" and foreground_active(conn, self.scope):
                    return {"state": "waiting", "reason": "user-work-priority"}
                if actor == "create" and not enabled(conn, self.scope, "records"):
                    return {"state": "waiting", "reason": "result-memory-disabled"}
                # A run whose lease has run out has no executor left: the one that held it lived in a
                # host that is gone, or lost the claim's answer. It is taken back here, on the next
                # claim, not only at a start-up that happens to come late enough (K2-01).
                for row in conn.execute("SELECT * FROM mind_plan_runs WHERE scope=?" + pred + " AND actor=? AND state='running' AND lease_until<=?",
                                        (self.scope, actor, time.time())).fetchall():
                    self._reclaim(conn, row, "lease-expired")
                active = conn.execute("SELECT id FROM mind_plan_runs WHERE scope=?" + pred + " AND actor=? AND state IN ('running','unconfirmed')", (self.scope, actor)).fetchone()
                if active:
                    return {"state": "waiting", "reason": "executor-reserved", "run_id": active[0]}
                rows = conn.execute("SELECT data FROM mind_plans WHERE scope=?" + pred + " AND status='active' ORDER BY next_review,id", (self.scope,)).fetchall()
                state = self.mind._load(conn) if rows else None
                # Kin's own creations stop for the day at a cap the operator set; 用户甲's go on (play.left).
                # No cap set (`None`) is not a cap of zero: only an explicit count that ran out stops her.
                from .play import config as play_config, left
                room = left(conn, self.scope, self.mind.clock(), play_config(conn))["create"]
                capped = actor == "create" and room is not None and room <= 0
                limited = False
                for row in rows:
                    plan = json.loads(row[0])
                    plan_person = plan.get("recipient_person_id") or person_a
                    with recipient.target_scope(self.mind, plan_person):
                        for step in plan["steps"]:
                            if step["actor"] != actor:
                                continue
                            waiting = self.waiting_reason(conn, plan, step, state)
                            if actor == "create" and waiting == "source-needs-review":
                                from .decision_context import SourceGraph
                                graph = SourceGraph(conn, self.scope)
                                if graph.resolve(graph.named([plan["evidence"], step["decision"]["evidence"]])) is None:
                                    return {"state": "interrupted", "reason": "creation-anomalous-dependency",
                                            "provenance": {"input_source_ids": [], "sensitive_source_ids": [],
                                                           "requires_erasable_storage": False, "anomalous_required_evidence": True}}
                            if waiting:
                                continue
                            origin = owner_origin(plan, step)
                            if capped and not origin:
                                limited = True
                                continue
                            run_id = "plan_run_" + digest([self.scope, plan["id"], step["id"], step["revision"]])[:32]
                            attempt = {"recipient_person_id": plan_person, "id": run_id, "plan_id": plan["id"], "step_id": step["id"], "plan_revision": plan["revision"],
                                       "step_revision": step["revision"], "actor": actor, "decision": step["decision"], "state": "running",
                                       "energy_activity_id": "plan:" + digest([plan["id"], step["id"], step["goal"], step["completion"]])[:40],
                                       "started_at": self.mind.clock(), "owner": owner, "fence": 1, **({"origin": "owner"} if origin else {})}
                            if actor == "create":
                                # A direct claim shows the plan evidence. The host adds its
                                # execution brief via note_shown before dispatch.
                                attempt["shown"] = [{k: r[k] for k in ("source_id", "record_id", "revision") if k in r}
                                                    for r in plan["evidence"]]
                            attempt["lease_until"] = time.time() + 90
                            conn.execute("INSERT INTO mind_plan_runs VALUES(?,?,?,?,?,?,?,?,?,?)", (run_id, self.scope, plan["id"], step["id"], actor, "running", attempt["lease_until"], owner, 1, self._row(conn, "mind_plan_runs", attempt)))
                            step.update(state="running", run_id=run_id)
                            plan["revision"] += 1
                            self._save(conn, plan, "claim:" + run_id)
                            return {"state": "claimed", "lease_until": attempt["lease_until"], "run": attempt, "plan": plan, "step": step}
            return {"state": "waiting", "reason": "daily-limit-reached" if limited else "no-current-decision"}

    def note_shown(self, run_id, shown, mark=None, *, source_ids=()):
        """What a claimed run's brief showed its executor besides the decision's evidence -- the
        dialogue, earlier results, histories. The run's result is stored only while all of it
        still stands (creation.accept_result, CR5-MM-02). `mark`: the `tombstone_mark` taken before
        the claim, so its settlement counts only the deletes after it (CL6E-MM-02)."""
        with self.engine.db.connect(write=True) as conn:
            row = conn.execute("SELECT data FROM mind_plan_runs WHERE scope=? AND " + recipient.predicate() + " AND id=? AND state='running'",
                               (self.scope, run_id)).fetchone()
            if row:
                noted = {"shown": shown, "source_ids": list(source_ids), **({"tombstone_mark": mark} if mark is not None else {})}
                conn.execute("UPDATE mind_plan_runs SET data=? WHERE id=?", (self._row(conn, "mind_plan_runs", {**json.loads(row[0]), **noted}), run_id))

    def started(self, run_id, owner, fence):
        """Executor acknowledgement, not claim/queue admission; no task-state change.

        A step's unchanged goal is one logical effort across retries and leases.
        An intentionally changed goal/completion is a new effort, not a transport retry.
        """
        from .energy import execution
        with self.engine.db.connect(write=True) as conn:
            row = conn.execute("SELECT * FROM mind_plan_runs WHERE scope=? AND " + recipient.predicate() + " AND id=?", (self.scope, run_id)).fetchone()
            if not row or row["owner"] != owner or row["fence"] != fence:
                raise Conflict("Execution fence mismatch", target=run_id)
            run = json.loads(row["data"])
            if not run.get("execution_started_at") and (row["state"] != "running" or row["lease_until"] <= time.time()):
                raise Conflict("Execution lease expired or is no longer running", target=run_id)
            plan = self.get(conn, row["plan_id"])
            step = next(s for s in plan["steps"] if s["id"] == row["step_id"])
            key = run.get("energy_activity_id") or "plan:" + digest([plan["id"], step["id"], step["goal"], step["completion"]])[:40]
            result = execution(conn, self.mind, "work", key, run_id, "started")
            run.setdefault("execution_started_at", self.mind.clock())
            run["energy_activity_id"] = key
            conn.execute("UPDATE mind_plan_runs SET data=? WHERE id=?", (self._row(conn, "mind_plan_runs", run), run_id))
            return {"state": "started", "energy_context": result["energy_context"]}

    def renew(self, run_id, owner, fence):
        with self.engine.db.connect(write=True) as conn:
            row = conn.execute("SELECT * FROM mind_plan_runs WHERE scope=? AND " + recipient.predicate() + " AND id=?", (self.scope, run_id)).fetchone()
            if not row or row["owner"] != owner or row["fence"] != fence or row["state"] != "running" or row["lease_until"] <= time.time():
                raise Conflict("Execution lease expired or was replaced")
            plan = self.get(conn, row["plan_id"])
            decision = json.loads(row["data"])["decision"]
            step = next(s for s in plan["steps"] if s["id"] == row["step_id"])
            # A running step stops when Kin decides otherwise (the plan or the step's decision
            # changed) or what it rests on moved; a new owner message or a deployment does not
            # stop it by itself. Kin hears of the message and decides.
            if (plan["status"] != "active" or step.get("decision", {}).get("id") != decision["id"]
                    or not self.mind._fresh(conn, decision["evidence"]) or not self.mind._fresh(conn, plan["evidence"])):
                return {"state": "interrupt", "reason": "plan-or-evidence-changed"}
            new_until = max(row["lease_until"], time.time() + 90)
            # Older SQLite JSON writers round a REAL to 15 digits. Preserve the same deadline in both copies.
            conn.execute("UPDATE mind_plan_runs SET lease_until=?,data=json_set(data,'$.lease_until',json(?)) WHERE id=?",
                         (new_until, dumps(new_until), run_id))
            return {"state": "renewed", "lease_until": new_until}

    def settle(self, run_id, owner, fence, *, state, result):
        """Host-only: verified result manifests, never a model 'done' claim."""
        if state not in {"completed", "interrupted", "failed", "unconfirmed"}:
            raise ValueError("Unsupported executor result")
        with self.engine.db.connect(write=True) as conn:
            row = conn.execute("SELECT * FROM mind_plan_runs WHERE scope=? AND " + recipient.predicate() + " AND id=?", (self.scope, run_id)).fetchone()
            if not row or row["owner"] != owner or row["fence"] != fence:
                raise Conflict("Execution fence mismatch", target=run_id, expected=fence,
                               actual=row["fence"] if row else None)
            run = json.loads(row["data"])
            # A result settled after something it names was deleted keeps no words of it: the
            # delete's own rule, in this write (CR5-MM-02) -- deleted since the run was claimed, when
            # the claim noted how far the deletes went: nothing deleted before reached its executor
            # or its review (CL6E-MM-02).
            from .erasure import drop_deleted, tombstoned_since
            if state == "completed":
                runtime_deps = sorted(set(result.get("runtime_source_ids", [])))
                if runtime_deps and tombstoned_since(conn, runtime_deps, run.get("tombstone_mark")):
                    raise Conflict("Completion lost its current decision or evidence")
            if row["actor"] == "create" and result.get("checkpoint_retained") and (
                    result.get("runtime_source_ids") or result.get("resume_action")):
                from .creation import check_sources
                try:
                    sources, _ = check_sources(conn, self.scope, run, result)
                    result = {**result, "source_ids": sources}
                except Conflict:
                    # A stop must still release the executor if deletion raced the interrupt.
                    result = {"checkpoint_retained": True, "verified": False,
                              "reason": result.get("reason") if result.get("reason") in STOP_REASONS
                              else "creation-anomalous-dependency"}
            reason = result.get("reason")
            result = drop_deleted(conn, result, since=run.get("tombstone_mark"))
            # The executor's static status code shares a field with free-text reasons.
            if (row["actor"] == "create" and state in {"interrupted", "failed"}
                    and isinstance(reason, str) and EXECUTOR_CODE.fullmatch(reason)):
                result["reason"] = reason
            if row["state"] != "running":
                if run.get("result") == result and row["state"] == state:
                    return run
                raise Conflict("An executor outcome cannot be overwritten")
            if row["lease_until"] <= time.time() and state in {"completed", "unconfirmed"}:
                raise Conflict("Late executor result is isolated")
            if state == "completed" and not (result.get("verified") is True and result.get("source_id")):
                raise Conflict("Completion requires a verified host result source")
            if result.get("source_id"):
                self._refs(conn, [result["source_id"]])
            plan = self.get(conn, row["plan_id"])
            step = next(s for s in plan["steps"] if s["id"] == row["step_id"])
            if step.get("run_id") != run_id:
                raise Conflict("Step has another execution")
            if state == "completed" and (plan["status"] != "active" or step.get("decision", {}).get("id") != run["decision"]["id"]
                    or not self.mind._fresh(conn, run["decision"]["evidence"])):
                raise Conflict("Completion lost its current decision or evidence")
            from .energy import finish_recorded_execution
            finish_recorded_execution(conn, self.mind, "work", run.get("energy_activity_id"), run_id)
            run.update(state=state, result=result, finished_at=self.mind.clock(), lease_until=0)
            if row["actor"] == "create":
                run["source_ids"] = sorted(set(run.get("source_ids", [])) | set(result.get("source_ids", []))
                                           | set(result.get("runtime_source_ids", [])))
                run["runtime_source_ids"] = result.get("runtime_source_ids", [])
                if state in {"completed", "failed"}:
                    run["post_settle_effects_applied"] = False
            conn.execute("UPDATE mind_plan_runs SET state=?,lease_until=0,data=? WHERE id=?", (state, self._row(conn, "mind_plan_runs", run), run_id))
            held_off = (state == "interrupted" and row["actor"] == "create" and result.get("reason") in HELD_OFF and step.get("decision")
                        and sum(r.get("reason") in HELD_OFF for r in step["receipts"]) < HELD_OFF_RETRIES)
            step.update(state="ready" if held_off else "completed" if state == "completed" else "unconfirmed" if state == "unconfirmed" else "waiting",
                        revision=step["revision"] + 1)
            if held_off:
                step["decision"]["plan_revision"] = plan["revision"] + 1
            else:
                step.pop("decision", None)
            step["receipts"].append(_compact_step_receipt(conn, self.scope, run_id, state, result))
            plan.update(revision=plan["revision"] + 1, **({} if held_off else {"next_review_at": self.mind.clock()}))
            self._finish(plan)
            self._save(conn, plan, "settle:" + run_id)
            return run

    def reopen_for_review(self, run_id, owner, fence):
        """Re-open an interrupted `needs_verification` creation run so completion-review can resume
        using the already-written workspace artifacts without re-running the creator."""
        with self.engine.db.connect(write=True) as conn:
            row = conn.execute("SELECT * FROM mind_plan_runs WHERE scope=? AND " + recipient.predicate() + " AND id=?", (self.scope, run_id)).fetchone()
            if not row or row["owner"] != owner or row["fence"] != fence:
                raise Conflict("Execution fence mismatch", target=run_id)
            run = json.loads(row["data"])
            res = run.get("result") or {}
            if row["state"] != "interrupted" or res.get("resume_action") != "review-existing-artifacts":
                raise Conflict("Run is not eligible to resume completion review",
                               kind="runtime", code="creation-review-not-resumable", target=run_id)
            plan = self.get(conn, row["plan_id"])
            step = next(s for s in plan["steps"] if s["id"] == row["step_id"])
            if plan["status"] != "active" or step.get("run_id") != run_id:
                raise Conflict("Plan step is no longer active for this run",
                               kind="runtime", code="creation-step-inactive", target=run_id)
            if not self.mind._fresh(conn, run["decision"]["evidence"]) or not self.mind._fresh(conn, plan["evidence"]):
                raise Conflict("Completion review dependencies changed before resume",
                               kind="runtime", code="creation-dependencies-changed", target=run_id)
            from .creation import check_sources
            check_sources(conn, self.scope, run, res)
            run.update(state="running", lease_until=time.time() + 120, runtime_source_ids=res.get("runtime_source_ids", []))
            run.pop("finished_at", None)
            conn.execute(
                "UPDATE mind_plan_runs SET state='running',lease_until=?,data=? WHERE id=?",
                (run["lease_until"], self._row(conn, "mind_plan_runs", run), run_id),
            )
            step["state"] = "running"
            step["decision"] = run["decision"]
            step["revision"] += 1
            plan["revision"] += 1
            self._save(conn, plan, "resume-review:" + run_id)
            return run, plan, step

    def recover(self, *, workers_stopped=False, all_recipients=False, pending_review_runs=None):
        """Fence stopped executors first. Reconcile committed effects outside the reclaim transaction."""
        from .creation import backfill, check_sources
        from .memory import MemoryContinuity

        pending = pending_review_runs or []
        if isinstance(pending, dict):
            pending = [dict(v, run_id=k) for k, v in pending.items()]
        intents = {v["run_id"]: v for v in pending if isinstance(v, dict) and v.get("run_id")}
        with self.engine.db.connect() as conn:
            evidence = liveness.checks_enabled(conn, self.scope)
        if not evidence and not workers_stopped:
            raise Conflict("Recovery requires verified termination of previous executors")
        pred = "" if all_recipients else (" AND " + recipient.predicate())
        recovered, held = [], []
        with self.engine.db.connect(write=True) as conn:
            for row in conn.execute("SELECT * FROM mind_plan_runs WHERE scope=?" + pred + " AND state='running'", (self.scope,)).fetchall():
                if evidence and row["lease_until"] > time.time():
                    held.append({"id": row["id"], "lease_until": row["lease_until"]})
                    continue
                intent = intents.get(row["id"])
                review = None
                if (row["actor"] == "create" and (workers_stopped or evidence) and intent and intent.get("artifacts")
                        and all(intent.get(k, row[k]) == row[k] for k in ("plan_id", "step_id", "owner"))
                        and not intent.get("stopped") and not intent.get("cancelled")
                        and intent.get("reason") not in STOP_REASONS):
                    run = json.loads(row["data"])
                    prior = run.get("result") or {}
                    # A reopened review may still have the original pre-write fence.
                    if (run.get("reason") not in STOP_REASONS and prior.get("reason") not in STOP_REASONS
                            and (intent.get("fence", row["fence"]) == row["fence"]
                                 or prior.get("resume_action") == "review-existing-artifacts")):
                        review = review_interruption(intent, "host-restart")
                        try:
                            ids, _ = check_sources(conn, self.scope, run, review)
                            review["source_ids"] = ids
                        except Conflict:
                            review = None
                self._reclaim(conn, row, "host-restart", review=review)
                recovered.append(row["id"])

        resumable, completed, failed = [], [], []
        memory = MemoryContinuity(self.mind)
        with self.engine.db.connect() as conn:
            for row in conn.execute("SELECT * FROM mind_plan_runs WHERE scope=?" + pred +
                    " AND actor='create' AND state='interrupted' AND json_extract(data,'$.result.resume_action')="
                    "'review-existing-artifacts'", (self.scope,)):
                run = json.loads(row["data"])
                intent = intents.get(row["id"]) or {}
                if (run.get("reason") in STOP_REASONS or run["result"].get("reason") in STOP_REASONS
                        or intent.get("stopped") or intent.get("cancelled") or intent.get("reason") in STOP_REASONS):
                    continue
                with recipient.target_scope(self.mind, self._run_recipient(run)):
                    plan = self.get(conn, row["plan_id"])
                if plan["status"] != "active" or not any(
                        s["id"] == row["step_id"] and s.get("run_id") == row["id"] for s in plan["steps"]):
                    continue
                try:
                    check_sources(conn, self.scope, run, run["result"], plan=plan)
                except Conflict:
                    continue
                resumable.append({"run_id": row["id"], **{k: row[k] for k in ("owner", "fence", "plan_id", "step_id")}})

            for row in conn.execute("SELECT id,state,json_extract(data,'$.recipient_person_id') AS person,"
                    "json_type(data,'$.post_settle_effects_applied') AS effects FROM mind_plan_runs WHERE scope=?" + pred +
                    " AND actor='create' AND ((state='completed' AND json_extract(data,'$.result.verified')=1)"
                    " OR (state='failed' AND json_type(data,'$.post_settle_effects_applied')='false'))",
                    (self.scope,)):
                if row["state"] == "failed":
                    failed.append((row["id"], row["person"]))
                    continue
                if row["effects"] == "false" or not conn.execute(
                        "SELECT 1 FROM mind_runtime_events WHERE scope=? AND id=?",
                        (self.scope, memory._id("runtime", row["id"] + ":result"))).fetchone():
                    completed.append((row["id"], row["person"]))
        from .companions import person_a
        for run_id, person in completed + failed:
            with recipient.target_scope(self.mind, person or person_a):
                backfill(self.mind, run_id)
        return {"recovered": recovered, "still_leased": held, "resumable_reviews": resumable,
                "completed_needing_backfill": [identifier for identifier, _ in completed]}

    def _reclaim(self, conn, row, reason, *, review=None):
        """Take back a run no executor holds any more. The fence moves, so a late answer from the
        old executor is refused; the step waits for Kin's next decision with the reason in its
        receipts."""
        run = json.loads(row["data"])
        # Contact delivery may have happened before the crash. Preserve
        # uncertainty until the existing transport reconciles receipts.
        state = "unconfirmed" if row["actor"] == "contact" else "interrupted"
        from .energy import finish_recorded_execution
        finish_recorded_execution(conn, self.mind, "work", run.get("energy_activity_id"), row["id"])
        run.update(state=state, reason=reason, checkpoint_retained=True, fence=row["fence"] + 1, lease_until=0)
        if review:
            run.update(result=review, source_ids=review["source_ids"], runtime_source_ids=review["runtime_source_ids"])
        elif (run.get("result") or {}).get("resume_action") == "review-existing-artifacts":
            run["result"].pop("resume_action")
        conn.execute("UPDATE mind_plan_runs SET state=?,lease_until=0,fence=fence+1,data=? WHERE id=?", (state, self._row(conn, "mind_plan_runs", run), row["id"]))
        with recipient.target_scope(self.mind, self._run_recipient(run)):
            plan = self.get(conn, row["plan_id"])
            step = next(s for s in plan["steps"] if s["id"] == row["step_id"])
            if step.get("run_id") == row["id"]:
                step.update(state="unconfirmed" if state == "unconfirmed" else "waiting", revision=step["revision"] + 1)
                step.pop("decision", None)
                step.setdefault("receipts", []).append(_compact_step_receipt(
                    conn, self.scope, row["id"], state, {"reason": reason, "checkpoint_retained": True, **(review or {})},
                ))
            plan.update(revision=plan["revision"] + 1, next_review_at=self.mind.clock())
            self._save(conn, plan, "reclaim:" + row["id"])

    def migrate_desires(self):
        """Preserve existing identities; migration grants no execution decision."""
        migrated = []
        with self.engine.db.connect(write=True) as conn:
            current = self.mind._load(conn)
            for desire in current["desires"].values():
                if desire["status"] not in {"wanted", "waiting", "in_progress"} or not self.mind._fresh(conn, desire["evidence"]):
                    continue
                if timestamp(desire["expires_at"]) <= timestamp(self.mind.clock()):
                    continue
                plan = self.change(conn, {"action": "create", "key": desire["id"], "desire_id": desire["id"],
                    "goal": desire["content"], "motivation": desire.get("reason") or "Continue an existing sourced wish",
                    "reason": "Identity-preserving migration; execution awaits review", "evidence_ids": [r["record_id"] for r in desire["evidence"]],
                    "steps": [{"id": "continue", "actor": desire["kind"], "goal": desire["content"], "completion": desire["completion"]}]}, "migrate:" + desire["id"])
                migrated.append(plan["id"])
        return {"plan_ids": migrated}

    def sync_wishes(self):
        """Bridge current decisions to the existing contact/research ledgers."""
        from .state import DesireChange
        created = []
        with self.engine.db.connect(write=True) as conn:
            if not enabled(conn, self.scope, "autonomous_plans"):
                return created
            state = self.mind._load(conn)
            # Completed plans are read only while their last decision's wish is unsettled (K2-21).
            rows = conn.execute("SELECT data FROM mind_plans WHERE scope=? AND " + recipient.predicate() + " AND status='active'", (self.scope,)).fetchall()
            rows += conn.execute("SELECT data FROM mind_plans WHERE scope=? AND " + recipient.predicate() + " AND status='completed' "
                                 "AND json_extract(data,'$.wish_sync')='pending'", (self.scope,)).fetchall()
            for row in rows:
                plan = json.loads(row[0])
                if plan.pop("wish_sync", None):
                    conn.execute("UPDATE mind_plans SET data=? WHERE id=?", (self._row(conn, "mind_plans", plan), plan["id"]))
                for step in plan["steps"]:
                    decision = step.get("decision", {})
                    if step["actor"] not in {"contact", "explore"} or not decision:
                        continue
                    ready = not self.waiting_reason(conn, plan, step, state)
                    if not ready:
                        if decision.get("action") not in {"wait", "abandon"}:
                            continue
                        if (decision.get("plan_revision") != plan["revision"]
                            or not self.mind.decision_current(conn, decision.get("receipt") or {}, state)
                            or decision.get("owner_epoch") != self.owner_epoch(conn)
                            or not self.mind._fresh(conn, plan["evidence"] + decision["evidence"])):
                            continue
                    did = step.get("desire_id") or (plan.get("desire_id") if len(plan["steps"]) == 1 else None)
                    # Wherever that wish now lives. A finished one may have been moved out of the
                    # document, and a miss here would not skip it — the identifier is derived from
                    # this decision, so this would make the same wish over again, with the contact
                    # it already had still to come.
                    desire = self.mind._desire(conn, state, did) if did else None
                    if desire is not None and did not in state["desires"] and desire.get("status") not in {"completed", "abandoned"}:
                        # Let go unfinished by the retention rule: the decision it came from is not
                        # made into it again, and a new decision makes a new wish, which it does not
                        # block (desire_archive).
                        if desire.get("plan_decision_id") == step["decision"]["id"]:
                            continue
                        desire = None
                    if not ready and not desire:
                        continue
                    if desire and desire.get("plan_decision_id") == step["decision"]["id"]:
                        continue
                    if desire and desire["status"] == "in_progress":
                        continue
                    if desire and desire["status"] in {"completed", "abandoned"}:
                        if not ready:
                            continue
                        # A new ready plan decision owns a new execution intent.
                        # Preserve the old wish's terminal history instead of
                        # making that history disable this plan's next step.
                        desire = None
                    strength = step.get("strength")
                    if strength is None:
                        dimension = "initiative" if step["actor"] == "contact" else "curiosity"
                        strength = desire["strength"] if desire else round(project(state["dimensions"][dimension], self.mind.clock()))
                    command = step["decision"]["id"] + ":wish"
                    now_ts = timestamp(self.mind.clock())
                    review_ts = timestamp(plan["next_review_at"])
                    floor_ts = now_ts + timedelta(hours=12)
                    if step.get("not_after"):
                        window_end = timestamp(step["not_after"])
                        wish_expires_at = max(review_ts, min(floor_ts, window_end)).isoformat()
                    else:
                        wish_expires_at = max(review_ts, floor_ts).isoformat()
                    args = dict(command_id=command, agent_version=state["agent_version"], expected_revision=state["revision"],
                        evidence_ids=[r["record_id"] for r in step["decision"]["evidence"]], reason=step["decision"]["reason"],
                        content=step["goal"], topic=plan["goal"][:500], kind=step["actor"], strength=strength,
                        expires_at=wish_expires_at, completion=step["completion"])
                    activity = step.get("activity_ref") or plan.get("activity_ref") or (desire or {}).get("activity_ref")
                    if activity and step["actor"] == "contact":
                        args["activity_ref"] = activity
                    if desire:
                        args.update(action="update", desire_id=did)
                    else:
                        args.update(action="create")
                    result = self.mind._apply_desire(conn, state, DesireChange(**args), command)
                    did = result["desire_id"]
                    status = "wanted" if ready else "abandoned" if decision["action"] == "abandon" else "waiting"
                    state["desires"][did].update(status=status, plan_id=plan["id"], plan_step_id=step["id"],
                        plan_decision_id=step["decision"]["id"], decision_receipt=step["decision"]["receipt"],
                        delivery_artifacts=[dict(a) for a in step.get("delivery_artifacts", [])])
                    step["desire_id"] = did
                    # Linking a host delivery handle is not a semantic revision.
                    conn.execute("UPDATE mind_plans SET data=? WHERE id=?", (self._row(conn, "mind_plans", plan), plan["id"]))
                    created.append(did)
            if created:
                self.mind._retarget(conn, state, self.mind.clock())
                state.update(revision=state["revision"] + 1, updated_at=self.mind.clock())
                self.mind._save(conn, state)
                # A revision with no row of its own is a hole in the history: whoever later asks
                # what the state was just before some event has to read across it and guess, and
                # the reversion path used to fail on the guess rather than on the gap. This bump
                # is the host's own, so it gets the host's own event, named after what it did.
                self.mind._history(conn, "mind_" + digest([self.scope, "plan-wish-sync", state["revision"]])[:32],
                                   state, "plan-wish-sync", {"desire_ids": created})
        return created

    def linked_ready(self, conn, desire, state=None):
        if not desire.get("plan_id"):
            return True
        from .companions import person_a
        with recipient.target_scope(self.mind, desire.get("recipient_person_id", person_a)):
            plan = self.get(conn, desire["plan_id"])
            step = next((s for s in plan["steps"] if s["id"] == desire.get("plan_step_id")), None)
            return bool(step and step.get("decision", {}).get("id") == desire.get("plan_decision_id")
                        and not self.waiting_reason(conn, plan, step, state))

    def owner_linked(self, conn, desire):
        """A wish that carries a step of 用户甲's own (owner_origin)."""
        if not desire.get("plan_id"):
            return False
        from .companions import person_a
        with recipient.target_scope(self.mind, desire.get("recipient_person_id", person_a)):
            try:
                plan = self.get(conn, desire["plan_id"])
            except Missing:
                return False
            step = next((s for s in plan["steps"] if s["id"] == desire.get("plan_step_id")), None)
            return bool(step and owner_origin(plan, step))

    def settle_linked(self, conn, desire, receipt):
        if not desire.get("plan_id"):
            return
        from .companions import person_a
        with recipient.target_scope(self.mind, desire.get("recipient_person_id", person_a)):
            plan = self.get(conn, desire["plan_id"])
            step = next(s for s in plan["steps"] if s["id"] == desire["plan_step_id"])
            if any(r.get("id") == receipt["id"] for r in step["receipts"]):
                return
            step["receipts"].append(receipt)
            step.update(state="completed" if receipt.get("complete") else "waiting", revision=step["revision"] + 1)
            step.pop("decision", None)
            plan.update(revision=plan["revision"] + 1, next_review_at=self.mind.clock())
            self._finish(plan)
            self._save(conn, plan, "linked:" + receipt["id"])
