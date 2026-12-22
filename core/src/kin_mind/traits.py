"""Traits a shared history formed, kept as a ledger the host can vouch for.

The model says what it noticed and what it concludes from it. The host checks only that the
material is real, that it is of the class it was given, and that it comes from separate times.
It never judges the trait itself: that sentence is Kin's own.

- An **observation** is one piece of evidence for or against one trait, from one episode. The
  table is append-only, its identity is the evidence and not the telling of it, and only a row's
  `state` ever changes. One trait takes one observation per episode and polarity: ten messages
  inside one interaction window are one time something happened, not ten.
- A **trait** acts from the moment it is proposed. `establish` says the shared history carries
  it, and on inference that takes two separate episodes. Personal reflection is
  a valid self-statement, without becoming proof of external facts.
- A **tombstone** is what a revoked trait leaves behind: the reason, the source that revoked it,
  and a history that stays readable. Proposing it again needs an owner statement newer than it.
- **Fading** is a semantic decision from the same appraisal that interprets the evidence. The
  host exposes support recency on the existing decay curve, but elapsed time never changes a
  trait's status by itself.
- A **self preference** states Kin's present interests, aesthetics, humour or expression habits.
  It may drift, fade or return without a cause or a new episode. Its history records when it changed;
  it is not a verified external fact, an owner instruction, or automatic personality evolution.
"""

from __future__ import annotations

import json
import math
from zoneinfo import ZoneInfo

from pydantic import Field

from eventmem.core.db import Conflict, Missing, digest, dumps
from eventmem.core.models import Model
from eventmem.core.persona import (
    load_persona,
    mutable_trait,
    trait_categories,
    validate_trait_changes,
)
from eventmem.core.read_policy import ReadPolicy

from . import appraisal, evidence_refs
from .autonomy_schema import optimized
from .evidence_classes import (
    episode_key,
    never_evidence,
    owner_statement,
    root_key,
    self_statement,
    verified_behavior,
    window_of,
)
from .rhythm import interaction_windows
from .state import timestamp

SCHEMA = """
CREATE TABLE IF NOT EXISTS mind_traits(
 id TEXT PRIMARY KEY, scope TEXT NOT NULL, category TEXT NOT NULL, status TEXT NOT NULL,
 revision INTEGER NOT NULL, updated_at TEXT NOT NULL, data TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS mind_trait_status ON mind_traits(scope,status,updated_at);
CREATE TABLE IF NOT EXISTS mind_trait_history(
 id TEXT NOT NULL, revision INTEGER NOT NULL, command_id TEXT NOT NULL, at TEXT NOT NULL,
 data TEXT NOT NULL, PRIMARY KEY(id,revision));
CREATE TABLE IF NOT EXISTS mind_trait_observations(
 seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, scope TEXT NOT NULL,
 trait_id TEXT NOT NULL, class TEXT NOT NULL, polarity TEXT NOT NULL, episode_key TEXT NOT NULL,
 root_key TEXT NOT NULL, at TEXT NOT NULL, state TEXT NOT NULL, data TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS mind_trait_evidence ON mind_trait_observations(scope,trait_id,state);
CREATE UNIQUE INDEX IF NOT EXISTS mind_trait_episode
 ON mind_trait_observations(trait_id,episode_key,polarity);
CREATE TABLE IF NOT EXISTS mind_trait_dependents(
 scope TEXT NOT NULL, trait_id TEXT NOT NULL, trait_revision INTEGER NOT NULL, kind TEXT NOT NULL,
 dependent_id TEXT NOT NULL, dependent_revision INTEGER, state TEXT NOT NULL, at TEXT NOT NULL,
 PRIMARY KEY(scope,trait_id,kind,dependent_id));
"""

# A candidate already acts. `established` says the shared history carries it, `fading` that the
# appraisal judged it to be fading, `needs_review` that a source moved under it, `revoked` that it
# is over.
EFFECTIVE = ("candidate", "established")
# The two audited sections this module owns, and whose refusals its projection carries back.
SECTIONS = ("trait_observations", "trait_decisions")
# The half-life used to expose evidence recency to the appraisal. It is context, not a state gate.
SUPPORT_HALF_LIFE_DAYS = 30
# What the persona contract calls the same category. The contract itself decides which of them a
# trait may use; this only spells one category one way before asking it.
CATEGORY_ALIASES = {"兴趣": "interests", "审美": "aesthetics", "幽默": "humor",
                    "表达习惯": "expression_habits", "习惯": "habits", "价值": "values",
                    "interest": "interests", "expression": "expression_habits",
                    "表达": "expression_habits", "语气": "relationship_style",
                    "自我叙述": "self_description", "探索倾向": "exploration_preferences",
                    "分享倾向": "sharing_preferences", "作息偏好": "rhythm_preferences"}
# How much of the ledger one appraisal is shown. The projection is structured state and is never
# compressed, so it stays small by counting rather than by retelling.
SHOWN_TRAITS = 12
SHOWN_OBSERVATIONS = 4
SHOWN_CORRECTIONS = 6
CONSOLIDATE_THRESHOLD = 16
CONSOLIDATE_CATEGORY_CAP = 3
STALE_CANDIDATE_DAYS = 14
CONSOLIDATE_COOLDOWN_SECONDS = 24 * 3600
ACTIVE_FIRST_ORDER = (
    "CASE status WHEN 'established' THEN 0 WHEN 'candidate' THEN 0 "
    "WHEN 'needs_review' THEN 1 WHEN 'fading' THEN 2 ELSE 3 END, updated_at DESC, id"
)
# Kin may state her own tastes without an observed episode. These remain subjective preferences,
# inside the persona's allowed categories; they are never user instructions or verified behaviour.
SELF_PREFERENCE_CATEGORIES = {"interests", "aesthetics", "humor", "expression_habits",
                              "relationship_style", "self_description", "exploration_preferences",
                              "sharing_preferences", "rhythm_preferences", "creative_preferences"}


class TraitMergeGroup(Model):
    category: str
    keep_id: str
    text: str = Field(min_length=4, max_length=140)
    absorb_ids: list[str] = Field(default_factory=list)


class TraitConsolidationPlan(Model):
    groups: list[TraitMergeGroup] = Field(default_factory=list, max_length=40)
    fade_ids: list[str] = Field(default_factory=list, max_length=200)


from .companions import for_owner as _for_owner

