"""Wave 1 Core P0 regression tests (synthetic fixtures only).

Covers:
- P0-1: Core erasure completeness (missing free-text keys, digests/stale-digest,
        quiet marks on graph/memory nodes, private-note vectors & metrics,
        moment.rested_due deleted-source filter, and schema-level free-text guard).
- P0-3: Contexts._receipt_current timestamp NameError on cached valid_until records.
- P0-4: EventGraph.read(focus=...) read-only safety (no DB writes / txn upgrade).
- P0-5: Crash recovery active_executions cleanup & orphan reconciliation.
- P0-6: Non-owner exploration share wish creation/resume revision binding.
- P0-7: Non-owner exploration decision retention in holds() and archive revival.
- P0-8: Non-owner creation plan claiming & host lifecycle without recipient_person_id.
"""
from __future__ import annotations

import importlib
import inspect
import json
import pkgutil
import types
import typing
from datetime import datetime, timedelta, timezone

import pytest
from pydantic import BaseModel

import kin_mind
from eventmem.core import Engine
from eventmem.core.db import Conflict, dumps
from eventmem.core.models import RecordInput, Scope, SourceInput
from kin_mind import (
    energy,
    erasure,
    exploration_decision_archive as decision_archive,
    host,
    lifecycle,
    moment,
    recipient,
)
from kin_mind.autonomy_models import ActionDecision, PlanChange
from kin_mind.companion_view import CompanionView, companion_scope
from kin_mind.companions import Companions, FAMILY as GROUP, person_a as OWNER, person_b as OTHER
from kin_mind.context import Contexts
from kin_mind.exploration import Explorations
from kin_mind.exploration_decisions import VIEW, SharingDecision, apply_decisions, decision_key, require_share
from kin_mind.memory import MemoryContinuity
from kin_mind.plans import AutonomousPlans
from kin_mind.private_notes import PrivateNotes
from kin_mind.recall_admission import QuietMarks
from kin_mind.state import AffectiveEvent, DesireChange, Mind

from test_erasure import settle, texts_everywhere

SCOPE = Scope(persona="synthetic-wave1-p0")
MARKER = "w1markerquux"


def _make_env(tmp_path, *, clock_start=None):
    clock = [clock_start or datetime(2026, 10, 1, 4, 0, tzinfo=timezone.utc)]
    engine = Engine(tmp_path / "db")
    mind = Mind(engine, SCOPE, clock=lambda: clock[0].isoformat(timespec="microseconds"))
    memory = MemoryContinuity(mind)

    def source(key, text=None, *, namespace="synthetic", authority="explicit", metadata=None):
        return engine.receive(SourceInput(
            namespace=namespace, key=key, text=text or key, scope=mind.scope,
            authority=authority, occurred_at=mind.clock(), extract=False,
            metadata=metadata or {},
        ))["id"]

    init = source("initial", "Synthetic initial seed.")
    mind.initialize(agent_version="synthetic-v1", evidence_ids=[init])
    memory.configure({
        "records": True, "semantic": True, "context": True, "graph": True,
        "event_lifecycle": True, "recall_quiet_marks": True,
        "autonomous_plans": True, "creative_execution": True,
        "exploration_decision_archive": True, "operational_lanes": True,
    })
    Contexts(mind)
    return mind, memory, source, clock, init


def _cfg(mind, tmp_path):
    return {
        "root": str(mind.engine.db.root),
        "scope": mind.scope.model_dump(),
        "agent_version": "synthetic-v1",
        "session_id": "synthetic-session",
        "creation_directory": str(tmp_path / "creations"),
        "creation_model": "synthetic-creator",
    }


# ---------------------------------------------------------------------------
# P0-1: Core erasure completeness
# ---------------------------------------------------------------------------

def test_p0_1_missing_free_text_keys_and_bubbles_scrubbed(tmp_path):
    mind, memory, source, clock, _ = _make_env(tmp_path)
    secret = source("secret-keys", f"Synthetic private {MARKER}")
    gone = frozenset({secret})

    payload = {
        "evidence": [{"source_id": secret, "record_id": "mem_" + "1" * 32}],
        "snippet": f"Excerpt snippet about {MARKER}",
        "response_excerpt": f"Raw response excerpt mentioning {MARKER}",
        "citation_title": f"Article titled {MARKER}",
        "semantic_note": f"Trait semantic note about {MARKER}",
        "public_text": f"Public reply review text with {MARKER}",
        "remainder_owed": f"Remainder owed about {MARKER}",
        "current_activity": f"Thinking about {MARKER}",
        "enjoyment": f"enjoyed {MARKER}",
        "reply_text": f"replied about {MARKER}",
        "bubbles": [f"first bubble {MARKER}", f"second bubble {MARKER}"],
        "topic_tags": [f"tag-{MARKER}"],
        "new_interests": [f"interest-{MARKER}"],
    }
    scrubbed = erasure.scrub(payload, gone)
    assert MARKER not in json.dumps(scrubbed, ensure_ascii=False)
    assert scrubbed["snippet"] == erasure.ERASED
    assert scrubbed["response_excerpt"] == erasure.ERASED
    assert scrubbed["citation_title"] == erasure.ERASED
    assert scrubbed["semantic_note"] == erasure.ERASED
    assert scrubbed["public_text"] == erasure.ERASED
    assert scrubbed["remainder_owed"] == erasure.ERASED
    assert scrubbed["current_activity"] == erasure.ERASED
    assert scrubbed["enjoyment"] == erasure.ERASED
    assert scrubbed["reply_text"] == erasure.ERASED
    assert scrubbed["bubbles"] == [erasure.ERASED, erasure.ERASED]
    assert scrubbed["topic_tags"] == [erasure.ERASED]
    assert scrubbed["new_interests"] == [erasure.ERASED]
    # Idempotency by identity on second scrub.
    assert erasure.scrub(scrubbed, gone) is scrubbed

    # Structured bubbles (list[dict] and dict[str, dict]) preserve structure while blanking text.
    list_dict = {"bubbles": [{"id": "b1", "text": f"say {MARKER}", "evidence": [{"source_id": secret}]}]}
    erased_ld = erasure.scrub(list_dict, gone, erase=True)
    assert MARKER not in json.dumps(erased_ld, ensure_ascii=False)
    assert erased_ld["bubbles"][0]["id"] == "b1"
    assert erased_ld["bubbles"][0]["text"] == erasure.ERASED
    assert erased_ld["bubbles"][0]["evidence"][0]["erased"] is True

    map_dict = {"bubbles": {"b1": {"id": "b1", "text": f"say {MARKER}", "state": "accepted"}}}
    erased_md = erasure.scrub(map_dict, gone, erase=True)
    assert MARKER not in json.dumps(erased_md, ensure_ascii=False)
    assert erased_md["bubbles"]["b1"]["state"] == "accepted"
    assert erased_md["bubbles"]["b1"]["text"] == erasure.ERASED

    # End-to-end DB erase through mind_explorations and mind_contacts rows.
    with mind.engine.db.connect(write=True) as conn:
        conn.execute(
            "CREATE TABLE IF NOT EXISTS mind_explorations(id TEXT PRIMARY KEY,scope TEXT NOT NULL,"
            "state TEXT NOT NULL,created_at TEXT NOT NULL,data TEXT NOT NULL)"
        )
        conn.execute(
            "INSERT INTO mind_explorations VALUES(?,?,?,?,?)",
            ("explore_p01", mind.scope.key(), "complete", mind.clock(), dumps({
                "source_id": secret,
                "result": {
                    "summary": f"Summary {MARKER}",
                    "snippet": f"Snippet {MARKER}",
                    "response_excerpt": f"Excerpt {MARKER}",
                    "sources": [{"url": "https://example.test/doc", "citation_title": f"Cite {MARKER}"}],
                },
            })),
        )
        conn.execute(
            "INSERT INTO mind_contacts VALUES(?,?,?,?)",
            ("attempt_p01", mind.scope.key(), "sent", dumps({
                "desire_id": "desire_p01",
                "evidence_ids": [secret],
                "bubbles": [f"draft one {MARKER}", f"draft two {MARKER}"],
                "public_text": f"public {MARKER}",
                "remainder_owed": f"owed {MARKER}",
            })),
        )
    mind.engine.delete(secret)
    settle(mind.engine)
    assert texts_everywhere(mind.engine, MARKER) == set()


