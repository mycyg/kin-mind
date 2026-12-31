"""Targeted tests for background thinking continuity, KV-cache ordering, memory/persona fixes,
rhythm pacing (`coalesce_delivery`), stale concern aging, and procedure subset-env graduation."""
import json
from datetime import datetime, timedelta, timezone

from eventmem.core.db import dumps
from eventmem.core.engine import Engine
from eventmem.core.models import Scope, SourceInput
from eventmem.core.self_knowledge import AssessmentInput, ClaimInput, PredictionInput, SelfKnowledge

from kin_mind import (
    AffectiveEvent,
    Mind,
    concern_archive,
    host,
    person_impressions,
    recipient,
)
from kin_mind.appraisal import Appraisal, DailyReview, DeepSeek
from kin_mind.compat import stamp as compat_stamp
from kin_mind.continuity import ConcernChange, ConcernProposal, ContinuityConfig, RhythmProposal, Understanding
from kin_mind.memory import MemoryContinuity
from kin_mind.private_notes import PrivateNotes
from kin_mind.procedures import Procedures
from kin_mind.state import Evolution

SCOPE = Scope(project="personal", persona="Kin", collection="default", world="real")


def _setup(tmp_path, start="2026-12-01T08:00:00+00:00"):
    now = [datetime.fromisoformat(start)]
    engine = Engine(tmp_path)
    mind = Mind(engine, SCOPE, clock=lambda: now[0].isoformat())
    seed = engine.receive(SourceInput(
        namespace="setup", key="init", scope=SCOPE, text="Synthetic init.",
        authority="explicit", occurred_at=mind.clock(), extract=False,
    ))["id"]
    mind.initialize(agent_version="test-v1", evidence_ids=[seed])
    mind.configure_continuity(ContinuityConfig(
        command_id="cc-init", agent_version="test-v1", expected_revision=mind.read()["revision"],
        evidence_ids=[seed], features={"interpretation": True, "concerns": True, "rhythm": True},
        activation="active", reason="enable continuity",
    ))
    memory = MemoryContinuity(mind)
    memory.configure({
        "records": True, "semantic": True, "context": True, "idle": True,
        "operational_lanes": True, "sharing": True, "graph": True,
        "autonomous_plans": True, "creative_execution": True, "procedure_learning": True,
        "concern_archive": True, "person_impressions": True,
    })
    return engine, mind, memory, now, seed


def _rid(mind, source_id):
    with mind.engine.db.connect() as conn:
        return mind._evidence(conn, [source_id])[0]["record_id"]


def test_assessment_trail_preserves_understanding_across_delivery_and_erases_cleanly(tmp_path):
    engine, mind, _memory, now, _seed = _setup(tmp_path)
    s1 = engine.receive(SourceInput(
        namespace="chat", key="m1", scope=SCOPE, text="Synthetic owner message one.",
        authority="explicit", occurred_at=mind.clock(), extract=False,
    ))["id"]
    r1 = _rid(mind, s1)

    # Substantive appraisal with understanding and rhythm activity
    ev1 = AffectiveEvent(
        command_id="cmd-1", agent_version="test-v1", expected_revision=mind.read()["revision"],
        evidence_ids=[r1], reason="Thought through synthetic topic alpha.",
        values={"contentment": 75},
        understanding=Understanding(topic="topic-alpha", meaning="Alpha plan decided.", importance=70, basis="internal_thought", evidence_ids=[r1], confidence=0.9),
        rhythm=RhythmProposal(phase="awake", alertness=70, target=65, half_life_minutes=60,
                              reason="awake", current_activity="Drafting synthetic alpha note", evidence_ids=[r1]),
    )
    mind.record(ev1)

    now[0] += timedelta(minutes=25)
    s2 = engine.receive(SourceInput(
        namespace="chat", key="m2", scope=SCOPE, text="Synthetic delivery receipt.",
        authority="operation", occurred_at=mind.clock(), extract=False,
    ))["id"]
    r2 = _rid(mind, s2)

    # Delivery update: publish_reason=False must NOT clobber last_assessment.understanding,
    # while still appending to assessment_trail and keeping rhythm.current_activity_at intact.
    ev2 = AffectiveEvent(
        command_id="cmd-2", agent_version="test-v1", expected_revision=mind.read()["revision"],
        evidence_ids=[r2], reason="Delivery confirmed cleanly.",
        values={"contentment": 76},
    )
    mind._mutate(ev2, "affect", lambda conn, st, eid: mind._apply_event(
        conn, st, ev2, eid, publish_reason=False, stimulus="delivery",
        actions=[{"kind": "wish:contact", "summary": "sent note"}],
    ))

    view = mind.read()
    assert view["appraisal_summary"]["understanding"]["topic"] == "topic-alpha"
    assert view["rhythm"]["current_activity"] == "Drafting synthetic alpha note"
    assert view["rhythm"]["current_activity_age_minutes"] == 25
    trail = view["recent_thinking_trail"]
    assert len(trail) == 2
    assert trail[-1]["stimulus"] == "delivery"
    assert trail[-1]["actions"] == [{"kind": "wish:contact", "summary": "sent note"}]

    # Light follow-up affect without understanding should preserve existing fresh understanding
    now[0] += timedelta(minutes=5)
    ev3 = AffectiveEvent(
        command_id="cmd-3", agent_version="test-v1", expected_revision=view["revision"],
        evidence_ids=[r2], reason="Quick follow-up check.",
        values={"contentment": 77},
    )
    mind.record(ev3)
    view3 = mind.read()
    assert view3["appraisal_summary"]["reason"] == "Quick follow-up check."
    assert view3["appraisal_summary"]["understanding"]["topic"] == "topic-alpha"

    # Ring buffer caps at 5 entries
    for idx in range(5):
        now[0] += timedelta(minutes=2)
        ev_n = AffectiveEvent(
            command_id=f"cmd-fill-{idx}", agent_version="test-v1", expected_revision=mind.read()["revision"],
            evidence_ids=[r2], reason=f"Synthetic reflection {idx}",
        )
        mind.record(ev_n)
    assert len(mind.read()["recent_thinking_trail"]) == 5

    # Deleting record r2 must scrub every trail entry resting on r2
    engine.delete(r2)
    after_erase = mind.read()["recent_thinking_trail"]
    assert all(entry["reason"] == "[已删除]" for entry in after_erase)