_CONSOLIDATE_SYSTEM_TPL = """你是 Kin，正在按周期梳理「她眼中的自己」里的性格和偏好，把说重了、意思重叠的条目合到一起，好让{owners}和你在日常相处里看到的画像清爽自然、不重复。
下面按分类（category）给你当前还在生效的条目（每条有 id、status、text、support_strength、distinct_episodes 等信息）。

请对确实重复或过多的分类做整理：
1. 只把同一个 category 下意思相近、反复说到同一特点的条目合进 1 到 3 组（groups），不要为了凑数把毫不相干的偏好硬塞进同一句；每组合并后的 text 用平时跟熟人聊自己脾气和口味那样的自然中文口语来写（不超过 90 字），保留具体的细节和人味，不要硬压成四字并列、公文总结腔或行为规矩；
2. 每组合并必须挑选同 category 里原本就有的一个 id 作为 keep_id（有 established 优先选 established），在 text 里写出整理好的自然句子，把同 category 下被并入的冗余条目 id 放进 absorb_ids；
3. 如果某条只是过时的一次性小感想、零散琐碎或已经不像现在的你，把它的 id 放进 fade_ids（不要把你和{owners}真正独特的品味、默契或生活乐趣误删）；
4. 目标是让全部分类的活跃条目总数收拢到大约 15 条以内；
5. 严格只使用输入里给出的 id 和 category，只保留真实独特的个性、偏好与习惯，绝不虚构事实，也不写自我检讨、自我审查或执行清单。

整理完成后调用 submit_trait_consolidation 提交结果。"""
CONSOLIDATE_SYSTEM = _for_owner(_CONSOLIDATE_SYSTEM_TPL)


def _consolidatable(trait):
    return trait.get("status") in EFFECTIVE and trait.get("basis") not in {"owner_instruction", "owner_correction"}


def installed(conn):
    return bool(conn.execute("SELECT 1 FROM sqlite_master WHERE name='mind_traits'").fetchone())


def canonical(category):
    """Chinese and English names for one category reach the persona contract as one key."""
    return CATEGORY_ALIASES.get((category or "").strip(), (category or "").strip())


def local_day(at, *, mind=None, conn=None, zone=None):
    from .dialogue import configured_zoneinfo
    tz = ZoneInfo(zone) if isinstance(zone, str) else (zone or configured_zoneinfo(mind, conn=conn))
    return timestamp(at).astimezone(tz).date().isoformat()


def support_strength(observations, at):
    """A bounded recency signal for the appraisal, never a verdict about the trait."""
    total = 0.0
    for observation in observations:
        if observation["polarity"] != "support":
            continue
        days = max(0.0, (timestamp(at) - timestamp(observation["at"])).total_seconds() / 86400)
        total += math.exp2(-days / SUPPORT_HALF_LIFE_DAYS)
    return total