def test_p0_1_erased_digests_and_stale_digest_never_served(tmp_path):
    mind, memory, source, clock, _ = _make_env(tmp_path)
    secret = source("secret-event-src", f"Secret trip to {MARKER} harbour.")
    kept = source("kept-event-src", "Ordinary sunny afternoon.")

    with mind.engine.db.connect(write=True) as conn:
        g = memory.graph
        secret_proof = g.proof(conn, [secret])
        kept_proof = g.proof(conn, [kept])
        # 1. Event with saved-experience-projection (no dependency rows).
        proj_event = g._put(conn, {
            "id": "graph_event_proj", "kind": "event", "title": f"Visit {MARKER}",
            "text": f"Walked along {MARKER} pier.", "source_ids": [secret],
            "evidence": secret_proof, "basis": "documented",
        })
        # 2. Active parent event with a child node citing secret (and another kept record).
        parent = g._put(conn, {
            "id": "graph_event_parent", "kind": "event", "title": "Weekend walk",
            "text": "Walked on the weekend.", "source_ids": [kept],
            "evidence": kept_proof, "basis": "documented",
        })
        child = g._put(conn, {
            "id": "graph_finding_child", "kind": "finding", "title": f"Note {MARKER}",
            "text": f"Noted {MARKER}.", "source_ids": [secret],
            "evidence": secret_proof, "basis": "inferred",
        })
        g.link(conn, child["id"], "part_of", parent["id"], secret_proof, reason="part of walk")
        # Populate a legacy saved-experience-projection (no source_ids/record_ids in data)
        # AND a parent digest mentioning MARKER in its narrative.
        conn.execute(
            "INSERT OR REPLACE INTO mind_event_digests VALUES(?,?,?,?,?,?,?,?,?)",
            (mind.scope.key(), proj_event["id"], "ready", 1, 1, "", mind.clock(), 0.0, dumps({
                "narrative": [{"text": f"Walked along {MARKER} pier.", "record_ids": [], "basis": "documented"}],
                "conclusions": [], "pending": [], "corrections": [], "unresolved": [],
                "model_receipt": {"method": "saved-experience-projection", "model_requests": 0},
                "source_versions": {},
            })),
        )
        conn.execute(
            "INSERT OR REPLACE INTO mind_event_digests VALUES(?,?,?,?,?,?,?,?,?)",
            (mind.scope.key(), parent["id"], "ready", 1, 1, "", mind.clock(), 0.0, dumps({
                "narrative": [{"text": f"Weekend walk included {MARKER}.", "record_ids": [], "basis": "inferred"}],
                "conclusions": [], "pending": [], "corrections": [], "unresolved": [],
                "source_versions": {},
            })),
        )

    mind.engine.delete(secret)
    settle(mind.engine)

    # Zero marker words anywhere in DB (including both mind_event_digests rows!).
    assert texts_everywhere(mind.engine, MARKER) == set()
    with mind.engine.db.connect() as conn:
        for eid in ("graph_event_proj", "graph_event_parent"):
            row = conn.execute(
                "SELECT state,data FROM mind_event_digests WHERE scope=? AND event_id=?",
                (mind.scope.key(), eid),
            ).fetchone()
            assert row["state"] == "dirty"
            assert json.loads(row["data"]) == {"dirty_reason": "erased-evidence"}

    # Even if a legacy DB row still had narrative beside dirty_reason="erased-evidence",
    # Contexts.event_thread MUST NEVER emit stale-digest:<id> in non-strict mode.
    with mind.engine.db.connect(write=True) as conn:
        conn.execute(
            "UPDATE mind_event_digests SET state='dirty',data=? WHERE scope=? AND event_id=?",
            (dumps({
                "dirty_reason": "erased-evidence",
                "narrative": [{"text": f"Legacy leaked {MARKER}", "record_ids": []}],
            }), mind.scope.key(), "graph_event_parent"),
        )
    thread = Contexts(mind).event_thread("graph_event_parent", detail="summary", budget=4000)
    assert thread["stale_summary_revision"] is None
    assert MARKER not in thread["text"]
    assert not any(i.startswith("stale-digest:") for i in thread.get("covered_ids") or [])

    # Repair rerun (again=True) clears that legacy dirty narrative and is idempotent on rerun.
    with mind.engine.db.connect(write=True) as conn:
        first = erasure.erase(conn, [], [secret], mind.clock(), again=True)
        second = erasure.erase(conn, [], [secret], mind.clock(), again=True)
    assert first.get("mind_event_digests") == 1
    assert second == {}


