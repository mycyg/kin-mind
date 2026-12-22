"""Durable internal stimuli. A clock crossing queues one appraisal, not a send."""

import json
from datetime import timedelta

from eventmem.core.db import Conflict, Missing, digest, dumps
from eventmem.core.models import SourceInput

from .state import project
from . import recipient
from .model_runtime import verified_decision

# Whether a store's local day has anniversaries, read once a day by this process: the moments are
# read from every affect event, which is too much for each minute of the day (initiative.moments).
_ANNIVERSARY_DAY = {}


class ActionEvents:
    def __init__(self, mind):
        self.mind = mind

    def emit(self, conn, kind, key, data, *, shared=False):
        # A shared concern has one clock edge, regardless of which recipient checks first.
        parts = [self.mind.scope.key(), kind, key]
        identifier = "action_" + digest(parts if shared else recipient.key(parts))[:32]
        payload = {**data, "recipient_person_id": recipient.current()}
        existing = conn.execute("SELECT state,data FROM mind_action_events WHERE id=?", (identifier,)).fetchone()
        if existing and existing["state"] == "needs-review":
            old_data = json.loads(existing["data"] or "{}")
            job_id = old_data.get("job_id")
            jobs = conn.execute("SELECT 1 FROM sqlite_master WHERE name='mind_appraisals'").fetchone()
            job = conn.execute("SELECT state FROM mind_appraisals WHERE id=?", (job_id,)).fetchone() if jobs and job_id else None
            if (job_id and not job) or (job and job[0] == "needs-repair") or (not job_id):
                old_comparable = {k: v for k, v in old_data.items() if k not in {"job_id", "source_id"}}
                if old_comparable != payload or (job_id and not job):
                    conn.execute(
                        "UPDATE mind_action_events SET state='pending',created_at=?,data=? WHERE id=?",
                        (self.mind.clock(), dumps(payload), identifier),
                    )
                    return identifier
        conn.execute(
            "INSERT OR IGNORE INTO mind_action_events VALUES(?,?,?,?,?,?)",
            (
                identifier,
                self.mind.scope.key(),
                kind,
                self.mind.clock(),
                "pending",
                dumps(payload),
            ),
        )
        return identifier

    def configure(self, request):
        def apply(conn, state, eid):
            refs = self.mind._evidence(conn, request["evidence_ids"])
            if not refs or any(r["authority"] != "explicit" for r in refs):
                raise Conflict("Action policy requires explicit owner evidence")
            current = state["dimensions"]["initiative"]
            current.update(
                score=self.mind._initiative_value(conn, state, self.mind.clock()),
                at=self.mind.clock(),
            )
            from .autonomy_schema import enabled
            semantic = enabled(conn, self.mind.scope.key())
            state["action_policy"] = {
                "version": request["agent_version"],
                "trigger": "semantic-decision" if semantic else "affect",
                "configured_at": self.mind.clock(),
                "evidence": refs,
                "reason": request["reason"],
                "event_id": eid,
            }
            state["profile"]["contact"].pop("reset", None)
            state["profile"]["contact"]["reset_policy"] = "deepseek-appraisal"
            state["profile"]["exploration"] = {
                "trigger": "semantic-decision" if semantic else "curiosity",
                "threshold": None if semantic else 75,
                "budget_seconds": 1200,
            }
            state["profile_version"] = eid
            self.emit(
                conn,
                "bootstrap",
                eid,
                {
                    "evidence_ids": request["evidence_ids"],
                    "agent_version": request["agent_version"],
                    "reason": request["reason"],
                },
            )
            return {
                "state": "configured",
                "appraisal": "pending",
                "policy": state["action_policy"],
            }

        return self.mind._mutate(request, "action-policy", apply)

    def crossings(self):
        with self.mind.engine.db.connect(write=True) as conn:
            return self._due_reviews(conn, self.mind._load(conn))

    def _due_reviews(self, conn, state):
        """What has run its course asks Kin to look again; nothing is changed for her (K1-02, K1-04).
        A short-term drive past its end, and a rhythm phase past its half-life with no word from 用户甲
        since. Each asks once, keyed by what ended."""
        from .rhythm import stamp
        from .state import motivation_expiry, timestamp
        now = self.mind.clock()
        queued = []
        for name in ("initiative", "curiosity"):
            entry = state["dimensions"].get(name) or {}
            until = motivation_expiry(entry)
            if until and timestamp(until) <= timestamp(now) and entry.get("evidence") and self.mind._entry_fresh(conn, entry):
                queued.append(self.emit(conn, "motivation-review", [name, entry["motivation"].get("episode_id"), until], {
                    "dimension": name, "ended_at": until, "reason": "This short-term drive has run its course",
                    "evidence_ids": [r["record_id"] for r in entry["evidence"]], "agent_version": state["agent_version"]}))
        from .trait_refs import links_fresh
        for desire in state["desires"].values():
            if not recipient.belongs(desire):
                continue
            # K1-19: a wish that rested on a trait which has since moved is not ready; Kin is asked
            # once per trait revision set whether it still holds.
            if desire.get("trait_revisions") and desire["status"] in {"wanted", "waiting"} and not links_fresh(conn, self.mind, desire):
                queued.append(self.emit(conn, "wish-review", [desire["id"], "trait", sorted(desire["trait_revisions"].items())], {
                    "desire_id": desire["id"], "reason": "A trait this wish rested on was revised",
                    "evidence_ids": [r["record_id"] for r in desire.get("evidence", [])], "agent_version": state["agent_version"]}))
        # Changed concerns use the existing review lane for contact AND exploration.
        # A repeated tick asks once for this dependency revision set; it never resumes a wish.
        for desire in state["desires"].values():
            if not recipient.belongs(desire):
                continue
            if (desire["status"] != "wanted" or not desire.get("concern_revisions")
                    or timestamp(desire["expires_at"]) <= timestamp(now)
                    or self.mind._concern_links_fresh(conn, state, desire)):
                continue
            current = [(cid, state.get("concerns", {}).get(cid, {}).get("revision"))
                       for cid in sorted(desire["concern_revisions"])]
            queued.append(self.emit(conn, "wish-review", [desire["id"], "concern", current], {
                "desire_id": desire["id"], "kind": desire["kind"],
                "reason": "A concern this wish rested on changed; resume/link to confirm it, or wait/abandon",
                "evidence_ids": [r["record_id"] for r in desire.get("evidence", [])],
                "agent_version": state["agent_version"]}))
        # A contact wish -- a share among them -- still unsent a day after it was made is put to Kin
        # again, once a day while it stands, instead of running out unseen: a decided share sat for six
        # days and expired without a word (2026-09-20 to 26). Her own wait until a later time stands,
        # and a wish of a plan is its plan's to review.
        from .initiative import UNSENT_CONTACT_HOURS, unsent_contacts
        for entry in unsent_contacts(conn, self.mind, state, now):
            desire = state["desires"][entry["desire_id"]]
            wait, refs = desire.get("contact_wait") or {}, desire.get("evidence") or []
            if (desire.get("plan_id") or not refs or not self.mind._fresh(conn, refs)
                    or (wait.get("condition") == "time" and wait.get("retry_at") and timestamp(wait["retry_at"]) > timestamp(now))):
                continue
            queued.append(self.emit(conn, "wish-review", [desire["id"], "unsent", int(entry["hours_since_made"] // UNSENT_CONTACT_HOURS)], {
                "desire_id": desire["id"], "reason": "This contact wish has stood a day or more without being sent",
                "evidence_ids": [r["record_id"] for r in refs], "agent_version": state["agent_version"]}))
        expired = sorted(d["id"] for d in state["desires"].values()
                         if recipient.belongs(d)
                         and d["status"] in {"wanted", "waiting", "in_progress"}
                         and timestamp(d["expires_at"]) <= timestamp(now))
        if expired:
            # One question for the wishes whose window closed unsettled; asked again only when that set changes.
            fresh = []
            for identifier in expired[:12]:
                refs = state["desires"][identifier].get("evidence") or []
                if refs and self.mind._fresh(conn, refs):
                    fresh.extend(r["record_id"] for r in refs)
            queued.append(self.emit(conn, "expired-wish-review", [expired], {
                "desire_ids": expired[:12], "reason": "These wishes passed their window without being settled",
                "evidence_ids": list(dict.fromkeys(fresh))[:24], "agent_version": state["agent_version"]}))
        rhythm = state.get("rhythm")
        # An enabled idle clock is the model's explicit next look. Do not wake it
        # sooner merely because the alertness curve passed a half-life. Inputs,
        # wishes and plans above remain independent wakeups. Older stores without
        # a live idle clock retain their once-per-phase review.
        configured = conn.execute("SELECT 1 FROM sqlite_master WHERE name='mind_memory_config'").fetchone()
        row = conn.execute("SELECT data FROM mind_memory_config WHERE scope=?", (self.mind.scope.key(),)).fetchone() if configured else None
        settings = json.loads(row[0]) if row else {}
        idle_clock = settings.get("idle") and settings.get("semantic") and recipient.cursor(
            conn, self.mind.scope.key(), "mind_action_schedule" if settings.get("operational_lanes") else "mind_semantic_cursor")
        if rhythm and rhythm.get("half_life_minutes") and not idle_clock:
            ends = stamp(rhythm["at"]) + timedelta(minutes=rhythm["half_life_minutes"])
            if ends <= stamp(now) and self.mind._fresh(conn, rhythm.get("evidence", [])):
                queued.append(self.emit(conn, "rhythm-review", [rhythm.get("event_id"), ends.isoformat()], {
                    "phase": rhythm.get("phase"), "ended_at": ends.isoformat(),
                    "reason": "The rhythm phase Kin gave has passed its half-life",
                    "evidence_ids": [r["record_id"] for r in rhythm.get("evidence", [])], "agent_version": state["agent_version"]}))
        # Three dated things wake the idle review a boredom wake is (play.wake), each once, keyed by
        # what came due, and only with its setting on: a sealed letter or diary that opened, a concern
        # whose time to come up again arrived, a day that is an anniversary of a shared moment. They
        # let Kin notice it; whether to say anything stays hers.
        if settings.get("sealed_entries") is True:
            from . import sealed
            for entry in sealed.opened(conn, self.mind.scope.key(), now):
                queued.append(self.emit(conn, "idle-review", ["sealed", entry["source_id"]], {
                    "sealed_kind": entry["kind"], "reason": "A sealed " + entry["kind"] + " opened on its day",
                    "evidence_ids": [entry["record_id"]], "agent_version": state["agent_version"]}))
        timed = {cid: c for cid, c in (state.get("concerns") or {}).items() if c.get("surface_after")}
        if timed and settings.get("timed_concerns") is True and self.mind._continuity_flags(conn, state)["concerns"]:
            from .memory import in_quiet_hours
            if settings.get("idle_quiet_minutes") is not None and in_quiet_hours(self.mind, conn, now):
                timed = {}
        if timed and settings.get("timed_concerns") is True and self.mind._continuity_flags(conn, state)["concerns"]:
            from .continuity import low_confidence, timed_entering
            shown = [{**c, "needs_review": low_confidence(c) or not self.mind._concern_fresh(conn, c)} for c in timed.values()]
            for cid in timed_entering(conn, self.mind.scope.key(), shown, now):
                after = timed[cid]["surface_after"]
                queued.append(self.emit(conn, "idle-review", ["concern", cid, after], {
                    "concern_id": cid, "surface_after": after,
                    "reason": "The time Kin gave this concern to come up again has come; whether to raise it stays Kin's",
                    "evidence_ids": [r["record_id"] for r in timed[cid]["evidence"]], "agent_version": state["agent_version"]}, shared=True))
        policy = (state.get("action_policy") or {}).get("evidence") or []
        if settings.get("anniversaries") is True and policy and self.mind._fresh(conn, policy):
            from .initiative import anniversaries_today, local_day
            day, store = local_day(now).isoformat(), (str(self.mind.engine.db.root), self.mind.scope.key())
            if _ANNIVERSARY_DAY.get(store, (None,))[0] != day:
                _ANNIVERSARY_DAY[store] = (day, bool(anniversaries_today(conn, self.mind, now)))
            if _ANNIVERSARY_DAY[store][1]:
                queued.append(self.emit(conn, "idle-review", ["anniversary", day], {
                    "day": day, "reason": "Today is an anniversary of a shared moment: a fact of the date, not a reminder, task or reason to contact",
                    "evidence_ids": [r["record_id"] for r in policy], "agent_version": state["agent_version"]}))
        return queued

    def drain(self, jobs):
        def event_state(job_id):
            status = jobs.status(job_id) if job_id else None
            if not isinstance(status, dict):
                return "needs-review"
            state = status.get("state")
            if state in {"complete", "superseded"}:
                return state
            if state in {"pending", "running", "batched", "retry", "waiting", "waiting_config"}:
                return "queued"
            return "needs-review"

        query = "SELECT * FROM mind_action_events WHERE scope=? AND " + recipient.predicate()
        with self.mind.engine.db.connect() as conn:
            rows = conn.execute(query + " AND state='pending' ORDER BY created_at,id LIMIT 16",
                                (self.mind.scope.key(),)).fetchall()
            queued = conn.execute(query + " AND state='queued'", (self.mind.scope.key(),)).fetchall()

        def fresh(data):
            with self.mind.engine.db.connect() as conn:
                try:
                    return self.mind._fresh(conn, self.mind._evidence(conn, data.get("evidence_ids", [])))
                except (Conflict, Missing, KeyError):
                    return False

        idle_batch = []
        for row in rows:
            data = json.loads(row["data"])
            if not fresh(data):
                with self.mind.engine.db.connect(write=True) as conn:
                    conn.execute("UPDATE mind_action_events SET state='needs-review' WHERE id=?", (row["id"],))
                continue
            if not data.get("job_id"):
                source = self.mind.engine.receive(
                    SourceInput(
                        namespace="mind-internal-event",
                        key=row["id"],
                        scope=self.mind.scope,
                        authority="model",
                        kind="observation",
                        session="internal-mind",
                        occurred_at=row["created_at"],
                        extract=False,
                        text=dumps({"kind": row["kind"], **data}),
                        metadata={
                            "host_event": "internal-" + row["kind"],
                            "role": "assistant",
                            "internal": True,
                            "event_id": row["id"],
                        },
                    )
                )
                if row["kind"] == "idle-review":
                    idle_batch.append((row, data, source))
                    continue
                ids = list(dict.fromkeys([source["id"], *data.get("evidence_ids", [])]))
                job = jobs.enqueue(
                    ids,
                    data["agent_version"],
                    origin="reflection",
                    stimulus=row["kind"],
                )
                data.update(job_id=job["id"], source_id=source["id"])
            next_state = event_state(data.get("job_id"))
            with self.mind.engine.db.connect(write=True) as conn:
                conn.execute(
                    "UPDATE mind_action_events SET state=?,data=? WHERE id=?",
                    (
                        next_state,
                        dumps({**data,"recipient_person_id":recipient.current()}),
                        row["id"],
                    ),
                )
        if idle_batch:
            # Coalesce multiple idle-review triggers firing in the same drain (e.g. several concerns
            # sharing an exact surface_after timestamp) into one appraisal job instead of N duplicate calls.
            combined_ids = list(dict.fromkeys(
                identifier
                for _, data, source in idle_batch
                for identifier in (source["id"], *data.get("evidence_ids", []))
            ))
            job = jobs.enqueue(
                combined_ids,
                idle_batch[0][1]["agent_version"],
                origin="reflection",
                stimulus="idle-review",
            )
            next_state = event_state(job["id"])
            with self.mind.engine.db.connect(write=True) as conn:
                for row, data, source in idle_batch:
                    data.update(job_id=job["id"], source_id=source["id"])
                    conn.execute(
                        "UPDATE mind_action_events SET state=?,data=? WHERE id=?",
                        (next_state, dumps({**data, "recipient_person_id": recipient.current()}), row["id"]),
                    )

        # Poll the previous queue after submitting every new trigger, including
        # the idle batch. Several coalesced triggers can share one appraisal.
        polled = {}
        for row in queued:
            data = json.loads(row["data"])
            job_id = data.get("job_id")
            if job_id not in polled:
                polled[job_id] = event_state(job_id)
            state = polled[job_id] if fresh(data) else "needs-review"
            if state != "queued":
                with self.mind.engine.db.connect(write=True) as conn:
                    conn.execute("UPDATE mind_action_events SET state=? WHERE id=? AND state='queued'",
                                 (state, row["id"]))

    def review_unselected(self):
        view = self.mind.read()
        from .autonomy_schema import enabled, optimized
        with self.mind.engine.db.connect() as conn:
            semantic = enabled(conn, self.mind.scope.key())
            versions = optimized(conn, self.mind.scope.key(), "wish_version_review")
        if (
            not view.get("action_policy")
            or view["action_policy"]["needs_review"]
        ):
            return
        with self.mind.engine.db.connect(write=True) as conn:
            from . import compat
            current = compat.stamp(self.mind, conn)
            for d in view["desires"]:
                if d["status"] != "wanted" or d["expired"] or d["needs_review"]:
                    continue
                receipt = d.get("decision_receipt", {})
                if d["kind"] == "explore" and not verified_decision(receipt):
                    self.emit(
                        conn,
                        "wish-review",
                        [d["id"], d["revision"]],
                        {
                            "desire_id": d["id"],
                            "evidence_ids": [r["record_id"] for r in d["evidence"]],
                            "agent_version": view["agent_version"],
                        },
                    )
                elif (
                    versions
                    and semantic
                    and verified_decision(receipt)
                    and receipt.get("compat")
                    and not compat.holds(receipt["compat"], current)
                ):
                    # A wish decided under a configuration that has since changed in what decides
                    # behaviour is not ready any more. Ask once what to do with it, per wish and
                    # configuration. A deployment that only moves agent_version asks nothing (K1-13).
                    self.emit(
                        conn,
                        "wish-review",
                        [d["id"], "compat", current["key"]],
                        {
                            "desire_id": d["id"],
                            "evidence_ids": [r["record_id"] for r in d["evidence"]],
                            "agent_version": view["agent_version"],
                            "reason": "The decision behind this wish was made before " + compat.stale_reason(receipt["compat"], current),
                        },
                    )

    def exploration_candidate(self, *, computer_available: bool | None = None):
        from datetime import timedelta

        from .companions import person_a
        from .habits import ConversationHabits
        from .state import timestamp
        preferences = ConversationHabits(self.mind).read()["preferences"]
        if preferences["exploration_paused"]:
            return {"state": "waiting", "reason": "owner-paused-exploration"}
        interval = preferences["exploration_min_interval_minutes"]
        if interval:
            with self.mind.engine.db.connect() as conn:
                exists = conn.execute("SELECT 1 FROM sqlite_master WHERE name='mind_explorations'").fetchone()
                previous = conn.execute("SELECT MAX(created_at) FROM mind_explorations WHERE scope=?", (self.mind.scope.key(),)).fetchone()[0] if exists else None
            if previous and timestamp(previous)+timedelta(minutes=interval)>timestamp(self.mind.clock()):
                return {"state": "waiting", "reason": "owner-exploration-interval", "next_at": (timestamp(previous)+timedelta(minutes=interval)).isoformat()}
        view = self.mind.read()
        if (view.get("action_policy") or {}).get("needs_review"):
            return {"state": "waiting", "reason": "action-policy-needs-review"}
        from .autonomy_schema import enabled
        current_person = recipient.current()
        with self.mind.engine.db.connect() as conn:
            semantic = enabled(conn, self.mind.scope.key())
            if self.mind._action_review_pending(conn):
                return {"state": "waiting", "reason": "action-appraisal-pending"}
            extra_recipients = sorted({
                d.get("recipient_person_id", person_a)
                for d in self.mind._load(conn)["desires"].values()
                if d.get("kind") == "explore" and d.get("status") == "wanted"
            } - {current_person})
        desires = list(view["desires"])
        for person in extra_recipients:
            with recipient.target_scope(self.mind, person):
                desires.extend(self.mind.read()["desires"])
        choices = [
            d
            for d in desires
            if d["kind"] == "explore"
            and d["status"] == "wanted"
            and not d["expired"]
            and not d["needs_review"]
            and not d.get("concern_needs_review")
        ]
        from .plans import AutonomousPlans
        plans = AutonomousPlans(self.mind)
        with self.mind.engine.db.connect() as conn:
            ready_choices = []
            for d in choices:
                with recipient.target_scope(self.mind, d.get("recipient_person_id", person_a)):
                    if not self.mind._action_review_pending(conn, d) and plans.linked_ready(conn, d):
                        ready_choices.append(d)
            choices = ready_choices
        if view.get("action_policy"):
            with self.mind.engine.db.connect() as conn:
                choices = [
                    d
                    for d in choices
                    if verified_decision(d.get("decision_receipt", {}))
                    and (not semantic or self.mind.decision_current(conn, d.get("decision_receipt", {})))
                ]
        # Kin's own explorations, play among them, wait for the next day once today's are used up;
        # a wish that carries 用户甲's own step does not (play.left). No limit set is no limit: `None`
        # is not zero, so only an explicit count that has run out holds her back.
        from .play import play_left
        with self.mind.engine.db.connect() as conn:
            owners = set()
            for d in choices:
                with recipient.target_scope(self.mind, d.get("recipient_person_id", person_a)):
                    if plans.owner_linked(conn, d):
                        owners.add(d["id"])
        left = play_left(self.mind)
        limited = left is not None and left <= 0 and any(d["id"] not in owners for d in choices)
        if limited:
            choices = [d for d in choices if d["id"] in owners]
        # A wish whose run ended without a result waits out a pause before its one retry (exploration.py).
        now = timestamp(self.mind.clock())
        pause = lambda d: (d.get("exploration_retry") or {}).get("not_before")
        pausing = [pause(d) for d in choices if pause(d) and timestamp(pause(d)) > now]
        choices = [d for d in choices if not (pause(d) and timestamp(pause(d)) > now)]
        skipped_computer = False
        if computer_available is False:
            skipped_computer = any(d.get("exploration_target") == "computer" for d in choices)
            choices = [d for d in choices if d.get("exploration_target") != "computer"]
        if not choices:
            if skipped_computer:
                return {"state": "waiting", "reason": "computer-exploration-disabled"}
            if pausing:
                return {"state": "waiting", "reason": "exploration-retry-pending", "next_at": min(pausing, key=timestamp)}
            return {"state": "waiting", "reason": "daily-limit-reached" if limited else "no-exploration-intent"}
        from .play import recent_target_balance
        with self.mind.engine.db.connect() as conn:
            play_boost = 15 if recent_target_balance(conn, self.mind.scope.key())["play_underrepresented"] else 0
        desire = min(
            choices,
            key=lambda d: (
                0 if current_person == person_a or d.get("recipient_person_id", person_a) == current_person else 1,
                -(d["strength"] + (play_boost if d.get("exploration_target") == "play" else 0)),
                d["created_at"],
                d["id"],
            ),
        )
        return {
            "state": "ready",
            "desire": desire,
            "revision": view["revision"],
            **({"origin": "owner"} if desire["id"] in owners else {}),
        }