class Traits:
    def __init__(self, mind):
        self.mind, self.engine, self.scope = mind, mind.engine, mind.scope.key()

    # --- storage -----------------------------------------------------------------------------

    def ensure(self, conn):
        # Statement by statement: a script would commit the transaction this commit runs inside.
        for statement in filter(None, (part.strip() for part in SCHEMA.split(";"))):
            conn.execute(statement)

    def get(self, conn, identifier):
        row = conn.execute("SELECT data FROM mind_traits WHERE scope=? AND id=?", (self.scope, identifier)).fetchone()
        if not row:
            raise Missing("Trait is missing or outside this scope", code="trait-unknown")
        return json.loads(row[0])

    def _find(self, conn, identifier):
        row = conn.execute("SELECT data FROM mind_traits WHERE scope=? AND id=?", (self.scope, identifier)).fetchone()
        return json.loads(row[0]) if row else None

    def _save(self, conn, trait, command, at):
        previous = self._find(conn, trait["id"]) if trait.get("revision", 0) > 1 else None
        reinforced = bool(
            previous
            and previous.get("status") in EFFECTIVE
            and trait.get("status") in EFFECTIVE
            and trait.get("action") != "revise"
            and (previous.get("text") or "").strip() == (trait.get("text") or "").strip()
        )
        trait["updated_at"] = at
        conn.execute("INSERT INTO mind_traits VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET "
                     "category=excluded.category,status=excluded.status,revision=excluded.revision,"
                     "updated_at=excluded.updated_at,data=excluded.data",
                     (trait["id"], self.scope, trait["category"], trait["status"], trait["revision"], at, dumps(trait)))
        conn.execute("INSERT OR REPLACE INTO mind_trait_history VALUES(?,?,?,?,?)",
                     (trait["id"], trait["revision"], command, at, dumps(trait)))
        # The one place a trait is written, so it is the one place that has to tell what rested on
        # it. A revision that changes its text or ends it invalidates dependents; a reinforcement of
        # the exact same text keeps them valid.
        from . import trait_refs
        from .judgment_cache import invalidate
        trait_refs.trait_moved(conn, self.scope, trait["id"], trait["revision"], at,
                               ended=trait["status"] not in EFFECTIVE, reinforced=reinforced)
        invalidate(conn, [trait["id"]])
        return trait

    def observations(self, conn, trait_id=None, *, state="valid"):
        where = "scope=? AND state=?" + (" AND trait_id=?" if trait_id else "")
        args = (self.scope, state) + ((trait_id,) if trait_id else ())
        return [json.loads(r[0]) for r in conn.execute(
            "SELECT data FROM mind_trait_observations WHERE " + where + " ORDER BY seq", args).fetchall()]

    def _allowed_category(self, category, sample):
        """One gate for the category, the persona contract's own. A category the owner has not
        approved is refused here, before anything about it is stored."""
        name = canonical(category)
        policy = load_persona(self.engine, self.mind.scope)
        if not mutable_trait(policy, name) and mutable_trait(policy, (category or "").strip()):
            name = (category or "").strip()
        validate_trait_changes(policy, {name: sample})
        return name

    # --- what the material is ------------------------------------------------------------------

    def _policy(self, conn):
        return ReadPolicy.load(self.engine, self.mind.scope, conn=conn)

    def _window(self, conn, at, cache):
        """The interaction window an evidence item falls in. Asked as of that moment, so the
        window holding it is always the last one drawn and no recent-window cut can hide it."""
        if at not in cache:
            cache[at] = window_of(interaction_windows(conn, self.scope, at)["recent_windows"], at)
        return cache[at]

    def _receipt(self, conn, identifier):
        """A host-resolved execution, in the shape the shared predicate reads. Who wrote the text
        decides nothing: an exploration's report is Kin's own words, its receipt is behaviour."""
        row = conn.execute("SELECT state,data FROM mind_plan_runs WHERE scope=? AND id=?", (self.scope, identifier)).fetchone()
        if row:
            data = json.loads(row["data"])
            return {"kind": "plan-run", "state": row["state"], "result": data.get("result") or {},
                    "execution_id": identifier, "source_id": (data.get("result") or {}).get("source_id")}
        if conn.execute("SELECT 1 FROM sqlite_master WHERE name='mind_explorations'").fetchone():
            row = conn.execute("SELECT state,data FROM mind_explorations WHERE scope=? AND id=?", (self.scope, identifier)).fetchone()
            if row:
                return {"kind": "exploration", "state": row["state"], "execution_id": identifier,
                        "source_id": json.loads(row["data"]).get("source_id")}
        if conn.execute("SELECT 1 FROM sqlite_master WHERE name='mind_runtime_events'").fetchone():
            row = conn.execute("SELECT data FROM mind_runtime_events WHERE scope=? AND id=? AND kind IN "
                               "('task-result','delivery')", (self.scope, identifier)).fetchone()
            if row:
                data = json.loads(row[0])
                from .behavior_chain import settled_task
                if data.get("verified") is True and not settled_task(conn, self.scope, data):
                    data = {**data, "verified": False}
                return {**data, "execution_id": data.get("task_id") or data.get("delivery_id") or identifier}
        return None

    def _classify_material(self, conn, observation, refs, policy):
        """Use source provenance, not the model's label, to admit an observation.

        A mixed citation often includes a delivery receipt or a host envelope. Keep the
        usable conversation/reflection instead of rejecting the whole growth section.
        Execution claims still need an actual receipt; text never proves an execution.
        """
        groups = {"owner_statement": [], "self_statement": []}
        for ref in refs:
            record = self.engine._get(conn, ref["record_id"])
            if owner_statement(record, policy, sources=[ref]):
                groups["owner_statement"].append(ref)
            elif self_statement(record, sources=[ref]):
                groups["self_statement"].append(ref)
        if observation.evidence_class == "verified_behavior":
            valid = [i for i in observation.result_ids
                     if (r := self._receipt(conn, i)) and verified_behavior(r)]
            if valid:
                return observation.model_copy(update={"result_ids": valid}), []
        chosen = observation.evidence_class if groups.get(observation.evidence_class) else next(
            (kind for kind, entries in groups.items() if entries), None)
        if chosen is None:
            raise Conflict("No conversation, reflection or completed action in the cited material",
                           code="trait-evidence-class" if refs else "trait-evidence-missing")
        return observation.model_copy(update={"evidence_class": chosen, "result_ids": []}), groups[chosen]

    def _material(self, conn, observation, refs, policy, cache):
        """Whether the cited material may stand for the class it was given, and which single time
        it came from. The episode is the host's: a caller may merge episodes, never split one."""
        found = observation.evidence_class
        if found == "verified_behavior":
            receipts = [self._receipt(conn, identifier) for identifier in observation.result_ids]
            if not receipts or not all(r and verified_behavior(r) for r in receipts):
                raise Conflict("Cited material cannot stand for the evidence class it was given",
                               code="trait-evidence-class")
            # The host's order, not the order they were cited in, so one citation is one episode.
            runs = sorted(r["execution_id"] for r in receipts)
            return episode_key(execution_id=runs[0]), "run_" + digest(runs)[:32], receipts
        if not refs:
            raise Conflict("A trait observation needs evidence of its own", code="trait-evidence-missing")
        for ref in refs:
            record = self.engine._get(conn, ref["record_id"])
            cited = [{"namespace": ref["namespace"], "authority": ref["authority"], "metadata": ref.get("metadata", {})}]
            passes = (owner_statement(record, policy, sources=cited) if found == "owner_statement"
                      else self_statement(record, sources=cited))
            if never_evidence(cited[0]) or not passes:
                raise Conflict("Cited material cannot stand for the evidence class it was given",
                               code="trait-evidence-class")
        first = min(refs, key=lambda r: (r["occurred_at"], r["source_id"]))
        if found == "self_statement":
            origin = self._diary_origin(conn, first, cache)
            if origin:
                return (*origin, [])
        window = self._window(conn, first["occurred_at"], cache)
        # A real source owns the observation; its wording is never a content identity proof.
        root = root_key(source_id=first["source_id"])
        return (episode_key(window=window) if window else episode_key(root=root)), root, []

    def _diary_origin(self, conn, ref, cache):
        """A diary is Kin's reading of the material it cites, written later: it belongs to the
        time of that material, so diaries about one conversation are one episode rather than one
        each (K1-14). A diary citing nothing still readable belongs to the appraisal that wrote it."""
        attributes = self.engine._get(conn, ref["record_id"]).get("attributes") or {}
        if attributes.get("host_event") != "diary":
            return None
        cited = []
        for identifier in list(attributes.get("evidence_ids") or [])[:16]:
            try:
                cited.extend(self.mind._evidence(conn, [identifier]))
            except (Missing, Conflict):
                continue
        if not cited:
            root = root_key(source_id=attributes.get("appraisal_event_id") or ref["source_id"])
            return episode_key(root=root), root
        first = min(cited, key=lambda r: (r["occurred_at"], r["source_id"]))
        window = self._window(conn, first["occurred_at"], cache)
        root = root_key(source_id=first["source_id"])
        return (episode_key(window=window) if window else episode_key(root=root)), root

    # --- observations ----------------------------------------------------------------------------

    def observe(self, conn, proposed, command, receipt, allowed, event_id):
        """Each piece of evidence, once, against the trait it speaks about."""
        from .plans import AutonomousPlans
        self.ensure(conn)
        at, policy, cache, stored = self.mind.clock(), self._policy(conn), {}, []
        for index, observation in enumerate(proposed):
            category = self._allowed_category(observation.category, observation.key)
            refs = (AutonomousPlans(self.mind)._refs(conn, observation.evidence_ids, allowed)
                    if observation.evidence_ids else [])
            observation, refs = self._classify_material(conn, observation, refs, policy)
            episode, root, receipts = self._material(conn, observation, refs, policy, cache)
            identifier = "trait_" + digest([self.scope, category, observation.slug.strip()])[:32]
            oid = "obs_" + digest([identifier, observation.evidence_class, observation.polarity, root])[:32]
            row = {"id": oid, "trait_id": identifier, "key": observation.key, "category": category,
                   "slug": observation.slug.strip(), "class": observation.evidence_class,
                   "polarity": observation.polarity, "episode_key": episode, "root_key": root, "at": at,
                   "day": local_day(at), "state": "valid", "note": observation.note, "evidence": refs,
                   "evidence_ids": sorted({r["record_id"] for r in refs} | {r["source_id"] for r in refs}),
                   "result_ids": list(observation.result_ids), "receipts": receipts, "event_id": event_id,
                   "command_id": command + ":" + str(index), "receipt": receipt}
            stored.append(self._store(conn, row, identifier, episode, observation.polarity))
        touched = {row["trait_id"] for row in stored}
        for identifier in touched:
            self._recount(conn, identifier, at)
        return stored

    def _store(self, conn, row, identifier, episode, polarity):
        """One row per episode and polarity. A repeat of the same root is the same evidence and
        keeps the row it has; fresh evidence for a row a source change invalidated revives it."""
        kept = conn.execute("SELECT id,state FROM mind_trait_observations WHERE id=? OR "
                            "(trait_id=? AND episode_key=? AND polarity=?)",
                            (row["id"], identifier, episode, polarity)).fetchone()
        if kept and kept["state"] == "valid":
            return json.loads(conn.execute("SELECT data FROM mind_trait_observations WHERE id=?", (kept["id"],)).fetchone()[0])
        if kept:
            conn.execute("UPDATE mind_trait_observations SET class=?,root_key=?,at=?,state='valid',data=? WHERE id=?",
                         (row["class"], row["root_key"], row["at"],
                          dumps(evidence_refs.as_stored(conn, self.scope, "mind_trait_observations", {**row, "id": kept["id"]})), kept["id"]))
            return {**row, "id": kept["id"]}
        conn.execute("INSERT INTO mind_trait_observations(id,scope,trait_id,class,polarity,episode_key,root_key,at,state,data) "
                     "VALUES(?,?,?,?,?,?,?,?,?,?)",
                     (row["id"], self.scope, identifier, row["class"], polarity, episode, row["root_key"],
                      row["at"], "valid", dumps(evidence_refs.as_stored(conn, self.scope, "mind_trait_observations", row))))
        return row

    # --- decisions --------------------------------------------------------------------------------

    def decide(self, conn, decisions, command, receipt, allowed, event_id):
        from .plans import AutonomousPlans
        self.ensure(conn)
        at, policy, cache, applied = self.mind.clock(), self._policy(conn), {}, []
        for index, decision in enumerate(decisions):
            refs = (AutonomousPlans(self.mind)._refs(conn, decision.evidence_ids, allowed)
                    if decision.evidence_ids else [])
            applied.append(self._decide(conn, decision, command + ":" + str(index), receipt, refs, policy, event_id, at, cache))
        return applied

    def _decide(self, conn, decision, command, receipt, refs, policy, event_id, at, cache):
        trait = self.get(conn, decision.trait_id) if decision.trait_id else None
        named = self._lookup(conn, decision.observation_refs, trait, cache)
        identity = None
        if trait is None:
            trait, identity = (self._preference_target(conn, decision) if decision.basis == "self_preference"
                               and not named else self._target(conn, named))
        if trait and trait.get("command_id") == command:
            return trait
        if trait and trait["status"] != "revoked" and trait["revision"] != (decision.expected_revision or 0):
            # Compare and swap on everything the ledger already holds, a re-proposal included: a
            # decision taken against a revision that has moved is not a decision about this trait.
            raise Conflict("Trait changed during evaluation", kind="runtime", code="trait-revision-changed",
                           target=trait["id"], expected=decision.expected_revision, actual=trait["revision"])
        if decision.basis == "self_preference" and trait:
            self._self_preference(trait, decision)
        if decision.basis == "self_preference" and decision.action == "revoke":
            raise Conflict("A self preference is not an owner instruction or correction",
                           code="trait-preference-authority")
        owner = [] if decision.basis == "self_preference" else self._owner_words(conn, decision, refs, policy)
        if trait and trait["status"] == "revoked":
            # What an owner correction ended is over until the owner says something newer than it.
            newer = [r for r in owner if timestamp(r["occurred_at"]) > timestamp(trait["tombstone"]["at"])]
            if decision.action not in {"propose", "restore"} or not newer:
                raise Conflict("A revoked trait needs an owner statement newer than its tombstone",
                               code="trait-revoked", target=trait["id"])
        if decision.action == "revoke":
            return self._revoke(conn, trait, decision, command, receipt, refs, owner, event_id, at)
        if trait is None:
            if decision.action != "propose":
                raise Missing("Trait is missing or outside this scope", code="trait-unknown")
            trait = {**identity, "status": "candidate", "revision": 0, "created_at": at, "facts": None}
        self._allowed_category(trait["category"], decision.text)
        if decision.basis == "self_preference":
            self._self_preference(trait, decision)
        support = [o for o in self.observations(conn, trait["id"]) if o["polarity"] == "support"]
        if decision.action == "establish":
            self._established(conn, trait, decision, support, cache)
        if decision.action == "restore" and not support and decision.basis != "self_preference":
            raise Conflict("A faded trait needs valid support before it stands again",
                           code="trait-needs-support", target=trait["id"])
        if decision.basis in {"owner_instruction", "owner_correction"} and not owner:
            raise Conflict("An owner instruction or correction must quote the owner's own words",
                           code="trait-quote-unverified", target=trait["id"])
        # A proposal names a trait; it does not demote one the history already carries. Only what is
        # new, or what a correction ended and newer words brought back, starts again as a candidate.
        status = {"propose": "candidate" if trait["status"] in {"candidate", "revoked"} else trait["status"],
                  "establish": "established", "revise": trait["status"],
                  "fade": "fading", "restore": "candidate"}[decision.action]
        trait.update(text=decision.text, status=status, revision=trait["revision"] + 1, basis=decision.basis,
                     reason=decision.reason, evidence=refs, quote=decision.quote, command_id=command,
                     receipt=receipt, event_id=event_id, agent_version=self.mind._load(conn)["agent_version"],
                     observation_refs=[o["id"] for o in named], episodes=[e.model_dump() for e in decision.episodes],
                     owner_sources=[r["source_id"] for r in owner], action=decision.action)
        trait["subjective"] = decision.basis == "self_preference"
        # The private input remains private; its source roots only govern erasure.
        if decision.basis == "self_preference":
            for field in ("text", "key", "slug", "reason", "quote"):
                lineage = field + "_evidence_ids"
                trait[lineage] = sorted(set(trait.get(lineage, [])) | set(receipt.get("private_note_evidence_ids", [])))
        trait.pop("invalidation", None)
        # The tombstone belongs to the revision it ended; the history keeps it, this row does not.
        trait.pop("tombstone", None)
        if decision.action == "establish":
            trait["established_at"] = at
        self._save(conn, trait, command, at)
        return self._recount(conn, trait["id"], at)

    def _lookup(self, conn, refs, trait=None, cache=None):
        """What a decision may name an observation by: the id the ledger showed it, an evidence or
        result id that observation cites, or — once the trait is known — any evidence from the same
        episode as one of its observations. Naming more of one time is merging, which is allowed;
        the host answers with its own episode either way, so nothing here can split one."""
        rows = self.observations(conn, trait["id"] if trait else None)
        found = []
        for ref in refs:
            match = next((o for o in rows if ref == o["id"] or ref in o["evidence_ids"] or ref in o["result_ids"]), None)
            if not match and trait:
                match = self._by_episode(conn, rows, ref, cache if cache is not None else {})
            if not match:
                raise Conflict("A trait decision names an observation the ledger does not hold",
                               code="trait-observation-unknown")
            found.append(match)
        return found

    def _by_episode(self, conn, rows, ref, cache):
        """A source the ledger holds no observation of, but whose time falls inside an episode it
        does. The host answers with that episode's observation; the material itself stays unread."""
        row = conn.execute("SELECT occurred_at FROM sources WHERE scope=? AND id=? AND deleted=0",
                           (self.scope, ref)).fetchone()
        if not row:
            return None
        window = self._window(conn, row[0], cache)
        key = episode_key(window=window) if window else None
        return next((o for o in rows if key and o["episode_key"] == key), None)

    def _target(self, conn, named):
        """The trait a decision is about when it names none: the one its observations are about. A
        first proposal takes its category and slug from the evidence, never from free text."""
        if len({o["trait_id"] for o in named}) != 1:
            raise Conflict("A trait decision names an observation the ledger does not hold",
                           code="trait-observation-unknown")
        first = named[0]
        identity = {"id": first["trait_id"], "key": first["key"], "category": first["category"], "slug": first["slug"]}
        return self._find(conn, first["trait_id"]), identity

    def _preference_target(self, conn, decision):
        """A stable identity for a self-stated taste; no invented observation is inserted."""
        if not decision.category or not decision.slug or not decision.slug.strip():
            raise Conflict("A new self preference needs category and a stable slug",
                           code="trait-preference-identity")
        category = self._allowed_category(decision.category, decision.text)
        slug = decision.slug.strip()
        identifier = "trait_" + digest([self.scope, category, slug])[:32]
        identity = {"id": identifier, "key": decision.key or decision.text[:80],
                    "category": category, "slug": slug}
        return self._find(conn, identifier), identity

    def _self_preference(self, trait, decision):
        """Subjective drift cannot overwrite an owner instruction or expand persona permissions."""
        if canonical(trait["category"]) not in SELF_PREFERENCE_CATEGORIES:
            raise Conflict("Self preferences apply only to tastes and expression",
                           code="trait-preference-category", target=trait["id"])
        if decision.quote or decision.action == "revoke":
            raise Conflict("A self preference is not an owner instruction or correction",
                           code="trait-preference-authority", target=trait["id"])
        if trait.get("basis") in {"owner_instruction", "owner_correction"}:
            raise Conflict("A self preference cannot replace an owner's recorded instruction",
                           code="trait-preference-authority", target=trait["id"])

    def _established(self, conn, trait, decision, support, cache):
        """Inference about a lasting pattern needs separate episodes; subjective tastes do not.

        Repeated copies are one episode. Owner instructions retain their literal-source check;
        self preferences remain subjective even when Kin chooses to keep them as established.
        """
        if decision.basis in {"owner_instruction", "owner_correction", "self_preference"}:
            return
        episodes = [o["episode_key"] for o in
                    self._lookup(conn, [entry.ref for entry in decision.episodes], trait, cache)]
        if (len({o["episode_key"] for o in support}) < 2
                or len(set(episodes)) < 2):
            raise Conflict("Establishing a trait needs separate episodes",
                           code="trait-single-episode", target=trait["id"])

    def _owner_words(self, conn, decision, refs, policy):
        """The cited evidence that really is the owner speaking, with the quote checked literally
        against the record it came from. The host reads the words, never their meaning."""
        if decision.basis in {"owner_instruction", "owner_correction"} and not (decision.quote or "").strip():
            return []
        found = []
        for ref in refs:
            record = self.engine._get(conn, ref["record_id"])
            cited = [{"namespace": ref["namespace"], "authority": ref["authority"], "metadata": ref.get("metadata", {})}]
            if never_evidence(cited[0]) or not owner_statement(record, policy, sources=cited):
                continue
            if decision.quote and decision.quote not in (record.get("content") or ""):
                continue
            found.append(ref)
        return found

    def _revoke(self, conn, trait, decision, command, receipt, refs, owner, event_id, at):
        """Only the owner ends a trait through an appraisal, in words the host found in the owner's own
        record. Evidence that merely turned is a `fade`."""
        if trait is None:
            raise Missing("Trait is missing or outside this scope", code="trait-unknown")
        if trait["status"] == "revoked":
            return trait
        if not owner or decision.basis not in {"owner_instruction", "owner_correction"}:
            raise Conflict("An owner instruction or correction must quote the owner's own words",
                           code="trait-quote-unverified", target=trait["id"])
        return self._tombstone(conn, trait, command, at, reason=decision.reason, basis=decision.basis,
                               quote=decision.quote, evidence=refs, owner=owner, receipt=receipt, event_id=event_id)

    def _tombstone(self, conn, trait, command, at, *, reason, basis, quote=None, evidence=(), owner=(),
                   receipt=None, event_id=None, actor="appraisal"):
        trait.update(status="revoked", revision=trait["revision"] + 1, command_id=command, receipt=receipt,
                     event_id=event_id, action="revoke",
                     tombstone={"at": at, "reason": reason, "basis": basis, "quote": quote, "actor": actor,
                                "source_ids": [r["source_id"] for r in (owner or evidence)],
                                "owner_statement": bool(owner), "revoked_revision": trait["revision"]})
        # Everything that rested on this trait is left for review by the write itself: a revoked
        # trait has no revision anyone may still be standing on.
        self._save(conn, trait, command, at)
        return self.get(conn, trait["id"])

    # --- the facts the host counts -----------------------------------------------------------------

    def _recount(self, conn, identifier, at):
        trait = self._find(conn, identifier)
        if not trait:
            return None
        trait["facts"] = self.facts(conn, identifier, at)
        conn.execute("UPDATE mind_traits SET data=? WHERE id=?", (dumps(trait), identifier))
        return trait

    def facts(self, conn, identifier, at):
        """Counts only. What they say about the trait is the model's to write, not the host's."""
        observations = self.observations(conn, identifier)
        found = {"support": {}, "counter": {}, "episodes": {"support": 0, "counter": 0, "non_self_support": 0},
                 "distinct_episodes": 0, "single_window": False, "first_day": None, "last_day": None,
                 "last_support_day": None, "last_counter_day": None, "counter_examples": 0,
                 "support_strength": round(support_strength(observations, at), 3)}
        for observation in observations:
            side = found[observation["polarity"]]
            side[observation["class"]] = side.get(observation["class"], 0) + 1
            day = observation["day"]
            found["first_day"] = min(found["first_day"] or day, day)
            found["last_day"] = max(found["last_day"] or day, day)
            key = "last_" + observation["polarity"] + "_day"
            found[key] = max(found[key] or day, day)
        for polarity in ("support", "counter"):
            found["episodes"][polarity] = len({o["episode_key"] for o in observations if o["polarity"] == polarity})
        found["episodes"]["non_self_support"] = len({o["episode_key"] for o in observations
                                                     if o["polarity"] == "support" and o["class"] != "self_statement"})
        found["distinct_episodes"] = len({o["episode_key"] for o in observations})
        found["single_window"] = found["distinct_episodes"] == 1
        found["counter_examples"] = sum(found["counter"].values())
        return found

    # --- what a reader is shown ---------------------------------------------------------------------

    def _shown(self, conn, trait, at):
        facts = self.facts(conn, trait["id"], at)
        return {"id": trait["id"], "category": trait["category"], "slug": trait["slug"], "key": trait["key"],
                "text": trait.get("text", ""), "revision": trait["revision"], "basis": trait.get("basis"),
                "status": trait["status"],
                "stored_status": trait["status"], "reason": trait.get("reason", ""),
                "subjective": trait.get("subjective", False),
                "updated_at": trait["updated_at"], "established_at": trait.get("established_at"),
                "needs_review": trait["status"] == "needs_review", "facts": facts,
                "observations": [{k: o[k] for k in ("id", "class", "polarity", "episode_key", "day")}
                                 for o in self.observations(conn, trait["id"])[-SHOWN_OBSERVATIONS:]]}

    def projection(self, conn, at):
        """Established and candidate apart, each with its counts and the ids a decision may name.
        The last refusal is here too, so the host's answer reaches the model without a second call."""
        rows = [json.loads(r[0]) for r in conn.execute(
            f"SELECT data FROM mind_traits WHERE scope=? AND status<>'revoked' ORDER BY {ACTIVE_FIRST_ORDER}",
            (self.scope,)).fetchall()]
        shown = [self._shown(conn, trait, at) for trait in rows[:SHOWN_TRAITS]]
        refused = appraisal.last_refusal(conn, self.scope)
        return {"established": [t for t in shown if t["stored_status"] == "established"],
                "candidate": [t for t in shown if t["stored_status"] != "established"],
                # The types the owner's contract lets change, so a category is chosen from them
                # rather than refused after the fact (the gate itself is _allowed_category's).
                "categories": self._categories(),
                "self_preference_categories": sorted(SELF_PREFERENCE_CATEGORIES),
                # Only what this projection owns: why the host refused an observation or a decision.
                "last_refusal": {k: v for k, v in refused.items() if k in SECTIONS},
                "window": {"included": len(shown), "total": len(rows)}}

    def _categories(self):
        """What the contract lets change; a contract that needs the host's review answers nothing here
        and still refuses at the gate, so the state stays readable."""
        try:
            return trait_categories(load_persona(self.engine, self.mind.scope))
        except ValueError:
            return None

    def corrections(self, conn, limit=SHOWN_CORRECTIONS):
        """What a correction ended, with the source that ended it."""
        rows = [json.loads(r[0]) for r in conn.execute(
            "SELECT data FROM mind_traits WHERE scope=? AND status='revoked' ORDER BY updated_at DESC,id LIMIT ?",
            (self.scope, max(1, limit))).fetchall()]
        return [{"trait_id": t["id"], "key": t["key"], "category": t["category"], "text": t.get("text", ""),
                 "revision": t["revision"], **{k: t["tombstone"].get(k) for k in
                 ("at", "reason", "basis", "quote", "actor", "source_ids", "owner_statement")}} for t in rows]

    def legacy(self, conn):
        """The dict shape the older readers know, so nothing downstream has to learn a new one."""
        found = {}
        for row in conn.execute("SELECT data FROM mind_traits WHERE scope=? AND status IN ('candidate','established') "
                                "ORDER BY updated_at,id", (self.scope,)).fetchall():
            trait = json.loads(row[0])
            found[trait["key"]] = {"text": trait.get("text", ""), "basis": trait.get("basis"),
                                   "trait_id": trait["id"], "revision": trait["revision"],
                                   "status": trait["status"], "event_id": trait.get("event_id"),
                                   "evidence": trait.get("evidence", []), "needs_review": False}
        return found

    # --- the host's own routes -------------------------------------------------------------------------

    def read(self, identifier=None, *, limit=SHOWN_TRAITS, history=False):
        """Facts and the trait's own sentence. No evidence text and no host verdict in words."""
        with self.engine.db.connect() as conn:
            if not installed(conn):
                return {"traits": [], "corrections": [], "open_predictions": [], "state": "empty"}
            at, found = self.mind.clock(), []
            rows = [self.get(conn, identifier)] if identifier else [json.loads(r[0]) for r in conn.execute(
                f"SELECT data FROM mind_traits WHERE scope=? ORDER BY {ACTIVE_FIRST_ORDER} LIMIT ?",
                (self.scope, max(1, min(100, limit)))).fetchall()]
            for trait in rows:
                shown = {**self._shown(conn, trait, at), "tombstone": trait.get("tombstone")}
                if history:
                    shown["history"] = [{"revision": r["revision"], "at": r["at"], "command_id": r["command_id"],
                                         "status": json.loads(r["data"])["status"],
                                         "reason": json.loads(r["data"]).get("reason", "")} for r in conn.execute(
                        "SELECT revision,at,command_id,data FROM mind_trait_history WHERE id=? ORDER BY revision",
                        (trait["id"],)).fetchall()]
                found.append(shown)
            return {"traits": found, "corrections": self.corrections(conn),
                    "open_predictions": open_predictions(conn, self.mind),
                    "enabled": optimized(conn, self.scope, "trait_ledger")}

    def revoke(self, request):
        """The operator's own route, for a correction that must not wait for an appraisal."""
        with self.engine.db.connect(write=True) as conn:
            self.ensure(conn)
            at, trait = self.mind.clock(), self.get(conn, request["trait_id"])
            if trait["status"] == "revoked":
                return {"trait": trait, "state": "already-revoked"}
            if request.get("expected_revision") is not None and trait["revision"] != request["expected_revision"]:
                raise Conflict("Trait changed during evaluation", kind="runtime", code="trait-revision-changed",
                               target=trait["id"], expected=request["expected_revision"], actual=trait["revision"])
            refs, policy, owner = self.mind._evidence(conn, [request["source_id"]]), self._policy(conn), []
            for ref in refs:
                if owner_statement(self.engine._get(conn, ref["record_id"]), policy,
                                   sources=[{"namespace": ref["namespace"], "authority": ref["authority"], "metadata": ref.get("metadata", {})}]):
                    owner.append(ref)
            revoked = self._tombstone(conn, trait, "trait-revoke:" + trait["id"] + ":" + str(trait["revision"]), at,
                                      reason=request["reason"], basis="owner_correction" if owner else "operator",
                                      evidence=refs, owner=owner, actor="host")
            return {"trait": revoked, "state": "revoked"}

    def migrate(self, *, apply=False):
        """Whatever the older trait record holds becomes a candidate with its own provenance.
        Idempotent, and a dry run writes nothing."""
        with self.engine.db.connect(write=True) as conn:
            self.ensure(conn)
            at, state = self.mind.clock(), self.mind._load(conn)
            carried, present = [], []
            for key, value in (state.get("traits") or {}).items():
                category = canonical(key)
                identifier = "trait_" + digest([self.scope, category, key.strip()])[:32]
                if self._find(conn, identifier):
                    present.append(identifier)
                    continue
                carried.append(identifier)
                if not apply:
                    continue
                self._save(conn, {"id": identifier, "key": key, "category": category, "slug": key.strip(),
                    "text": value.get("text", ""), "status": "candidate", "revision": 1, "basis": "migrated",
                    "reason": "Carried from the earlier trait record", "evidence": value.get("evidence", []),
                    "quote": None, "command_id": "traits-migrate:" + identifier, "receipt": None,
                    "event_id": value.get("event_id"), "agent_version": state.get("agent_version"),
                    "observation_refs": [], "episodes": [], "owner_sources": [], "action": "propose",
                    "created_at": at, "facts": None,
                    "origin": {k: value[k] for k in ("claim_id", "assessment_id", "basis", "event_id") if k in value}},
                    "traits-migrate:" + identifier, at)
                self._recount(conn, identifier, at)
            return {"migration": "traits-ledger-v1", "state": "applied" if apply else "dry-run",
                    "carried": carried, "already_present": present, "total": len(state.get("traits") or {})}

    def _stale_candidate(self, conn, trait, at):
        if trait.get("status") != "candidate":
            return False
        age = (timestamp(at) - timestamp(trait["updated_at"])).total_seconds()
        if age < STALE_CANDIDATE_DAYS * 86400:
            return False
        facts = self.facts(conn, trait["id"], at)
        return facts["distinct_episodes"] <= 1 and facts["support_strength"] < 0.75

    def _active_consolidatable(self, conn):
        rows = conn.execute(
            "SELECT data FROM mind_traits WHERE scope=? AND status IN ('candidate','established') ORDER BY updated_at DESC,id",
            (self.scope,),
        ).fetchall()
        return [trait for row in rows if _consolidatable(trait := json.loads(row[0]))]

    def consolidation_due(self):
        with self.engine.db.connect() as conn:
            if not optimized(conn, self.scope, "trait_ledger") or not installed(conn):
                return False
            at = self.mind.clock()
            row = conn.execute("SELECT data FROM settings WHERE key=?", ("trait_consolidation:" + self.scope,)).fetchone()
            if row:
                last_epoch = json.loads(row[0]).get("epoch", 0)
                if timestamp(at).timestamp() - last_epoch < CONSOLIDATE_COOLDOWN_SECONDS:
                    return False
            items = self._active_consolidatable(conn)
            if len(items) > CONSOLIDATE_THRESHOLD:
                return True
            counts = {}
            for trait in items:
                counts[trait["category"]] = counts.get(trait["category"], 0) + 1
                if counts[trait["category"]] > CONSOLIDATE_CATEGORY_CAP:
                    return True
                if self._stale_candidate(conn, trait, at):
                    return True
            return False

    def consolidate(self, provider=None, *, force=False):
        from . import erasure

        faded_stale, merged, faded_merged = 0, 0, 0
        with self.engine.db.connect(write=True) as conn:
            if not installed(conn):
                return {"state": "empty", "faded_stale": 0, "merged": 0, "faded_merged": 0, "active_remaining": 0}
            mark, at = erasure.tombstone_mark(conn), self.mind.clock()
            for trait in self._active_consolidatable(conn):
                if not self._stale_candidate(conn, trait, at):
                    continue
                trait["status"] = "fading"
                trait["revision"] = trait["revision"] + 1
                trait["action"] = "fade"
                trait["reason"] = "stale-unreinforced-candidate"
                trait["command_id"] = f"trait-consolidate-stale:{trait['id']}:{trait['revision']}"
                self._save(conn, trait, trait["command_id"], at)
                self._recount(conn, trait["id"], at)
                faded_stale += 1

            remaining = self._active_consolidatable(conn)
            by_cat = {}
            for trait in remaining:
                by_cat.setdefault(trait["category"], []).append(trait)
            over_total = len(remaining) > CONSOLIDATE_THRESHOLD
            min_len = 2 if (force or over_total) else CONSOLIDATE_CATEGORY_CAP + 1
            selected = {cat: group for cat, group in by_cat.items() if len(group) >= min_len}
            snapshots = {t["id"]: t["revision"] for group in selected.values() for t in group}
            evaluated_ids = set()
            payload_cats = {}
            for cat, group in selected.items():
                entries = []
                for trait in group:
                    facts = trait.get("facts") or self.facts(conn, trait["id"], at)
                    evaluated_ids.update(r["source_id"] for r in trait.get("evidence") or [] if r.get("source_id"))
                    for field in ("text", "key", "slug", "reason", "quote"):
                        evaluated_ids.update(trait.get(field + "_evidence_ids") or ())
                    for obs in self.observations(conn, trait["id"]):
                        evaluated_ids.update(obs.get("evidence_ids") or ())
                    entries.append({
                        "id": trait["id"], "status": trait["status"], "text": trait.get("text", ""),
                        "support_strength": facts.get("support_strength", 0),
                        "distinct_episodes": facts.get("distinct_episodes", 0),
                        "updated_at": trait.get("updated_at"),
                    })
                payload_cats[cat] = entries

        if payload_cats and provider is not None:
            from .model_lanes import ModelAdmissionWait
            try:
                from .companions import for_owner, owner_name, owners_label
                system_prompt = for_owner(_CONSOLIDATE_SYSTEM_TPL, owner_name(self.mind), owners=owners_label(self.mind))
                plan, receipt = provider.structured(
                    "submit_trait_consolidation", TraitConsolidationPlan, system_prompt,
                    {"categories": payload_cats, "target_total": CONSOLIDATE_THRESHOLD, "total_active": len(remaining)},
                    max_tokens=8192,
                )
            except ModelAdmissionWait as wait:
                return {"state": "waiting", "reason": str(wait) or "model-lane-wait",
                        "faded_stale": faded_stale, "merged": 0, "faded_merged": 0}
            with self.engine.db.connect(write=True) as conn:
                if erasure.tombstoned_since(conn, sorted(evaluated_ids), mark):
                    return {"state": "withheld", "reason": "evidence-erased",
                            "faded_stale": faded_stale, "merged": 0, "faded_merged": 0}
                by_id = {t["id"]: t for t in self._active_consolidatable(conn)}
                touched = set()
                for group in plan.groups:
                    keep = by_id.get(group.keep_id)
                    if not keep or keep["id"] in touched or canonical(group.category) != canonical(keep["category"]):
                        continue
                    if keep["revision"] != snapshots.get(keep["id"]):
                        continue
                    text = group.text.strip()
                    try:
                        self._allowed_category(keep["category"], text)
                    except (Conflict, ValueError):
                        continue
                    absorbs = []
                    for aid in group.absorb_ids:
                        ab = by_id.get(aid)
                        if (ab and ab["id"] != keep["id"] and ab["id"] not in touched
                                and canonical(ab["category"]) == canonical(keep["category"])
                                and ab["revision"] == snapshots.get(ab["id"])):
                            absorbs.append(ab)
                    family = [keep, *absorbs]
                    if not absorbs and text == (keep.get("text") or "").strip():
                        continue
                    seen_ev = set()
                    merged_ev = []
                    obs_refs = list(keep.get("observation_refs") or [])
                    owner_srcs = list(keep.get("owner_sources") or [])
                    text_eids = set(keep.get("text_evidence_ids") or ())
                    for item in family:
                        for ref in item.get("evidence") or []:
                            key = (ref.get("source_id"), ref.get("record_id"))
                            if key not in seen_ev:
                                seen_ev.add(key)
                                merged_ev.append(ref)
                            if ref.get("source_id"):
                                text_eids.add(ref["source_id"])
                        for ref in item.get("observation_refs") or []:
                            if ref not in obs_refs:
                                obs_refs.append(ref)
                        for sid in item.get("owner_sources") or []:
                            if sid not in owner_srcs:
                                owner_srcs.append(sid)
                        text_eids.update(item.get("text_evidence_ids") or ())
                        for obs in self.observations(conn, item["id"]):
                            if obs["id"] in item.get("observation_refs", []) or not item.get("observation_refs"):
                                text_eids.update(obs.get("evidence_ids") or ())
                    if any(item.get("status") == "established" for item in family):
                        keep["status"] = "established"
                        keep.setdefault("established_at", at)
                    keep["evidence"] = merged_ev
                    keep["observation_refs"] = obs_refs
                    keep["owner_sources"] = owner_srcs
                    keep["text_evidence_ids"] = sorted(text_eids)
                    keep["text"] = text
                    keep["revision"] = keep["revision"] + 1
                    keep["action"] = "revise"
                    keep["reason"] = "trait-consolidation"
                    keep["receipt"] = receipt
                    keep["command_id"] = f"trait-consolidate:{keep['id']}:{keep['revision']}"
                    self._save(conn, keep, keep["command_id"], at)
                    for ab in absorbs:
                        obs_rows = conn.execute(
                            "SELECT seq, episode_key, polarity, data FROM mind_trait_observations WHERE scope=? AND trait_id=?",
                            (self.scope, ab["id"]),
                        ).fetchall()
                        for obs_row in obs_rows:
                            existing = conn.execute(
                                "SELECT seq FROM mind_trait_observations WHERE trait_id=? AND episode_key=? AND polarity=?",
                                (keep["id"], obs_row["episode_key"], obs_row["polarity"]),
                            ).fetchone()
                            if existing:
                                conn.execute("DELETE FROM mind_trait_observations WHERE seq=?", (obs_row["seq"],))
                            else:
                                obs_data = json.loads(obs_row["data"])
                                if obs_data.get("trait_id") == ab["id"]:
                                    obs_data["trait_id"] = keep["id"]
                                conn.execute(
                                    "UPDATE mind_trait_observations SET trait_id=?, data=? WHERE seq=?",
                                    (keep["id"], dumps(obs_data), obs_row["seq"]),
                                )
                    self._recount(conn, keep["id"], at)
                    touched.add(keep["id"])
                    merged += 1
                    for ab in absorbs:
                        ab["status"] = "fading"
                        ab["revision"] = ab["revision"] + 1
                        ab["action"] = "fade"
                        ab["reason"] = f"consolidated-into:{keep['id']}"
                        ab["receipt"] = receipt
                        ab["command_id"] = f"trait-consolidate-absorb:{ab['id']}:{ab['revision']}"
                        self._save(conn, ab, ab["command_id"], at)
                        self._recount(conn, ab["id"], at)
                        touched.add(ab["id"])
                        faded_merged += 1
                for fid in plan.fade_ids:
                    ab = by_id.get(fid)
                    if not ab or fid in touched or ab["revision"] != snapshots.get(fid):
                        continue
                    ab["status"] = "fading"
                    ab["revision"] = ab["revision"] + 1
                    ab["action"] = "fade"
                    ab["reason"] = "consolidated-fade"
                    ab["receipt"] = receipt
                    ab["command_id"] = f"trait-consolidate-fade:{ab['id']}:{ab['revision']}"
                    self._save(conn, ab, ab["command_id"], at)
                    self._recount(conn, ab["id"], at)
                    touched.add(fid)
                    faded_merged += 1

        with self.engine.db.connect(write=True) as conn:
            conn.execute(
                "INSERT OR REPLACE INTO settings VALUES(?,?)",
                ("trait_consolidation:" + self.scope, dumps({"last_at": at, "epoch": timestamp(at).timestamp()})),
            )
            active_remaining = conn.execute(
                "SELECT COUNT(*) FROM mind_traits WHERE scope=? AND status IN ('candidate','established')",
                (self.scope,),
            ).fetchone()[0]
        return {"state": "complete", "faded_stale": faded_stale, "merged": merged,
                "faded_merged": faded_merged, "active_remaining": active_remaining}