def test_p0_1_quiet_marks_on_graph_and_memory_nodes_deleted_by_doomed(tmp_path):
    mind, memory, source, clock, _ = _make_env(tmp_path)
    secret = source("quiet-secret", f"Private topic {MARKER}")
    kept = source("quiet-kept", "Unrelated topic that stays.")

    with mind.engine.db.connect(write=True) as conn:
        g = memory.graph
        node = g._put(conn, {
            "id": "graph_event_quiet", "kind": "event", "title": f"Topic {MARKER}",
            "text": f"Discussed {MARKER}.", "source_ids": [secret],
            "evidence": g.proof(conn, [secret]), "basis": "documented",
        })
        kept_node = g._put(conn, {
            "id": "graph_event_kept", "kind": "event", "title": "Kept topic",
            "text": "Ordinary conversation.", "source_ids": [kept],
            "evidence": g.proof(conn, [kept]), "basis": "documented",
        })
        # Also insert a mind_memory_nodes item referencing secret.
        conn.execute(
            "INSERT INTO mind_memory_nodes VALUES(?,?,?,?,?,?)",
            ("memnode_quiet", mind.scope.key(), "work", 1, mind.clock(), dumps({
                "id": "memnode_quiet", "kind": "work", "title": f"Work {MARKER}",
                "source_ids": [secret], "record_ids": [], "revision": 1, "updated_at": mind.clock(),
            })),
        )

    marks = QuietMarks(mind)
    marks.change({"command_id": "q-graph", "item_id": node["id"], "quiet": True}, actor="console")
    marks.change({"command_id": "q-memnode", "item_id": "memnode_quiet", "quiet": True}, actor="console")
    marks.change({"command_id": "q-kept", "item_id": kept_node["id"], "quiet": True}, actor="console")
    assert {m["item_id"] for m in marks.list()} == {node["id"], "memnode_quiet", kept_node["id"]}

    mind.engine.delete(secret)
    settle(mind.engine)

    # Marks on erased graph_* and mind_memory_nodes items are removed; unrelated mark stays.
    assert [m["item_id"] for m in marks.list()] == [kept_node["id"]]


def test_p0_1_private_note_vectors_removed_and_counts_reported(tmp_path):
    from kin_mind import recall_admission
    mind, memory, source, clock, _ = _make_env(tmp_path)
    recall_admission.ensure(mind.engine)
    secret = source("pnote-src", f"Talked about {MARKER}", namespace="kin-owner-input")
    kept = source("pnote-kept", "Ordinary message", namespace="kin-owner-input")
    notes = PrivateNotes(mind)
    notes.save({"id": "pnote-secret", "group_id": "g1", "input_id": "pnote-src", "text": f"Felt {MARKER}"})
    notes.save({"id": "pnote-kept", "group_id": "g2", "input_id": "pnote-kept", "text": "Ordinary thought"})

    with mind.engine.db.connect(write=True) as conn:
        conn.execute("INSERT INTO mind_recall_vectors VALUES(?,?,?,?,?)",
                     (mind.scope.key(), "vec:pnote-secret", "pnote-secret", 1, b"\x01\x02"))
        conn.execute("INSERT INTO mind_recall_vectors VALUES(?,?,?,?,?)",
                     (mind.scope.key(), "vec:pnote-kept", "pnote-kept", 1, b"\x03\x04"))
        # Dry run reports private_notes and recall_vectors accurately.
        dry = erasure.erase(conn, [], [secret], mind.clock(), write=False)
        assert dry["private_notes"] == 1
        assert dry["recall_vectors"] == 1

    mind.engine.delete(secret)
    settle(mind.engine)

    assert [n["id"] for n in notes.read()["notes"]] == ["pnote-kept"]
    with mind.engine.db.connect() as conn:
        assert not conn.execute("SELECT 1 FROM mind_recall_vectors WHERE item_id='pnote-secret'").fetchone()
        assert conn.execute("SELECT 1 FROM mind_recall_vectors WHERE item_id='pnote-kept'").fetchone()
        metric = conn.execute(
            "SELECT data FROM metrics WHERE name='memory_erased' ORDER BY rowid DESC LIMIT 1"
        ).fetchone()
        counts = json.loads(metric[0])
        assert counts["private_notes"] == 1
        assert counts["recall_vectors"] == 1


def test_p0_1_moment_rested_due_ignores_deleted_sources(tmp_path):
    mind, memory, source, clock, _ = _make_env(tmp_path)
    deleted_sid = source("rest-del", "Soft-deleted resting message", namespace="kin-owner-input")
    live_sid = source("rest-live", "Live resting message", namespace="kin-owner-input")
    with mind.engine.db.connect(write=True) as conn:
        conn.execute(
            "CREATE TABLE IF NOT EXISTS mind_reply_choices("
            "scope TEXT NOT NULL,input_id TEXT NOT NULL,data TEXT NOT NULL,"
            "PRIMARY KEY(scope,input_id))"
        )
        conn.execute(
            "INSERT INTO mind_reply_choices VALUES(?,?,?)",
            (mind.scope.key(), "in-del", dumps({
                "source_id": deleted_sid, "resting": 1, "at": mind.clock(),
            })),
        )
        conn.execute(
            "INSERT INTO mind_reply_choices VALUES(?,?,?)",
            (mind.scope.key(), "in-live", dumps({
                "source_id": live_sid, "resting": 1, "at": mind.clock(),
            })),
        )
        # Soft-delete the first source directly (simulating deleted=1 before purge).
        conn.execute("UPDATE sources SET deleted=1 WHERE id=?", (deleted_sid,))
        due = moment.rested_due(conn, mind, {"tier": "normal"}, None, OWNER, mark=False)
    assert due == ["in-live"]


