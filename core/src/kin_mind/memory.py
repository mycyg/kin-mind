"""Source-backed work and disclosure ledger shared by every owner channel.

Only the authenticated host supplies runtime events. Semantic proposals can add
links and summaries; they cannot certify a file operation or a delivery.
"""
from __future__ import annotations

import json
import os
import zipfile
from datetime import timedelta
from pathlib import Path
from typing import Literal

from pydantic import Field, model_serializer
from pydantic.json_schema import SkipJsonSchema

from eventmem.core.db import Conflict, Missing, digest, dumps, tokenize
from eventmem.core.engine import DERIVED_CONFLICTS
from eventmem.core.models import Model, RecordInput, SourceInput

from . import recipient
from . import memory_formation, memory_items, settling
from .autonomy_schema import optimized
from .computer import redact
from .dialogue import recent_dialogue
from .graph import EventGraph, GraphAssessment, query_terms
from .habits import ConversationHabits
from .recall_admission import DEFAULT_QUOTA, DEFAULT_RERANK_THRESHOLD
from .sharing import CoverageAssessment, ShareLedger
from .state import timestamp

SCHEMA = """
CREATE TABLE IF NOT EXISTS mind_memory_config(scope TEXT PRIMARY KEY,data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS mind_runtime_events(
 seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT UNIQUE NOT NULL,scope TEXT NOT NULL,
 kind TEXT NOT NULL,occurred_at TEXT NOT NULL,digest TEXT NOT NULL,data TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS mind_runtime_scope ON mind_runtime_events(scope,seq);
CREATE INDEX IF NOT EXISTS mind_runtime_time ON mind_runtime_events(scope,julianday(occurred_at),seq);
CREATE INDEX IF NOT EXISTS mind_runtime_source ON mind_runtime_events(json_extract(data,'$.source_id'));
CREATE INDEX IF NOT EXISTS mind_runtime_scope_source ON mind_runtime_events(scope,json_extract(data,'$.source_id'));
CREATE TABLE IF NOT EXISTS mind_memory_nodes(
 id TEXT PRIMARY KEY,scope TEXT NOT NULL,kind TEXT NOT NULL,revision INTEGER NOT NULL,
 updated_at TEXT NOT NULL,data TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS mind_memory_node_scope ON mind_memory_nodes(scope,kind,updated_at);
CREATE VIRTUAL TABLE IF NOT EXISTS mind_memory_search USING fts5(id UNINDEXED,tokens);
CREATE TABLE IF NOT EXISTS mind_memory_revisions(
 id TEXT NOT NULL,revision INTEGER NOT NULL,data TEXT NOT NULL,PRIMARY KEY(id,revision));
CREATE TABLE IF NOT EXISTS mind_artifact_aliases(
 scope TEXT NOT NULL,fingerprint TEXT NOT NULL,work_id TEXT NOT NULL,
 PRIMARY KEY(scope,fingerprint));
CREATE TABLE IF NOT EXISTS mind_semantic_cursor(
 scope TEXT PRIMARY KEY,seq INTEGER NOT NULL DEFAULT 0,next_review TEXT NOT NULL,
 revision INTEGER NOT NULL DEFAULT 0,data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS mind_semantic_sources(
 scope TEXT NOT NULL,source_id TEXT NOT NULL,event_id TEXT NOT NULL,
 PRIMARY KEY(scope,source_id));
CREATE TABLE IF NOT EXISTS mind_action_schedule(
 scope TEXT PRIMARY KEY,next_review TEXT NOT NULL,revision INTEGER NOT NULL DEFAULT 0,data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS mind_memory_access(
 scope TEXT NOT NULL,session TEXT NOT NULL,id TEXT NOT NULL,revision INTEGER NOT NULL,
 depth TEXT NOT NULL,at TEXT NOT NULL,PRIMARY KEY(scope,session,id,revision,depth));
CREATE TABLE IF NOT EXISTS mind_memory_migrations(
 scope TEXT NOT NULL,name TEXT NOT NULL,cursor INTEGER NOT NULL,data TEXT NOT NULL,PRIMARY KEY(scope,name));
"""

# Minute-resolution deadlines must be in the future. There is no behavioral ceiling.
# Legacy review_min/max_minutes remain readable and do not narrow Kin's choices.
REVIEW_FLOOR_MINUTES, REVIEW_CEILING_MINUTES = 1, None

def in_quiet_hours(mind, conn, at=None) -> bool:
    """Whether `at` (default mind.clock()) falls inside the configured contact quiet-hours window."""
    from zoneinfo import ZoneInfo, ZoneInfoNotFoundError
    try:
        state = mind._load(conn)
        contact = mind._contact_view(conn, state) or {}
    except Exception:
        return False
    start = contact.get("quiet_start")
    end = contact.get("quiet_end")
    if not isinstance(start, int) or not isinstance(end, int) or start == end:
        return False
    tz_name = contact.get("timezone") or "Asia/Singapore"
    try:
        tz = ZoneInfo(tz_name)
    except ZoneInfoNotFoundError:
        tz = ZoneInfo("Asia/Singapore")
    hour = timestamp(at or mind.clock()).astimezone(tz).hour
    return (hour >= start or hour < end) if start > end else (start <= hour < end)


def review_minutes(value, maximum=None):
    if type(value) is not int or value <= 0:
        raise ValueError("Review interval must be a positive whole number of minutes")
    return min(maximum, value) if maximum is not None else value

# What `appraisal_input_budget` may be set to: enough for an ordinary request, and no more than
# the model's window (deepseek-flash: 1,048,576 tokens).
APPRAISAL_BUDGET_RANGE = (32000, 1048576)
# Settings an earlier release registered and nothing reads any more. A stored configuration or a
# caller that still carries one is not refused for it: it is left out when read, and dropped from
# the configuration the next time it is written.
RETIRED_SETTINGS = frozenset({"legacy_drive_thresholds", "idempotency_fingerprint", "semantic_cache_v2", "chunked_reply_review", "rest_review_window", "review_rest_max_minutes"})
# Kin's own diary (kin-reflection sources) as an assessment is shown it: the latest few, each the start
# of what was thought. Small on purpose: structured context the compressor leaves as it is.
REFLECTIONS_SHOWN = 5
REFLECTION_EXCERPT = 200
# `event_continuation`: how much of its candidate events an enrichment is shown to judge a
# continuation by. The first this many events in the candidates' order, and every event a deferral
# shown with them names; each with its latest members, each an excerpt of at most this many tokens.
CONTINUATION_EVENTS = 8
CONTINUATION_RECORDS = 2
CONTINUATION_EXCERPT_TOKENS = 250