def open_predictions(conn, mind):
    """What the behavior chain still has open, on the chain's own switch, without the revision the
    manifest needs. Empty while that switch is off, whatever the ledger's switch says."""
    if not optimized(conn, mind.scope.key(), "behavior_chain"):
        return []
    from .behavior_chain import open_predictions as chain
    return [{key: value for key, value in item.items() if key != "revision"}
            for item in chain(conn, mind, limit=4)]


def ledger_view(conn, mind, at):
    """What the state projection adds: the dict shape older readers know and the structured view an
    appraisal is shown, while the ledger is on; the predictions still open, while the chain is on.
    Each part answers to its own switch, and with both off there is nothing to add at all."""
    scope, view = mind.scope.key(), {}
    if optimized(conn, scope, "trait_ledger") and installed(conn):
        ledger = Traits(mind)
        view = {"legacy": ledger.legacy(conn), "traits": ledger.projection(conn, at),
                "corrections": ledger.corrections(conn), "open_predictions": []}
    if optimized(conn, scope, "behavior_chain"):
        # On its own switch, whatever the ledger's says: the paragraph that asks the model to settle
        # a prediction promises this key, so it is there to be empty rather than missing. So does the
        # one that lets `evolution` cite a confirmed check.
        from .behavior_chain import confirmed_checks
        view["open_predictions"] = open_predictions(conn, mind)
        view["confirmed_checks"] = confirmed_checks(conn, mind)
    return view or None