def test_p0_1_schema_guard_all_model_free_text_fields_scrubbed():
    """Schema-level guard: every free-text string or list-of-strings field on kin_mind Pydantic
    models (and known stored mind_* dict fields) must be scrubbed by `erasure.scrub(..., erase=True)`.

    Adding a new free-text field to a kin_mind model without updating `erasure.py` (or adding an
    explicit non-prose technical field to NON_PROSE_FIELDS below) will fail this test.
    """
    # Technical / structural / identifier / enum / timestamp / path / code fields that never carry
    # copied user/model prose (or are handled by dedicated rules like `action` / `HABIT_ENTRY` /
    # `HABIT_PREFERENCES`).
    NON_PROSE_FIELDS = frozenset({
        # Identifiers & references
        "id", "key", "slug", "ref", "source", "sourceId", "bubble_id", "candidate_id",
        "claim_id", "command_id", "compactionId", "concern_id", "conflict_id", "desire_id",
        "diagnostic_id", "event_id", "evidence_id", "exploration_id", "keep_id", "owner_id",
        "owner_request_id", "plan_id", "prediction_id", "recipient_person_id", "share_id",
        "step_id", "step_ref", "subject", "object", "thread_id", "trait_id", "unit_id",
        "wish_ref", "assessment_id", "revert_event_id", "native_execution_id",
        "about_ids", "absorb_ids", "artifact_ids", "concern_ids", "depends_on",
        "evidenceIds", "evidence_ids", "fade_ids", "ids", "input_ids", "item_ids",
        "member_ids", "observation_refs", "omitted_ids", "previous_share_ids",
        "prior_record_ids", "procedure_ids", "protected_ids", "record_ids", "result_ids",
        "retire_ids", "trait_refs",
        "conv_id", "episode_ids", "internal_id", "linked_person_id", "msg_id",
        "sender_person_id", "skip_episode_ids",
        "episode_id", "target_event_id", "source_event_ids",
        # Timestamps & calendar dates/times
        "as_of", "at", "day", "expires_at", "from_day", "last_message_at", "next_review_at",
        "not_after", "not_before",
        "occurred_at", "surface_after", "surface_until", "time", "to_day", "unlock_at",
        "valid_from", "valid_until",
        "eventize_minutes", "consolidate_minutes",
        # Runtime / provider / technical codes, paths, URLs, and schema metadata
        "agent_version", "category", "code", "config_digest", "executor", "executor_version",
        "kind", "media_key", "media_kind", "shard",
        "db_dir", "db_path", "key_hex", "media_dir", "workspace_roots",
        "model", "native_error", "native_reason", "provider", "reasoning", "stage",
        "tools", "url", "workdir", "environment",
        # WindowNote is rendered to text into a derived source (never stored as raw JSON fields)
        "you", "me", "stretch", "unfinished",
        # Special-cased in scrub()
        "action", "preferences", "value",
    })

    def _is_str_or_str_list(annotation):
        origin = typing.get_origin(annotation)
        if annotation is str:
            return "str"
        if origin is typing.Literal:
            return None
        if origin in (typing.Union, types.UnionType):
            args = [a for a in typing.get_args(annotation) if a is not type(None)]
            if len(args) == 1:
                return _is_str_or_str_list(args[0])
            return None
        if origin is typing.Annotated:
            return _is_str_or_str_list(typing.get_args(annotation)[0])
        if origin is list:
            args = typing.get_args(annotation)
            if args and _is_str_or_str_list(args[0]) == "str":
                return "list[str]"
        return None

    uncovered = []
    probe_payload = {}
    scanned = set()
    model_count = 0
    for modinfo in pkgutil.walk_packages(kin_mind.__path__, "kin_mind."):
        mod = importlib.import_module(modinfo.name)
        scanned.add(modinfo.name)
        for _, cls in inspect.getmembers(mod, inspect.isclass):
            if not (issubclass(cls, BaseModel) and cls.__module__ == modinfo.name):
                continue
            model_count += 1
            for fname, finfo in cls.model_fields.items():
                if fname in NON_PROSE_FIELDS:
                    continue
                shape = _is_str_or_str_list(finfo.annotation)
                if shape is None:
                    continue
                sample = f"prose {MARKER}" if shape == "str" else [f"prose {MARKER}"]
                probe_payload[fname] = sample
                scrubbed = erasure.scrub({fname: sample}, (), erase=True)
                if MARKER in json.dumps(scrubbed, ensure_ascii=False):
                    uncovered.append((f"{modinfo.name}.{cls.__name__}.{fname}", shape))

    assert {"kin_mind.appraisal", "kin_mind.state", "kin_mind.person_impressions", "kin_mind.plans"} <= scanned
    assert model_count > 0 and len(probe_payload) > 0
    assert uncovered == [], f"Free-text model fields not scrubbed by erasure.scrub: {uncovered}"
    # Also verify stored non-model payload keys from mind_* tables.
    extra_stored = {
        "snippet": f"s {MARKER}",
        "response_excerpt": f"r {MARKER}",
        "citation_title": f"c {MARKER}",
        "semantic_note": f"n {MARKER}",
        "public_text": f"p {MARKER}",
        "remainder_owed": f"o {MARKER}",
        "text_excerpt": f"e {MARKER}",
        "selected_brief": f"b {MARKER}",
        "reply_text": f"rt {MARKER}",
        "recall_hint": f"rh {MARKER}",
        "topic_key": f"tk {MARKER}",
        "rendered": f"rd {MARKER}",
        "suggested_text": f"suggestion {MARKER}",
        "suggested_recall_hint": f"hint {MARKER}",
        "previous_text": f"previous {MARKER}",
        "bubbles": [f"b1 {MARKER}", f"b2 {MARKER}"],
    }
    full = {**probe_payload, **extra_stored}
    scrubbed_all = erasure.scrub(full, (), erase=True)
    assert MARKER not in json.dumps(scrubbed_all, ensure_ascii=False)