def test_private_notes_shared_in_scope_with_explicit_recipient_filter(tmp_path):
    engine, mind, _memory, now, _seed = _setup(tmp_path)
    notes = PrivateNotes(mind)
    with recipient.target_scope(mind, recipient.person_a):
        notes.save({"id": "n-owner", "group_id": "g-1", "text": "Synthetic owner private note."})
    now[0] += timedelta(hours=8)  # beyond old 6h window, inside new 24h window
    with recipient.target_scope(mind, "person:friend_b"):
        notes.save({"id": "n-friend", "group_id": "g-2", "text": "Synthetic friend private note."})

    for person in (recipient.person_a, "person:friend_b"):
        with recipient.target_scope(mind, person):
            shared = notes.read(limit=5, semantic=False)["notes"]
            assert [n["id"] for n in shared] == ["n-friend", "n-owner"]
            assert [n["id"] for n in shared[1]["later_notes"]] == ["n-friend"]
            assert [n["id"] for n in notes.recent(hours=24)["notes"]] == ["n-friend", "n-owner"]
            assert [n["id"] for n in notes.appraisal_context()["notes"]] == ["n-friend", "n-owner"]
    # An explicit filter selects the note's conversation of origin.
    with recipient.target_scope(mind, recipient.person_a):
        scoped = notes.read(limit=5, semantic=False, all_recipients=False)
        assert scoped["notes"][0]["later_notes"] == []
        assert [n["id"] for n in scoped["notes"]] == ["n-owner"]
        # appraisal_context() sees both recipients within 24h
        app_ctx = notes.appraisal_context()
        ids = {n["id"] for n in app_ctx["notes"]}
        assert ids == {"n-owner", "n-friend"}
        assert any(n.get("recipient_person_id") == "person:friend_b" for n in app_ctx["notes"])


def test_kv_cache_peels_play_after_slow_state_and_workspace_activity_spans_action_stimuli():
    base = {
        "context_projection": "affect-decision-v4",
        "state": {
            "scope": {"world": "w"},
            "revision": 10,
            "traits": {"established": [{"id": "t1", "text": "steady"}]},
            "exploration_decisions": {"e1": {"decision": "defer"}},
            "concerns": [{"id": "c1", "content": "steady concern"}],
            "desires": [{"id": "d1", "topic": "steady desire"}],
            "appraisal_summary": {"reason": "r1"},
            "recent_thinking_trail": [{"stimulus": "idle-review", "reason": "r1"}],
            "rhythm": {"phase": "awake", "current_activity": "working", "current_activity_age_minutes": 35},
        },
        "autonomy_context": {
            "semantic_actions": True,
            "plans": {"plans": [{"id": "p1", "goal": "steady plan"}]},
            "play": {"boredom": 42, "quiet_minutes": 15},
        },
        "recent_dialogue": [{"id": "d1", "text": "hello"}],
    }
    ticked = {
        **base,
        "autonomy_context": {
            **base["autonomy_context"],
            "play": {"boredom": 48, "quiet_minutes": 25},
        },
    }
    b1 = DeepSeek._appraisal_user_blocks(dumps(base))
    b2 = DeepSeek._appraisal_user_blocks(dumps(ticked))
    assert len(b1) == 2 and b1[0] == b2[0]
    v1 = json.loads(b1[1]["text"])
    v2 = json.loads(b2[1]["text"])
    keys = list(v1.keys())
    # play_context is peeled out of autonomy_delta and placed AFTER state_delta
    assert "play" not in v1["autonomy_delta"]
    assert "play_context" in v1
    assert keys.index("autonomy_delta") < keys.index("recent_dialogue") < keys.index("state_delta") < keys.index("play_context")
    # Prefix of blocks[1] up to play_context stays byte-identical when only play ticks
    cut = b1[1]["text"].index('"play_context"')
    assert b1[1]["text"][:cut] == b2[1]["text"][:cut]
    assert v1["play_context"]["boredom"] == 42 and v2["play_context"]["boredom"] == 48


def test_person_impressions_recovers_exhausted_attempts_after_backoff(tmp_path):
    engine, mind, _memory, now, _seed = _setup(tmp_path)
    scope = SCOPE.key()
    with engine.db.connect(write=True) as conn:
        person_impressions._ensure(conn)
        conn.execute(
            "INSERT INTO mind_person_impressions VALUES(?,?,?,?,?,?,?,?,?)",
            (scope, recipient.person_a, 3, 1, mind.clock(), "2026-11-30T00:00:00+00:00", 1000.0, person_impressions.MAX_ATTEMPTS, "{}"),
        )
        # Before backoff expires, attempts stays exhausted
        person_impressions.mark_dirty(conn, scope, recipient.person_a, immediate=False, now=500.0)
        row_before = conn.execute("SELECT attempts FROM mind_person_impressions WHERE scope=? AND person_id=?", (scope, recipient.person_a)).fetchone()
        assert row_before["attempts"] == person_impressions.MAX_ATTEMPTS

        # Once backoff has elapsed and new conversation arrives, attempts resets to 0
        person_impressions.mark_dirty(conn, scope, recipient.person_a, immediate=False, now=2000.0)
        row_after = conn.execute("SELECT dirty, attempts FROM mind_person_impressions WHERE scope=? AND person_id=?", (scope, recipient.person_a)).fetchone()
        assert row_after["dirty"] == 1 and row_after["attempts"] == 0


