from datetime import timedelta
from types import SimpleNamespace

import pytest

from eventmem.core import Engine
from eventmem.core.db import Conflict
from eventmem.core.jobs import Worker
from eventmem.core.providers import NotConfigured, Providers
from kin_mind.appraisal import Appraisal, Appraisals, DailyReview
from kin_mind.memory import MemoryContinuity
from kin_mind.state import Evolution
from test_assessment_queue_repair import chain_commit, record_id

pytest_plugins = ("test_kin_mind",)


def archive(mind, sid):
    with mind.engine.db.connect(write=True) as conn:
        conn.execute("UPDATE records SET status='archived',data=json_set(data,'$.status','archived') WHERE id=?",
                     (record_id(sid),))
        assert conn.execute("SELECT deleted FROM sources WHERE id=?", (sid,)).fetchone()[0] == 0
        with pytest.raises(Conflict, match="not current"):
            mind._evidence(conn, [sid])


def test_daily_skips_archives_and_clamps_without_a_check(setup):
    mind, source, clock = setup
    MemoryContinuity(mind).configure({"behavior_chain": False, "trait_ledger": False})
    clock[0] += timedelta(days=1)
    review = DailyReview(mind)
    assert review.run(SimpleNamespace(), "new")["state"] == "waiting"
    live = source("today")
    for i in range(61):
        archive(mind, source(f"duplicate-{i}"))
    before = mind.read()["dimensions"]["curiosity"]
    hours = before["half_life_hours"]

    def appraise(context):
        assert [item["id"] for item in context["new_evidence"]] == [record_id(live)]
        return Appraisal(reason="A quiet day", evolution=Evolution(
            baseline_changes={"curiosity": before["baseline"] + 2.1},
            half_life_changes={"curiosity": hours * 0.89}, traits={"tone": "x" * 1201})), {}

    result = review.run(SimpleNamespace(appraise=appraise), "new")
    assert result["state"] == "complete" and "result" in result, result
    after = mind.read()["dimensions"]["curiosity"]
    assert after["baseline"] == before["baseline"] + 2
    assert after["half_life_hours"] == pytest.approx(hours * 0.9)
    with mind.engine.db.connect() as conn:
        assert mind._load(conn)["traits"]["tone"]["text"] == "x" * 1200
    assert review.run(SimpleNamespace(), "new")["state"] == "already-evaluated"


def test_chain_uses_current_interaction_without_a_trial(setup):
    mind, source, clock = setup
    clock[0] += timedelta(days=1)
    review = DailyReview(mind)
    base = mind.read()["dimensions"]["initiative"]["baseline"]
    chain_commit(Appraisals(mind), mind, source, "growth", evolution=Evolution(
        baseline_changes={"initiative": base - 2.1}))
    with mind.engine.db.connect(write=True) as conn:
        conn.execute("UPDATE mind_evolution_proposals SET state='stale',data=json_remove(data,'$.compat')")
    assert review.due()
    archive(mind, source("duplicate"))
    result = review.run(None, "another-version")
    assert result["state"] == "complete" and result["model_calls"] == 0, result
    assert mind.read()["dimensions"]["initiative"]["baseline"] == base - 2
    assert review.run(None, "another-version")["state"] == "already-evaluated"


def test_missing_superseded_and_tombstoned_candidates_are_excluded(setup):
    mind, source, _ = setup
    old = source("edited")
    current = source("edited", "edited again", version="2")
    erased = source("erased")
    mind.engine.delete(erased)
    hidden = source("tombstone")
    with mind.engine.db.connect(write=True) as conn:
        conn.execute("INSERT INTO tombstones VALUES(?,?)", (record_id(hidden), mind.clock()))
        refs = mind._current_evidence(conn, [erased, old, hidden, "mem_missing", current])
        assert [ref["source_id"] for ref in refs] == [current]
        assert conn.execute("SELECT 1 FROM tombstones WHERE key=?", (record_id(hidden),)).fetchone()


def test_evolution_conflict_keeps_the_reflection(setup, monkeypatch):
    mind, _, _ = setup
    MemoryContinuity(mind).configure({"behavior_chain": False, "trait_ledger": False})

    def conflict(*args):
        raise Conflict("Concurrent change", code="conflict")

    monkeypatch.setattr(mind, "_evolve", conflict)
    proposal = Appraisal(reason="Quiet reflection", evolution=Evolution(baseline_changes={"initiative": 50}))
    result = DailyReview(mind).run(SimpleNamespace(appraise=lambda context: (proposal, {})), "new")
    assert result["state"] == "complete" and result["reason"] == proposal.reason
    assert result["evolution_skipped"] == "conflict" and "result" not in result


def test_invalid_trait_and_scalar_are_rejected():
    with pytest.raises(ValueError):
        Evolution(traits={"tone": "  "})
    with pytest.raises(ValueError):
        Evolution(baseline_changes={"initiative": "unknown"})


@pytest.mark.parametrize("failure", [NotConfigured("Configure model role: embedding"), ImportError()])
def test_embedding_wait_recovers_only_when_ready(tmp_path, monkeypatch, failure):
    engine = Engine(tmp_path)
    jid = engine.enqueue("embed", {}, "waiting")
    worker = Worker(engine)

    def unavailable(job):
        raise failure

    def status():
        with engine.db.connect() as conn:
            return tuple(conn.execute("SELECT state,attempts FROM jobs WHERE id=?", (jid,)).fetchone())

    monkeypatch.setattr(worker, "prepare", unavailable)
    assert worker.run_once()
    assert status() == ("waiting_config", 0)
    assert not worker.run_once()
    with engine.db.connect(write=True) as conn:
        conn.execute("UPDATE jobs SET available=0 WHERE id=?", (jid,))
    Worker(engine).schedule_maintenance()
    assert status() == ("waiting_config", 0)
    monkeypatch.setattr(Providers, "role", lambda self, name: SimpleNamespace(protocol="openai"))
    Worker(engine).schedule_maintenance()
    assert status() == ("pending", 0)


def test_cross_version_check_is_context_and_can_be_cited(setup):
    from test_derived_erasure import prospective_check

    mind, source, clock = setup
    MemoryContinuity(mind).configure({"behavior_chain": False, "trait_ledger": False})
    claim, assessment = prospective_check(mind, source, clock)
    base = mind.read()["dimensions"]["initiative"]["baseline"]

    def appraise(context):
        assert assessment["id"] in {item["id"] for item in context["self_knowledge"]["items"]}
        return Appraisal(reason="A later version", evolution=Evolution(
            claim_id=claim["id"], assessment_id=assessment["id"], baseline_changes={"initiative": base + 1})), {}

    result = DailyReview(mind).run(SimpleNamespace(appraise=appraise), "synthetic-v2")
    assert result["state"] == "complete" and "result" in result, result
    assert mind.read()["dimensions"]["initiative"]["baseline"] == base + 1


def test_deleted_proposal_input_cannot_be_replaced_by_another_message(setup):
    mind, source, _ = setup
    review = DailyReview(mind)
    origin = source("growth")
    base = mind.read()["dimensions"]["initiative"]["baseline"]
    chain_commit(Appraisals(mind), mind, source, "growth", evolution=Evolution(
        baseline_changes={"initiative": base + 1}))
    mind.engine.delete(origin)
    source("unrelated")
    assert not review.due()
    assert review.run(None, "new")["state"] == "waiting"
    assert mind.read()["dimensions"]["initiative"]["baseline"] == base