def manifest_entries(view):
    """The ids this ledger contributes to the input-manifest classes `traits` and `corrections`.

    Read off the projection the model was really shown, not the table: the manifest records what
    one attempt was given, and a trait the window left out is not something it rested on. Decision
    10 puts them here rather than in `profile_version`, so a trait that moved costs a reread of
    what rested on it and not of every stored proposal there is."""
    ledger = (view or {}).get("trait_ledger") or {}
    traits, shown = ledger.get("traits") or {}, {}
    for side in ("established", "candidate"):
        for trait in traits.get(side, []):
            shown[trait["id"]] = {"revision": trait["revision"], "status": trait["status"],
                                  "stored_status": trait["stored_status"], "needs_review": trait["needs_review"]}
    corrections = {entry["trait_id"]: {"revision": entry["revision"], "at": entry["at"]}
                   for entry in ledger.get("corrections") or []}
    return shown, corrections


def invalidate_source(conn, record):
    """A source moved under a trait. Its text and its history stay; what rested on it is reviewed."""
    if not installed(conn):
        return
    from . import trait_refs
    from .judgment_cache import invalidate
    changed = conn.execute(
        "UPDATE mind_trait_observations SET state='needs_review',data=json_set(data,'$.state','needs_review') "
        "WHERE state='valid' AND EXISTS(SELECT 1 FROM json_each(mind_trait_observations.data,'$.evidence') e "
        "WHERE json_extract(e.value,'$.record_id')=? AND json_extract(e.value,'$.revision')<>?) RETURNING trait_id",
        (record["id"], record["revision"])).fetchall()
    reviewed = conn.execute(
        "UPDATE mind_traits SET status='needs_review',data=json_set(data,'$.status','needs_review',"
        "'$.invalidation','source-version-changed') WHERE status IN ('candidate','established') AND ("
        "id IN (SELECT value FROM json_each(?)) OR EXISTS(SELECT 1 FROM json_each(mind_traits.data,'$.evidence') e "
        "WHERE json_extract(e.value,'$.record_id')=? AND json_extract(e.value,'$.revision')<>?)) RETURNING id,scope",
        (dumps([r[0] for r in changed]), record["id"], record["revision"])).fetchall()
    # The revision does not move here — it is the same sentence — but the trait is no longer in
    # force, so what rested on it stands exactly where a revoke leaves it.
    for row in reviewed:
        trait_refs.trait_moved(conn, row["scope"], row["id"], None, record["updated_at"], ended=True)
    invalidate(conn, [row["id"] for row in reviewed])


def commit_observations(commit):
    Traits(commit.mind).observe(commit.conn, commit.value, commit.event_id + ":observation",
                                commit.receipt, commit.sources, commit.event_id)


def commit_decisions(commit):
    Traits(commit.mind).decide(commit.conn, commit.value, commit.event_id + ":trait",
                               commit.receipt, commit.sources, commit.event_id)