def test_concern_archive_ages_out_stale_active_concerns_but_keeps_timed_and_wish_linked(tmp_path):
    engine, mind, memory, now, _seed = _setup(tmp_path, start="2026-10-01T08:00:00+00:00")
    s1 = engine.receive(SourceInput(
        namespace="chat", key="c-old", scope=SCOPE, text="Synthetic old topic.",
        authority="explicit", occurred_at=mind.clock(), extract=False,
    ))["id"]
    r1 = _rid(mind, s1)
    memory.configure({"timed_concerns": True})
    # Add two active concerns: one plain stale, one with future timed window
    mind.manage_concern(ConcernChange(
        command_id="add-c1", agent_version="test-v1", expected_revision=mind.read()["revision"],
        action="create", key="stale-one", kind="curiosity", topic="Old topic", content="Old content",
        intensity=40, basis="explicit", confidence=0.9, evidence_ids=[r1],
    ))
    c2_res = mind.manage_concern(ConcernChange(
        command_id="add-c2", agent_version="test-v1", expected_revision=mind.read()["revision"],
        action="create", key="timed-one", kind="shared_plan", topic="Future event", content="Upcoming date",
        intensity=50, basis="explicit", confidence=0.9, evidence_ids=[r1],
    ))
    with engine.db.connect(write=True) as conn:
        st = mind._load(conn)
        st["concerns"][c2_res["concern_id"]]["surface_after"] = "2026-12-20T00:00:00+00:00"
        conn.execute("UPDATE mind_state SET data=? WHERE scope=?", (dumps(st), SCOPE.key()))

    # Advance 60 days and enable concern_stale_days = 30
    now[0] += timedelta(days=60)
    memory.configure({"concern_stale_days": 30})
    report = concern_archive.archive(mind, apply=True)
    assert report["moved_count"] == 1
    with engine.db.connect() as conn:
        st = mind._load(conn)
        remaining_keys = {c.get("key") for c in st["concerns"].values()}
        assert "stale-one" not in remaining_keys
        assert "timed-one" in remaining_keys
        archived_entry = concern_archive.archived(conn, SCOPE.key(), report["moved"][0])
        assert archived_entry["status"] == "archived"
        assert archived_entry["archive_reason"] == "aged-out-inactive"


def test_coalesce_delivery_skips_enqueue_for_accepted_but_wakes_on_unconfirmed(tmp_path):
    engine, mind, memory, _now, _seed = _setup(tmp_path)
    assert "memory-config" in host.RESIDENT_ACTIONS
    memory.configure({"coalesce_delivery": True})
    cfg = {
        "root": str(tmp_path), "scope": SCOPE.model_dump(),
        "agent_version": "test-v1", "creation_directory": str(tmp_path / "creations"),
    }

    res_ok = host.dispatch(cfg, "runtime-event", {
        "id": "del-ok-1", "kind": "delivery", "at": mind.clock(), "channel": "feishu",
        "state": "accepted", "message_id": "msg-1", "text": "Synthetic ok bubble",
    })
    assert "appraisal" not in res_ok

    res_fail = host.dispatch(cfg, "runtime-event", {
        "id": "del-unconf-1", "kind": "delivery", "at": mind.clock(), "channel": "feishu",
        "state": "unconfirmed", "text": "Synthetic unconfirmed bubble",
    })
    assert "appraisal" in res_fail


def test_procedures_subset_env_graduates_from_verified_worker_task_results(tmp_path):
    engine, mind, memory, now, _seed = _setup(tmp_path)
    with engine.db.connect(write=True) as conn:
        conn.execute("INSERT OR REPLACE INTO settings(key,data) VALUES('execution_environment',?)",
                     (dumps({"creator_model": "synthetic-model", "python": "3.13"}),))
    # First verified worker task result
    t1 = memory.ingest({
        "id": "work:w1:t1", "kind": "task-result", "at": mind.clock(), "task_id": "w1",
        "operation_status": "completed", "verified": True,
        "label": "Synthetic report audit", "text": "Completed synthetic report audit cleanly.",
    })
    with engine.db.connect(write=True) as conn:
        refs = mind._evidence(conn, [t1["source_id"]])
        proc = Procedures(mind).propose(
            conn,
            {
                "key": "report-audit", "title": "Synthetic report audit",
                "applicable_when": "report audit", "steps": ["Read file", "Write review"],
                "tools": ["bash"], "environment": {}, "success_criteria": "Verified review",
                "reason": "Reusable synthetic report audit method",
                "evidence_ids": [refs[0]["record_id"]], "result_ids": [t1["id"]],
            },
            command="cmd-proc-1", receipt={"model": "test"}, allowed=refs,
        )
        assert proc["status"] == "candidate"

    # Mere mention, including an explicit non-use, cannot validate the method.
    from test_memory_learning import review_additional_case
    methods = Procedures(mind)
    other = memory.ingest({
        "id": "work:other", "kind": "task-result", "at": mind.clock(), "task_id": "other",
        "operation_status": "completed", "verified": True,
        "label": "Synthetic report audit", "text": "Only checked the index. Did not perform a report audit.",
    })
    with engine.db.connect() as conn:
        assert methods.get(conn, proc["id"])["status"] == "candidate"
        assert not conn.execute("SELECT 1 FROM mind_procedure_trials WHERE procedure_id=?", (proc["id"],)).fetchone()
    # A successful task that didn't apply the method is neither a pass nor a counterexample.
    rejected = review_additional_case(methods, proc, other["id"], applied=False)
    assert rejected["status"] == "candidate"
    assert other["id"] not in rejected["result_ids"]
    assert rejected["result_ids"] == [t1["id"]]
    assert rejected["not_applied_result_ids"] == [other["id"]]
    from kin_mind.decision_context import appraisal_procedure
    shown_rejected = appraisal_procedure(rejected, reviewing_result=True)
    assert shown_rejected["result_ids"] == [t1["id"]]
    assert other["id"] not in shown_rejected["result_ids"]
    now[0] += timedelta(minutes=10)
    t2 = memory.ingest({
        "id": "work:w2:t2", "kind": "task-result", "at": mind.clock(), "task_id": "w2",
        "operation_status": "completed", "verified": True,
        "label": "Second synthetic report audit", "text": "Completed second synthetic report audit.",
    })
    with engine.db.connect() as conn:
        assert methods.get(conn, rejected["id"])["status"] == "candidate"
    # Pass `rejected` directly without manually stripping `other["id"]`.
    review_additional_case(methods, rejected, t2["id"])
    with engine.db.connect() as conn:
        graduated = Procedures(mind).get(conn, proc["id"])
        assert graduated["status"] == "active"
        assert other["id"] not in graduated["result_ids"]
        # require_current succeeds despite non-empty execution_environment
        assert Procedures(mind).require_current(conn, proc["id"])["status"] == "active"


