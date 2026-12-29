"""Bounded exploration. Only validated final results enter memory.

Executor protocol. `Explorations.run` calls its runner as

    runner(executable, payload, workdir, *, budget_seconds, canceled, model=None, **options)

- executable: what the backend's `prepare` gave (None for the DSH helper, dsh_executor).
- payload: the reviewed input (question, evidence with ids and versions, previous
  explorations). It is data, never instructions.
- workdir: a private directory the executor creates (mode 0700) and owns.
- budget_seconds: the TOTAL ceiling — waiting, tool calls and bounded format repair
  included; any per-request timeout is bounded by the remaining budget.
- canceled: returns True when the run must stop (owner task, lease loss, stop file).
- options: backend extras (`web`/`continuation`/`on_started`).

The runner returns a dict matching `ExecutionReport`: a terminal state
(complete / failed / timed-out / preempted), a validated `Findings` dump or None,
usage separated into not_dispatched / reported / unknown, the native execution id,
the exit code, start/finish stamps and the backend identity (executor vs model
provider). An interrupted run also leaves a `checkpoint` a later attempt can
continue from. `normalize_execution_report` fills contract defaults around the
minimal dicts of older runners. The executor is the DSH helper (dsh_executor); historical
receipts of the Codex and kimi CLIs stay valid as data.
"""

from __future__ import annotations

import json
import re
import time
from contextlib import ExitStack
from datetime import timedelta
from pathlib import Path
from typing import Literal
from urllib.parse import unquote, urlparse

from pydantic import Field, field_validator

from eventmem.core.db import Conflict, Missing, digest, dumps
from eventmem.core.engine import DERIVED_CONFLICTS, root_id
from eventmem.core.models import Model, SourceInput

from . import liveness
from .memory import MemoryContinuity
from .source_ledger import valid_wechat_locator, valid_wechat_receipt
from .state import DesireChange, timestamp

EXECUTION_STATES = ("complete", "failed", "timed-out", "preempted")
# A run that ends without a result -- failed, timed out, or complete with nothing -- used to leave its
# wish waiting for new evidence, which nothing ever brought: both explorations of 2026-09-23 ran out
# that way. The wish is tried again this many times, no sooner than this, whenever the host is next
# idle; one more such end settles it, with the reason.
EXPLORATION_RETRIES = 1
EXPLORATION_RETRY_SECONDS = 1800
# How a failure is named in the wish's reason: a code a host or an executor wrote, never words.
FAILURE_CODE = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}")
# What a run whose words were taken still shows of itself among the previous explorations: its
# identity, state and time, and the wish it was for. Its report, while it stands, says the rest.
KEPT_WHEN_ERASED = ("id", "state", "created_at", "desire_id")
USAGE_STATUSES = ("not_dispatched", "reported", "unknown")


class UsageReport(Model):
    """What the backend said about model usage. A run that never reached the model
    is `not_dispatched`; one that ran but reported nothing is `unknown`. A missing
    count is never a zero."""

    status: Literal["not_dispatched", "reported", "unknown"] = "unknown"
    per_request: list[dict] = Field(default_factory=list)
    total: dict | None = None


class ExecutionReport(Model):
    """The executor contract; see the module docstring. `result` is a validated
    `Findings` dump and only a `complete` state may carry one."""

    state: Literal["complete", "failed", "timed-out", "preempted"]
    result: dict | None = None
    partial: bool = True
    reason: str | None = None
    executor: str = "codex-cli"
    provider: str | None = None
    model: str | None = None
    reasoning: str | None = None
    executor_version: str | None = None
    config_digest: str | None = None
    native_execution_id: str | None = None
    exit_code: int | None = None
    started_at: float | None = None
    finished_at: float | None = None
    seconds: float | None = None
    attempt: int = 1
    workdir: str | None = None
    input_sources: list[dict] = Field(default_factory=list)
    usage: UsageReport = Field(default_factory=UsageReport)
    checkpoint: dict | None = None


def normalize_execution_report(raw):
    """Contract defaults around what a runner returned, keeping its extra keys."""
    known = {key: raw[key] for key in ExecutionReport.model_fields if key in raw}
    report = ExecutionReport.model_validate(known)
    return {**raw, **report.model_dump()}


class Citation(Model):
    url: str = Field(min_length=1, max_length=2000)
    title: str = Field(min_length=1, max_length=500)

    @field_validator("url")
    @classmethod
    def source_url(cls, value):
        if value == "computer://current-context" or re.fullmatch(
                r"computer://app/[A-Za-z0-9_.:-]{1,300}", value):
            return value
        if value.startswith("wechat://"):
            if not valid_wechat_locator(value):
                raise ValueError("A WeChat citation names an event, thread or file returned by the reader")
            return value
        if value.startswith("memory://"):
            # A host-internal evidence locator: the source id of material the host
            # itself supplied to the run (the ledger's historical layer).
            identifier = value[9:]
            if not re.fullmatch(r"[A-Za-z0-9_.:-]{1,200}", identifier):
                raise ValueError("A memory citation names one supplied evidence source id")
            return value
        if value.startswith("file://"):
            parsed = urlparse(value)
            if parsed.netloc not in {"", "localhost"}:
                raise ValueError(
                    "A local citation must not point to a remote file host"
                )
            value = unquote(parsed.path)
        if not value.startswith(("https://", "http://", "/")):
            raise ValueError("Use an actual URL or an authorized local document path")
        return value