# ---------------------------------------------------------------------------
# P0-3: Contexts._receipt_current NameError on cached valid_until record
# ---------------------------------------------------------------------------

def test_p0_3_receipt_current_handles_valid_until_without_name_error(tmp_path):
    from eventmem.core.read_policy import ReadPolicy
    mind, memory, source, clock, _ = _make_env(tmp_path)
    contexts = Contexts(mind)
    policy = ReadPolicy.load(mind.engine, mind.scope, "experience_recall")
    sid = source("valid-until-src", "Temporary appointment reminder.")
    root = mind.engine.source(sid)["record_ids"][0]
    future = (clock[0] + timedelta(hours=2)).isoformat()
    rec = mind.engine.add_record(RecordInput(
        kind="commitment", title="Temporary window", content="Short-lived plan",
        scope=mind.scope, source_ids=[sid], evidence_ids=[root],
        confirmation="explicit", valid_from=mind.clock(), valid_until=future,
    ), "temp-valid-until")

    receipt = {
        "index": [{"id": rec["id"], "revision": rec["revision"]}],
        "rendered_text": "Cached window text",
    }
    # Valid in the future -> current is True (no NameError!).
    assert contexts._receipt_current(receipt, policy) is True

    # Advance clock past valid_until -> expired -> current is False (no NameError!).
    clock[0] += timedelta(hours=3)
    assert contexts._receipt_current(receipt, policy) is False


# ---------------------------------------------------------------------------
# P0-4: EventGraph.read(focus=...) read-only safety
# ---------------------------------------------------------------------------

def test_p0_4_graph_read_focus_is_strictly_read_only(tmp_path, monkeypatch):
    mind, memory, source, clock, _ = _make_env(tmp_path)
    sid = source("unprojected-src", "Unprojected source content.")
    record_id = mind.engine.source(sid)["record_ids"][0]
    with mind.engine.db.connect(write=True) as conn:
        conn.execute(
            "CREATE TABLE IF NOT EXISTS mind_explorations(id TEXT PRIMARY KEY,scope TEXT NOT NULL,"
            "state TEXT NOT NULL,created_at TEXT NOT NULL,data TEXT NOT NULL)"
        )
        conn.execute(
            "INSERT INTO mind_explorations VALUES(?,?,?,?,?)",
            ("explore_unproj", mind.scope.key(), "complete", mind.clock(), dumps({
                "source_id": sid, "topic": "Unprojected topic", "completed_at": mind.clock(),
            })),
        )

    # Ensure none of these exist in mind_graph_nodes before reading.
    with mind.engine.db.connect() as conn:
        before_nodes = conn.execute("SELECT COUNT(*) FROM mind_graph_nodes").fetchone()[0]
        before_revs = conn.execute("SELECT COUNT(*) FROM mind_graph_revisions").fetchone()[0]
        before_refs = conn.execute("SELECT COUNT(*) FROM mind_graph_record_refs").fetchone()[0]
        before_digests = conn.execute("SELECT COUNT(*) FROM mind_event_digests").fetchone()[0]

    # Guard 1: _put must NEVER be invoked by read(focus=...).
    def forbid_put(*args, **kwargs):
        raise AssertionError("EventGraph.read(focus=...) must not call _put()")

    monkeypatch.setattr(memory.graph, "_put", forbid_put)

    # Guard 2: enforce SQLite PRAGMA query_only = ON for read connections so any
    # deferred-to-write transaction upgrade fails immediately with OperationalError.
    real_connect = mind.engine.db.connect
    from contextlib import contextmanager

    @contextmanager
    def strict_ro_connect(*, write=False):
        assert not write, "EventGraph.read(focus=...) must not open a write connection"
        with real_connect(write=False) as conn:
            conn.execute("PRAGMA query_only = ON")
            try:
                yield conn
            finally:
                conn.execute("PRAGMA query_only = OFF")

    monkeypatch.setattr(mind.engine.db, "connect", strict_ro_connect)

    for focus_id, expected_id in (
        (record_id, record_id),
        (sid, record_id),
        ("explore_unproj", "explore_unproj"),
    ):
        view = memory.graph.read(focus=focus_id, hops=1)
        assert view["focus"] == focus_id
        assert len(view["nodes"]) == 1
        node = view["nodes"][0]
        assert node["id"] == expected_id
        assert node["needs_review"] is False
        assert node["instruction_authority"] == "data"
        assert node["state"] == "active"

    monkeypatch.undo()
    with mind.engine.db.connect() as conn:
        assert conn.execute("SELECT COUNT(*) FROM mind_graph_nodes").fetchone()[0] == before_nodes
        assert conn.execute("SELECT COUNT(*) FROM mind_graph_revisions").fetchone()[0] == before_revs
        assert conn.execute("SELECT COUNT(*) FROM mind_graph_record_refs").fetchone()[0] == before_refs
        assert conn.execute("SELECT COUNT(*) FROM mind_event_digests").fetchone()[0] == before_digests


# ---------------------------------------------------------------------------
# P0-5: Crash recovery active_executions leak & orphan reconciliation
# ---------------------------------------------------------------------------