def test_procedure_replay_not_applied_strips_rejected_ids_for_partial_and_all_false(tmp_path):
    """Partial and all applied=False replays remove rejected result_ids, preserve history &
    applied trials, keep replay fencing intact, and stop resubmission loops."""
    import pytest
    from eventmem.core.db import Conflict
    from kin_mind import evidence_refs
    from kin_mind.decision_context import appraisal_procedure
    from kin_mind.procedures import prepare_replay

    engine, mind, memory, now, _seed = _setup(tmp_path)
    # Mark the records group slim so `evidence_refs.as_stored` path is exercised too.
    with engine.db.connect(write=True) as conn:
        for stmt in evidence_refs.SCHEMA.split(";"):
            if stmt.strip():
                conn.execute(stmt)
        conn.execute(
            f"INSERT OR REPLACE INTO {evidence_refs.MARKS} VALUES(?,?,?,?)",
            (SCOPE.key(), "records", evidence_refs.SHAPE, mind.clock()),
        )

    methods = Procedures(mind)
    tasks = [
        memory.ingest({
            "id": f"work:case-{i}:result", "kind": "task-result", "at": mind.clock(),
            "task_id": f"case-{i}", "operation_status": "completed", "verified": True,
            "label": f"Synthetic checklist {i}", "text": f"Completed synthetic checklist {i}.",
        })
        for i in range(1, 7)
    ]

    # --- Case 1: ALL applied=False ---
    with engine.db.connect(write=True) as conn:
        refs = mind._evidence(conn, [tasks[0]["source_id"]])
        p_all = methods.propose(conn, {
            "key": "all-false-method", "title": "Synthetic all-false checklist",
            "applicable_when": "checklist verification", "steps": ["Check step A", "Check step B"],
            "tools": ["bash"], "environment": {}, "success_criteria": "Checklist verified",
            "reason": "Candidate with two unrelated results",
            "evidence_ids": [refs[0]["record_id"]], "result_ids": [tasks[0]["id"], tasks[1]["id"]],
        }, command="cmd-all-1", receipt={"provider": "synthetic"}, allowed=refs)

    class AllFalseReviewer:
        def structured(self, name, schema, system, context, **kwargs):
            return schema.model_validate({"cases": [
                {"result_id": c["result_id"], "applied": False, "passed": False, "reason": "Method not used"}
                for c in context["cases"]
            ]}), {"provider": "synthetic"}

    apply_all = prepare_replay(
        engine, {"scope": SCOPE.model_dump(), "id": p_all["id"], "revision": p_all["revision"]}, AllFalseReviewer()
    )
    with engine.db.connect(write=True) as conn:
        apply_all(conn)
        after_all = methods.get(conn, p_all["id"])
        assert after_all["status"] == "candidate"
        assert after_all["result_ids"] == []
        assert after_all["outcomes"] == []
        assert after_all["not_applied_result_ids"] == [tasks[0]["id"], tasks[1]["id"]]
        # Trials table stays clean (0 rows for applied=False), history keeps original proposal.
        assert conn.execute("SELECT COUNT(*) FROM mind_procedure_trials WHERE procedure_id=?", (p_all["id"],)).fetchone()[0] == 0
        hist = json.loads(conn.execute(
            "SELECT data FROM mind_procedure_history WHERE id=? AND revision=?", (p_all["id"], p_all["revision"])
        ).fetchone()[0])
        assert hist["result_ids"] == [tasks[0]["id"], tasks[1]["id"]]
        # Stored evidence stays slim per `evidence_refs.as_stored`.
        assert {ref["record_id"] for ref in after_all["evidence"]} == {refs[0]["record_id"]}
        assert all(evidence_refs.is_slim(ref) for ref in after_all["evidence"])
        # Re-running the same apply fails concurrency fencing (`current != p`).
        with pytest.raises(Conflict, match="Procedure changed during replay"):
            apply_all(conn)
        # Resubmitting only previously rejected IDs for the same method is refused cleanly.
        with pytest.raises(Conflict, match="verified result"):
            methods.propose(conn, {
                "id": p_all["id"], "expected_revision": after_all["revision"],
                "key": "all-false-method", "title": "Synthetic all-false checklist",
                "applicable_when": "checklist verification", "steps": ["Check step A", "Check step B"],
                "tools": ["bash"], "environment": {}, "success_criteria": "Checklist verified",
                "reason": "Accidentally resubmitting rejected cases",
                "evidence_ids": [refs[0]["record_id"]], "result_ids": [tasks[0]["id"], tasks[1]["id"]],
            }, command="cmd-all-resubmit", receipt={"provider": "synthetic"}, allowed=refs)

    assert appraisal_procedure(after_all, reviewing_result=True)["result_ids"] == []
    with pytest.raises(Conflict, match="Need independent result cases"):
        prepare_replay(engine, {"scope": SCOPE.model_dump(), "id": p_all["id"], "revision": p_all["revision"]}, AllFalseReviewer())

    # --- Case 2: Partial applied=False (1 applied + 1 rejected -> stays candidate; resubmission no-ops;
    #     then 2 applied + 1 rejected -> graduates to active while stripping the rejected ID) ---
    with engine.db.connect(write=True) as conn:
        refs = mind._evidence(conn, [tasks[2]["source_id"]])
        p_part = methods.propose(conn, {
            "key": "partial-false-method", "title": "Synthetic partial checklist",
            "applicable_when": "partial checklist audit", "steps": ["Inspect input", "Emit audit"],
            "tools": ["python"], "environment": {}, "success_criteria": "Audit passes",
            "reason": "Candidate with mixed results",
            "evidence_ids": [refs[0]["record_id"]], "result_ids": [tasks[2]["id"], tasks[3]["id"]],
        }, command="cmd-part-1", receipt={"provider": "synthetic"}, allowed=refs)

    class PartialReviewer:
        def __init__(self, rejected_ids):
            self.rejected_ids = set(rejected_ids)

        def structured(self, name, schema, system, context, **kwargs):
            return schema.model_validate({"cases": [
                {"result_id": c["result_id"], "applied": c["result_id"] not in self.rejected_ids,
                 "passed": True, "reason": "Synthetic mixed verdict"}
                for c in context["cases"]
            ]}), {"provider": "synthetic"}

    apply_part = prepare_replay(
        engine, {"scope": SCOPE.model_dump(), "id": p_part["id"], "revision": p_part["revision"]},
        PartialReviewer({tasks[3]["id"]}),
    )
    with engine.db.connect(write=True) as conn:
        apply_part(conn)
        after_part = methods.get(conn, p_part["id"])
        assert after_part["status"] == "candidate"
        assert after_part["result_ids"] == [tasks[2]["id"]]
        assert len(after_part["outcomes"]) == 1
        assert after_part["not_applied_result_ids"] == [tasks[3]["id"]]
        trial_rows = conn.execute(
            "SELECT data FROM mind_procedure_trials WHERE procedure_id=?", (p_part["id"],)
        ).fetchall()
        assert [json.loads(r[0])["result_id"] for r in trial_rows] == [tasks[2]["id"]]
        # Resubmitting [applied, already_rejected] does not loop or enqueue a replay.
        resubmitted = methods.propose(conn, {
            "id": p_part["id"], "expected_revision": after_part["revision"],
            "key": "partial-false-method", "title": "Synthetic partial checklist",
            "applicable_when": "partial checklist audit", "steps": ["Inspect input", "Emit audit"],
            "tools": ["python"], "environment": {}, "success_criteria": "Audit passes",
            "reason": "Stale resubmission with rejected id",
            "evidence_ids": [refs[0]["record_id"]], "result_ids": [tasks[2]["id"], tasks[3]["id"]],
        }, command="cmd-part-resubmit", receipt={"provider": "synthetic"}, allowed=refs)
        assert resubmitted["revision"] == after_part["revision"]
        assert resubmitted["result_ids"] == [tasks[2]["id"]]
        # Now submit 2 genuine cases + 1 new unapplied case -> graduates to active AND strips the rejected ID.
        rev2 = methods.propose(conn, {
            "id": p_part["id"], "expected_revision": after_part["revision"],
            "key": "partial-false-method", "title": "Synthetic partial checklist",
            "applicable_when": "partial checklist audit", "steps": ["Inspect input", "Emit audit"],
            "tools": ["python"], "environment": {}, "success_criteria": "Audit passes",
            "reason": "Three cases including one unapplied",
            "evidence_ids": [refs[0]["record_id"]],
            "result_ids": [tasks[2]["id"], tasks[4]["id"], tasks[5]["id"]],
        }, command="cmd-part-2", receipt={"provider": "synthetic"}, allowed=refs)
        assert rev2["not_applied_result_ids"] == [tasks[3]["id"]]

    apply_part2 = prepare_replay(
        engine, {"scope": SCOPE.model_dump(), "id": rev2["id"], "revision": rev2["revision"]},
        PartialReviewer({tasks[5]["id"]}),
    )
    with engine.db.connect(write=True) as conn:
        apply_part2(conn)
        graduated = methods.get(conn, rev2["id"])
        assert graduated["status"] == "active"
        assert graduated.get("validated_at")
        assert graduated["result_ids"] == [tasks[2]["id"], tasks[4]["id"]]
        assert graduated["not_applied_result_ids"] == [tasks[3]["id"], tasks[5]["id"]]
        assert methods.require_current(conn, rev2["id"])["status"] == "active"