class AssistanceHint(Model):
    action: str = Field(min_length=1)
    reason: str = Field(min_length=1)
    completion: str = Field(min_length=1)


class Findings(Model):
    topic_tags: list[str] = Field(default_factory=list, max_length=8)
    perspective: Literal['external_commentary','reported_facts','kin_reflection','mixed'] = 'mixed'
    summary: str = Field(min_length=1)
    findings: list[str]
    sources: list[Citation]
    open_questions: list[str]
    suggested_share: str | None = None
    # Kin's own word on the run and what it sparked (play.after_activity); free strings never fail a result.
    enjoyment: str | None = Field(default=None, description="这一趟你自己觉得好玩写 fun，没意思写 meh，说不上来就 null。")
    new_interests: list[str] = Field(default_factory=list, description="这一趟里冒出来、以后还想再碰的新兴趣，几个字的短词；没有就留空。")
    actionable_work: str | None = Field(
        default=None,
        description=(
            "可选：如果这趟探索发现了值得顺手帮对方（person:person_a）做成完整交付物的工作线索（如审阅批注、核对表、调研简报、修订副本或实用脚本），"
            "简述建议交付物以及已核对的聊天或文件依据；纯玩、兴趣闲逛或无需动手时写 null。"
        ),
    )
    assistance_needed: AssistanceHint | None = None
    # Backward-compatible: claims keyed by their 1-based finding index, mapped to
    # evidence ids from the run's source ledger (read receipts or memory:// ids).
    # Absent on legacy output; the host maps `sources` strictly instead.
    evidence_map: dict[str, list[str]] | None = Field(
        default=None,
        description=(
            "可选的结论与证据映射。键是 findings 中从 1 开始的序号，如 '1'；值是非空列表，"
            "只填可引用的 state=observed 工具回执或已给来源、历史来源中的完整 evidence_id 或 locator。"
            "不填说明文字、缩短编号、版本哈希、review_* 或 action_* 编号；不需要逐项映射时使用 null。"
        ),
    )


def exploration_energy_kind(data, conn=None, scope=None):
    """Energy cost kind for an exploration run: 'play' for play targets, else 'explore'.

    Respects stored `energy_kind` and preserves legacy in-flight rows that started under 'explore'.
    """
    if isinstance(data, dict):
        explicit = data.get("energy_kind")
        if explicit in {"explore", "play"}:
            return explicit
        if data.get("exploration_target") == "play":
            aid = data.get("energy_activity_id")
            if conn is not None and scope and isinstance(aid, str) and aid:
                if conn.execute("SELECT 1 FROM sqlite_master WHERE name='mind_energy_events'").fetchone():
                    legacy = conn.execute(
                        "SELECT 1 FROM mind_energy_events WHERE scope=? AND event_id=?",
                        (scope, "explore:" + aid),
                    ).fetchone()
                    if legacy:
                        return "explore"
            return "play"
    return "explore"