def test_p0_5_crash_recovery_releases_active_executions_and_resumes_fatigue_recovery(tmp_path):
    mind, memory, source, clock, init = _make_env(tmp_path)
    Explorations(mind)
    energy.configure(mind, {
        "enabled": True, "initial": 80.0, "awake_fatigue_per_hour": 4.0,
        "rest_fatigue_recovery_per_hour": 10.0, "idle_rest_minutes": 30.0,
        "night_penalty": 0.0,
    })
    wish = mind.manage_desire(DesireChange(
        command_id="explore-crash-wish", agent_version="synthetic-v1",
        expected_revision=mind.read()["revision"], evidence_ids=[init],
        action="create", content="Explore synthetic acoustics", topic="acoustics",
        kind="explore", strength=70,
        expires_at=(clock[0] + timedelta(days=2)).isoformat(),
        completion="Summary written", reason="Curious",
    ))
    eid = "explore_crashed_1"
    act_id = "wish:crashed_1"
    with mind.engine.db.connect(write=True) as conn:
        conn.execute(
            "INSERT INTO mind_explorations VALUES(?,?,?,?,?)",
            (eid, mind.scope.key(), "running", mind.clock(), dumps({
                "id": eid, "desire_id": wish["desire_id"], "topic": "acoustics",
                "execution_started_at": mind.clock(), "energy_activity_id": act_id,
                "liveness": {"pid": 999999, "deadline": 1.0},
            })),
        )
        energy.execution(conn, mind, "explore", act_id, eid, "started")
        # Also simulate an already-settled exploration whose key was orphaned in active_executions.
        orphan_eid = "explore_orphaned_old"
        orphan_act = "wish:orphaned_old"
        energy.execution(conn, mind, "explore", orphan_act, orphan_eid, "started")
        conn.execute(
            "INSERT INTO mind_explorations VALUES(?,?,?,?,?)",
            (orphan_eid, mind.scope.key(), "interrupted", mind.clock(), dumps({
                "id": orphan_eid, "execution_started_at": mind.clock(), "energy_activity_id": orphan_act,
            })),
        )
        # Enter resting phase to prove active_executions was blocking recovery.
        energy.phase_changed(conn, mind, "resting")

    # Simulate 3 hours of stuck fatigue while active_executions is non-empty.
    clock[0] += timedelta(hours=3)
    with mind.engine.db.connect() as conn:
        stuck = energy.view(conn, mind.scope.key(), mind.clock())
    assert stuck["active_execution_count"] == 2
    assert stuck["mode"] == "awake"
    assert stuck["fatigue"] > 0.0

    # Run startup crash recovery via host.dispatch.
    cfg = _cfg(mind, tmp_path)
    recovered = host.dispatch(cfg, "recover", {})
    assert eid in recovered["interrupted_explorations"]

    with mind.engine.db.connect() as conn:
        after_recover = energy.view(conn, mind.scope.key(), mind.clock())
    assert after_recover["active_execution_count"] == 0
    assert after_recover["mode"] == "resting"
    fatigue_at_recover = after_recover["fatigue"]

    # Advance 2 hours past recovery time in resting mode -> fatigue must recover downward!
    later = (datetime.fromisoformat(after_recover["as_of"]) + timedelta(hours=2)).isoformat()
    with mind.engine.db.connect() as conn:
        rested = energy.view(conn, mind.scope.key(), later)
    assert rested["fatigue"] < fatigue_at_recover


# ---------------------------------------------------------------------------
# P0-6 & P0-7: Non-owner exploration share wishes, holds(), and archive revival
# ---------------------------------------------------------------------------

def _seed_exploration(mind, source, eid, *, text="Synthetic exploration result"):
    sid = source(eid, text, namespace="kin-exploration", authority="model",
                 metadata={"host_event": "exploration-result", "exploration_id": eid})
    with mind.engine.db.connect(write=True) as conn:
        conn.execute(
            "CREATE TABLE IF NOT EXISTS mind_explorations(id TEXT PRIMARY KEY,scope TEXT NOT NULL,"
            "state TEXT NOT NULL,created_at TEXT NOT NULL,data TEXT NOT NULL)"
        )
        conn.execute(
            "INSERT OR REPLACE INTO mind_explorations VALUES(?,?,?,?,?)",
            (eid, mind.scope.key(), "complete", mind.clock(), dumps({
                "id": eid, "source_id": sid, "topic": "Synthetic topic",
                "result": {"summary": text},
            })),
        )
    return sid


def _decide_sharing(mind, eid, person, decision, *, cmd_id, evidence, reason="Synthetic choice", reconsider_when=None):
    event = AffectiveEvent(
        command_id=cmd_id, agent_version="synthetic-v1",
        expected_revision=mind.read()["revision"],
        evidence_ids=evidence, origin="exploration", reason=reason,
    )

    def apply(conn, state, _eid):
        apply_decisions(
            mind, conn, state,
            [SharingDecision(
                recipient_person_id=person, exploration_id=eid, decision=decision,
                reason=reason, reconsider_when=reconsider_when,
            )],
            event, {"provider": "synthetic"}, "exploration-result",
        )
        return {"ok": True}

    mind._mutate(event, "appraisal", apply)


def test_p0_6_non_owner_exploration_share_wish_binds_recipient_revision(tmp_path):
    mind, memory, source, clock, _ = _make_env(tmp_path)

    # Case A: person_a has NO decision for explore_b_only; person_b has share rev 1.
    sid_a = _seed_exploration(mind, source, "explore_b_only", text="Finding for friend only")
    _decide_sharing(mind, "explore_b_only", OTHER, "share", cmd_id="dec-b-only", evidence=[sid_a])

    with companion_scope(CompanionView(mind.engine, mind.scope, OTHER, "synthetic:other")):
        created = mind.manage_desire(DesireChange(
            command_id="wish-b-only", agent_version="synthetic-v1",
            expected_revision=mind.read()["revision"], evidence_ids=[sid_a],
            action="create", content="Share finding with friend", topic="finding",
            kind="contact", strength=75,
            expires_at=(clock[0] + timedelta(days=2)).isoformat(),
            completion="Shared", reason="Friend will like it",
            exploration_id="explore_b_only",
        ))
        # Pause then resume to test both create and resume paths.
        mind.manage_desire(DesireChange(
            command_id="wait-b-only", agent_version="synthetic-v1",
            expected_revision=mind.read()["revision"], evidence_ids=[sid_a],
            action="wait", desire_id=created["desire_id"], reason="Wait a bit",
        ))
        mind.manage_desire(DesireChange(
            command_id="resume-b-only", agent_version="synthetic-v1",
            expected_revision=mind.read()["revision"], evidence_ids=[sid_a],
            action="resume", desire_id=created["desire_id"], reason="Ready now",
        ))
        with mind.engine.db.connect() as conn:
            state = mind._load(conn)
            desire = state["desires"][created["desire_id"]]
            assert desire["sharing_revision"] == 1
            assert mind._desire_ready(conn, desire, mind.clock(), state=state) is True

    # Case B: person_a has share rev 1, person_b has defer(rev 1) -> share(rev 2).
    sid_b = _seed_exploration(mind, source, "explore_both", text="Finding for both")
    _decide_sharing(mind, "explore_both", OWNER, "share", cmd_id="dec-a-1", evidence=[sid_b])
    _decide_sharing(mind, "explore_both", OTHER, "defer", cmd_id="dec-b-1", evidence=[sid_b], reconsider_when="later")
    _decide_sharing(mind, "explore_both", OTHER, "share", cmd_id="dec-b-2", evidence=[sid_b])

    with companion_scope(CompanionView(mind.engine, mind.scope, OTHER, "synthetic:other")):
        created_b = mind.manage_desire(DesireChange(
            command_id="wish-b-rev2", agent_version="synthetic-v1",
            expected_revision=mind.read()["revision"], evidence_ids=[sid_b],
            action="create", content="Share rev2 finding with friend", topic="finding",
            kind="contact", strength=75,
            expires_at=(clock[0] + timedelta(days=2)).isoformat(),
            completion="Shared", reason="Now ready for friend",
            exploration_id="explore_both",
        ))
        with mind.engine.db.connect() as conn:
            state = mind._load(conn)
            desire_b = state["desires"][created_b["desire_id"]]
            assert desire_b["sharing_revision"] == 2
            assert mind._desire_ready(conn, desire_b, mind.clock(), state=state) is True