def test_rejected_not_applied_outcome_prunes_evidence_and_survives_unrelated_source_edit(tmp_path):
    """When replay accepts A & B (`applied=True, passed=True`) and rejects C (`applied=False`),
    C's exclusive evidence dependency is pruned from `mind_procedures` and the derived `records`
    row (`source_ids`, `evidence_ids`, `evidence`, `dependencies`). Editing or deleting ONLY C's
    record must leave the active procedure current, whereas editing A's record flips it to
    `needs_review`."""
    import pytest
    from eventmem.core.db import Conflict, digest
    from eventmem.core.models import RevisionInput
    from kin_mind import evidence_refs
    from kin_mind.procedures import prepare_replay

    engine, mind, memory, now, seed = _setup(tmp_path)
    # Mark `records` group slim so pruned evidence also exercises `evidence_refs.as_stored`.
    with engine.db.connect(write=True) as conn:
        for stmt in evidence_refs.SCHEMA.split(";"):
            if stmt.strip():
                conn.execute(stmt)
        conn.execute(
            f"INSERT OR REPLACE INTO {evidence_refs.MARKS} VALUES(?,?,?,?)",
            (SCOPE.key(), "records", evidence_refs.SHAPE, mind.clock()),
        )

    methods = Procedures(mind)
    case_a = memory.ingest({
        "id": "work:evid-a:result", "kind": "task-result", "at": mind.clock(),
        "task_id": "evid-a", "operation_status": "completed", "verified": True,
        "label": "Synthetic audit A", "text": "Applied synthetic checklist on case A.",
    })
    now[0] += timedelta(minutes=1)
    case_b = memory.ingest({
        "id": "work:evid-b:result", "kind": "task-result", "at": mind.clock(),
        "task_id": "evid-b", "operation_status": "completed", "verified": True,
        "label": "Synthetic audit B", "text": "Applied synthetic checklist on case B.",
    })
    now[0] += timedelta(minutes=1)
    case_c = memory.ingest({
        "id": "work:evid-c:result", "kind": "task-result", "at": mind.clock(),
        "task_id": "evid-c", "operation_status": "completed", "verified": True,
        "label": "Synthetic audit C", "text": "Skipped checklist completely on case C.",
    })
    now[0] += timedelta(minutes=1)
    case_d = memory.ingest({
        "id": "work:evid-d:result", "kind": "task-result", "at": mind.clock(),
        "task_id": "evid-d", "operation_status": "completed", "verified": True,
        "label": "Synthetic audit D", "text": "Skipped checklist completely on case D.",
    })

    rec_a = _rid(mind, case_a["source_id"])
    rec_b = _rid(mind, case_b["source_id"])
    rec_c = _rid(mind, case_c["source_id"])
    rec_d = _rid(mind, case_d["source_id"])
    rec_seed = _rid(mind, seed)

    # Use raw source_id `seed` in `evidence_ids` to verify explicit source_id refs are kept too.
    with engine.db.connect(write=True) as conn:
        refs = mind._evidence(conn, [seed])
        proc = methods.propose(conn, {
            "key": "evidence-prune-method", "title": "Synthetic evidence prune audit",
            "applicable_when": "running synthetic audits", "steps": ["Check rows", "Verify totals"],
            "tools": ["python"], "environment": {}, "success_criteria": "Totals verified",
            "reason": "Three submitted cases, one unrelated",
            "evidence_ids": [seed],
            "result_ids": [case_a["id"], case_b["id"], case_c["id"], case_d["id"]],
        }, command="cmd-evid-prune-1", receipt={"provider": "synthetic"}, allowed=refs)

    class Reviewer:
        def structured(self, name, schema, system, context, **kwargs):
            return schema.model_validate({"cases": [
                {
                    "result_id": c["result_id"],
                    "applied": c["result_id"] not in {case_c["id"], case_d["id"]},
                    "passed": c["result_id"] not in {case_c["id"], case_d["id"]},
                    "reason": "Synthetic replay verdict",
                }
                for c in context["cases"]
            ]}), {"provider": "synthetic"}

    apply = prepare_replay(
        engine, {"scope": SCOPE.model_dump(), "id": proc["id"], "revision": proc["revision"]}, Reviewer()
    )
    derived_rid = "mem_" + digest([proc["id"], proc["revision"]])[:32]
    with engine.db.connect(write=True) as conn:
        apply(conn)
        graduated = methods.get(conn, proc["id"])
        assert graduated["status"] == "active"
        assert graduated["result_ids"] == [case_a["id"], case_b["id"]]
        assert graduated["not_applied_result_ids"] == [case_c["id"], case_d["id"]]
        assert all(evidence_refs.is_slim(ref) for ref in graduated["evidence"])
        evid_sources = {ref["source_id"] for ref in graduated["evidence"]}
        evid_records = {ref["record_id"] for ref in graduated["evidence"]}
        assert evid_sources == {seed, case_a["source_id"], case_b["source_id"]}
        assert evid_records == {rec_seed, rec_a, rec_b}
        assert case_c["source_id"] not in evid_sources and rec_c not in evid_records
        assert case_d["source_id"] not in evid_sources and rec_d not in evid_records

        derived = engine._get(conn, derived_rid)
        assert derived["status"] == "active"
        assert derived["source_ids"] == sorted({seed, case_a["source_id"], case_b["source_id"]})
        assert derived["evidence_ids"] == sorted({rec_seed, rec_a, rec_b})
        ev_rows = {r[0] for r in conn.execute("SELECT source_id FROM evidence WHERE record_id=?", (derived_rid,))}
        dep_rows = {r[0] for r in conn.execute("SELECT evidence_id FROM dependencies WHERE record_id=?", (derived_rid,))}
        assert ev_rows == {seed, case_a["source_id"], case_b["source_id"]}
        assert dep_rows == {rec_seed, rec_a, rec_b}

    # Public read view must not leak `not_applied_outcomes` (which carry rejected source_ids).
    read_item = methods.read(identifier=proc["id"])["procedures"][0]
    assert read_item["executable"] is True
    assert "not_applied_outcomes" not in read_item

    # Correcting ONLY Case C's record must NOT invalidate the active procedure or its derived record.
    engine.revise(
        rec_c,
        RevisionInput(
            command_id="correct-case-c",
            expected_revision=1,
            action="correct",
            content="Corrected unrelated synthetic case C text.",
            reason="Unrelated case C edit",
        ),
    )
    with engine.db.connect() as conn:
        assert methods.get(conn, proc["id"])["status"] == "active"
        assert methods.require_current(conn, proc["id"])["status"] == "active"
        assert engine._get(conn, derived_rid)["status"] == "active"
    assert methods.read(identifier=proc["id"])["procedures"][0]["executable"] is True

    # Explicitly deleting ONLY Case D's record must also leave the active procedure intact.
    engine.delete(rec_d)
    with engine.db.connect() as conn:
        after_del = methods.get(conn, proc["id"])
        assert after_del["status"] == "active"
        assert after_del["title"] == "Synthetic evidence prune audit"
        assert methods.require_current(conn, proc["id"])["status"] == "active"
        assert engine._get(conn, derived_rid)["status"] == "active"

    # Correcting Case A's record (a surviving applied outcome) MUST flip it to `needs_review`.
    engine.revise(
        rec_a,
        RevisionInput(
            command_id="correct-case-a",
            expected_revision=1,
            action="correct",
            content="Corrected applied synthetic case A text.",
            reason="Applied case A edit",
        ),
    )
    with engine.db.connect() as conn:
        assert methods.get(conn, proc["id"])["status"] == "needs_review"
        assert engine._get(conn, derived_rid)["status"] == "unverified"
        with pytest.raises(Conflict, match="needs review"):
            methods.require_current(conn, proc["id"])
    assert methods.read(identifier=proc["id"])["procedures"][0]["executable"] is False