DEFAULTS = {"native_window_context": False, "records": False, "semantic": False, "context": False, "idle": False, "operational_lanes": False,
            "manifests": False, "manifest_restore": False, "context_receipts": False, "continuity_overviews": False, "continuity_quality": False,
            "sharing": False, "graph": False, "associations": False, "graph_recall": False,
            "event_lifecycle": False, "adaptive_recall": False, "auto_volumes": False,
            "temperature_shadow": False, "temperature_ranking": False,
            "temperature_shadow_started_at": None, "temperature_validation": None,
            "semantic_actions": False, "autonomous_plans": False, "creative_execution": False,
            # Off by default: the fixed score gates that used to decide whether to speak or explore.
            # A score is context, so only an explicit opt-in brings them back. The stored thresholds
            # are left as they are, so switching this on restores the previous behaviour exactly.
            # Default-on optimization: an unchanged wait is recorded without a plan revision.
            "plan_review_record_only": True,
            # Default-on: one refused proposal section no longer fails the whole appraisal.
            "appraisal_section_isolation": True,
            # Stage 2, registered once here and read through autonomy_schema.optimized():
            # each one off restores the stage-1 behavior of its work package.
            "attempt_ledger": True, "manifest_rebase": True,
            "appraisal_reuse": True, "appraisal_revalidation": True, "model_lanes": True,
            "memory_item_isolation": True,
            # Stage 3: purpose-typed recall. Off restores `history` admitting self-knowledge, the
            # prefix-only envelope filters, relation seeds taken before validation and bare labels.
            "recall_purpose_policy": True,
            # Registered once here and read through autonomy_schema.optimized(). Each one off takes
            # its sections out of the appraisal schema and prompt and blanks them before validation,
            # which is the previous behavior exactly. The last one carries no appraisal section.
            "trait_ledger": True, "behavior_chain": True, "expression_intent": True,
            "next_move_audit": True, "wish_version_review": True,
            # Stage 5, read through autonomy_schema.optimized(). `evidence_key_index` off takes the
            # evidence key table out of the dedupe guard and leaves only the scan of the snapshots,
            # which is the previous behavior exactly. `history_legacy_guard` off stops paying for
            # that scan, and belongs only to a store whose snapshots no longer carry the key: while
            # both are on the guard refuses on either answer and records any disagreement.
            "evidence_key_index": True, "history_legacy_guard": True,
            # Stage 5: a recovery command asks the lease ledger and the process table instead of
            # believing its caller's `workers_stopped`. Off restores that boolean as the only
            # check, which is the stage-4 behaviour of all four recovery commands exactly.
            "liveness_checks": True,
            # Stage 5, and the one flag of it read through autonomy_schema.enabled(): off unless
            # a store says otherwise. Every other flag here switches how something runs, so
            # defaulting it on costs nothing but speed if it is wrong. This one switches what a
            # revision is written as, and the release that deploys it has to stay a release the
            # host can go back to — which it stops being the moment the first patch row is
            # committed. So the code ships off, and turning it on is its own decision, taken once
            # the history reads clean. Off, `_history` writes exactly the row it wrote before.
            "history_patches": False,
            # Stage 5, the other flag read through autonomy_schema.enabled(): off unless a store
            # says otherwise. It decides what the document the model is shown contains, and the
            # release before it cannot see an archived wish at all — so it deploys off. On,
            # the retention rule (desire_archive) runs after every committed assessment: the
            # document keeps the wishes active within `desire_retention_days`, at most the
            # `desire_retention_keep` newest, and whatever an open execution still holds.
            "desire_archive": False, "desire_retention_days": 7, "desire_retention_keep": 10,
            "concern_archive": True, "concern_retention_days": 7, "concern_retention_keep": 10,
            # Default on, read through autonomy_schema.optimized(): an archived record becomes a
            # short memory in Kin's own voice, written by DeepSeek in the background
            # (archive_memory). Off, nothing is sent and the queue waits.
            "archive_memory": True,
            # Default on, read through autonomy_schema.optimized(): structured, source-backed
            # standing impressions per person (<= 800 chars, kin_mind.person_impressions).
            "person_impressions": True,
            # Settled exploration decisions leave the document for mind_exploration_decision_archive
            # (exploration_decision_archive.py). Off by default; on, the review minute moves what
            # nothing holds any more.
            "exploration_decision_archive": False,
            # Sealed entries (sealed.py, 暗房 and 时光信), read through autonomy_schema.enabled(). Off
            # by default: nothing can be sealed, the assessment's schema and prompt are as they were,
            # and no table is made. On, Kin may seal a diary until a day (understanding.unlock_at) and
            # the console may write a letter to Kin opened on a day; until then their words are
            # nowhere in the store. An entry already sealed opens on its day whatever this says.
            "sealed_entries": False,
            # Stage 5 housekeeping, all three off and all three read through
            # autonomy_schema.enabled(). `context_cache_sweep` takes a scope's whole
            # `mind_context_cache` (compressed context and nothing else) on an erase; a removed row
            # costs one model call to build again. Off, an erase still removes the rows that name
            # what it erased, or a graph item it took words from (kin_mind.erasure).
            # `metrics_name_ring` gives the telemetry table a ring per name instead of one
            # shared ring; off is the shared ring, unchanged. `vector_optimize` unlocked an
            # operator command that is gone; the key stays so a store that set it still reads.
            "context_cache_sweep": False, "metrics_name_ring": True, "vector_optimize": False,
            # Companion continuity (2026-10-01), all four off and all four read as an explicit true
            # (autonomy_schema.enabled() or the stored settings); off, each is the previous
            # behaviour byte for byte. `checkpoint_texture`: the checkpoint's sourced summary also
            # keeps forms of address, running jokes, tone and the emotional arc
            # (session_checkpoint.TEXTURE_INSTRUCTION). `window_notes`: a session review at
            # elevated pressure queues one background DeepSeek note per stretch of the window
            # ("这一段的我们", kin_mind.window_notes), carried by the next checkpoint when it fits.
            # `timed_concerns`: a concern may carry `surface_after` / `surface_until`, and one
            # entering its window is selected first until a context receipt shows it delivered.
            # `anti_retreat`: the expression intent's prompt gains the stance for real conflict,
            # being pushed away and uncertainty about the relationship (appraisal.ANTI_RETREAT_PROMPT).
            "checkpoint_texture": False, "window_notes": False, "timed_concerns": False, "anti_retreat": False,
            # Kin's inner life, all three off and read through autonomy_schema.enabled(). Off, nothing
            # of them is offered, shown or stored, and every request is the one it was before.
            # `dreams`: an idle review in the resting phase may write one dream a night (dreams.py).
            # `diary_replies`: the owner may answer a diary entry from the console (diary.py).
            # `anniversaries`: the initiative facts name today's anniversaries of shared moments
            # (initiative.py).
            "dreams": False, "diary_replies": False, "anniversaries": False,
            "usage_reinforcement": False, "reinforcement_ranking": False, "procedure_learning": False,
            "reinforcement_started_at": None, "reinforcement_validation": None,
            "version": "memory-continuity-v1", "review_min_minutes": 20,
            "review_max_minutes": 120, "first_review_minutes": 20,
            # Optional idle-review pacing bounds (minutes, None = unconstrained for legacy/test defaults).
            # When set, `commit_action` clamps the idle schedule to [idle_min_minutes, idle_max_minutes],
            # and stretches nighttime quiet-hours reviews to at least `idle_quiet_minutes`.
            "idle_min_minutes": None, "idle_max_minutes": None, "idle_quiet_minutes": None,
            # When True, cleanly accepted delivery receipts are recorded without enqueueing a standalone
            # `delivery` appraisal; failed/unconfirmed deliveries still wake immediately.
            "coalesce_delivery": False,
            # Optional age-out threshold (days, None = disabled) for inactive `active`/`easing` concerns
            # with no open wish and no future timed window.
            "concern_stale_days": None,
            # What the owner is called, for the recall lane that looks for their own words. Empty
            # by default: with none configured that lane uses generic first/second-person words.
            "recall_owner_aliases": [],
            # Optional mapping `{person_id: [canonical_name, nicknames...]}` synced from the contact
            # directory so cross-person mentions mark the mentioned person's impression dirty and match
            # their aliases during incremental synthesis.
            "known_people_aliases": {},
            # Relevance admission for the automatic context (recall_admission.py), off by default:
            # "shadow" decides and records without changing what is injected, "on" injects only what
            # scored at the threshold, at most `quota` items. `recall_quiet_marks` makes an automatic
            # context skip what 用户甲 marked "不主动提起"; `context_usage_hint` adds the usage sentence to
            # the automatic context's envelope (context.CONTEXT_USAGE_HINT). Off, each is as before.
            "recall_admission": "off", "recall_admission_threshold": 0.55, "recall_admission_quota": DEFAULT_QUOTA,
            "recall_admission_timeout_ms": 3000, "recall_quiet_marks": False, "context_usage_hint": False,
            "recall_reranker": False, "recall_rerank_threshold": DEFAULT_RERANK_THRESHOLD,
            # Charged appraisal attempts before a job is quarantined for repair.
            "max_charged_attempts": 5,
            # The most one DeepSeek appraisal request may hold, in tokens. None: the appraisal's own
            # cap (kin_mind.appraisal.APPRAISAL_INPUT_CAP), within the model's catalog window.
            "appraisal_input_budget": None,
            # Off by default. On, a route deferred for want of a verified binding, or by the
            # assessment, is shown to later memory assessments until placed or let go (event_deferrals).
            "deferred_routes": False,
            # Off by default. On (with `event_lifecycle`), an enrichment is shown each candidate event
            # with its identity evidence, as a current assessment is, and every memory assessment is
            # told how a continuation cites it, so a genuine continuation can be appended (memory.
            # CONTINUATION_EVENTS, appraisal.EVENT_CONTINUATION_PROMPT). Off, nothing changes.
            "event_continuation": False,
            # 0 (the default) is off. Otherwise an enrichment job waits until the scope's conversation
            # has been quiet this many minutes, and the jobs waiting together are one request (settling).
            "enrichment_settle_minutes": 0,
            # How a conversation becomes memory (kin_mind.memory_formation), all four off by default and
            # each one off the behaviour before it exactly: an entity's name verbatim in its evidence; the
            # faithful-note lines in the memory instructions; a disposition for every conversation source
            # (`memory.skipped`, one follow-up, the ledger); the main session's marks (`mark_memorable`).
            "entity_name_check": False, "faithful_notes": False, "memory_disposition": False,
            "memorable_marks": False,
            # Canonical display names synced from People settings (person:* / group:* -> name), and configured owner IDs (max 3, primary person:person_a first).
            "known_people_names": {},
            "owner_ids": ["person:person_a"]}


MEMORY_LINK_HELP = "about_ids 连接记忆：填已有 mem_/src_/graph_ ID 或本轮 note/graph 的 key；没有链接填 []。人物主体直接写入 content，person:person_a 这类身份 ID 不作记忆链接。"


class MemoryNote(Model):
    key: str = Field(min_length=1, max_length=160)
    content: str = Field(min_length=1, max_length=4000)
    title: str = Field(min_length=1, max_length=300)
    kind: Literal["episode", "knowledge", "preference", "commitment"] = "episode"
    evidence_ids: list[str] = Field(min_length=1, max_length=16)
    about_ids: list[str] = Field(default_factory=list, max_length=12, description=MEMORY_LINK_HELP)


class MemoryLink(Model):
    subject: str
    object: str
    relation: Literal["about", "part_of", "follows", "supports", "refutes", "related"] = "related"
    evidence_ids: list[str] = Field(min_length=1, max_length=16)


class Disclosure(Model):
    share_id: str
    topic: str = Field(min_length=1, max_length=300)
    summary: str = Field(min_length=1, max_length=1600)
    about_ids: list[str] = Field(default_factory=list, max_length=12)
    previous_share_ids: list[str] = Field(default_factory=list, max_length=12)
    mode: Literal["new", "development", "reflection", "reminiscence", "duplicate"] = "new"


from .lifecycle import EventRoute


class MemoryAssessment(Model):
    notes: list[MemoryNote] = Field(default_factory=list, max_length=8)
    links: list[MemoryLink] = Field(default_factory=list, max_length=16)
    disclosures: list[Disclosure] = Field(default_factory=list, max_length=12)
    graph: GraphAssessment = Field(default_factory=GraphAssessment)
    coverage: CoverageAssessment = Field(default_factory=CoverageAssessment)
    event_routes: list[EventRoute] = Field(default_factory=list, max_length=12)
    # The sources this assessment chose not to remember, each with a reason category
    # (memory_formation). In no schema pydantic writes and in no dump while empty: a request that
    # does not offer it (`memory_formation.with_skipped`), and a row that does not carry it, are the
    # request and the row as they were, which a release before this one still reads.
    skipped: SkipJsonSchema[list[memory_formation.MemorySkip]] = Field(default_factory=list, max_length=memory_formation.SKIPPED_MAX)

    @model_serializer(mode="wrap")
    def _without_empty_skips(self, handler):
        value = handler(self)
        if not self.skipped and isinstance(value, dict):
            value.pop("skipped", None)
        return value


def observe_file(path, *, artifact_id=None):
    """Read file metadata without content addressing or an integrity hash."""
    path = Path(path).resolve(strict=True)
    if not path.is_file():
        raise ValueError("Artifact must be a file")
    result = {"name": path.name, "bytes": path.stat().st_size, "path": str(path)}
    if artifact_id:
        result["artifact_id"] = artifact_id
    if zipfile.is_zipfile(path):
        try:
            with zipfile.ZipFile(path) as archive:
                result["members"] = [{"name": x.filename, "bytes": x.file_size}
                                     for x in archive.infolist()[:10000] if not x.is_dir()]
        except (OSError, EOFError, RuntimeError, zipfile.BadZipFile) as error:
            result.update(member_status="unavailable", member_error=type(error).__name__)
    return result