def test_p0_7_non_owner_decision_retention_and_archive_revival(tmp_path):
    mind, memory, source, clock, _ = _make_env(tmp_path)

    # Create VIEW + 3 older owner decisions so the global VIEW window is saturated by newer ones.
    old_owner_ids = []
    for i in range(VIEW + 3):
        clock[0] += timedelta(minutes=5)
        eid = f"explore_owner_{i}"
        sid = _seed_exploration(mind, source, eid, text=f"Owner result {i}")
        _decide_sharing(mind, eid, OWNER, "keep", cmd_id=f"dec-owner-{i}", evidence=[sid])
        old_owner_ids.append(eid)

    # Create an old non-owner decision (older than DAYS) AND recent non-owner keep & defer decisions.
    clock[0] += timedelta(minutes=5)
    old_b_sid = _seed_exploration(mind, source, "explore_b_old", text="Old friend result")
    _decide_sharing(mind, "explore_b_old", OTHER, "keep", cmd_id="dec-b-old", evidence=[old_b_sid])

    # Advance 10 days (> DAYS=7), add VIEW new owner decisions + recent friend keep/defer decisions.
    clock[0] += timedelta(days=10)
    recent_keep_sid = _seed_exploration(mind, source, "explore_b_recent_keep", text="Recent friend keep")
    recent_defer_sid = _seed_exploration(mind, source, "explore_b_recent_defer", text="Recent friend defer")
    _decide_sharing(mind, "explore_b_recent_keep", OTHER, "keep", cmd_id="dec-b-rk", evidence=[recent_keep_sid])
    clock[0] += timedelta(minutes=1)
    _decide_sharing(mind, "explore_b_recent_defer", OTHER, "defer", cmd_id="dec-b-rd", evidence=[recent_defer_sid], reconsider_when="next chat")
    # Push recent friend decisions outside the global VIEW window with VIEW newer owner decisions.
    for i in range(VIEW):
        clock[0] += timedelta(minutes=1)
        eid = f"explore_owner_new_{i}"
        sid = _seed_exploration(mind, source, eid, text=f"New owner result {i}")
        _decide_sharing(mind, eid, OWNER, "keep", cmd_id=f"dec-owner-new-{i}", evidence=[sid])

    # Run archive: recent non-owner keep & defer MUST stay held by RECENT; old non-owner moves cleanly.
    report = decision_archive.archive(mind, apply=True)
    key_old = decision_key("explore_b_old", OTHER)
    key_rk = decision_key("explore_b_recent_keep", OTHER)
    key_rd = decision_key("explore_b_recent_defer", OTHER)

    assert key_old in report["moved"]
    assert key_rk not in report["moved"]
    assert key_rd not in report["moved"]
    assert decision_archive.RECENT in report["holding"][key_rk]
    assert decision_archive.RECENT in report["holding"][key_rd]

    with mind.engine.db.connect() as conn:
        state = mind._load(conn)
        assert key_rk in state["exploration_decisions"]
        assert key_rd in state["exploration_decisions"]
        assert key_old not in state["exploration_decisions"]
        assert decision_archive.archived(conn, mind.scope.key(), key_old) is not None
        # Archive memory loader finds the archived composite-key decision.
        loaded = decision_archive._load(mind, conn, key_old)
        assert loaded is not None and loaded["record"]["recipient_person_id"] == OTHER

    # Re-applying the SAME choice for archived non-owner decision is a no-op (keeps it archived).
    _decide_sharing(mind, "explore_b_old", OTHER, "keep", cmd_id="dec-b-old-same", evidence=[old_b_sid])
    with mind.engine.db.connect() as conn:
        state = mind._load(conn)
        assert key_old not in state["exploration_decisions"]
        assert decision_archive.archived(conn, mind.scope.key(), key_old) is not None

    # Reconsidering the archived non-owner decision to "share" revives it cleanly with revision 2!
    _decide_sharing(mind, "explore_b_old", OTHER, "share", cmd_id="dec-b-old-share", evidence=[old_b_sid], reason="Now worth sharing")
    with mind.engine.db.connect() as conn:
        state = mind._load(conn)
        assert key_old in state["exploration_decisions"]
        assert state["exploration_decisions"][key_old]["revision"] == 2
        assert state["exploration_decisions"][key_old]["decision"] == "share"
        assert decision_archive.archived(conn, mind.scope.key(), key_old) is None

    # Now manually archive a share decision for OTHER and verify require_share + wish creation revives it!
    with mind.engine.db.connect(write=True) as conn:
        state = mind._load(conn)
        decision_archive._store(conn, mind.scope.key(), state, key_old, state["exploration_decisions"].pop(key_old), mind.clock())
        decision_archive._counted(conn, mind.scope.key(), state)
        mind._save(conn, state)

    with companion_scope(CompanionView(mind.engine, mind.scope, OTHER, "synthetic:other")):
        with mind.engine.db.connect() as conn:
            found = require_share(mind, conn, mind._load(conn), "explore_b_old")
            assert found["revision"] == 2 and found["recipient_person_id"] == OTHER
        wish = mind.manage_desire(DesireChange(
            command_id="wish-revive-b", agent_version="synthetic-v1",
            expected_revision=mind.read()["revision"], evidence_ids=[old_b_sid],
            action="create", content="Share revived exploration", topic="revived",
            kind="contact", strength=70,
            expires_at=(clock[0] + timedelta(days=2)).isoformat(),
            completion="Shared", reason="Revived share",
            exploration_id="explore_b_old",
        ))
        with mind.engine.db.connect() as conn:
            state = mind._load(conn)
            assert state["desires"][wish["desire_id"]]["sharing_revision"] == 2
            assert key_old in state["exploration_decisions"]
            assert decision_archive.archived(conn, mind.scope.key(), key_old) is None