def test_daily_review_rebases_on_concurrent_revision_drift(tmp_path):
    engine, mind, memory, now, _seed = _setup(tmp_path)
    memory.configure({"trait_ledger": False, "behavior_chain": False})
    user_recs = []
    for idx in range(3):
        now[0] = datetime.now(timezone.utc)
        sid = engine.receive(SourceInput(
            namespace="chat", key=f"u-{idx}", scope=SCOPE, text=f"Synthetic message {idx}",
            authority="explicit", occurred_at=mind.clock(), extract=False,
            metadata={"host_event": "message", "role": "user"},
        ))["id"]
        user_recs.append(_rid(mind, sid))

    sk = SelfKnowledge(engine, SCOPE)
    with engine.db.connect() as conn:
        compat = compat_stamp(mind, conn)
    claim = sk.claim(ClaimInput(
        command_id="hyp-1", aspect="curiosity", context="puzzle-check",
        agent_version="test-v1", claim="Likes exploring synthetic puzzles",
        evidence_ids=user_recs,
    ), compat=compat)
    prediction = sk.predict(PredictionInput(
        command_id="pred-1", claim_id=claim["id"], expected_revision=1,
        case_id="case-1", behavior="Checks synthetic details",
        information="Next question is open", probability=0.8,
    ), compat=compat)
    now[0] = datetime.now(timezone.utc)
    later_sid = engine.receive(SourceInput(
        namespace="chat", key="later-behavior", scope=SCOPE, text="Checked synthetic details.",
        authority="explicit", occurred_at=mind.clock(), extract=False,
    ))["id"]
    later_rec = _rid(mind, later_sid)
    assessment = sk.assess(AssessmentInput(
        command_id="assess-1", prediction_id=prediction["id"], expected_revision=1,
        outcome=True, evidence_ids=[later_rec], note="Observed synthetic check",
    ), compat=compat)
    baseline = mind.read()["dimensions"]["curiosity"]["baseline"]

    class ConcurrentBumpProvider:
        def appraise(self, context):
            now[0] = datetime.now(timezone.utc)
            s_extra = engine.receive(SourceInput(
                namespace="chat", key="race-msg", scope=SCOPE, text="Concurrent message",
                authority="explicit", occurred_at=mind.clock(), extract=False,
            ))["id"]
            r_extra = _rid(mind, s_extra)
            mind.record(AffectiveEvent(
                command_id="concurrent-bump", agent_version="test-v1",
                expected_revision=mind.read()["revision"],
                evidence_ids=[r_extra], reason="Concurrent bump.",
            ))
            proposal = Appraisal(
                reason="Synthetic daily reflection survived concurrent revision bump.",
                evolution=Evolution(
                    claim_id=claim["id"], assessment_id=assessment["id"],
                    baseline_changes={"curiosity": baseline + 2},
                ),
            )
            return proposal, {"model": "synthetic", "verified_at": mind.clock()}

    res = DailyReview(mind).run(ConcurrentBumpProvider(), agent_version="test-v1")
    assert res["state"] == "complete", f"unexpected daily review result: {res}"
    assert res.get("result") is not None
    assert mind.read()["dimensions"]["curiosity"]["baseline"] == baseline + 2