class Explorations:
    def __init__(self, mind):
        self.mind, self.engine = mind, mind.engine
        with self.engine.db.connect() as conn:
            conn.execute(
                "CREATE TABLE IF NOT EXISTS mind_explorations(id TEXT PRIMARY KEY,scope TEXT NOT NULL,state TEXT NOT NULL,created_at TEXT NOT NULL,data TEXT NOT NULL)"
            )
            conn.execute(
                "CREATE UNIQUE INDEX IF NOT EXISTS mind_exploration_active ON mind_explorations(scope) WHERE state='running'"
            )

    def recent(self, limit=3):
        """The latest runs, newest first, as the previous explorations are shown. A run whose words
        were taken -- by what it names, or because it names nothing of what it was shown, as a run
        from before this release (`erasure.UNNAMED`) -- shows its identity and state, and the
        summary of its report while the report stands: a report goes with what it was written
        from, so one still there may be shown. Without it, the run names no report either, so no
        brief names a deleted one as shown (CL6D-MM-04)."""
        with self.engine.db.connect() as conn:
            return [
                self._shown(conn, dict(json.loads(r["data"]), id=r["id"], state=r["state"], created_at=r["created_at"]))
                for r in conn.execute(
                    "SELECT * FROM mind_explorations WHERE scope=? ORDER BY created_at DESC LIMIT ?",
                    (self.mind.scope.key(), limit),
                ).fetchall()
            ]

    def _shown(self, conn, run):
        from .erasure import ERASED, UNNAMED_MARK

        if not run.get(UNNAMED_MARK) and ERASED not in dumps(run):
            return run
        shown = {key: run[key] for key in KEPT_WHEN_ERASED if key in run}
        sid = run.get("source_id")
        found = conn.execute("SELECT blob FROM sources WHERE id=? AND deleted=0", (sid,)).fetchone() if isinstance(sid, str) else None
        if not found:
            return shown
        shown["source_id"] = sid
        root = conn.execute("SELECT data FROM records WHERE id=? AND deleted=0", (root_id(sid),)).fetchone()
        try:
            text = json.loads(root[0]).get("content") if root else (self.engine.db.blobs / found[0]).read_text()
            summary = (json.loads(text).get("result") or {}).get("summary")
        except (OSError, ValueError, AttributeError, TypeError):
            summary = None
        if isinstance(summary, str) and summary.strip() and summary != ERASED:
            shown["result"] = {"summary": summary}
        return shown

    def reclaim_dead(self):
        """Take back a running exploration whose worker is provably gone (the host timed it out or
        restarted) at the next look, not only at the next start-up: the pid is dead or became
        another process, or the deadline it recorded has passed. A row that cannot be shown dead
        stays running (K2-09)."""
        scope = self.mind.scope.key()
        with self.engine.db.connect() as conn:
            if not liveness.checks_enabled(conn, scope):
                return []
            dead = [r["id"] for r in conn.execute("SELECT id,data FROM mind_explorations WHERE scope=? AND state='running'", (scope,))
                    if not liveness.record_alive(json.loads(r["data"]).get("liveness"))]
        if not dead:
            return []
        with self.engine.db.connect(write=True) as conn:
            current, reclaimed = self.mind._load(conn), []
            for row in conn.execute("SELECT id,data FROM mind_explorations WHERE scope=? AND state='running'", (scope,)).fetchall():
                data = json.loads(row["data"])
                if row["id"] not in dead or liveness.record_alive(data.get("liveness")):
                    continue
                if data.get("execution_started_at") and data.get("energy_activity_id"):
                    from .energy import execution
                    execution(conn, self.mind, exploration_energy_kind(data, conn, scope), data["energy_activity_id"], row["id"], "finished")
                conn.execute("UPDATE mind_explorations SET state='interrupted' WHERE id=? AND scope=? AND state='running'", (row["id"], scope))
                desire = current["desires"].get(data.get("desire_id"))
                if desire and desire["status"] == "in_progress":
                    desire.update(status="wanted", revision=desire["revision"] + 1, updated_at=self.mind.clock())
                reclaimed.append(row["id"])
            if reclaimed:
                current["revision"] += 1
                current["updated_at"] = self.mind.clock()
                self.mind._save(conn, current)
                self.mind._history(conn, "mind_" + digest([scope, "exploration-reclaim", current["revision"]])[:32], current,
                                   "exploration-recovery", {"interrupted": len(reclaimed)})
        return reclaimed

    def sweep_workdirs(self, directory):
        """Every settled run's directory under `directory` that still has its words loses them
        (workdirs.sweep): a run the host stopped, one settled before this release, one whose own pass
        failed. Each run asks before it starts, and the host at every start (`recover`): with no wish
        to explore, no run starts for days, and the pages the last ones fetched stayed whole all that
        time (OPS-03). Returns the run ids swept."""
        from . import workdirs
        with self.engine.db.connect() as conn:
            settled = {row["id"]: row["state"] for row in conn.execute(
                "SELECT id,state FROM mind_explorations WHERE scope=? AND state!='running'", (self.mind.scope.key(),))}
        try:
            swept = workdirs.sweep(directory, settled)
            workdirs.archive(directory, settled)
            return swept
        except OSError:
            return []

    def _stop_when(self, canceled, desire_id, *, every=15):
        """The run stops for the host's own stop (shutdown) or for Kin's decision, never for a
        new owner message by itself: the wish it serves is no longer in progress, its plan step
        was decided again, or the owner paused exploration. Read at most every `every` seconds."""
        checked = [0.0, False]

        def withdrawn():
            with self.engine.db.connect() as conn:
                desire = self.mind._load(conn)["desires"].get(desire_id)
                if not desire or desire["status"] != "in_progress":
                    return True
                if desire.get("plan_id"):
                    from . import recipient
                    from .companions import person_a
                    from .plans import AutonomousPlans
                    with recipient.target_scope(self.mind, desire.get("recipient_person_id", person_a)):
                        try:
                            plan = AutonomousPlans(self.mind).get(conn, desire["plan_id"])
                        except Missing:
                            return True
                        step = next((s for s in plan["steps"] if s["id"] == desire.get("plan_step_id")), None)
                        if plan["status"] != "active" or not step or (step.get("decision") or {}).get("id") != desire.get("plan_decision_id"):
                            return True
            from .habits import ConversationHabits
            return bool(ConversationHabits(self.mind).read()["preferences"].get("exploration_paused"))

        def stop():
            if canceled():
                return True
            if time.monotonic() - checked[0] >= every:
                checked[0] = time.monotonic()
                try:
                    checked[1] = withdrawn()
                except Exception:  # noqa: BLE001 - an unreadable store is not a decision to stop
                    checked[1] = False
            return checked[1]
        return stop

    def run(
        self, executable, directory, agent_version, *, canceled=lambda: False,
        model=None, runner, brief=None, budget_seconds=1200, desire_id=None, web=None,
        workspace_roots=(), workspace_activity=None, workspace_writable=False,
        wechat_events_pulse=None, wechat_recent_chats=None, wechat_archive_enabled=False,
        wechat_archive_dir=None, external_context=None, external_tools_enabled=False,
    ):
        from .actions import ActionEvents
        from .erasure import tombstone_mark
        with self.engine.db.connect() as conn:
            # How far the deletes went before this run read anything it hands its executor: what was
            # deleted before, the run never had the words of (CL6E-MM-02).
            mark = tombstone_mark(conn)
        # A run the host stopped, or one settled before this release, left its working directory
        # with the words of its brief, its answers and its checkpoints: they go now (CL6-MM-07).
        self.sweep_workdirs(directory)
        roots = [str(r) for r in (workspace_roots or ()) if str(r).strip()]
        has_wechat = bool(
            wechat_archive_enabled
            or (isinstance(wechat_events_pulse, dict) and isinstance(wechat_events_pulse.get("active_events"), list)
                and wechat_events_pulse["active_events"])
            or (isinstance(wechat_recent_chats, dict) and isinstance(wechat_recent_chats.get("conversations"), list)
                and any(
                    isinstance(c, dict)
                    and c.get("tier") in {"query", "memory"}
                    and isinstance(c.get("conv_id"), str)
                    and c["conv_id"].strip()
                    and not re.search(r"wxid_|@chatroom", c["conv_id"], flags=re.IGNORECASE)
                    for c in wechat_recent_chats["conversations"]
                ))
        )
        computer_available = bool(roots or has_wechat)
        actions = ActionEvents(self.mind)
        candidate = actions.exploration_candidate(computer_available=computer_available)
        if candidate["state"] != "ready":
            return candidate
        if canceled():
            return {"state": "waiting", "reason": "owner-task"}
        desire = candidate["desire"]
        from . import recipient
        from .companions import person_a
        desire_person = desire.get("recipient_person_id", person_a)
        target = desire.get("exploration_target", "knowledge")
        if target == "computer" and not computer_available:
            # Local computer exploration requires whitelisted workspace roots or authorized WeChat context.
            return {"state": "waiting", "reason": "computer-exploration-disabled"}
        if desire_id and desire_id != desire["id"]:
            return {"state": "waiting", "reason": "exploration-intent-changed"}
        # The selected wish is the reviewed brief; an external wake cannot replace it.
        budget_seconds = max(1, int(budget_seconds))
        if target == "play":
            from .play import budget
            budget_seconds = budget(self.mind, budget_seconds)
        at = self.mind.clock()
        eid = "explore_" + digest([self.mind.scope.key(), desire["id"], desire["revision"]])[:32]
        data = {"desire_id": desire["id"], "selected_brief": desire["content"], "exploration_target": target,
                "topic_selected_by": "deepseek-appraisal", "agent_version": agent_version,
                "evidence_ids": [r["record_id"] for r in desire["evidence"]],
                # 用户甲's own: not one of Kin's explorations of the day (play.left).
                **({"origin": "owner"} if candidate.get("origin") == "owner" else {}),
                # Where its executor writes: a delete of anything the run names takes the words of
                # that directory too, once the run is settled (workdirs.erased_runs, OPS-03).
                "workdir": str((Path(directory) / eid).absolute()),
                # Who is running this, so that a later start can tell an exploration
                # that is still working from one whose process died with the host.
                # The row is the only place there is: `mind_explorations` gains no
                # column for it, and `data` is already ours to shape.
                "liveness": liveness.self_record(deadline=time.time() + budget_seconds + liveness.EXPLORATION_MARGIN_SECONDS)}
        request = DesireChange(command_id=eid+":start", agent_version=agent_version,
            expected_revision=candidate["revision"], evidence_ids=data["evidence_ids"],
            action="start", desire_id=desire["id"], reason="Host claimed the reviewed exploration intent")

        def claim(conn, current, event_id):
            from .plans import AutonomousPlans
            if not AutonomousPlans(self.mind).linked_ready(conn, current["desires"][desire["id"]]):
                raise Conflict("Exploration plan changed before claim")
            if conn.execute("SELECT 1 FROM mind_explorations WHERE scope=? AND state='running'", (self.mind.scope.key(),)).fetchone():
                raise Conflict("Exploration worker already active")
            with recipient.target_scope(self.mind, desire_person):
                result = self.mind._apply_desire(conn, current, request, event_id)
            data["desire_revision"] = result["desire_revision"]
            conn.execute("INSERT INTO mind_explorations VALUES(?,?,?,?,?)", (eid, self.mind.scope.key(), "running", at, dumps(data)))
            return result
        try:
            # Unlike a replayable command, a worker lease must never return a
            # previous success to a second executor that would run Kimi again.
            with self.engine.db.connect(write=True) as conn:
                current = self.mind._load(conn)
                if current["revision"] != candidate["revision"] or current["desires"][desire["id"]]["status"] != "wanted":
                    raise Conflict("Exploration intent changed")
                event_id = "mind_" + digest([eid, "start"])[:32]
                claim(conn, current, event_id)
                current["revision"] += 1
                current["updated_at"] = self.mind.clock()
                self.mind._save(conn, current)
                self.mind._history(conn, event_id, current, "exploration-start", request.model_dump())
        except Conflict:
            return {"state": "waiting", "reason": "exploration-claim-changed"}
        # Every source the run is shown besides the wish's evidence: its report is kept only while
        # all of it still stands (CR5-MM-02).
        shown = []
        def execution_started():
            from sqlite3 import Error as DatabaseError
            from .energy import execution
            # The real start remains a fact even if its accounting write must wait
            # for the normal final transaction. Never orphan a spawned executor
            # because a secondary state update briefly failed.
            data.setdefault("execution_started_at", self.mind.clock())
            data["energy_activity_id"] = "wish:" + digest([desire["id"], desire["content"]])[:40]
            data["energy_kind"] = "play" if target == "play" else "explore"
            try:
                with self.engine.db.connect(write=True) as conn:
                    execution(conn, self.mind, data["energy_kind"], data["energy_activity_id"], eid, "started")
                    conn.execute("UPDATE mind_explorations SET data=? WHERE id=?", (dumps(data), eid))
            except DatabaseError:
                pass  # The existing settlement transaction retries this same id.
        pulse_dependencies = []
        options = {}
        try:
            if getattr(runner, "reports_start", False):
                options["on_started"] = execution_started
            if web:
                options["web"] = web
            if target == "computer":
                if roots:
                    options["workspace_roots"] = roots
                    if workspace_writable:
                        options["workspace_writable"] = True
            if target in {"computer", "play"} and wechat_archive_enabled:
                options["wechat_archive_enabled"] = True
            if external_tools_enabled:
                options["external_tools_enabled"] = True
            if getattr(runner, "wants_continuation", False):
                # Explicit checkpoint continuation: a new attempt reads the previous
                # one's recorded sources, gaps and partial findings. There is no
                # native session resume to claim.
                for prior in self.recent(8):
                    if prior.get("desire_id") == desire["id"] and isinstance(prior.get("checkpoint"), dict):
                        options["continuation"] = prior["checkpoint"]
                        break
            from .decision_context import execution_brief, model_brief, sources_named
            shown.extend(sources_named(options.get("continuation")))
            reviewed_brief = execution_brief(self.mind, question=desire["content"], evidence_ids=data["evidence_ids"], shown=shown, since=mark)
            mode_extra = {"mode": "play"} if target == "play" else (
                {"mode": "computer", "watch_roots": roots,
                 **({"workspace_writable": True} if workspace_writable else {}),
                 **({"workspace_activity": workspace_activity} if isinstance(workspace_activity, dict) else {})}
                if target == "computer" else {}
            )
            archive_dir = Path(
                wechat_archive_dir
                or (self.engine.db.root.parent if self.engine.db.root.name == "db" else self.engine.db.root)
            )
            has_archive_db = (archive_dir / "wechat-archive.sqlite3").is_file()
            if isinstance(external_context, dict) and external_context.get("items"):
                from .appraisal import compact_external_context
                ext = compact_external_context(external_context, max_items=10, max_chars=300)
                if ext:
                    mode_extra["external_context"] = ext
            if target in {"computer", "play"} and isinstance(wechat_recent_chats, dict) and wechat_recent_chats.get("conversations"):
                from .appraisal import compact_wechat_recent_chats
                recent_chats = compact_wechat_recent_chats(wechat_recent_chats)
                if recent_chats:
                    if has_archive_db:
                        from .wechat_archive.service import observe as observe_wechat
                        observed_recent = observe_wechat(
                            self.engine, self.mind.scope, recent_chats,
                            session=eid, data_dir=wechat_archive_dir,
                        )
                        if observed_recent["source_ids"]:
                            pulse_dependencies.append({
                                "source_ids": observed_recent["source_ids"],
                                "targets": [
                                    c["conv_id"] for c in recent_chats["conversations"]
                                    if isinstance(c, dict) and c.get("conv_id")
                                ],
                            })
                            mode_extra["wechat_recent_chats"] = recent_chats
                    else:
                        mode_extra["wechat_recent_chats"] = recent_chats
            if target == "computer" and isinstance(wechat_events_pulse, dict) and wechat_events_pulse.get("active_events"):
                from .appraisal import compact_wechat_pulse
                pulse = compact_wechat_pulse(wechat_events_pulse)
                if pulse:
                    if has_archive_db:
                        from .wechat_archive.service import observe as observe_wechat
                        observed_pulse = observe_wechat(
                            self.engine, self.mind.scope, {"pulse": pulse},
                            session=eid, data_dir=wechat_archive_dir, active_events_only=True,
                        )
                        if observed_pulse["source_ids"]:
                            pulse_dependencies.append({
                                "source_ids": observed_pulse["source_ids"],
                                "targets": [
                                    e["event_id"] for e in pulse["active_events"]
                                    if isinstance(e, dict) and e.get("event_id")
                                ],
                            })
                            mode_extra["wechat_events_pulse"] = options["wechat_events_pulse"] = pulse
                    else:
                        mode_extra["wechat_events_pulse"] = options["wechat_events_pulse"] = pulse
            output = runner(executable, {**model_brief(reviewed_brief), "topic": desire["topic"],
                "source_ids": data["evidence_ids"], **mode_extra}, Path(directory)/eid,
                budget_seconds=budget_seconds, canceled=self._stop_when(canceled, desire["id"]), model=model, **options)
            output = normalize_execution_report(output)
            data.update(output)
            state = output["state"]
        except Exception as error:  # noqa: BLE001 - owned helper boundary; retain a redacted failure receipt
            state = "failed"
            data.update(error=type(error).__name__, partial=True, result=None)
        # A runner that reported no directory of its own used the one it was handed.
        data["workdir"] = data.get("workdir") or str((Path(directory) / eid).absolute())
        # A result without a definitive answer still supports reflection and sharing.
        # Only final reports and execution receipts enter memory, never tool traces.
        observation_ids = []
        from .source_ledger import valid_computer_receipt, valid_web_receipt, web_delivery
        web_observations = [receipt for receipt in data.get("web_observations", [])
                            if valid_web_receipt(receipt, execution_id=eid,
                                                 attempt=data.get("attempt", 1))]
        data["web_observations"] = web_observations
        computer_observations = [receipt for receipt in data.get("computer_observations", [])
                                 if valid_computer_receipt(receipt, execution_id=eid,
                                                           attempt=data.get("attempt", 1))]
        if computer_observations:
            data["computer_observations"] = computer_observations
        wechat_observations = [receipt for receipt in data.pop("wechat_observations", []) or []
                               if valid_wechat_receipt(receipt, execution_id=eid, attempt=data.get("attempt", 1))]
        if wechat_observations:
            data["wechat_observations"] = wechat_observations
        wechat_source_ids = [sid for sid in (data.pop("wechat_source_ids", []) or []) if isinstance(sid, str) and sid]
        for receipt in computer_observations:
            observed = self.engine.receive(SourceInput(namespace="kin-computer-observation", key=receipt["evidence_id"],
                scope=self.mind.scope, authority="document", kind="observation", session=eid,
                text=dumps({k: v for k, v in receipt.items() if k in {"locator", "title", "version", "excerpt", "tool", "adapter"}}),
                occurred_at=receipt.get("observed_at") or self.mind.clock(), extract=False,
                metadata={"host_event": "computer-observation", "executor": "dsh-helper", "speaker_person_id": "agent:kin",
                          "actor": "agent:kin", "knowledge_basis": "external_source",
                          "locator": receipt["locator"], "resource_version": receipt["version"], "stored_content": "excerpt"}))
            observation_ids.append(observed["id"])
        for receipt in web_observations:
            # Observed pages are this run's evidence; a search_result or a failed
            # read is operational record, never content for memory.
            if receipt.get("state") != "observed":
                continue
            observed = self.engine.receive(SourceInput(namespace="kin-web-observation", key=receipt["evidence_id"],
                scope=self.mind.scope, authority="document", kind="observation", session=eid,
                text=dumps({k: v for k, v in receipt.items() if k in {
                    "locator", "requested_locator", "title", "version", "excerpt", "content_type",
                    "truncated", "receipt_format", "content_ref", "content_chars",
                    "raw_body_bytes", "delivered_ranges", "http_status",
                    "semantic_classification", "body_bytes_representation", "raw_body_complete",
                }}),
                occurred_at=receipt.get("read_at") or self.mind.clock(), extract=False,
                metadata={"host_event": "web-observation", "executor": "codex-cli", "speaker_person_id":"agent:kin", "actor":"agent:kin", "knowledge_basis":"external_source",
                          "locator": receipt["locator"], "resource_version": receipt["version"],
                          "stored_content": "excerpt", "delivery": web_delivery(receipt)}))
            observation_ids.append(observed["id"])
        executor = data.get("executor") or "codex-cli"

        def report():
            return SourceInput(namespace="kin-exploration", key=eid,
                scope=self.mind.scope, authority="model", kind="observation", session=eid,
                text=dumps({"state": state, "result": data.get("result"), "partial": data.get("partial", True)}),
                occurred_at=self.mind.clock(), extract=not MemoryContinuity(self.mind).settings()['semantic'],
                # Executor (the CLI that ran) and provider (the model behind it) are
                # distinct facts; legacy rows come from kimi-cli running kimi.
                metadata={"host_event": "exploration-result", "executor": executor, "speaker_person_id":"agent:kin", "actor":"agent:kin", "knowledge_basis":"model_report",
                          "perspective":(data.get("result") or {}).get("perspective","mixed"), "topic_tags":(data.get("result") or {}).get("topic_tags",[]),
                          "provider": data.get("provider"),
                          "model": data.get("model"), "reasoning": data.get("reasoning"),
                          "exploration_id": eid,
                          "exploration_target": target, "observation_ids": observation_ids,
                          "partial": data.get("partial", True), "sources": (data.get("result") or {}).get("sources", [])})
        from .wechat_archive.service import exploration_sources
        # The query already stored the observations. Only the report belongs to this run.
        dependencies = [*pulse_dependencies, *wechat_observations]
        if wechat_source_ids:
            dependencies.append({"source_ids": wechat_source_ids})
        carried = (options.get("continuation") or {}).get("wechat_source_ids")
        if carried:
            dependencies.append({"source_ids": carried})
        local_ids = observation_ids.copy()
        # Keep the shared archive lock through history and action settlement as well.
        with ExitStack() as locks:
            try:
                ids = locks.enter_context(exploration_sources(self.engine, self.mind.scope, dependencies, wechat_archive_dir))
                observation_ids.extend(ids)
                shown.extend({"source_id": sid} for sid in ids)
                if ids and isinstance(data.get("checkpoint"), dict):
                    data["checkpoint"]["wechat_source_ids"] = ids
                if data.get("result") is None:
                    source = self.engine.receive(report(), derived_from=ids or None)
                else:
                    source = self.engine.receive(report(), derived_from=[*data["evidence_ids"], *shown], shown=shown)
            except Conflict as error:
                if getattr(error, "code", None) not in DERIVED_CONFLICTS:
                    raise
                if dependencies:
                    observation_ids = local_ids
                    for field in ("wechat_observations", "checkpoint", "source_ledger", "evidence_coverage", "citation_rejections"):
                        data.pop(field, None)
                state = "failed"
                data.update(state=state, error="exploration-inputs-changed", inputs_withheld=error.code, partial=True, result=None)
                source = self.engine.receive(report())
            data["source_id"] = source["id"]
            data["observation_ids"] = observation_ids
            data["evaluated_sources"] = shown
            return self._settle(data, state, eid, desire, local_ids, mark, actions, directory)

    def _settle(self, data, state, eid, desire, local_ids, mark, actions, directory):
        from . import recipient, workdirs
        from .companions import Companions, person_a

        desire_person = desire.get("recipient_person_id", person_a)
        agent_version = data["agent_version"]
        observation_ids = data["observation_ids"]
        source_id = data["source_id"]
        companion_memory=Companions(self.engine,self.mind.scope)
        for sid in [source_id, *local_ids]:
            companion_memory.annotate(source_id=sid,speaker_person_id="agent:kin",conversation_key=None,
                recipient_person_id=desire.get("recipient_person_id", "person:person_a"),basis="internal_thought" if sid==source_id else "observed",
                participants=[{"person_id":"agent:kin","role":"explorer"}],command_id="exploration-actor:"+sid,evidence_id=eid)
        with self.engine.db.connect(write=True) as conn:
            from .erasure import drop_deleted, tombstoned
            if data.get("execution_started_at") and data.get("energy_activity_id"):
                from .energy import execution
                execution(conn, self.mind, exploration_energy_kind(data, conn, self.mind.scope.key()), data["energy_activity_id"], eid, "finished")
            # What was deleted since the run began: before it, nothing of it reached the run (CL6E-MM-02).
            data = drop_deleted(conn, data, since=mark)
            # A purge during continuation can also delete the previous run's report.
            evidence = data["evidence_ids"]
            if data.get("inputs_withheld"):
                gone = tombstoned(conn, evidence)
                evidence = [rid for rid in evidence if rid not in gone]
            current = self.mind._load(conn)
            active = current["desires"].get(desire["id"])
            owns_wish = active and active["status"] == "in_progress" and conn.execute(
                "SELECT 1 FROM mind_explorations WHERE id=? AND scope=? AND state='running' "
                "AND json_extract(data,'$.desire_id')=? AND NOT EXISTS ("
                "SELECT 1 FROM mind_explorations WHERE scope=? AND state='running' AND id<>? "
                "AND json_extract(data,'$.desire_id')=?)",
                (eid, self.mind.scope.key(), desire["id"], self.mind.scope.key(), eid, desire["id"]),
            ).fetchone()
            event_id = "mind_" + digest([eid, "settled"])[:32]
            if owns_wish and active["revision"] != data["desire_revision"]:
                # The result belongs to the previous wording. Release only our claim.
                active.update(status="wanted", revision=active["revision"] + 1, updated_at=self.mind.clock())
            elif owns_wish:
                needs_condition = bool((data.get("result") or {}).get("assistance_needed"))
                action = "complete" if state == "complete" and data.get("result") and not needs_condition else "resume" if state == "preempted" else "wait"
                reason = "Exploration awaits a reported condition" if needs_condition else "Exploration execution: "+state
                # A run that ended without a result is not parked on new evidence that never comes: the
                # wish is tried again once, at the host's next idle window after a pause, and a second
                # such end settles it with the reason. A plan step is its plan's to decide again.
                retry = None
                if action == "wait" and not needs_condition and not active.get("plan_id"):
                    failures = (active.get("exploration_retry") or {}).get("failures", 0) + 1
                    code = next((value for value in (data.get("inputs_withheld"), data.get("waiting_reason"), data.get("error"), data.get("reason"))
                                 if isinstance(value, str) and FAILURE_CODE.fullmatch(value)), None)
                    # With energy high the pause before that retry is halved (2026-10-26).
                    from .energy import view as energy_view
                    pause = EXPLORATION_RETRY_SECONDS / (2 if energy_view(conn, self.mind.scope.key(), self.mind.clock()).get("tier") == "high" else 1)
                    retry = {"failures": failures, "state": state, **({"code": code} if code else {}), "at": self.mind.clock(),
                             "not_before": (timestamp(self.mind.clock()) + timedelta(seconds=pause)).isoformat()}
                    action = "resume" if failures <= EXPLORATION_RETRIES else "abandon"
                    reason = ("Exploration ended without a result; tried once more at the next idle window" if action == "resume"
                              else "Exploration ended without a result again after its retry: " + state + (": " + code if code else ""))
                update = DesireChange(command_id=eid+":settled", agent_version=agent_version,
                    expected_revision=current["revision"], evidence_ids=[source_id, *evidence],
                    action=action, desire_id=desire["id"], reason=reason)
                with recipient.target_scope(self.mind, desire_person):
                    self.mind._apply_desire(conn, current, update, event_id)
                    if retry:
                        current["desires"][desire["id"]]["exploration_retry"] = {k: v for k, v in retry.items() if k != "not_before" or action == "resume"}
                    from .plans import AutonomousPlans
                    # A finished run is not yet a finished step: with questions still open the step waits,
                    # and the next review, which reads them, is where Kin decides whether to go on (K2-10).
                    open_questions = list((data.get("result") or {}).get("open_questions") or [])[:8]
                    AutonomousPlans(self.mind).settle_linked(conn, active, {"id": eid, "kind": "exploration-result",
                        "complete": action == "complete" and not open_questions, "source_id": source_id, "state": state,
                        **({"open_questions": open_questions} if open_questions else {})})
            if owns_wish:
                current["revision"] += 1
                current["updated_at"] = self.mind.clock()
                self.mind._save(conn, current)
                self.mind._history(conn, event_id, current, "exploration-result", data)
            conn.execute("UPDATE mind_explorations SET state=?,data=? WHERE id=?", (state, dumps(data), eid))
            if state == "complete" and data.get("result"):
                from .play import after_activity
                after_activity(conn, self.mind, desire["topic"], data["result"], [source_id])
            memory = MemoryContinuity.__new__(MemoryContinuity)
            memory.mind, memory.engine, memory.scope = self.mind, self.engine, self.mind.scope
            if memory.settings(conn).get("sharing") or memory.settings(conn).get("graph"):
                from .sharing import ShareLedger
                # Schemas are initialized before the write transaction by the
                # earlier MemoryContinuity lookup in the source-receive path.
                ledger = ShareLedger.__new__(ShareLedger)
                from .graph import EventGraph
                graph = EventGraph.__new__(EventGraph)
                graph.mind, graph.engine, graph.scope = self.mind, self.engine, self.mind.scope
                ledger.mind, ledger.engine, ledger.scope, ledger.graph = self.mind, self.engine, self.mind.scope, graph
                data["content_units"] = [{"id": n["id"], "version": n["content_version"]} for n in ledger.exploration(conn, eid, data)]
                conn.execute("UPDATE mind_explorations SET data=? WHERE id=?", (dumps(data), eid))
            with recipient.target_scope(self.mind, desire_person):
                actions.emit(conn, "exploration-result", eid, {"exploration_id": eid, "state": state,
                    # The action dispatcher adds one internal event source.
                    "evidence_ids": list(dict.fromkeys([source_id, *observation_ids, *evidence]))[:49], "agent_version": agent_version})
        try:
            # Settled: the report, the checkpoint and the receipts are in the store, where a delete
            # reaches them. The working directory keeps its files without their words (CL6-MM-07).
            workdirs.scrub(Path(directory) / eid, state=state)
        except OSError:
            pass
        return dict(data, id=eid, state=state)