def fingerprint_file(path, *, artifact_id=None):
    import hashlib
    result = observe_file(path, artifact_id=artifact_id)
    data = Path(result["path"]).read_bytes()
    return {**result, "bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}


# Set in `meta` once the memory index shares its rowids with `mind_memory_nodes` (see graph.py).
SEARCH_ALIGNED = "mind_memory_search_rowid"
# The states in which a queued appraisal is still going to run. Every other state, and a job
# that is not there at all, has ended, whether it organised anything or not (K3-01, K4-02).
RUNNING_JOB_STATES = frozenset({"pending", "running", "batched"})
# How many ended-but-not-complete job ids a replay keeps; counts by state are kept whole.
DEFERRED_KEPT = 100


def job_ended(jobs, job_id):
    """The state a tracked appraisal ended in ("missing" when it is not there), or None while
    it is still going to run."""
    status = jobs.status(job_id) if job_id else None
    state = status["state"] if status else "missing"
    return None if state in RUNNING_JOB_STATES else state


def note_ended(data, job_id, state):
    """What a replay keeps of a job that ended without completing: the latest ids, bounded,
    and a count per state. The replay itself moves on (K4-06)."""
    if state != "complete":
        data["deferred_repairs"] = [*data.get("deferred_repairs", []), job_id][-DEFERRED_KEPT:]
        counts = data.setdefault("ended", {})
        counts[state] = counts.get(state, 0) + 1
    return data
_ready = set()


def _store_key(path):
    """This store file, as opposed to whatever file is at its path later: a restore that puts
    another database in its place gets its schema checked again."""
    try:
        return (str(path), os.stat(path).st_ino)
    except OSError:
        return (str(path), None)


def search_text(node):
    from .erasure import ERASED
    if node.get("state") in {"deleted", "archived"}:
        return ""
    words = [node.get(k) for k in ("title", "topic", "summary", "name", "text", "content")]
    words.extend(b.get("text") for b in (node.get("bubbles") or {}).values() if isinstance(b, dict))
    body = " ".join(w.replace(ERASED, "") for w in words if isinstance(w, str)).strip()
    if not body or set(body.split()).issubset(node.get("task_ids") or ()):
        return ""
    path = str(node.get("path") or "").replace(ERASED, "")
    return " ".join([body, path, *(str(node[k]) for k in ("task_ids", "about_ids") if node.get(k))])


def index_node(conn, rowid, node):
    """The node's index row, removed by rowid once the index is aligned, by a scan before."""
    aligned = bool(conn.execute("SELECT 1 FROM meta WHERE key=?", (SEARCH_ALIGNED,)).fetchone())
    tokens = tokenize(search_text(node))
    if aligned:
        conn.execute("DELETE FROM mind_memory_search WHERE rowid=?", (rowid,))
        if tokens:
            conn.execute("INSERT INTO mind_memory_search(rowid,id,tokens) VALUES(?,?,?)", (rowid, node["id"], tokens))
    else:
        conn.execute("DELETE FROM mind_memory_search WHERE id=?", (node["id"],))
        if tokens:
            conn.execute("INSERT INTO mind_memory_search(id,tokens) VALUES(?,?)", (node["id"], tokens))


def member_title(record):
    """The title eventmem's organize gives a family whose first member is `record`: its topic, else
    its title (eventmem/core/organize.py)."""
    return str((record.get("attributes") or {}).get("topic") or record.get("title") or "Topic")[:200]


def align_search(conn):
    """Rebuild the memory index with the nodes' own rowids, once."""
    conn.execute("DELETE FROM mind_memory_search")
    rows = conn.execute("SELECT rowid,id,data FROM mind_memory_nodes").fetchall()
    conn.executemany("INSERT INTO mind_memory_search(rowid,id,tokens) VALUES(?,?,?)",
                     [(row[0], row[1], tokens) for row in rows if (tokens := tokenize(search_text(json.loads(row[2]))))])
    conn.execute("INSERT OR IGNORE INTO meta VALUES(?,1)", (SEARCH_ALIGNED,))
    return len(rows)


class MemoryContinuity:
    def __init__(self, mind):
        self.mind, self.engine, self.scope = mind, mind.engine, mind.scope
        key = _store_key(self.engine.db.path)
        if key not in _ready:
            with self.engine.db.connect() as conn:
                conn.executescript(SCHEMA + memory_items.SCHEMA)
            with self.engine.db.connect(write=True) as conn:
                if not conn.execute("SELECT 1 FROM meta WHERE key=?", (SEARCH_ALIGNED,)).fetchone() \
                        and not conn.execute("SELECT 1 FROM mind_memory_nodes LIMIT 1").fetchone():
                    align_search(conn)
                from .procedures import recheck_legacy_trials
                recheck_legacy_trials(self.engine, conn)
            _ready.add(key)
        self.graph = EventGraph(mind)
        self.sharing = ShareLedger(mind)
        self.habits = ConversationHabits(mind)

    def settings(self, conn=None):
        if conn is None:
            with self.engine.db.connect() as connection:
                return self.settings(connection)
        row = conn.execute("SELECT data FROM mind_memory_config WHERE scope=?", (self.scope.key(),)).fetchone()
        stored = json.loads(row[0]) if row else {}
        return DEFAULTS | {key: value for key, value in stored.items() if key not in RETIRED_SETTINGS}

    def configure(self, values):
        values = {key: value for key, value in values.items() if key not in RETIRED_SETTINGS}
        if set(values) - set(DEFAULTS):
            raise ValueError("Unknown memory setting")
        for key in ("native_window_context", "records", "semantic", "context", "idle", "operational_lanes", "sharing", "graph", "associations", "graph_recall", "manifests", "manifest_restore", "context_receipts", "continuity_overviews", "continuity_quality", "event_lifecycle", "adaptive_recall", "auto_volumes", "temperature_shadow", "temperature_ranking", "semantic_actions", "autonomous_plans", "creative_execution", "usage_reinforcement", "reinforcement_ranking", "procedure_learning", "plan_review_record_only", "appraisal_section_isolation",
                    "attempt_ledger", "manifest_rebase", "appraisal_reuse",
                    "appraisal_revalidation", "model_lanes", "memory_item_isolation",
                    "recall_purpose_policy",
                    "trait_ledger", "behavior_chain", "expression_intent", "next_move_audit",
                    "wish_version_review",
                    "evidence_key_index", "history_legacy_guard", "liveness_checks",
                    "history_patches", "desire_archive", "concern_archive", "archive_memory",
                    "person_impressions",
                    "exploration_decision_archive", "sealed_entries",
                    "context_cache_sweep", "metrics_name_ring", "vector_optimize", "deferred_routes",
                    "checkpoint_texture", "window_notes", "timed_concerns", "anti_retreat", "dreams", "diary_replies", "anniversaries",
                    "recall_quiet_marks", "context_usage_hint", "recall_reranker", "event_continuation",
                    "coalesce_delivery",
                    *memory_formation.SWITCHES):
            if key in values and type(values[key]) is not bool:
                raise ValueError("Feature flags are boolean")
        from .desire_archive import DAYS_RANGE, KEEP_RANGE
        if "desire_retention_days" in values and (type(values["desire_retention_days"]) is not int
                                                  or not max(1, DAYS_RANGE[0]) <= values["desire_retention_days"] <= DAYS_RANGE[1]):
            raise ValueError("A wish retention window is a whole number of days, at least one")
        if "desire_retention_keep" in values and (type(values["desire_retention_keep"]) is not int
                                                  or not max(1, KEEP_RANGE[0]) <= values["desire_retention_keep"] <= KEEP_RANGE[1]):
            raise ValueError("A wish retention cap is a whole number of wishes, at least one")
        if "concern_retention_days" in values and (type(values["concern_retention_days"]) is not int
                                                   or not DAYS_RANGE[0] <= values["concern_retention_days"] <= DAYS_RANGE[1]):
            raise ValueError("A concern retention window is a whole number of days")
        if "concern_retention_keep" in values and (type(values["concern_retention_keep"]) is not int
                                                   or not KEEP_RANGE[0] <= values["concern_retention_keep"] <= KEEP_RANGE[1]):
            raise ValueError("A concern retention cap is a whole number of concerns")
        from .concern_archive import STALE_DAYS_RANGE
        if "concern_stale_days" in values and values["concern_stale_days"] is not None and (
            type(values["concern_stale_days"]) is not int
            or not STALE_DAYS_RANGE[0] <= values["concern_stale_days"] <= STALE_DAYS_RANGE[1]
        ):
            raise ValueError("A stale concern window is a positive whole number of days or null")
        with self.engine.db.connect(write=True) as conn:
            previous = self.settings(conn)
            config = previous | values
            if config["usage_reinforcement"] and not previous["usage_reinforcement"]:
                config["reinforcement_started_at"] = self.mind.clock()
                config["reinforcement_validation"] = None
            if config["reinforcement_ranking"]:
                from .reinforcement import validate_enable
                validate_enable(conn, self.scope.key(), config, self.mind.clock())
            if config["temperature_shadow"] and (not previous["temperature_shadow"] or not config["temperature_shadow_started_at"]):
                config["temperature_shadow_started_at"] = self.mind.clock()
                config["temperature_validation"] = None
            if config["temperature_ranking"]:
                from .lifecycle import observation_days
                started, validation = config["temperature_shadow_started_at"], config["temperature_validation"] or {}
                if (not config["temperature_shadow"] or not started or
                    timestamp(self.mind.clock()) - timestamp(started) < timedelta(days=7) or
                    observation_days(conn, self.scope.key(), started, self.mind.clock()) < 7):
                    raise Conflict("Cooling needs seven full days of shadow observation")
                if (validation.get("critical_recall") != 1 or validation.get("recall_at_8", 0) < .9 or
                    any(validation.get(k) != 0 for k in ("wrong_merges", "unsupported_upgrades", "stale_facts", "background_reinforcement")) or
                    not validation.get("evaluated_at") or timestamp(validation["evaluated_at"]) < timestamp(started) + timedelta(days=7)):
                    raise Conflict("Cooling needs a current successful replay validation")
            # These legacy settings describe the initial schedule, not model choice bounds.
            initial_minutes = [config[k] for k in ("review_min_minutes", "first_review_minutes", "review_max_minutes")]
            if any(type(value) is not int or value <= 0 for value in initial_minutes) or initial_minutes != sorted(initial_minutes):
                raise ValueError("Initial review settings must be positive ordered whole minutes")
            for key in ("idle_min_minutes", "idle_max_minutes", "idle_quiet_minutes"):
                val = config[key]
                if val is not None and (type(val) is not int or not 1 <= val <= 1440):
                    raise ValueError(f"{key} must be a whole number of minutes (1..1440) or null")
            if config["idle_min_minutes"] and config["idle_max_minutes"] and config["idle_min_minutes"] > config["idle_max_minutes"]:
                raise ValueError("idle_min_minutes cannot exceed idle_max_minutes")
            budget = config["appraisal_input_budget"]
            if budget is not None and (type(budget) is not int or not APPRAISAL_BUDGET_RANGE[0] <= budget <= APPRAISAL_BUDGET_RANGE[1]):
                raise ValueError("An appraisal input budget is a whole number of tokens, "
                                 f"{APPRAISAL_BUDGET_RANGE[0]}..{APPRAISAL_BUDGET_RANGE[1]}, or null")
            aliases = config["recall_owner_aliases"]
            if (type(aliases) is not list or len(aliases) > 8
                    or any(type(a) is not str or not a.strip() or len(a) > 40 for a in aliases)):
                raise ValueError("Owner aliases are up to eight short names")
            people_aliases = config["known_people_aliases"]
            if type(people_aliases) is not dict or len(people_aliases) > 128:
                raise ValueError("Known people aliases must be a mapping of up to 128 people")
            for pid, names in people_aliases.items():
                if (type(pid) is not str or not pid.startswith("person:") or len(pid) > 64
                        or type(names) is not list or len(names) > 16
                        or any(type(n) is not str or not n.strip() or len(n) > 40 for n in names)):
                    raise ValueError("Known people aliases must map person:* ids to up to 16 short names")
            people_names = config["known_people_names"]
            if type(people_names) is not dict or len(people_names) > 128:
                raise ValueError("Known people names must be a mapping of up to 128 people/groups")
            for pid, label in people_names.items():
                if (type(pid) is not str or not (pid.startswith("person:") or pid.startswith("group:")) or len(pid) > 64
                        or type(label) is not str or not label.strip() or len(label) > 40):
                    raise ValueError("Known people names must map person:*/group:* ids to short display names")
            raw_owners = config["owner_ids"]
            from .companions import MAX_OWNERS, is_person as _is_person, person_a as _person_a
            if type(raw_owners) is not list or not raw_owners or len(raw_owners) > MAX_OWNERS:
                raise ValueError(f"owner_ids must list 1..{MAX_OWNERS} person:* ids")
            norm_owners = [_person_a]
            for pid in raw_owners:
                if type(pid) is not str or not _is_person(pid):
                    raise ValueError("owner_ids entries must be valid person:* ids")
                if pid not in norm_owners:
                    norm_owners.append(pid)
            if len(norm_owners) > MAX_OWNERS:
                raise ValueError(f"At most {MAX_OWNERS} owners are allowed")
            config["owner_ids"] = norm_owners
            if type(config["max_charged_attempts"]) is not int or not 1 <= config["max_charged_attempts"] <= 20:
                raise ValueError("Charged appraisal attempts must be between 1 and 20")
            from .settling import SETTING, SETTLE_RANGE
            if type(config[SETTING]) is not int or not SETTLE_RANGE[0] <= config[SETTING] <= SETTLE_RANGE[1]:
                raise ValueError(f"Enrichment settling is a whole number of minutes, {SETTLE_RANGE[0]}..{SETTLE_RANGE[1]} (0 is off)")
            from .recall_admission import settings_valid
            settings_valid(config)
            conn.execute("INSERT OR REPLACE INTO mind_memory_config VALUES(?,?)", (self.scope.key(), dumps(config)))
            if values.get("event_lifecycle") is False:
                conn.execute("DELETE FROM mind_foreground_leases WHERE scope=?", (self.scope.key(),))
            for flag, kind in (("event_lifecycle", "event_digest"), ("event_lifecycle", "lifecycle_backfill"), ("auto_volumes", "lifecycle_volumes"), ("temperature_shadow", "lifecycle_temperature")):
                if values.get(flag):
                    conn.execute("UPDATE jobs SET state='pending',error=NULL WHERE kind=? AND state='waiting_config' "
                                 "AND error=? AND json_extract(payload,'$.scope')=json(?)",
                                 (kind, "Lifecycle feature disabled: " + flag, self.scope.key()))
            due = (timestamp(self.mind.clock()) + timedelta(minutes=config["first_review_minutes"])).isoformat()
            conn.execute("INSERT OR IGNORE INTO mind_semantic_cursor(scope,next_review,data) VALUES(?,?,?)",
                         (self.scope.key(), due, "{}"))
            conn.execute("INSERT OR IGNORE INTO mind_action_schedule(scope,next_review,data) VALUES(?,?,?)",
                         (self.scope.key(), due, "{}"))
        return config

    def _id(self, kind, key):
        return kind + "_" + digest([self.scope.key(), key])[:32]

    def _get(self, conn, identifier):
        row = conn.execute("SELECT data FROM mind_memory_nodes WHERE id=? AND scope=?", (identifier, self.scope.key())).fetchone()
        if not row:
            raise Missing(identifier)
        return json.loads(row[0])

    def _put(self, conn, node):
        row = conn.execute("SELECT revision,data FROM mind_memory_nodes WHERE id=? AND scope=?", (node["id"], self.scope.key())).fetchone()
        previous = json.loads(row["data"]) if row else None
        compare = {k: v for k, v in node.items() if k not in {"revision", "updated_at"}}
        if previous and compare == {k: v for k, v in previous.items() if k not in {"revision", "updated_at"}}:
            return previous
        node = {**node, "revision": (row["revision"] if row else 0) + 1, "updated_at": self.mind.clock()}
        conn.execute("INSERT INTO mind_memory_nodes VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET "
                     "scope=excluded.scope,kind=excluded.kind,revision=excluded.revision,updated_at=excluded.updated_at,data=excluded.data",
                     (node["id"], self.scope.key(), node["kind"], node["revision"], node["updated_at"], dumps(node)))
        conn.execute("INSERT INTO mind_memory_revisions VALUES(?,?,?)", (node["id"], node["revision"], dumps(node)))
        index_node(conn, conn.execute("SELECT rowid FROM mind_memory_nodes WHERE id=?", (node["id"],)).fetchone()[0], node)
        if self.settings(conn)["graph"] or self.settings(conn)["sharing"]:
            self.graph.project_memory(conn, node)
        return node

    def ingest(self, request):
        """Host-only durable event. A replay must keep the original event ID/data."""
        if not self.settings()["records"]:
            return {"state": "disabled"}
        event = dict(request)
        if event.get("kind") in {"exploration-result","artifact-created"}:
            event.setdefault("actor","agent:kin")
            event.setdefault("speaker_person_id","agent:kin")
            event.setdefault("knowledge_basis","model_report")
        # Computed route attention belongs to the host's attend transaction.
        event.pop("attention_marker", None)
        kind = event.get("kind")
        if kind not in {"owner-message", "assistant-message", "artifact-created", "artifact-observed", "delivery", "task-result", "exploration-result"}:
            raise ValueError("Unsupported runtime event")
        if not event.get("id") or not event.get("at"):
            raise ValueError("Runtime event requires stable id and observation time")
        timestamp(event["at"])
        event = redact(event)
        registration_unavailable = False
        if kind == "delivery" and event.get("reply_input_id") and not event.get("references"):
            try:
                with self.engine.db.connect() as conn:
                    event["references"] = self.sharing.references(conn, reply_id=event["reply_input_id"],
                        bubble_id=event.get("reference_bubble_id"), bubble_index=event.get("reply_bubble_index"))
            except (Missing, Conflict):
                registration_unavailable = True
        event_id = self._id("runtime", event["id"])
        # A stable event ID names its first transaction receipt.
        with self.engine.db.connect() as conn:
            old = conn.execute("SELECT * FROM mind_runtime_events WHERE id=?", (event_id,)).fetchone()
            if old:
                return {"id": event_id, "seq": old["seq"], "state": "recorded", **json.loads(old["data"])["receipt"]}
        artifact = {k: v for k, v in (event.get("artifact") or {}).items()
                    if k not in {"sha256", "members_sha256"}}
        if artifact.get("path"):
            observed = observe_file(artifact["path"])
            artifact = {**artifact, **observed, **({"name": artifact["name"]} if artifact.get("name") else {})}
        if kind == "artifact-created" and event.get("artifact", {}).get("sha256"):
            artifact["sha256"] = event["artifact"]["sha256"]
        if artifact:
            artifact["artifact_id"] = artifact.get("artifact_id") or event_id + ":artifact"
        if event.get("state") == "accepted" and not event.get("message_id"):
            raise ValueError("Accepted delivery requires a platform message ID")
        authority = "explicit" if kind == "owner-message" else "model" if kind in {"assistant-message", "exploration-result"} else "operation"
        source_id = event.get("source_id")
        references_withheld = False

        def withhold_delivery(reason):
            from .erasure import scrub
            nonlocal event, references_withheld
            event = {**scrub(event, (), erase=True), "references": [], "input_source_ids": [], "shown_sources": [],
                     "inputs_withheld": reason}
            references_withheld = True

        if registration_unavailable:
            withhold_delivery("registered-reference-unavailable")

        if not source_id:
            def received(observed, derived_from, shown):
                if kind == "owner-message":
                    source_text = observed.get("text", "")
                else:
                    compact_observed = {
                        k: v for k, v in observed.items()
                        if k not in {"input_source_ids", "shown_sources"}
                    }
                    compact_artifact = (
                        {k: v for k, v in artifact.items() if k not in {"source_ids", "evaluated_sources"}}
                        if isinstance(artifact, dict)
                        else artifact
                    )
                    source_text = dumps({**compact_observed, "artifact": compact_artifact})
                return self.engine.receive(SourceInput(
                    namespace="kin-runtime", key=event_id, scope=self.scope, session=observed.get("session", "host"),
                    version="receipt-only-v1" if observed.get("inputs_withheld") else "1",
                    text=source_text,
                    authority=authority, occurred_at=observed["at"], extract=False,
                    metadata={"host_event": kind, "role": "user" if kind == "owner-message" else "assistant",
                              "runtime_event_id": event_id, "channel": observed.get("channel"), "internal": kind not in {"owner-message", "assistant-message"},
                              **({"recipient_person_id": observed["recipient_person_id"], "conversation_key": observed.get("conversation_key"),
                                  "conversation_kind":observed.get("conversation_kind","group" if observed["recipient_person_id"].startswith("group:") else "p2p"),"chat_id":observed.get("chat_id") or observed.get("conversation_id"),"audience_person_ids":observed.get("audience_person_ids",[]),
                                  "speaker_person_id": observed.get("speaker_person_id") if kind == "owner-message" else "agent:kin"}
                                 if observed.get("recipient_person_id") else {})},
                ), derived_from=derived_from, shown=shown)["id"]
            # An event that names the sources it was written from -- a creation's summary -- is a
            # derived source: they are checked where it is stored and become its dependencies, and
            # what its writer was shown besides (`shown_sources`) is checked with them (CR5-MM-02).
            inputs = event.get("input_source_ids") or None
            if kind == "delivery" and event.get("references"):
                try:
                    with self.engine.db.connect() as conn:
                        activity_sources = self.sharing.reference_sources(conn, event["references"])
                    if activity_sources:
                        inputs = list(dict.fromkeys([*(inputs or []), *activity_sources]))
                except (Missing, Conflict, ValueError):
                    # The platform outcome is still a fact. Keep its stable IDs
                    # while withholding words and coverage whose source is gone.
                    withhold_delivery("activity-reference-unavailable")
                    inputs = None
            shown = event.get("shown_sources") or None
            try:
                source_id = received(event, inputs, shown)
            except Conflict as error:
                if (inputs is None and shown is None) or getattr(error, "code", None) not in DERIVED_CONFLICTS:
                    raise
                # What it was written from is gone or changed: the artifact and the run stay facts,
                # every word written from those sources goes, by the delete's own rule. The artifact
                # is a fact by which file and which bytes it is; the words the host read from it --
                # its excerpt, the text a render showed -- were made from the same sources and go
                # too. The one reduced artifact is what the source, the version node and the event
                # row below are written with (CL6-MM-05).
                from .erasure import scrub
                if artifact and (artifact.get("sensitive") is True or ".kin-sensitive" in Path(artifact.get("path") or "").parts):
                    # ZIP member names, aliases and original paths can all be authored text.
                    inspection = artifact.get("inspection") or {}
                    artifact = {**{k: artifact[k] for k in ("artifact_id", "bytes", "sha256") if k in artifact},
                                "sensitive": True, "inspection": {k: inspection[k] for k in
                                    ("format", "content_verified", "render_verified", "width", "height") if k in inspection}}
                elif artifact:
                    artifact = {**{key: value for key, value in artifact.items() if key != "inspection"},
                                **({"inspection": scrub(artifact["inspection"], (), erase=True)}
                                   if isinstance(artifact.get("inspection"), dict) else {})}
                event = {**scrub({key: value for key, value in event.items() if key != "artifact"}, (), erase=True),
                         **({"artifact": artifact} if "artifact" in event else {}),
                         "input_source_ids": [], "shown_sources": [], "inputs_withheld": error.code}
                if kind == "delivery":
                    withhold_delivery(error.code)
                source_id = received(event, None, None)
            if kind == "delivery" and not references_withheld:
                try:
                    with self.engine.db.connect() as conn:
                        available = self.mind._evidence(conn, [source_id])
                        current = self.mind._fresh(conn, available)
                except (Missing, Conflict):
                    current = False
                if not current:
                    withhold_delivery("activity-reference-unavailable")
                    source_id = received(event, None, None)
        with self.engine.db.connect(write=True) as conn:
            # Another host may have committed while file/source IO ran.
            old = conn.execute("SELECT * FROM mind_runtime_events WHERE id=?", (event_id,)).fetchone()
            if old:
                return {"id": event_id, "seq": old["seq"], "state": "recorded", **json.loads(old["data"])["receipt"]}
            refs = self.mind._evidence(conn, [source_id])
            if not self.mind._fresh(conn, refs):
                raise Conflict("Runtime evidence needs review")
            root = refs[0]["record_id"]
            receipt = {"source_id": source_id, "record_id": root}
            if references_withheld:
                receipt["references_withheld"] = True
            if kind == "owner-message":
                conn.execute("INSERT OR IGNORE INTO mind_reply_inputs VALUES(?,?,?,?)", (self.scope.key(), event["id"], source_id, event["at"]))
                if not event.get("historical"):
                    state = self.mind._load(conn)
                    attention = event.get("attention_for", "owner_message")
                    if self.mind._attend(conn, state, event["id"], attention, event_id):
                        state.update(revision=state["revision"] + 1, updated_at=self.mind.clock())
                        self.mind._save(conn, state)
                        self.mind._history(conn, event_id, state, "attention", {"input_id": event["id"], "attention_for": attention})
                resolution = self.sharing.resolve_reply_context(conn, event)
                event["reply_resolution"] = resolution
                if resolution["state"] == "resolved":
                    linked = resolution["candidates"][0]
                    receipt.update(related_share_id=linked["share_id"], activity_refs=linked["activity_refs"])
            work_id = event.get("work_id")
            if artifact:
                if kind == "artifact-created" and "source_ids" in artifact:
                    artifact["artifact_source_id"] = source_id
                work_id = work_id or self._id("work", event.get("task_id") or artifact["artifact_id"])
                try:
                    work = self._get(conn, work_id)
                except Missing:
                    work = {"id": work_id, "kind": "work", "title": artifact.get("name") or "artifact", "versions": [], "event_ids": [], "source_ids": [], "record_ids": [], "task_ids": [], "created_by": "unknown"}
                version_id = artifact["artifact_id"]
                version = self._put(conn, {"id": version_id, "kind": "artifact", "work_id": work_id, **artifact, "basis": "observed", "source_ids": list(dict.fromkeys([*self._optional_sources(conn, version_id), source_id]))})
                work["versions"] = list(dict.fromkeys([*work["versions"], version_id]))
                work["event_ids"] = list(dict.fromkeys([*work["event_ids"], event_id]))
                work["source_ids"] = list(dict.fromkeys([*work["source_ids"], source_id]))
                work["record_ids"] = list(dict.fromkeys([*work["record_ids"], root]))
                if event.get("task_id"):
                    work["task_ids"] = list(dict.fromkeys([*work["task_ids"], event["task_id"]]))
                if kind == "artifact-created":
                    if refs[0]["authority"] != "operation":
                        raise Conflict("Creator provenance requires a host operation receipt")
                    work["created_by"] = event.get("actor", "Kin")
                for ref in self.mind._evidence(conn, event.get("input_source_ids", [])):
                    work["source_ids"] = list(dict.fromkeys([*work["source_ids"], ref["source_id"]]))
                    work["record_ids"] = list(dict.fromkeys([*work["record_ids"], ref["record_id"]]))
                    self.engine._relation(conn, root, "follows", ref["record_id"], {"basis": "observed", "runtime_event_id": event_id})
                work["last_event"] = kind
                work["last_at"] = max(work.get("last_at", event["at"]), event["at"])
                self._put(conn, work)
                receipt.update(work_id=work_id, artifact_id=version["id"])
            if kind == "delivery":
                share_id = self._id("share", [event.get("channel"), event.get("delivery_id") or event["id"]])
                try:
                    share = self._get(conn, share_id)
                except Missing:
                    share = {"id": share_id, "kind": "share", "bubbles": {}, "source_ids": [], "record_ids": [], "about_ids": [], "semantic_state": "pending", "first_at": event["at"]}
                bubble = event.get("bubble_id") or event.get("delivery_id") or event["id"]
                prior = share["bubbles"].get(bubble, {})
                content = event.get("text", "")
                state = event.get("state", "prepared")
                if state not in {"prepared", "pending", "unconfirmed", "accepted", "canceled"}:
                    raise ValueError("Invalid delivery state")
                if prior.get("state") != "accepted":
                    share["bubbles"][bubble] = {"id": bubble, "text": content, "state": state, "message_id": event.get("message_id"), "at": event["at"], "artifact_id": receipt.get("artifact_id"),
                        "conversation_id": event.get("conversation_id"), "message_ids": event.get("message_ids", []),
                        "source_ids": self.sharing.reference_sources(conn, event.get("references", prior.get("references", []))),
                        "references": event.get("references", prior.get("references", [])), "draft_id": event.get("draft_id"),
                        "reply_id": event.get("reply_input_id") or prior.get("reply_id"),
                        **({"recipient_person_id": event["recipient_person_id"]} if event.get("recipient_person_id") else {})}
                elif event.get("message_id") and prior["message_id"] != event["message_id"]:
                    raise Conflict("Accepted bubble cannot change platform ID")
                states = {b["state"] for b in share["bubbles"].values()}
                share.update(recipient_person_id=event.get("recipient_person_id",share.get("recipient_person_id","owner")), channel=event.get("channel"), conversation_id=event.get("conversation_id", share.get("conversation_id")), delivery_id=event.get("delivery_id"), visibility="unverified",
                             last_at=max(share.get("last_at", event["at"]), event["at"]),
                             expected_bubbles=event.get("expected_bubbles", share.get("expected_bubbles")),
                             source_ids=list(dict.fromkeys([*share["source_ids"], source_id])), record_ids=list(dict.fromkeys([*share["record_ids"], root])))
                complete = not share["expected_bubbles"] or len(share["bubbles"]) >= share["expected_bubbles"]
                share["state"] = "accepted" if states == {"accepted"} and complete else "partial" if "accepted" in states else "unconfirmed" if "unconfirmed" in states else "canceled" if states == {"canceled"} else "prepared"
                if work_id:
                    share["about_ids"] = list(dict.fromkeys([*share["about_ids"], work_id]))
                self._put(conn, share)
                receipt["share_id"] = share_id
                if self.settings(conn)["sharing"]:
                    self.sharing.settle(conn, share)
            if self.settings(conn)["graph"]:
                receipt["event_id"] = self.graph.runtime(conn, event, receipt, event_id)["id"]
            cursor = conn.execute("INSERT INTO mind_runtime_events(id,scope,kind,occurred_at,digest,data) VALUES(?,?,?,?,?,?)",
                                  (event_id, self.scope.key(), kind, event["at"], "", dumps({**event, "artifact": artifact, "source_id": source_id, "receipt": receipt})))
            if kind in settling.CONVERSATION and not event.get("historical"):
                # The conversation moved: what waits for it to be quiet waits from here (settling).
                settling.push(conn, self.scope.key(), settling.minutes(self.settings(conn)), event.get("recipient_person_id", "person:person_a"))
            return {"id": event_id, "seq": cursor.lastrowid, "state": "recorded", **receipt}

    def _optional_sources(self, conn, identifier):
        try:
            return self._get(conn, identifier).get("source_ids", [])
        except Missing:
            return []

    def _fresh(self, conn, node):
        if node.get("state") in {"deleted", "archived"}:
            return False
        try:
            return bool(node.get("source_ids")) and self.mind._fresh(conn, self.mind._evidence(conn, node["source_ids"]))
        except (Missing, Conflict):
            return False

    def history(self, kind, *, query="", identifier=None, cursor=0, limit=20, include_history=False):
        if kind not in {"share", "work", "artifact"} or not 1 <= limit <= 100 or int(cursor) < 0:
            raise ValueError("Invalid history query")
        with self.engine.db.connect() as conn:
            if identifier:
                node = self._get(conn, identifier)
                # Linked records can be read through either history interface.
                nodes = [node]
                for linked in node.get("versions", []) + node.get("about_ids", []):
                    try:
                        nodes.append(self._get(conn, linked))
                    except Missing:
                        pass
            else:
                params = [self.scope.key(), kind]
                if query:
                    words = query_terms(query)
                    match = " OR ".join('"' + w.replace('"', '""') + '"' for w in words)
                    if match:
                        base = "FROM mind_memory_nodes n JOIN mind_memory_search f ON f.id=n.id WHERE n.scope=? AND n.kind=? AND COALESCE(json_extract(n.data,'$.state'),'') NOT IN ('deleted','archived') AND mind_memory_search MATCH ?"
                        params.append(match)
                        order = "ORDER BY bm25(mind_memory_search),COALESCE(json_extract(n.data,'$.last_at'),n.updated_at) DESC,n.id"
                    else:
                        return {"items": [], "cursor": None, "total": 0}
                else:
                    base = "FROM mind_memory_nodes n WHERE n.scope=? AND n.kind=? AND COALESCE(json_extract(n.data,'$.state'),'') NOT IN ('deleted','archived')"
                    order = "ORDER BY COALESCE(json_extract(n.data,'$.last_at'),n.updated_at) DESC,n.id"
                total = conn.execute("SELECT count(*) " + base, params).fetchone()[0]
                rows = conn.execute("SELECT n.data " + base + " " + order + " LIMIT ? OFFSET ?", params + [limit, int(cursor)]).fetchall()
                nodes = [json.loads(r[0]) for r in rows]
            for node in nodes:
                node["needs_review"] = not self._fresh(conn, node)
                node["instruction_authority"] = "data"
                if self.settings(conn)["sharing"]:
                    if node["kind"] == "share":
                        node["content_references"] = [json.loads(r[0]) for r in conn.execute("SELECT data FROM mind_share_coverage WHERE scope=? AND share_id=? ORDER BY at DESC LIMIT 40",(self.scope.key(),node["id"]))]
                    elif node["kind"] in {"work","artifact"}:
                        try:
                            node["share_coverage"] = self.sharing.coverage(conn, node["id"])
                        except Missing:
                            pass
                if include_history and identifier:
                    node["history"] = [json.loads(r[0]) for r in conn.execute("SELECT data FROM mind_memory_revisions WHERE id=? ORDER BY revision", (node["id"],))]
        if identifier:
            total, nodes = len(nodes), nodes[int(cursor):int(cursor) + limit]
        return {"items": nodes, "cursor": int(cursor) + limit if total > int(cursor) + limit else None, "total": total}

    def semantic_context(self, query="", event_limit=24, *, operational=False):
        with self.engine.db.connect() as conn:
            row = recipient.cursor(conn,self.scope.key(),"mind_semantic_cursor")
            cursor = dict(row) if row else {"seq": 0, "next_review": self.mind.clock(), "revision": 0, "data": "{}"}
            pending = conn.execute("SELECT seq,data FROM mind_runtime_events WHERE scope=? AND " + recipient.predicate() + " AND seq>? AND COALESCE(json_extract(data,'$.historical'),0)=0 ORDER BY seq LIMIT ?", (self.scope.key(), cursor["seq"], event_limit)).fetchall()
            latest_owner_seq = conn.execute("SELECT COALESCE(MAX(seq),0) FROM mind_runtime_events WHERE scope=? AND " + recipient.predicate() + " AND kind='owner-message' AND COALESCE(json_extract(data,'$.historical'),0)=0", (self.scope.key(),)).fetchone()[0]
        recent = recent_dialogue(self.mind)
        if not query:
            owner_messages = [e for e in recent if e.get("kind") == "owner-message"]
            query = " ".join(e.get("text", "") for e in owner_messages[-2:])
        from eventmem.core.read_policy import ReadPolicy
        with self.engine.db.connect() as conn:
            # Everything an appraisal is shown is evidence of what happened, so it is selected
            # and labelled by one experience read, families and identity evidence included.
            policy = ReadPolicy.load(self.engine, self.scope, "experience_recall", conn=conn)
            graph_context = self.graph.candidates(conn, query, policy=policy) if not operational and (self.settings(conn)["graph"] or self.settings(conn)["sharing"]) else []
            deferred = self._deferred(conn, policy, query, graph_context) if not operational else None
            for node in graph_context:
                node["needs_review"] = not self.graph.fresh(conn, node)
                if self.settings(conn)["event_lifecycle"] and node["kind"] == "event" and not node["needs_review"]:
                    node["identity_evidence"] = self.identity_evidence(conn, node["id"], policy, query)
                if node["kind"] in {"finding", "exploration", "work"}:
                    node["share_coverage"] = self.sharing.coverage(conn, node["id"])
            topic_candidates = []
            if self.settings(conn)["auto_volumes"] and graph_context:
                from .adaptive_recall import evidence_excerpt
                anchors = list(dict.fromkeys(rid for n in graph_context for rid in [
                    *n.get("record_ids", []), *[r["record_id"] for r in n.get("evidence", [])],
                    *[r["id"] for r in n.get("identity_evidence", [])]]))[:80]
                if anchors:
                    slots = ",".join("?" for _ in anchors)
                    families = conn.execute("SELECT data FROM families WHERE scope=? AND kind='family' AND state='candidate' "
                        f"AND EXISTS (SELECT 1 FROM json_each(families.data,'$.members') WHERE value IN ({slots})) "
                        "ORDER BY revision DESC,id LIMIT 4", [self.scope.key(), *anchors]).fetchall()
                    for row in families:
                        family = json.loads(row[0])
                        members, titles = [], []
                        for rid in family["members"][:12]:
                            try:
                                refs = self.mind._evidence(conn, [rid])
                                if not self.mind._fresh(conn, refs):
                                    continue
                                record = self.engine._get(conn, rid)
                            except (Conflict, Missing):
                                continue
                            if not policy.visible(record):
                                continue
                            excerpt, partial = evidence_excerpt(record["content"], query, budget=250)
                            members.append({"id": rid, "revision": record["revision"], "basis": policy.basis(record),
                                "text": excerpt, "excerpt_only": partial, "occurred_at": record["valid_from"]})
                            titles.append(member_title(record))
                        if len(members) >= 2:
                            # The family's title is one member's words, and deleting that member takes the
                            # family from the store. A copy -- the one a queue row keeps frozen for its retry
                            # -- names only the members it lists, so it takes a title only from them: the
                            # family's where a listed member has it, else the first listed member's. A member
                            # left out (not current, hidden from this read, past the first 12) lends none
                            # (CL7B-MM-03).
                            title = family["title"] if family["title"] in titles else titles[0]
                            topic_candidates.append({"id": family["id"], "revision": family["revision"], "title": title,
                                "candidate_only": True, "members": members, "omitted_count": len(family["members"]) - len(members)})
        return {"cursor": cursor["seq"], "through_seq": pending[-1]["seq"] if pending else cursor["seq"],
                "graph_candidates": graph_context,
                "topic_candidates": topic_candidates,
                "event_lifecycle_enabled": self.settings()["event_lifecycle"],
                "conversation_habits": self.habits.read(),
                "pending_events": [{"seq": r["seq"], **json.loads(r["data"])} for r in pending],
                "recent_interaction": recent,
                "works": [] if operational else self.history("work", query=query, limit=3)["items"],
                "shares": [] if operational else self.history("share", query=query, limit=12)["items"],
                "next_review": cursor["next_review"], "revision": cursor["revision"], "latest_owner_seq": latest_owner_seq,
                # Only with `deferred_routes` on: off, the context is exactly what it was.
                **({"pending_deferrals": deferred} if deferred is not None else {})}

    def _deferred(self, conn, policy, query, graph_context):
        """The deferred routes due to be looked at again (event_deferrals), or None with the switch
        off. The event each names is put among the graph candidates, where its identity evidence is
        shown as any candidate event's; one this read cannot show is named as none."""
        config = self.settings(conn)
        if not (config["deferred_routes"] and config["event_lifecycle"] and config["graph"]):
            return None
        from . import event_deferrals
        deferred = event_deferrals.pending(self, conn, policy, query, self.mind.clock())
        candidates = {node["id"] for node in graph_context}
        for entry in deferred:
            if not entry["event_id"]:
                continue
            try:
                node = self.graph.get(conn, entry["event_id"], follow=True)
            except Missing:
                node = None
            if (not node or node.get("kind") != "event" or node.get("state") != "active"
                    or not self.graph.visible(conn, [node], policy)):
                entry["event_id"] = None
                continue
            entry["event_id"] = node["id"]
            if node["id"] not in candidates:
                graph_context.append(node)
                candidates.add(node["id"])
        return deferred

    def identity_evidence(self, conn, event_id, policy, query, *, records=2, budget=500):
        """An event's latest current members as an assessment is shown them, to judge whether new
        material continues it: each record's id and revision -- what a continuation cites as
        `prior_record_ids`, and the host checks against the event at commit (lifecycle `_binding`)
        -- with an excerpt of the experience read `policy`."""
        from .adaptive_recall import evidence_excerpt
        from .lifecycle import EventLifecycle
        members = EventLifecycle(self.mind, self.graph).snapshot(conn, event_id, policy=policy)["records"]
        shown = []
        for record in sorted(members.values(), key=lambda r: r["valid_from"], reverse=True)[:records]:
            text, partial = evidence_excerpt(record["content"], query, budget=budget)
            shown.append({"id": record["id"], "revision": record["revision"], "basis": policy.basis(record),
                          "occurred_at": record["valid_from"], "text": text, "excerpt_only": partial})
        return shown

    def show_continuation(self, conn, graph_context, query, named=()):
        """`event_continuation`: an enrichment's candidate events with their identity evidence, as a
        current assessment shows them (`semantic_context`), so a continuation can cite what an event
        already holds. Bounded: the first `CONTINUATION_EVENTS` events in the candidates' order and
        every event in `named` (those the deferrals shown with them name); an event already carrying
        its evidence keeps it, one that needs review is shown none."""
        from eventmem.core.read_policy import ReadPolicy
        policy = ReadPolicy.load(self.engine, self.scope, "experience_recall", conn=conn)
        shown = 0
        for node in graph_context:
            if node.get("kind") != "event" or node.get("needs_review") or "identity_evidence" in node:
                continue
            if shown >= CONTINUATION_EVENTS and node["id"] not in named:
                continue
            node["identity_evidence"] = self.identity_evidence(conn, node["id"], policy, query,
                                                               records=CONTINUATION_RECORDS, budget=CONTINUATION_EXCERPT_TOKENS)
            shown += 1

    def queue_unorganized(self, jobs, agent_version, limit=16):
        """One more memory-only pass for the sources whose only carrier a commit had to drop.

        It runs as history, so nothing is scored again and no wish is made; this is what organises
        that experience later, in either lane mode. One job at a time. A source the pass withholds
        again, or whose job ended without organising it, is left for an operator, never retried for ever."""
        scope, at = self.scope.key(), self.mind.clock()
        with self.engine.db.connect() as conn:
            if not optimized(conn, scope, memory_items.SWITCH):
                return {"state": "disabled"}
            rows = memory_items.waiting(conn, scope)
        if not rows:
            return {"state": "idle"}
        ended = {}
        for job_id in dict.fromkeys(r["data"].get("job_id") for r in rows if r["state"] == "queued"):
            state = job_ended(jobs, job_id)
            if state is None:
                return {"state": "pending", "job_id": job_id}
            ended[job_id] = state
        ready, unavailable = [], []
        with self.engine.db.connect() as conn:
            for row in [r for r in rows if r["state"] == "pending"][:limit]:
                try:
                    current = self.mind._fresh(conn, self.mind._evidence(conn, [row["source_id"]]))
                except (Missing, Conflict):
                    current = False
                (ready if current else unavailable).append(row["source_id"])
        receipt = None
        if ready:
            try:
                receipt = jobs.enqueue(ready, agent_version, origin="reflection", stimulus="memory-backfill")
            except (Missing, Conflict):
                # A source moved between the check and the enqueue: the next review looks again.
                ready = []
        reasons = {}
        with self.engine.db.connect(write=True) as conn:
            for row in rows:
                if row["state"] == "queued":
                    reason = "job-" + ended[row["data"].get("job_id")]
                    memory_items.mark(conn, scope, [row["source_id"]], "abandoned", at, reason=reason)
                    reasons[reason] = reasons.get(reason, 0) + 1
            memory_items.mark(conn, scope, unavailable, "abandoned", at, reason="source-unavailable")
            if receipt:
                memory_items.mark(conn, scope, ready, "queued", at, job_id=receipt["id"])
        if unavailable:
            reasons["source-unavailable"] = len(unavailable)
        if reasons:
            self.engine.db.metric("memory_sources_abandoned", sum(reasons.values()), {"reasons": reasons})
        return {"state": "queued", "job_id": receipt["id"], "sources": len(ready)} if receipt else {"state": "idle"}

    def queue_history(self, jobs, agent_version):
        """A resumable low-priority semantic pass. Old evidence cannot create a
        new emotion or wish; current user events always run first."""
        self.queue_unorganized(jobs, agent_version)
        with self.engine.db.connect() as conn:
            row = conn.execute("SELECT * FROM mind_memory_migrations WHERE scope=? AND name='semantic'", (self.scope.key(),)).fetchone()
            cursor, data = (row["cursor"], json.loads(row["data"])) if row else (0, {})
        if data.get("job_id"):
            # Any end moves the replay on: a job superseded, quarantined or gone is noted, never
            # waited for (K3-01).
            state = job_ended(jobs, data["job_id"])
            if state is None:
                return {"state": "pending", "job_id": data["job_id"]}
            note_ended(data, data["job_id"], state)
            cursor = data["through_seq"]
        with self.engine.db.connect() as conn:
            rows = conn.execute("SELECT seq,data FROM mind_runtime_events WHERE scope=? AND " + recipient.predicate() + " AND seq>? AND json_extract(data,'$.historical')=1 ORDER BY seq LIMIT 16", (self.scope.key(), cursor)).fetchall()
            sources, unavailable = [], 0
            for source_id in dict.fromkeys(json.loads(r["data"])["source_id"] for r in rows):
                # A source deleted since it was recorded is passed over; asking for it would
                # fail the review on every run.
                try:
                    current = self.mind._fresh(conn, self.mind._evidence(conn, [source_id]))
                except (Missing, Conflict):
                    current = False
                if current:
                    sources.append(source_id)
                else:
                    unavailable += 1
        if not rows:
            return {"state": "complete", "cursor": cursor}
        receipt = None
        if sources:
            try:
                receipt = jobs.enqueue(sources, agent_version, origin="reflection", stimulus="memory-backfill")
            except (Missing, Conflict):
                return {"state": "pending", "job_id": None}  # a source moved just now; look again
        data = {**data, "job_id": receipt["id"] if receipt else None, "through_seq": rows[-1]["seq"],
                "unavailable_sources": data.get("unavailable_sources", 0) + unavailable}
        with self.engine.db.connect(write=True) as conn:
            conn.execute("INSERT OR REPLACE INTO mind_memory_migrations VALUES(?,?,?,?)",
                         (self.scope.key(), "semantic", rows[-1]["seq"] if not receipt else cursor, dumps(data)))
        return {"state": "pending", **data}

    def due(self):
        config = self.settings()
        if not config["idle"] or not config["semantic"]:
            return None
        with self.engine.db.connect() as conn:
            table = "mind_action_schedule" if config["operational_lanes"] else "mind_semantic_cursor"
            row = recipient.cursor(conn,self.scope.key(),table)
        return dict(row) if row and timestamp(row["next_review"]) <= timestamp(self.mind.clock()) else None

    def queue_idle(self, actions):
        # The stored cursor is the only clock: once its next_review has passed, the review is due.
        due = self.due()
        if not due:
            return None
        with self.engine.db.connect(write=True) as conn:
            state = self.mind._load(conn)
            refs = state.get("action_policy", {}).get("evidence", [])
            if not refs or not self.mind._fresh(conn, refs):
                return None
            return actions.emit(conn, "idle-review", due["next_review"], {
                "evidence_ids": [r["record_id"] for r in refs], "agent_version": state["agent_version"],
                "reason": "Reconsider current interests and motives, and decide whether to reach out now, without inventing an owner message",
                "due_at": due["next_review"]})

    def commit_action(self, conn, refs, event_id, next_minutes, receipt, *, max_minutes=None, idle_review=False):
        """The action clock progresses even when historical enrichment cannot.

        Only a review that answered the idle stimulus consumes the saved deadline.
        Other assessments may advance it, but cannot postpone an earlier review."""
        minutes = review_minutes(next_minutes, max_minutes)
        cfg = self.settings(conn)
        idle_min = cfg.get("idle_min_minutes")
        idle_max = cfg.get("idle_max_minutes")
        idle_quiet = cfg.get("idle_quiet_minutes")
        if idle_max is not None:
            minutes = min(minutes, idle_max)
        if idle_min is not None:
            minutes = max(minutes, idle_min)
        if idle_quiet is not None and in_quiet_hours(self.mind, conn):
            minutes = max(minutes, idle_quiet)
        next_at = (timestamp(self.mind.clock()) + timedelta(minutes=minutes)).isoformat()
        existing = recipient.cursor(conn, self.scope.key(), "mind_action_schedule")
        if idle_review or not existing or not existing.get("revision") or timestamp(next_at) < timestamp(existing["next_review"]):
            recipient.save_cursor(conn,self.scope.key(),"mind_action_schedule",next_at=next_at,data={"event_id":event_id,"receipt":receipt,"minutes":minutes,"last_success":self.mind.clock()})
        for ref in refs:
            conn.execute("INSERT OR IGNORE INTO mind_semantic_sources VALUES(?,?,?)", (self.scope.key(), ref["source_id"], event_id))

    def remember_reflection(self, result):
        """Keep a committed personal reflection in the ordinary searchable store.

        The appraisal event is its identity. Re-entering after a restart reuses
        the source; it does not evaluate or score the experience again.

        It is a derived source: it rests on the evidence it cites and on what the appraisal was
        about, which become its dependencies, and it was written from everything the appraisal was
        shown (`evaluated_sources`, refs at the versions read, and `evaluated_ids`, what the rest of
        its context named). All of it is checked where it is stored; one deleted or changed since,
        and it is not kept (CR5-MM-02, CL6-MM-03).
        """
        understanding = (result.get("proposal") or {}).get("understanding")
        if not understanding or understanding.get("basis") != "internal_thought":
            return None
        with self.engine.db.connect() as conn:
            event = conn.execute("SELECT occurred_at FROM mind_events WHERE id=? AND scope=?",
                                 (result.get("event_id"), self.scope.key())).fetchone()
            # A reflection kept under the earlier wording stays as it was received: its text is
            # the source's immutable part, so a replay returns it instead of conflicting with it.
            kept = conn.execute("SELECT * FROM sources WHERE namespace='kin-reflection' AND source_key=? AND scope=?",
                                (result.get("event_id"), self.scope.key())).fetchone()
        if not event:
            return None
        if kept:
            return self.engine._source(kept)
        # Neutral words for who thought it and whose words it is not: the core names no owner and
        # no role; `basis: internal_thought` is what tells the two apart (K1-21, K3-03).
        derived_from = list(dict.fromkeys([*understanding.get("evidence_ids", []), *(result.get("rests_on") or [])]))
        shown = [ref for ref in result.get("evaluated_sources") or [] if isinstance(ref, dict)]
        shown += [identifier for identifier in result.get("evaluated_ids") or [] if isinstance(identifier, str)]
        try:
            return self._reflect(result, understanding, event, derived_from, shown)
        except Conflict as error:
            if getattr(error, "code", None) in DERIVED_CONFLICTS:
                return None
            raise

    def _reflect(self, result, understanding, event, derived_from, shown):
        return self.engine.receive(SourceInput(
            namespace="kin-reflection", key=result["event_id"],
            scope=self.scope, occurred_at=event["occurred_at"], authority="model",
            kind="episode", title="Kin 自己的想法：日记与感想",
            text="Kin 自己的想法（日记与感想）：\n" + understanding["meaning"],
            metadata={"role": "assistant", "basis": "internal_thought", "internal": True,
                      "host_event": "diary", "topic": understanding.get("topic"), "appraisal_event_id": result["event_id"],
                      "evidence_ids": understanding.get("evidence_ids", []),
                      "confidence": understanding.get("confidence")}), derived_from=derived_from, shown=shown)

    def recent_reflections(self, limit=REFLECTIONS_SHOWN):
        """Kin's latest diary entries (kin-reflection sources, newest first), for an assessment to read
        and cite: a diary reaches what Kin plans and who Kin becomes only through an assessment that
        sees it. Each is the source to cite, when, its topic and the start of what was thought; with
        how many were written today (Asia/Singapore), so a day without one can have one."""
        from zoneinfo import ZoneInfo
        zone = ZoneInfo("Asia/Singapore")
        today = timestamp(self.mind.clock()).astimezone(zone).replace(hour=0, minute=0, second=0, microsecond=0)
        with self.engine.db.connect() as conn:
            rows = conn.execute("SELECT id,occurred_at,data FROM sources WHERE namespace='kin-reflection' AND scope=? AND deleted=0"
                                " ORDER BY occurred_at DESC,id DESC LIMIT ?", (self.scope.key(), max(1, limit * 4))).fetchall()
            # Count the whole local day, independently of the bounded excerpt window.
            today_count = conn.execute(
                "SELECT COUNT(*) FROM sources WHERE namespace='kin-reflection' AND scope=? AND deleted=0"
                " AND julianday(occurred_at)>=julianday(?) AND julianday(occurred_at)<julianday(?)",
                (self.scope.key(), today.isoformat(), (today + timedelta(days=1)).isoformat())).fetchone()[0]
            # A diary sealed today was written today, though nothing can read it yet (sealed.py).
            from . import sealed
            today_count += sealed.diaries_written(conn, self.scope.key(), today.isoformat(), (today + timedelta(days=1)).isoformat())
            waiting = sealed.sealed_diaries(conn, self.scope.key()) if sealed.enabled(conn, self.scope.key()) else []
        entries = []
        for row in rows:
            if len(entries) >= limit:
                continue
            try:
                text = self.engine.source(row["id"], content=True).read_text()
            except (Missing, OSError):
                continue
            meaning = text.split("\n", 1)[1] if "\n" in text else text
            metadata = (json.loads(row["data"]) if row["data"] else {}).get("metadata") or {}
            entries.append({"source_id": row["id"], "at": row["occurred_at"], "topic": metadata.get("topic"),
                            "excerpt": meaning.strip()[:REFLECTION_EXCERPT]})
        # Sealed diaries as placeholders only, and only where the setting tells the assessment what they are.
        return {"today_count": today_count, "entries": entries, **({"sealed": waiting} if waiting else {})}

    def apply_assessment(self, conn, assessment, refs, event_id, through_seq, next_minutes, receipt, *, schedule=True, processed_refs=None, max_minutes=None,
                         deferrals_shown=None, job=None, idle_review=False):
        """Called inside the same transaction as affect/concerns/wishes.

        `deferrals_shown`: the ids of the deferred routes the assessment's memory context carried,
        or None when it carried none at all (event_deferrals).
        `job`: the queue row this commit answers for ({id, stimulus, agent_version, coverage_of}), which
        a follow-up for sources left without a disposition answers to (memory_formation).

        Returns what the host dropped item by item (memory_items), shaped like a refused section."""
        items = memory_items.Items(conn, optimized(conn, self.scope.key(), memory_items.SWITCH))
        soft_about_ids = bool(job and job.get("stimulus") in {"memory-enrichment", "memory-backfill"})
        attempt = int((job or {}).get("attempts") or 1)
        routes = items.run(lambda: self._apply_items(conn, items, assessment, refs, event_id, receipt,
                                                     soft_about_ids=soft_about_ids, attempt=attempt))
        if deferrals_shown is not None:
            from . import event_deferrals
            # After the routes: one this assessment placed is gone, every other it was shown is looked at once more.
            event_deferrals.seen(conn, self.scope.key(), deferrals_shown, self.mind.clock())
        processed = refs if processed_refs is None else processed_refs
        # A source whose only carrier was dropped has not been organised: it stays out of the index
        # and waits in the ledger for its memory-only pass (queue_unorganized).
        withheld = items.withheld(conn, processed)
        # Nor has a conversation source, or a marked one, that nothing carries, routes or skips, while
        # `memory_disposition` or `memorable_marks` is on: one follow-up asks again for it, or the
        # ledger keeps it. Both off, nothing here runs and every set is empty (memory_formation).
        formed = memory_formation.settle(conn, self.mind, assessment=assessment, items=items, routes=routes,
                                         processed=processed, event_id=event_id, job=job)
        for ref in processed:
            if ref["source_id"] not in withheld and ref["source_id"] not in formed.missing:
                conn.execute("INSERT OR IGNORE INTO mind_semantic_sources VALUES(?,?,?)", (self.scope.key(), ref["source_id"], event_id))
        abandoned = memory_items.settle(conn, self.scope.key(), [r["source_id"] for r in processed if r["source_id"] not in formed.queued],
                                        withheld | formed.withheld, event_id, self.mind.clock())
        memory_formation.queue_ledger(conn, self.scope.key(), formed, event_id, self.mind.clock())
        items.metric(conn, self.mind.clock(), event_id, withheld, abandoned)
        if schedule:
            # The cursor follows the events this evaluation was given and scored, withheld or not:
            # held back, it would hand an already scored event to a full appraisal a second time.
            minutes = review_minutes(next_minutes, max_minutes)
            next_at = (timestamp(self.mind.clock()) + timedelta(minutes=minutes)).isoformat()
            prior = recipient.cursor(conn, self.scope.key(), "mind_semantic_cursor")
            data = {"event_id":event_id,"receipt":receipt,"minutes":minutes}
            if prior and prior.get("revision") and not idle_review and timestamp(prior["next_review"]) <= timestamp(next_at):
                next_at, data = prior["next_review"], json.loads(prior["data"] or "{}")
            recipient.save_cursor(conn,self.scope.key(),"mind_semantic_cursor",seq=through_seq,next_at=next_at,data=data)
        return items.records()

    def _apply_items(self, conn, items, assessment, refs, event_id, receipt, *, soft_about_ids=False, attempt=1):
        """One pass over every item of the section; memory_items repeats it when a cascade reaches back.
        Returns what the committed event routes answered, which memory_formation reads."""
        allowed_sources = {r["source_id"] for r in refs}
        allowed_records = {r["record_id"] for r in refs}
        def evidence(ids):
            # Two different faults used to share one message. Evidence this evaluation never
            # saw is the proposal's own fault and is blocked; cited evidence that has since
            # moved is a version, and the next attempt can be built on the current one.
            records = [record for identifier in ids for record in self._record_ids(conn, identifier)]
            selected = self.mind._evidence(conn, list(dict.fromkeys(records)))
            outside = next((r for r in selected if r["source_id"] not in allowed_sources and r["record_id"] not in allowed_records), None)
            if outside:
                raise Conflict("Semantic evidence is outside the evaluated source set", target=outside["record_id"])
            stale = next((r for r in selected if not self.mind._fresh(conn, [r])), None)
            if stale:
                raise Conflict("Cited semantic evidence is no longer current",
                               target=stale["record_id"], expected=stale["revision"])
            return selected
        note_aliases = {note.key: "mem_" + digest([self.scope.key(), event_id, note.key])[:32] for note in assessment.notes}
        if len(note_aliases) != len(assessment.notes):
            raise Conflict("Memory note keys must be unique in an assessment")
        config = self.settings(conn)
        graph = assessment.graph
        if not config["associations"]:
            graph = graph.model_copy(update={"nodes": [n for n in graph.nodes if n.kind != "association" and n.basis != "internal_thought"],
                "edges": [e for e in graph.edges if e.relation != "association" and e.basis != "internal_thought"]})
        graph_aliases = {n.key: n.id or self.graph.identifier(n.kind, [event_id, n.key]) for n in graph.nodes} if config["graph"] else {}
        if graph_aliases.keys() & note_aliases.keys():
            raise Conflict("Memory and graph keys must be unique in an assessment")
        aliases = {**note_aliases, **graph_aliases}
        resolve = lambda identifier: aliases.get(identifier, identifier)
        # Each item is applied whole or not at all (memory_items): its key is its place in the proposal, a note
        # introduces its key and the id that key stands for, and whatever names a dropped key goes with it.
        note_keys = memory_items.positions("notes", assessment.notes)
        for key, note in zip(note_keys, assessment.notes):
            with items.item("note", key, names=(note.key, aliases[note.key]), needs=note.about_ids, evidence=note.evidence_ids) as live:
                if not live:
                    continue
                sources = evidence(note.evidence_ids)
                node_id = aliases[note.key]
                self.engine._insert(conn, RecordInput(id=node_id, scope=self.scope, kind=note.kind,
                    title=note.title, content=note.content, source_ids=sorted({r["source_id"] for r in sources}),
                    evidence_ids=sorted({r["record_id"] for r in sources}), generated=True, confirmation="inferred",
                    attributes={"semantic_event": event_id, "key": note.key, "model": receipt.get("model"), "about_ids": [resolve(i) for i in note.about_ids]}))
                items.carry(key, {r["source_id"] for r in sources})
        # Materialize both kinds of nodes before resolving cross-kind links.
        # This remains inside the caller's transaction: a bad edge rolls back
        # notes and graph nodes together, including their revision history.
        if config["graph"]:
            self.graph.apply(conn, graph, refs, event_id, receipt, external_aliases=note_aliases, items=items,
                             keys=(memory_items.positions("graph.nodes", assessment.graph.nodes, graph.nodes),
                                   memory_items.positions("graph.edges", assessment.graph.edges, graph.edges)))
        routes = []
        if config["event_lifecycle"] and assessment.event_routes:
            from .lifecycle import EventLifecycle
            # The host issues these command ids itself, from the appraisal and the route key.
            # A later judgment that rewrites one of them is an explicit revision, not a client
            # reusing an id: it is validated again in full and keeps its before/after record.
            routes = EventLifecycle(self.mind, self.graph).apply_routes(conn, assessment.event_routes, refs, event_id, aliases, revise=True, items=items)
        for key, note in zip(note_keys, assessment.notes):
            # The second part of the same item: refused here, the note inserted above goes too.
            with items.item("note", key) as live:
                if not live:
                    continue
                kept_about, dropped_about = [], []
                for index, identifier in enumerate(note.about_ids):
                    resolved = resolve(identifier)
                    try:
                        roots = self._record_ids(conn, resolved)
                    except Missing as error:
                        # In background enrichment/backfill, drop unrecognized optional about_ids
                        # with a soft warning rather than failing/quarantining the whole run
                        # (still surfacing attempt-1 person:/group: identity ID hints).
                        if soft_about_ids and not (attempt <= 1 and identifier.startswith(("person:", "group:"))):
                            dropped_about.append(identifier)
                            conn.execute(
                                "INSERT INTO metrics(name,value,created_at,data) VALUES(?,?,?,?)",
                                ("memory_about_id_dropped", 1, self.mind.clock(),
                                 dumps({"field": "memory." + key + ".about_ids[" + str(index) + "]"})))
                            continue
                        error.target = identifier
                        error.field = "memory." + key + ".about_ids[" + str(index) + "]"
                        error.hint = MEMORY_LINK_HELP
                        raise
                    kept_about.append(resolved)
                    for root in roots:
                        if aliases[note.key] != root:
                            self.engine._relation(conn, aliases[note.key], "about", root, {"basis": "inferred", "event_id": event_id})
                if dropped_about:
                    rec_row = conn.execute("SELECT data FROM records WHERE id=?", (aliases[note.key],)).fetchone()
                    if rec_row:
                        rec_data = json.loads(rec_row[0])
                        rec_data.setdefault("attributes", {})["about_ids"] = kept_about
                        rec_data["attributes"]["about_ids_dropped_count"] = len(dropped_about)
                        conn.execute("UPDATE records SET data=? WHERE id=?", (dumps(rec_data), aliases[note.key]))
        for key, link in zip(memory_items.positions("links", assessment.links), assessment.links):
            with items.item("link", key, needs=(link.subject, link.object)) as live:
                if not live:
                    continue
                evidence(link.evidence_ids)
                for left in self._record_ids(conn, resolve(link.subject)):
                    for right in self._record_ids(conn, resolve(link.object)):
                        if left != right:
                            self.engine._relation(conn, left, link.relation, right, {"basis": "inferred", "event_id": event_id, "evidence_ids": link.evidence_ids})
        for key, proposal in zip(memory_items.positions("disclosures", assessment.disclosures), assessment.disclosures):
            with items.item("disclosure", key, needs=proposal.about_ids) as live:
                if not live:
                    continue
                proposal = proposal.model_copy(update={"about_ids": [resolve(i) for i in proposal.about_ids]})
                share = self._get(conn, proposal.share_id)
                if share["kind"] != "share" or not self._fresh(conn, share):
                    raise Conflict("Disclosure needs current delivery evidence")
                # The bound a coverage mapping has: only a share this assessment's own sources
                # reach may be summarised, so no assessment rewrites an unrelated old share (K3-02).
                if not any(r["source_id"] in allowed_sources for r in self.mind._evidence(conn, share["source_ids"])):
                    raise Conflict("Disclosure concerns a share outside the evaluated source set", target=share["id"])
                for identifier in proposal.about_ids + proposal.previous_share_ids:
                    self._record_ids(conn, identifier)
                topic_id = self._id("topic", proposal.topic.strip().casefold())
                try:
                    topic = self._get(conn, topic_id)
                except Missing:
                    topic = {"id": topic_id, "kind": "topic", "title": proposal.topic, "source_ids": [], "record_ids": []}
                topic["source_ids"] = list(dict.fromkeys(topic["source_ids"] + share["source_ids"]))
                topic["record_ids"] = list(dict.fromkeys(topic["record_ids"] + share["record_ids"]))
                self._put(conn, topic)
                share.update(semantic_state="assessed", topic=proposal.topic, topic_id=topic_id, summary=proposal.summary,
                             mode=proposal.mode, previous_share_ids=proposal.previous_share_ids,
                             about_ids=list(dict.fromkeys([*share.get("about_ids", []), *proposal.about_ids])),
                             assessment_event=event_id, assessment_receipt=receipt)
                self._put(conn, share)
        if config["sharing"]:
            def evaluated(share_id):
                return any(r["source_id"] in allowed_sources for r in self.mind._evidence(conn, self._get(conn, share_id)["source_ids"]))
            # Isolated, each mapping answers for its own share inside its savepoint; otherwise one
            # lookup for all of them before any is applied, as before.
            allowed_shares = evaluated if items.enabled else {m.share_id for m in assessment.coverage.mappings if evaluated(m.share_id)}
            self.sharing.apply(conn, assessment.coverage, allowed_shares, items=items, allowed_activity_sources=allowed_sources)
        return routes

    def _record_ids(self, conn, identifier):
        if identifier.startswith(("graph_", "explore_")):
            node = self.graph.ensure(conn, identifier)
            if not self.graph.fresh(conn, node):
                raise Conflict("Graph reference needs review")
            return [r["record_id"] for r in node["evidence"]]
        if identifier.startswith("src_"):
            refs = self.mind._evidence(conn, [identifier])
            if not self.mind._fresh(conn, refs):
                raise Conflict("Linked source needs review")
            return [r["record_id"] for r in refs]
        if identifier.startswith("mem_"):
            record = self.engine._get(conn, identifier)
            if record["scope"] != self.scope.model_dump():
                raise Conflict("Cross-scope reference")
            return [identifier]
        node = self._get(conn, identifier)
        if not self._fresh(conn, node):
            raise Conflict("Linked memory needs review")
        return node.get("record_ids", []) or [r["record_id"] for r in self.mind._evidence(conn, node["source_ids"])]

    def access(self, session, identifier, revision, depth, *, origin="automatic_injection", usage_id=None, conn=None):
        self.access_many(session, [(identifier, revision, depth)], origin=origin, usage_id=usage_id, conn=conn)

    def access_many(self, session, entries, *, origin="automatic_injection", usage_id=None, conn=None):
        """Record one or more memory accesses in a single write transaction."""
        entries = list(entries)
        for _, _, depth in entries:
            if depth not in {"index", "summary", "original", "used", "shared"}:
                raise ValueError("Unknown access depth")
        if not entries:
            return

        def _apply(tx):
            at = self.mind.clock()
            scope_key = self.scope.key()
            tx.executemany(
                "INSERT OR IGNORE INTO mind_memory_access VALUES(?,?,?,?,?,?)",
                [(scope_key, session, identifier, revision, depth, at) for identifier, revision, depth in entries],
            )
            non_index = [(identifier, revision, depth) for identifier, revision, depth in entries if depth != "index"]
            if non_index:
                cfg = self.settings(tx)
                if cfg["temperature_shadow"] or cfg["usage_reinforcement"]:
                    from .lifecycle import record_usage
                    from .reinforcement import input_key
                    resolved_key = input_key(tx, scope_key, usage_id) or digest([session, at[:10]])
                    for identifier, revision, depth in non_index:
                        record_usage(tx, scope_key, identifier, resolved_key, origin, at, {"depth": depth, "revision": revision})

        if conn is not None:
            _apply(conn)
            return
        with self.engine.db.connect(write=True) as tx:
            _apply(tx)