def test_cross_person_alias_mention_marks_dirty_and_matches_in_impressions(tmp_path):
    """When owner mentions another known person by nickname in owner's chat, Core marks that
    person's impression dirty and includes the turn when collecting incremental material."""
    engine, mind, memory, now, _seed = _setup(tmp_path)
    memory.configure({
        "known_people_aliases": {
            "person:person_a": ["小光"],
            "person:friend_b": ["陈明", "阿明"],
        },
    })
    cfg = {
        "root": str(tmp_path), "scope": SCOPE.model_dump(),
        "agent_version": "test-v1", "session_id": "sess-owner",
        "creation_directory": str(tmp_path / "creations"),
    }
    res = host.dispatch(cfg, "ingest", {
        "id": "msg-cross-mention-1",
        "at": now[0].isoformat(),
        "channel": "app",
        "session": "sess-owner",
        "speaker_person_id": "person:person_a",
        "recipient_person_id": "person:person_a",
        "text": "对了，阿明 12月5号去复查过了，医生说隔28天再去一次。",
    })
    assert res.get("source_id")

    with engine.db.connect() as conn:
        row = conn.execute(
            "SELECT dirty, attempts FROM mind_person_impressions WHERE scope=? AND person_id=?",
            (SCOPE.key(), "person:friend_b"),
        ).fetchone()
        assert row is not None and row["dirty"] == 1
        material = person_impressions._collect_material(
            mind,
            conn,
            "person:friend_b",
            "friend_b",
            last_source_at=None,
            last_event_seq=0,
            is_bootstrap=True,
            current_items=[],
            today_str="2026-12-06",
        )
    assert material["has_material"] is True
    assert material["payload"]["person_name"] == "陈明"
    turns = material["payload"].get("dialogue_turns") or []
    assert any("阿明 12月5号去复查过了" in t["text"] for t in turns)


def test_validate_calendar_change_supports_cycle_add_log_and_remove():
    from kin_mind.autonomy_models import validate_calendar_change

    now_iso = "2026-12-11T03:00:00+00:00"
    allowed = {"person:person_a", "person:friend_b"}

    added = validate_calendar_change(
        {
            "kind": "cycle",
            "action": "add",
            "text": "定期复查",
            "day": "2026-11-10",
            "prior_days": 30,
            "time": "09:30",
            "recipient_person_id": "person:friend_b",
        },
        now_iso=now_iso,
        allowed_recipients=allowed,
    )
    assert added["kind"] == "cycle" and added["action"] == "add"
    assert added["prior_days"] == 30 and added["day"] == "2026-11-10"
    assert added["recipient_person_id"] == "person:friend_b"

    logged = validate_calendar_change(
        {"kind": "cycle", "action": "log", "id": "cyc12345", "day": "2026-12-08"},
        now_iso=now_iso,
        allowed_recipients=allowed,
    )
    assert logged == {"kind": "cycle", "action": "log", "id": "cyc12345", "day": "2026-12-08"}

    removed = validate_calendar_change(
        {"kind": "cycle", "action": "remove", "id": "cyc12345"},
        now_iso=now_iso,
        allowed_recipients=allowed,
    )
    assert removed == {"kind": "cycle", "action": "remove", "id": "cyc12345"}