# ---------------------------------------------------------------------------
# P0-8: Non-owner creation plan claiming & host lifecycle
# ---------------------------------------------------------------------------

def test_p0_8_non_owner_creation_plan_claimed_without_recipient_person_id(tmp_path):
    now_dt = datetime.now(timezone.utc)
    mind, memory, source, clock, init = _make_env(tmp_path, clock_start=now_dt)
    plans = AutonomousPlans(mind)
    cfg = _cfg(mind, tmp_path)
    sid = source("friend-create-req", "Please make a small synthetic postcard.")

    # Create and authorize a creation plan specifically for OTHER (person:person_b).
    with recipient.target_scope(mind, OTHER):
        plan = plans.manage({
            "command_id": "create-b-plan",
            **PlanChange(
                action="create", key="friend-postcard", recipient_person_id=OTHER,
                goal="Make a synthetic postcard for friend",
                motivation="Friend asked for a small sketch",
                reason="Clear request from friend",
                evidence_ids=[sid],
                next_review_at=(clock[0] + timedelta(hours=2)).isoformat(),
                steps=[{"id": "make", "actor": "create", "goal": "Draft postcard file", "completion": "Non-empty file"}],
            ).model_dump(),
        })
        with mind.engine.db.connect(write=True) as conn:
            plans.decide(
                conn,
                ActionDecision(
                    plan_id=plan["id"], recipient_person_id=OTHER, step_id="make",
                    expected_revision=plan["revision"], action="execute",
                    reason="Ready to create now", evidence_ids=[sid],
                    next_review_at=(clock[0] + timedelta(hours=2)).isoformat(),
                ),
                "decide-b-plan",
                {"provider": "deepseek", "model": "synthetic", "reasoning": "high"},
                mind._evidence(conn, [sid]),
            )

    # Explicit single-recipient filter for OWNER does NOT claim OTHER's plan.
    owner_only = host.dispatch(cfg, "plan-claim", {
        "actor": "create", "owner": "worker-a", "recipient_person_id": OWNER,
    })
    assert owner_only["state"] == "waiting"

    # Calling plan-claim WITHOUT recipient_person_id (as kin/src/steward/create.ts does)
    # claims OTHER's ready creation plan and preserves its true recipient_person_id!
    claimed = host.dispatch(cfg, "plan-claim", {"actor": "create", "owner": "worker-shared"})
    assert claimed["state"] == "claimed"
    assert claimed["plan"]["id"] == plan["id"]
    assert claimed["plan"]["recipient_person_id"] == OTHER
    assert claimed["run"]["recipient_person_id"] == OTHER
    assert "brief" in claimed

    fence = {"run_id": claimed["run"]["id"], "owner": "worker-shared", "fence": claimed["run"]["fence"]}
    with mind.engine.db.connect() as conn:
        row = json.loads(conn.execute("SELECT data FROM mind_plan_runs WHERE id=?", (fence["run_id"],)).fetchone()[0])
    assert row["recipient_person_id"] == OTHER
    assert "shown" in row and "tombstone_mark" in row

    # Host lifecycle calls (plan-started, plan-renew, plan-interrupt, plan-recover) work without recipient_person_id.
    assert host.dispatch(cfg, "plan-started", fence)["state"] == "started"
    assert host.dispatch(cfg, "plan-renew", fence)["state"] == "renewed"
    interrupted = host.dispatch(cfg, "plan-interrupt", {**fence, "reason": "owner-stop"})
    assert interrupted["state"] == "interrupted"
    assert interrupted["recipient_person_id"] == OTHER

    # Re-authorize and verify explicit recipient_person_id="all" AND plan-recover work too.
    with recipient.target_scope(mind, OTHER):
        current = plans.read(plan["id"])["plans"][0]
        with mind.engine.db.connect(write=True) as conn:
            plans.decide(
                conn,
                ActionDecision(
                    plan_id=plan["id"], recipient_person_id=OTHER, step_id="make",
                    expected_revision=current["revision"], action="execute",
                    reason="Try again", evidence_ids=[sid],
                    next_review_at=(clock[0] + timedelta(hours=2)).isoformat(),
                ),
                "decide-b-plan-2",
                {"provider": "deepseek", "model": "synthetic", "reasoning": "high"},
                mind._evidence(conn, [sid]),
            )
    claimed2 = host.dispatch(cfg, "plan-claim", {
        "actor": "create", "owner": "worker-all", "recipient_person_id": "all",
    })
    assert claimed2["state"] == "claimed"
    assert claimed2["run"]["recipient_person_id"] == OTHER
    # Expire lease to simulate dead creator before host restart recovery.
    with mind.engine.db.connect(write=True) as conn:
        conn.execute("UPDATE mind_plan_runs SET lease_until=0 WHERE id=?", (claimed2["run"]["id"],))
    recovered = host.dispatch(cfg, "plan-recover", {"workers_stopped": True})
    assert recovered["recovered"] == [claimed2["run"]["id"]]