def test_context_delivery_prepare_uses_budget_text_and_deduplicates_across_turns(tmp_path):
    """ContextDelivery.prepare must measure budget_text (model-visible tokens), not raw metadata JSON,
    so receipt_mode succeeds and window['seen'] deduplicates recalled items on subsequent turns."""
    from eventmem.core.retrieval import tokens as count_tokens
    from kin_mind.context import Contexts
    from kin_mind.context_delivery import ContextDelivery

    engine, mind, memory, now, _seed = _setup(tmp_path)
    memory.configure({
        "context_receipts": True,
        "native_window_context": True,
        "person_impressions": True,
        "manifests": True,
    })
    s1 = engine.receive(SourceInput(
        namespace="chat", key="c-dedup", scope=SCOPE, text="Synthetic ceramic mug plan.",
        authority="explicit", occurred_at=mind.clock(), extract=False,
    ))["id"]
    r1 = _rid(mind, s1)
    c_res = mind.manage_concern(ConcernChange(
        command_id="add-dedup-c", agent_version="test-v1", expected_revision=mind.read()["revision"],
        action="create", key="ceramic-mug", kind="curiosity", topic="陶瓷杯子", content="想看她选的陶瓷杯子配色",
        intensity=70, basis="explicit", confidence=0.9, evidence_ids=[r1],
    ))
    cid = c_res["concern_id"]

    # Insert a person_impressions card backed by many real source_ids so raw JSON exceeds budget (1800)
    # while model-visible budget_text easily fits.
    huge_refs = [
        engine.receive(SourceInput(
            namespace="chat", key=f"imp-src-{i}", scope=SCOPE, text=f"Synthetic mug note {i}.",
            authority="explicit", occurred_at=mind.clock(), extract=False,
        ))["id"]
        for i in range(120)
    ]
    with engine.db.connect(write=True) as conn:
        person_impressions._ensure(conn)
        conn.execute(
            "INSERT OR REPLACE INTO mind_person_impressions(scope,person_id,revision,dirty,last_source_at,refreshed_at,next_at,attempts,data) VALUES(?,?,?,?,?,?,?,?,?)",
            (SCOPE.key(), "person:person_a", 1, 0, mind.clock(), mind.clock(), 0.0, 0, "{}"),
        )
        conn.execute(
            "INSERT OR REPLACE INTO mind_person_impression_items(scope,id,person_id,bucket,text,as_of,expires_at,basis,status,revision,updated_at,data) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
            (SCOPE.key(), "imp_big_1", "person:person_a", "preference", "喜欢手作陶瓷杯子", None, None, "explicit", "active", 1, mind.clock(), dumps({"evidence_ids": huge_refs})),
        )

    ctxs = Contexts(mind)
    turn1 = ctxs.build(
        query="陶瓷杯子", purpose="chat", session="sess-dedup-budget",
        budget=1800, receipt_mode=True, automatic=True,
    )
    inj = turn1.get("injection") or {}
    assert count_tokens(turn1["rendered_text"]) > 1800, "test setup must make raw rendered_text exceed budget"
    assert inj.get("state") == "prepared", f"expected prepared delivery, got {inj}"
    assert "person-impressions" in turn1["covered_ids"]
    assert cid in turn1["covered_ids"]

    delivery = ContextDelivery(ctxs)
    begun = delivery.begin("sess-dedup-budget", inj["epoch"], inj["id"])
    assert begun.get("acquired") is True
    acked = delivery.acknowledge(
        "sess-dedup-budget", inj["epoch"], inj["id"],
        actual_session="sess-dedup-budget", marker=inj["marker"], verified=True,
        native_at=mind.clock(), native_item_id="1",
    )
    assert acked["state"] == "accepted"

    turn2 = ctxs.build(
        query="陶瓷杯子", purpose="chat", session="sess-dedup-budget",
        budget=1800, receipt_mode=True, automatic=True,
    )
    assert "person-impressions" not in turn2["covered_ids"], "seen standing item must not repeat"
    assert cid not in turn2["covered_ids"], "seen concern must not repeat on next turn"


def test_continuity_manifest_skips_expired_decayed_concerns_and_filler_matches(tmp_path):
    """Expired-window or deeply decayed concerns must not hijack chat context on filler words like 今天,
    while fresh relevant concerns include created_at in facts and expired-window concerns archive promptly."""
    from kin_mind.continuity_manifest import ContinuityManifest

    engine, mind, memory, now, _seed = _setup(tmp_path)
    memory.configure({"timed_concerns": True})
    s1 = engine.receive(SourceInput(
        namespace="chat", key="c-old-filler", scope=SCOPE, text="Synthetic old card note.",
        authority="explicit", occurred_at=mind.clock(), extract=False,
    ))["id"]
    r1 = _rid(mind, s1)
    old_c = mind.manage_concern(ConcernChange(
        command_id="add-old-filler", agent_version="test-v1", expected_revision=mind.read()["revision"],
        action="create", key="old-filler-card", kind="anticipation",
        topic="旧卡片核验", content="今天窗口到了，旧卡片收着没发",
        intensity=60, basis="explicit", confidence=0.9, evidence_ids=[r1],
    ))["concern_id"]
    with engine.db.connect(write=True) as conn:
        st = mind._load(conn)
        st["concerns"][old_c]["surface_until"] = (now[0] + timedelta(days=2)).isoformat()
        conn.execute("UPDATE mind_state SET data=? WHERE scope=?", (dumps(st), SCOPE.key()))

    # Advance 15 days so old_c has both expired surface_until (>13d past) and decayed intensity (<1.0)
    now[0] += timedelta(days=15)
    s2 = engine.receive(SourceInput(
        namespace="chat", key="c-fresh", scope=SCOPE, text="Synthetic fresh guitar topic.",
        authority="explicit", occurred_at=mind.clock(), extract=False,
    ))["id"]
    r2 = _rid(mind, s2)
    fresh_c = mind.manage_concern(ConcernChange(
        command_id="add-fresh-c", agent_version="test-v1", expected_revision=mind.read()["revision"],
        action="create", key="fresh-guitar", kind="curiosity",
        topic="新买的电吉他", content="想听她试弹新买的电吉他",
        intensity=55, basis="explicit", confidence=0.9, evidence_ids=[r2],
    ))["concern_id"]

    manifest = ContinuityManifest(mind)
    chitchat = manifest.select("今天聊什么", gated=True)
    ids_chitchat = [i["id"] for i in chitchat["items"]]
    assert old_c not in ids_chitchat, "expired/decayed concern must not match filler word 今天"

    # Single-character Chinese tokens like '先' must not falsely trigger unrelated active concerns
    single_char = manifest.select("你先", gated=True)
    assert fresh_c not in [i["id"] for i in single_char["items"]]

    matched = manifest.select("电吉他怎么样", gated=True)
    fresh_item = next((i for i in matched["items"] if i["id"] == fresh_c), None)
    assert fresh_item is not None
    assert fresh_item["facts"].get("created_at"), "concern manifest item must expose created_at in facts"

    # Expired timed window archives even when concern_stale_days=30 (> 15 days elapsed)
    memory.configure({"concern_stale_days": 30})
    report = concern_archive.archive(mind, apply=True)
    assert old_c in report["moved"]
    assert fresh_c not in report["moved"]
