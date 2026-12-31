"""Swarm host contracts exercised against an isolated on-disk Core store."""
import json
import time
import zipfile
from base64 import b64decode
from copy import deepcopy
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import Mock

import pytest
import test_autonomous_plans as planning
from eventmem.core import Engine
from eventmem.core.db import Conflict
from eventmem.core.maintenance import erase_set
from eventmem.core.models import Scope, SourceInput
from kin_mind import play, reinforcement
from kin_mind.actions import ActionEvents
from kin_mind.creation import accept_result
from kin_mind.decision_context import compact_plan
from kin_mind.erasure import ERASED, scrub
from kin_mind.exploration import Explorations
from kin_mind.host import dispatch
from kin_mind.memory import MemoryContinuity, fingerprint_file
from kin_mind.model_lanes import ModelAdmissionWait
from kin_mind.plans import AutonomousPlans
from kin_mind.procedures import Procedures
from kin_mind.state import Mind
from kin_mind.wechat_archive.models import WeChatMessage
from kin_mind.wechat_archive.store import WeChatArchiveStore
from test_erasure import settle, texts_everywhere

env = planning.env


@pytest.fixture
def config(env, tmp_path):
    return {"root": str(env[0].engine.db.root), "scope": env[0].scope.model_dump(),
            "creation_directory": str(tmp_path / "creator"), "creation_model": "kin/task",
            "agent_version": "planning-v1"}


def restart(mind):
    return Mind(Engine(mind.engine.db.root), mind.scope, clock=mind.clock)


def stored(mind, table, identifier):
    with mind.engine.db.connect() as conn:
        row = conn.execute(f"SELECT data FROM {table} WHERE id=?", (identifier,)).fetchone()
        assert row, (table, identifier)
        return json.loads(row[0])


def events(mind, kind):
    with mind.engine.db.connect() as conn:
        return [json.loads(row[0]) for row in conn.execute(
            "SELECT data FROM mind_runtime_events WHERE kind=? ORDER BY seq", (kind,))]


def erased_sources(mind, source):
    with mind.engine.db.connect() as conn:
        return set(erase_set(conn, source)[1])


@pytest.mark.parametrize("verified", [False, True])
def test_generation_retries_preserve_versions_and_only_verify_their_own_task(env, tmp_path, verified):
    mind, _, _, _, initial = env
    memory = MemoryContinuity(mind)
    memory.configure({"procedure_learning": True})
    methods = Procedures(mind)
    work = "work_clock"
    path = tmp_path / "clock.txt"
    submitted = []
    for gen in (1, 2):
        path.write_text(f"clock draft {gen}")
        task, aid = f"{work}:g{gen}", f"art_clock_{gen}"
        common = {"work_id": work, "task_id": task, "at": mind.clock(),
                  "input_source_ids": [initial], "shown_sources": [{"source_id": initial}]}
        artifact = {**common, "id": f"work:{task}:artifact:{aid}:r{gen}", "kind": "artifact-created",
                    "artifact": fingerprint_file(path, artifact_id=aid), "text": f"draft {gen}"}
        result = {**common, "id": f"work:{task}:result", "kind": "task-result", "text": "clock check",
                  "verified": gen == 1 or verified, "operation_status": "completed"}
        for event in (artifact, result):
            submitted.append((event, memory.ingest(event)))
        if gen == 1:
            with mind.engine.db.connect(write=True) as conn:
                candidate = methods.propose(conn, {
                    "key": "clock", "title": "Check clock", "applicable_when": "clock check",
                    "steps": ["Compare the dial"], "success_criteria": "Matches the reference",
                    "evidence_ids": [initial], "result_ids": [result["id"]], "reason": "Repeatable check",
                }, "propose-clock", {}, mind._evidence(conn, [initial]))

    # Even a late first-generation retry sees its own receipt after the path has changed.
    for event, receipt in submitted:
        assert memory.ingest(event) == receipt
    artifacts, results = events(mind, "artifact-created"), events(mind, "task-result")
    assert [e["verified"] for e in results] == [True, verified]
    assert [e["artifact"]["sha256"] for e in artifacts] == [
        e["artifact"]["sha256"] for e, _ in submitted if e["kind"] == "artifact-created"]
    assert len({e["source_id"] for e in artifacts + results}) == 4
    for rows in (artifacts, results):
        assert [(e["work_id"], e["task_id"]) for e in rows] == [(work, f"{work}:g{g}") for g in (1, 2)]
    node = stored(mind, "mind_memory_nodes", work)
    assert node["versions"] == ["art_clock_1", "art_clock_2"]
    assert node["task_ids"] == [f"{work}:g1", f"{work}:g2"]
    with mind.engine.db.connect() as conn:
        for index, (event, receipt) in enumerate(submitted):
            if index < 2 or verified:
                assert methods.outcome(conn, receipt["id"])["case_id"] == work
            else:
                with pytest.raises(Conflict):
                    methods.outcome(conn, event["id"])
        trials = conn.execute("SELECT case_id FROM mind_procedure_trials WHERE procedure_id=?",
                              (candidate["id"],)).fetchall()
        # No method use can be inferred from a matching title, even on a completed retry.
        assert not trials
        if verified:
            assert methods.outcome(conn, results[0]["id"])["case_id"] == methods.outcome(conn, results[1]["id"])["case_id"]
        assert methods.get(conn, candidate["id"])["status"] == "candidate"


@pytest.fixture
def archive(env, config):
    mind, _, _, clock, _ = env
    store = WeChatArchiveStore(mind.engine.db.root)
    conversations = store.register_conversations([
        {"platform_key": f"synthetic-{i}", "kind": "p2p", "display_name": f"Room {i}"} for i in (0, 1)])
    ids = [c.internal_id for c in conversations]
    for i, cid in enumerate(ids):
        store.set_tier(cid, "query")
        store.upsert_messages(cid, [WeChatMessage(
            conv_id=cid, msg_id=str(i + 1), create_time=int(clock[0].timestamp()), occurred_at=mind.clock(),
            sender_name="fixture", kind="text", text=f"synthetic M1archive{i}")])
    query = {"op": "search", "query": "synthetic"}
    assert "source_ids" not in dispatch(config, "wechat-archive-query", query)
    found = dispatch(config, "wechat-archive-query", {**query, "record_observation": True, "run_id": "run_search"})
    assert {h["text"] for h in found["hits"]} == {"synthetic M1archive0", "synthetic M1archive1"}
    observed = {item["conv_id"]: item["source_id"] for item in found["observations"]}
    assert len(set(found["source_ids"])) == 2
    assert set(observed.values()) == set(found["source_ids"])
    for i, cid in enumerate(ids):
        sid = observed[cid]
        assert sid.startswith("src_")
        with mind.engine.db.connect() as conn:
            row = conn.execute("SELECT namespace,blob FROM sources WHERE id=? AND deleted=0", (sid,)).fetchone()
        assert row["namespace"] == "kin-wechat-observation"
        text = (mind.engine.db.blobs / row["blob"]).read_text()
        assert f"M1archive{i}" in text and f"M1archive{1-i}" not in text
    # The archive host timestamps observations with the wall clock.
    clock[0] = datetime.now(timezone.utc)
    return [(cid, observed[cid]) for cid in ids]


def test_archive_purge_returns_recursive_deletions_and_preserves_independent_notes(env, config, archive):
    mind = env[0]
    (cid, a), (_, b) = archive
    memory = MemoryContinuity(mind)

    def derived(event_id, text, sources):
        return memory.ingest({"kind": "task-result", "at": mind.clock(), "id": event_id,
                              "input_source_ids": sources, "text": text})["source_id"]

    task = derived("event-2", "M2dispatch", [a])
    mixed = derived("event-3", "M3combined", [task, b])
    for index, (label, sources) in enumerate([("independent", [b]), ("M4combined", [a, b, mixed])]):
        saved = dispatch(config, "private-note-save", {
            "id": f"note-{index}", "group_id": f"group-{index}", "text": label, "source_ids": sources,
            "reply_text": f"reply {label}", "at": f"2026-01-01T00:0{index}:00Z"})
        assert saved["state"] == "saved"
    delivery = memory.ingest({"id": "delivery-1", "kind": "delivery", "at": mind.clock(),
                              "delivery_id": "group-1", "state": "unconfirmed", "channel": "synthetic",
                              "text": "M4combined", "input_source_ids": [mixed]})
    note, = dispatch(config, "private-notes", {"identifier": "note-1"})["notes"]
    assert set(note["source_ids"]) == {a, b, mixed, task}
    assert note["reply_text"] == "reply M4combined"
    assert {a, b, mixed, delivery["source_id"]} <= set(note["delivery"][0]["source_ids"])
    assert note["delivery"][0]["bubbles"][0]["text"] == "M4combined"
    for i in (0, 1):
        tool = dispatch(config, "chat-tool", {"name": "read_private_notes", "arguments": {"identifier": f"note-{i}"}})
        entry, = json.loads(tool["content"][0]["text"])["notes"]
        if i == 0:
            assert entry["source_ids"] == [b]
            entry, = entry["later_notes"]
        assert entry["text"] == "M4combined" and set(entry["source_ids"]) == set(note["source_ids"])

    doomed = erased_sources(mind, a)
    assert {a, task, mixed, delivery["source_id"]} <= doomed and b not in doomed
    check = {"source_ids": [*doomed, b]}
    assert dispatch(config, "deleted-sources", check)["deleted"] == []
    report = dispatch(config, "wechat-archive-purge", {"conv_id": cid})
    assert report["deleted_observations"] == 1 and set(report["deleted_source_ids"]) == doomed
    assert dispatch(config, "deleted-sources", check)["deleted"] == sorted(doomed)
    settle(mind.engine)
    again = restart(mind)
    with again.engine.db.connect() as conn:
        assert [r[0] for r in conn.execute("SELECT id FROM mind_private_notes")] == ["note-0"]
    remaining, = dispatch(config, "private-notes", {})["notes"]
    assert remaining["text"] == "independent" and remaining["later_notes"] == []
    for marker in ("M1archive0", "M2dispatch", "M3combined", "M4combined"):
        assert not texts_everywhere(again.engine, marker)
    assert texts_everywhere(again.engine, "M1archive1")
    with pytest.raises(Conflict):
        dispatch(config, "private-note-save", {"id": "late", "group_id": "late", "text": "late", "source_ids": [a]})


def claim(env, config, **options):
    planning.decide(env, planning.create(env, **options))
    before = time.time()
    claimed = dispatch(config, "plan-claim", {"actor": "create", "owner": "worker"})
    assert claimed["state"] == "claimed"
    assert before + 90 <= claimed["lease_until"] == claimed["run"]["lease_until"] <= time.time() + 90
    env[3][0] = datetime.now(timezone.utc)
    return claimed


def output(root, index, text, sources=None):
    path = root / f"art_{index}.txt"
    path.write_text(text)
    artifact = fingerprint_file(path, artifact_id=path.stem)
    artifact["relative"] = path.name
    if sources is not None:
        artifact.update(per_artifact_provenance=True, source_ids=sources)
    return artifact


def produced(env, config, claimed, runtime=()):
    run = claimed["run"]
    root = Path(config["creation_directory"]) / ".kin-sensitive" / "draft"
    root.mkdir(parents=True)
    specialists, gates = ["worker_1"], [{"verdict": "passed", "revision": 1}]
    receipt = {"executor": "kin-swarm", "configured_route": "kin/task", "model": "fixture-model",
               "thread_id": "ephemeral_creation:" + run["id"], "workspace": str(root),
               "exit_code": 0, "run_id": run["id"], "specialists_used": specialists, "gate_receipts": gates,
               "swarm": {"specialists": specialists, "gates": gates}}
    result = {"state": "produced", "summary": "combinedSummary", "verification": ["Checked the dial"],
              "remaining": ["Deliver later"], "produced_at": env[0].clock(), "receipt": receipt,
              "artifacts": [output(root, 0, "dialExcerpt")], "runtime_source_ids": list(runtime)}
    return {"run_id": run["id"], "owner": run["owner"], "fence": run["fence"], "result": result}


class Review:
    def __init__(self, during=None, gap=None):
        self.during = during
        self.gap = gap
        self.inputs = []

    def structured(self, name, schema, system, context, **kwargs):
        self.inputs.append(deepcopy(context["result"]))
        if self.during:
            self.during()
        return schema.model_validate({
            "complete": not self.gap, "reason": "combinedReview",
            "step_remaining": [self.gap] if self.gap else [],
            "artifact_ids": [a["artifact_id"] for a in context["verified_artifacts"]],
        }), {"provider": "synthetic", "reasoning": "high"}


def test_claim_follows_record_only_wechat_ancestor_and_adds_runtime_observation(env, config, archive):
    mind, _, _, _, initial = env
    (_, a), (_, b) = archive
    with mind.engine.db.connect() as conn:
        record = mind._evidence(conn, [a])[0]["record_id"]
    indirect = mind.engine.receive(SourceInput(
        namespace="synthetic", key="excerpt", text="Inherited dial", scope=mind.scope,
        occurred_at=mind.clock(), extract=False), derived_from=[{"record_id": record}])["id"]
    claimed = claim(env, config, evidence_ids=[indirect])
    provenance = claimed["provenance"]
    assert set(provenance["input_source_ids"]) == {initial, indirect, a}
    assert provenance["requires_erasable_storage"] is True
    assert provenance["sensitive_source_ids"] == [a]
    request = produced(env, config, claimed, [b])
    completed = accept_result(mind, config, request, Review())
    assert completed["state"] == "completed" and completed["result"]["verified"] is True
    assert completed["result"]["native_receipt"] == request["result"]["receipt"]
    expected = {initial, indirect, a, b}
    assert set(completed["source_ids"]) == expected
    assert expected <= set(completed["result"]["evidence_ids"])
    for kind in ("artifact-created", "task-result"):
        event, = events(mind, kind)
        assert set(event["input_source_ids"]) == expected
        assert expected <= {ref["source_id"] for ref in event["shown_sources"] if "source_id" in ref}
        assert "inputs_withheld" not in event


def test_wechat_step_receipt_survives_pruning_an_unresolvable_exploration(env, config, archive):
    mind, plans, _, _, initial = env
    (_, a), (_, b) = archive
    planning.decide(env, planning.create(env))
    first = plans.claim("create", "worker")["run"]
    plans.settle(first["id"], first["owner"], first["fence"], state="interrupted",
                 result={"source_ids": [a], "summary": "savedDial", "verified": False})
    plan = plans.read(identifier=first["plan_id"])["plans"][0]
    planning.decide(env, plan)
    Explorations(mind)
    with mind.engine.db.connect(write=True) as conn:
        for i, sid in enumerate(("src_unresolved", initial)):
            data = {"source_id": sid, "result": {"summary": f"priorExploration{i}"}}
            conn.execute("INSERT INTO mind_explorations VALUES(?,?,?,?,?)",
                         (f"explore_{i}", mind.scope.key(), "completed", mind.clock(), json.dumps(data)))
    claimed = dispatch(config, "plan-claim", {"actor": "create", "owner": "next-worker"})
    assert claimed["state"] == "claimed"
    assert claimed["step"]["receipts"][-1]["summary"] == "savedDial"
    assert claimed["provenance"]["sensitive_source_ids"] == [a]
    assert set(claimed["provenance"]["input_source_ids"]) == {initial, a}
    assert "previous_explorations" in claimed["provenance"]["stripped_anomalous_items"]
    assert "priorExploration0" not in json.dumps(claimed) and "priorExploration1" in json.dumps(claimed)
    run = stored(mind, "mind_plan_runs", claimed["run"]["id"])
    assert "src_unresolved" not in json.dumps(run) and b not in run["source_ids"]


@pytest.mark.parametrize("bad", ["unresolved", "deleted", "foreign"])
@pytest.mark.parametrize("required", [True, False])
def test_claim_aborts_on_bad_evidence_but_prunes_only_bad_history(env, config, bad, required):
    mind, _, source, _, initial = env
    sid = "src_missing"
    if bad == "deleted":
        sid = source("retired")
        mind.engine.delete(sid)
    if bad == "foreign":
        sid = mind.engine.receive(SourceInput(namespace="synthetic", key="foreign", text="foreign",
                                              scope=Scope(persona="other"), extract=False))["id"]
    plan = planning.decide(env, planning.create(env))
    # Simulate a persisted reference that can no longer be resolved in this scope.
    with mind.engine.db.connect(write=True) as conn:
        if required:
            plan["evidence"][0]["source_id"] = sid
            plan["goal"] = "invalidPayload"
        else:
            plan["steps"][0]["receipts"].extend([
                {"summary": "invalidPayload", "source_id": sid},
                {"summary": "retainedPayload", "source_id": initial}])
        conn.execute("UPDATE mind_plans SET data=? WHERE id=?", (json.dumps(plan), plan["id"]))
    result = dispatch(config, "plan-claim", {"actor": "create", "owner": "worker"})
    assert "invalidPayload" not in json.dumps(result)
    if required:
        assert result["state"] == "interrupted" and result["reason"] == "creation-anomalous-dependency"
        assert result["provenance"]["anomalous_required_evidence"] is True
        assert "brief" not in result and "run" not in result
    else:
        assert result["state"] == "claimed"
        assert result["provenance"]["input_source_ids"] == [initial]
        assert result["provenance"]["requires_erasable_storage"] is False
        assert "receipts" in result["provenance"]["stripped_anomalous_items"]
        assert result["step"]["receipts"] == [{"summary": "retainedPayload", "source_id": initial}]
        assert sid not in json.dumps(result)


@pytest.mark.parametrize("change", [
    {"executor": "untrusted"}, {"configured_route": "unknown"}, {"thread_id": "ephemeral_creation:other"},
    {"model": ""}, {"exit_code": True}, {"run_id": "other"},
    {"specialists_used": ["raw specialist prose"]}, {"specialists_used": [{"id": "bad!"}]},
    {"gate_receipts": ["passed"]}, {"gate_receipts": [{"verdict": ["raw prose!"]}]},
    {"swarm": {"specialists": ["raw nested prose"], "gates": []}},
    {"swarm": {"specialists": [], "gates": [{"verdict": "passed", "note": "free text!"}]}},
    {"swarm": {"specialists": [], "gates": [], "extra": "bad"}},
])
def test_invalid_swarm_receipts_never_reach_review(env, config, change):
    mind = env[0]
    request = produced(env, config, claim(env, config))
    receipt = request["result"]["receipt"]
    receipt.update(change)
    if "swarm" not in change:
        receipt["swarm"] = {"specialists": receipt["specialists_used"], "gates": receipt["gate_receipts"]}
    review = Review()
    with pytest.raises(Conflict) as error:
        accept_result(mind, config, request, review)
    assert error.value.code == "creation-receipt-incomplete"
    assert not review.inputs and not events(mind, "artifact-created")
    assert stored(mind, "mind_plan_runs", request["run_id"])["state"] == "running"


def test_interrupted_result_after_deletion_releases_executor_without_reintroducing_words(env, config):
    mind, _, source, *_ = env
    sid = source("withdrawn")
    request = produced(env, config, claim(env, config), [sid])
    request["result"].update(state="interrupted", reason="owner-stop")
    request["result"]["receipt"]["summary"] = "withdrawnSummary"
    mind.engine.delete(sid)
    review = Review()
    settled = accept_result(mind, config, request, review)
    assert not review.inputs and settled["state"] == "interrupted" and settled["lease_until"] == 0
    assert settled["result"]["reason"] == "owner-stop"
    assert settled["result"]["native_receipt"]["summary"] == ERASED
    assert not texts_everywhere(mind.engine, "withdrawnSummary")
    assert not events(mind, "task-result")


def test_runtime_delete_during_review_withholds_sensitive_zip_and_text(env, config):
    mind, _, source, *_ = env
    sid = source("runtime-material")
    claimed = claim(env, config)
    assert claimed["provenance"]["sensitive_source_ids"] == []
    request = produced(env, config, claimed)
    request["runtime_source_ids"] = [sid]
    path = Path(request["result"]["receipt"]["workspace"]) / "art_1.zip"
    with zipfile.ZipFile(path, "w") as z:
        z.writestr("privateMember.txt", "test")
    request["result"]["artifacts"].append({
        **fingerprint_file(path, artifact_id="art_1"), "display_name": "privateAlias"})
    settled = accept_result(mind, config, request, Review(lambda: mind.engine.delete(sid)))
    assert settled["state"] == "interrupted" and settled["result"]["verified"] is False
    assert not events(mind, "task-result")
    settle(mind.engine)
    artifacts = events(mind, "artifact-created")
    assert len(artifacts) == 2
    for event in artifacts:
        assert event["inputs_withheld"] == "derived-from-deleted"
        art = event["artifact"]
        assert art["sensitive"] and art["bytes"] > 0 and art["sha256"]
        assert not {"name", "path", "display_name", "members"} & art.keys()
        assert "excerpt" not in art["inspection"]
    for marker in ("privateMember", "privateAlias", "dialExcerpt", "combinedSummary", "combinedReview"):
        assert not texts_everywhere(mind.engine, marker)


def render_receipt(root, source):
    # Two synthetic host captures. Core re-reads the PNG dimensions and fingerprints.
    png = b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=")
    folder = root / ".host-verification"
    folder.mkdir(exist_ok=True)
    checks = []
    for i in range(2):
        aid = f"{source}_render_{i}"
        path = folder / f"{aid}.png"
        path.write_bytes(png)
        checks.append({"image": fingerprint_file(path, artifact_id=aid)})
    return {"source_artifact_id": source, "method": "host-static-browser-v1", "state": "verified",
            "capabilities": {"scripts": False, "network": False, "external_files": False}, "checks": checks}


@pytest.mark.parametrize("deleted", [0, 1], ids=["purge-A", "purge-B"])
def test_targeted_purge_follows_each_artifact_through_renders_versions_and_wishes(env, config, archive, deleted):
    mind, plans, _, _, initial = env
    (_, a), (_, b) = archive
    claimed = claim(env, config, evidence_ids=[a], goal="inheritedGoal", steps=[
        {"id": "make", "actor": "create", "goal": "inheritedStep", "completion": "Dials checked"},
        {"id": "send", "actor": "contact", "depends_on": ["make"], "goal": "Share", "completion": "Seen"}])
    assert claimed["provenance"]["sensitive_source_ids"] == [a]
    request = produced(env, config, claimed, [b])
    result = request["result"]
    root = Path(result["receipt"]["workspace"])
    result["artifacts"] = [
        output(root, 0, "isolatedAlpha", [a]), output(root, 1, "isolatedBeta", [b]),
        {**output(root, 2, "mixedExcerpt"), "source_ids": [a, b], "per_artifact_provenance": False},
        output(root, 3, "ordinaryControl", [initial]),
    ]
    result["host_verification"] = [render_receipt(root, f"art_{i}") for i in range(2)]
    completed = accept_result(mind, config, request, Review())
    assert completed["state"] == "completed" and completed["result"]["verified"] is True
    before = {art["artifact_id"]: art for art in completed["result"]["artifacts"]}
    assert len(before) == 8
    by_id = {e["artifact"]["artifact_id"]: e for e in events(mind, "artifact-created")}
    assert by_id.keys() == before.keys()
    for aid, event in by_id.items():
        parent = event["artifact"]["inspection"].get("source_artifact_id", aid)
        expected = {"art_0": {a}, "art_1": {b}, "art_2": {a, b, initial}, "art_3": {initial}}[parent]
        assert set(event["input_source_ids"]) == set(before[aid]["source_ids"]) == expected
        assert {r["source_id"] for r in event["shown_sources"]} == expected
        assert event["source_id"] == before[aid]["artifact_source_id"]
        if parent != "art_2":
            assert event["text"] != result["summary"] and before[aid]["per_artifact_provenance"] is True
    plan_id = completed["plan_id"]
    plan = plans.read(identifier=plan_id)["plans"][0]
    planning.decide(env, plan, step_id="send", artifact_ids=list(before))
    wish_id, = plans.sync_wishes()
    plan = stored(mind, "mind_plans", plan_id)
    assert plan["evidence"][0]["source_id"] == a
    assert len(plan["steps"][1]["delivery_artifacts"]) == len(before)
    forced = scrub(plan, (), erase=True)
    artifacts = forced["steps"][0]["receipts"][-1]["artifacts"][:4]
    assert len(artifacts) == 4
    assert all(art["inspection"]["excerpt"] == ERASED for art in artifacts)

    cid, sid = archive[deleted]
    lost = {f"art_{deleted}", f"art_{deleted}_render_0", f"art_{deleted}_render_1", "art_2"}
    doomed = erased_sources(mind, sid)
    assert {aid for aid, art in before.items() if art["artifact_source_id"] in doomed} == lost
    task, = events(mind, "task-result")
    assert task["source_id"] in doomed and set(task["input_source_ids"]) == {a, b, initial}
    assert set(dispatch(config, "wechat-archive-purge", {"conv_id": cid})["deleted_source_ids"]) == doomed
    settle(mind.engine)
    again = restart(mind)
    plan = stored(again, "mind_plans", plan_id)
    run = stored(again, "mind_plan_runs", request["run_id"])
    if deleted == 0:
        assert plan["goal"] == plan["steps"][0]["goal"] == ERASED
    else:
        assert plan["goal"] == "inheritedGoal" and plan["steps"][0]["goal"] == "inheritedStep"
    receipt = plan["steps"][0]["receipts"][-1]
    assert run["result"]["summary"] == receipt["summary"] == ERASED
    assert events(again, "task-result")[0]["text"] == ERASED
    with again.engine.db.connect() as conn:
        wish = again._load(conn)["desires"][wish_id]
    copies = [run["result"]["artifacts"], receipt["artifacts"],
              plan["steps"][1]["delivery_artifacts"], wish["delivery_artifacts"]]
    for artifacts in copies:
        assert {art["artifact_id"] for art in artifacts} == before.keys()
        for art in artifacts:
            aid = art["artifact_id"]
            if aid in lost:
                assert "path" not in art
                if "excerpt" in art["inspection"]:
                    assert art["inspection"]["excerpt"] == ERASED
            else:
                for key in ("inspection", "path", "source_ids", "artifact_source_id"):
                    assert art[key] == before[aid][key]
    after = {e["artifact"]["artifact_id"]: e for e in events(again, "artifact-created")}
    assert after.keys() == before.keys()
    for aid, event in after.items():
        node = stored(again, "mind_memory_nodes", aid)
        if aid in lost:
            assert "path" not in node and "path" not in event["artifact"]
        else:
            assert "inputs_withheld" not in event and event == by_id[aid]
            assert node["inspection"] == before[aid]["inspection"]
            assert node["path"] == before[aid]["path"]
    for marker in (("isolatedAlpha", "isolatedBeta")[deleted], "mixedExcerpt", "combinedSummary", "combinedReview"):
        assert not texts_everywhere(again.engine, marker)


def test_lowercase_review_gap_is_visible_but_erasable(env, config):
    mind, plans, source, *_ = env
    sid = source("runtime")
    request = produced(env, config, claim(env, config), [sid])
    run = accept_result(mind, config, request, Review(gap="missingdial"))
    assert run["state"] == "failed"
    assert run["result"]["review_gaps"] == ["missingdial"] and not run["result"]["verification_gaps"]
    plan = plans.read(identifier=run["plan_id"])["plans"][0]
    assert compact_plan(plan)["steps"][0]["receipts"][-1]["verification_gaps"] == ["missingdial"]
    mind.engine.delete(sid)
    settle(mind.engine)
    assert not texts_everywhere(mind.engine, "missingdial")


@pytest.fixture
def pending(env, config):
    a, b = env[2]("first-read"), env[2]("second-read")
    claimed = claim(env, config)
    request = produced(env, config, claimed, [a, b])
    result = request["result"]
    root = Path(result["receipt"]["workspace"])
    result["artifacts"] = [output(root, 0, "first", [a]), output(root, 1, "second", [b])]
    for artifact in result["artifacts"]:
        artifact["sensitive"] = True
    # The host keeps review prose separately and gives recover only the manifest.
    intent = {k: request[k] for k in ("run_id", "owner", "fence")}
    intent.update(plan_id=claimed["plan"]["id"], step_id=claimed["step"]["id"],
                  artifacts=deepcopy(result["artifacts"]), runtime_source_ids=[a, b])
    return request, intent


def recover(mind, *intents):
    plans = AutonomousPlans(restart(mind))
    return plans.recover(workers_stopped=True, pending_review_runs=list(intents))


def expire_and_reclaim(mind, intent, fence):
    rid = intent["run_id"]
    held = recover(mind, intent)
    assert held["still_leased"] == [{"id": rid, "lease_until": stored(mind, "mind_plan_runs", rid)["lease_until"]}]
    assert not held["resumable_reviews"] and not held["recovered"]
    with mind.engine.db.connect(write=True) as conn:
        conn.execute("UPDATE mind_plan_runs SET lease_until=0 WHERE id=?", (rid,))
    report = recover(mind, intent)
    assert report["recovered"] == [rid] and not report["still_leased"]
    auth, = report["resumable_reviews"]
    assert auth == {k: intent[k] for k in ("run_id", "owner", "plan_id", "step_id")} | {"fence": fence + 1}
    saved = stored(mind, "mind_plan_runs", rid)
    assert saved["state"] == "interrupted" and saved["result"]["resume_action"] == "review-existing-artifacts"
    assert saved["result"]["artifacts"] == intent["artifacts"]
    assert saved["result"]["runtime_source_ids"] == intent["runtime_source_ids"]
    return auth


def finish_review(mind, config, request, auth):
    original = deepcopy(request["result"])
    review = Review()
    resumed = {**request, **auth, "resume_review": True}
    settled = accept_result(restart(mind), config, resumed, review)
    assert settled["state"] == "completed" and settled["result"]["verified"] is True
    assert review.inputs == [original]
    assert settled["result"]["produced_at"] == original["produced_at"]
    assert settled["runtime_source_ids"] == original["runtime_source_ids"]
    for current, expected in zip(settled["result"]["artifacts"], original["artifacts"], strict=True):
        for field in ("artifact_id", "bytes", "sha256", "source_ids", "per_artifact_provenance"):
            assert current[field] == expected[field]
    for _ in range(2):
        report = recover(mind)
        assert not report["resumable_reviews"] and not report["completed_needing_backfill"]
        assert len(events(mind, "artifact-created")) == len(original["artifacts"])
        task, = events(mind, "task-result")
        assert task["verified"] is True and task["at"] == original["produced_at"]
        assert_effects(mind, request["run_id"], True)


def test_manifest_before_first_result_and_second_crash_after_reopen(env, config, pending):
    mind = env[0]
    request, intent = pending
    assert not events(mind, "artifact-created")
    auth = expire_and_reclaim(mind, intent, request["fence"])
    with pytest.raises(Conflict, match="fence"):
        accept_result(mind, config, {**request, "resume_review": True}, Review())
    plans = AutonomousPlans(restart(mind))
    args = (auth["run_id"], auth["owner"], auth["fence"])
    before = time.time()
    reopened, _, _ = plans.reopen_for_review(*args)
    assert before + 120 <= reopened["lease_until"] <= time.time() + 120
    renewed = plans.renew(*args)
    assert renewed == {"state": "renewed", "lease_until": reopened["lease_until"]}
    # The host died before replacing the original pre-write fence.
    latest = expire_and_reclaim(mind, intent, auth["fence"])
    finish_review(mind, config, request, latest)


@pytest.mark.parametrize("tamper", ["sha256", "bytes", "manifest", "order", "sources", "isolation", "runtime"])
def test_review_resume_rejects_changed_manifest_before_reopening(env, config, pending, tamper):
    mind = env[0]
    request, intent = pending
    auth = expire_and_reclaim(mind, intent, request["fence"])
    result = deepcopy(request["result"])
    artifacts = result["artifacts"]
    if tamper == "sha256":
        artifacts[0]["sha256"] = "0" * 64
    elif tamper == "bytes":
        artifacts[0]["bytes"] += 1
    elif tamper == "manifest":
        artifacts.pop()
    elif tamper == "order":
        artifacts.reverse()
    elif tamper == "sources":
        artifacts[0]["source_ids"] = artifacts[1]["source_ids"]
    elif tamper == "isolation":
        artifacts[0]["per_artifact_provenance"] = False
    else:
        result["runtime_source_ids"].pop()
    with pytest.raises(Conflict) as error:
        accept_result(mind, config, {**auth, "resume_review": True, "result": result}, Review())
    assert error.value.code == ("creation-dependencies-changed" if tamper in {"sources", "isolation", "runtime"}
                                else "creation-output-changed")
    assert stored(mind, "mind_plan_runs", request["run_id"])["state"] == "interrupted"
    assert not events(mind, "artifact-created") and not events(mind, "task-result")


@pytest.mark.parametrize("failure", ["timeout", "review-slot-busy", "memory-disabled"])
def test_resume_after_committed_interruption_without_host_acknowledgement(env, config, pending, failure):
    mind = env[0]
    request, intent = pending
    if failure == "memory-disabled":
        memory = MemoryContinuity(mind)
        memory.configure({"records": False})
        review = Review()
        interrupted = accept_result(mind, config, request, review)
        memory.configure({"records": True})
        assert interrupted["result"]["waiting_reason"] == "result-memory-disabled"
    elif failure == "review-slot-busy":
        review = Review(Mock(side_effect=ModelAdmissionWait("background-capacity")))
        assert accept_result(mind, config, request, review)["state"] == "waiting"
        interrupted = dispatch(config, "plan-interrupt", {
            **intent, "reason": "completion-review-unavailable", "resumable_review": True})
    else:
        review = Review(Mock(side_effect=TimeoutError("synthetic outage")))
        interrupted = accept_result(mind, config, request, review)
        assert len(review.inputs) > 1
        assert interrupted["result"]["verification_gaps"] == ["completion-review-unavailable"]
    assert all(item == request["result"] for item in review.inputs) and review.inputs
    assert interrupted["state"] == "interrupted" and interrupted["result"]["verified"] is False
    assert interrupted["result"]["resume_action"] == "review-existing-artifacts"
    assert not events(mind, "task-result")
    first, = recover(mind)["resumable_reviews"]
    again, = recover(mind, intent)["resumable_reviews"]
    assert first == again == {k: intent[k] for k in ("run_id", "owner", "fence", "plan_id", "step_id")}
    finish_review(mind, config, request, again)


def test_deleted_runtime_input_prevents_reopening_interrupted_review(env, config, pending):
    mind = env[0]
    request, intent = pending
    auth = expire_and_reclaim(mind, intent, request["fence"])
    a, b = intent["runtime_source_ids"]
    mind.engine.delete(b)
    assert dispatch(config, "deleted-sources", {"source_ids": [a, b]}) == {"deleted": [b]}
    assert not recover(mind, intent)["resumable_reviews"]
    with pytest.raises(Conflict) as error:
        accept_result(mind, config, {**request, **auth, "resume_review": True}, Review())
    assert error.value.code == "creation-anomalous-dependency"
    assert not events(mind, "task-result")


def test_owner_stop_during_review_fences_late_completion_and_disables_recovery(env, config, pending):
    mind = env[0]
    request, intent = pending
    stopped = []

    def stop():
        stopped.append(dispatch(config, "plan-interrupt", {**intent, "reason": "owner-stop"}))

    with pytest.raises(Conflict):
        accept_result(mind, config, request, Review(stop))
    assert len(stopped) == 1 and stopped[0]["state"] == "interrupted"
    assert stored(mind, "mind_plan_runs", request["run_id"])["result"]["reason"] == "owner-stop"
    for _ in range(2):
        assert not recover(mind, intent)["resumable_reviews"]
    assert not events(mind, "artifact-created") and not events(mind, "task-result")


def assert_effects(mind, rid, verified):
    run = stored(mind, "mind_plan_runs", rid)
    task, = events(mind, "task-result")
    assert task["id"] == rid + ":result" and task["verified"] is verified
    assert task["task_id"] == rid and task["plan_id"] == run["plan_id"]
    with mind.engine.db.connect() as conn:
        action, = conn.execute("SELECT data FROM mind_action_events WHERE kind='creation-result'").fetchall()
        assert json.loads(action[0])["run_id"] == rid
        assert json.loads(action[0])["evidence_ids"] == [task["source_id"]]
        records = conn.execute("SELECT identifier,use_key FROM mind_reinforcement WHERE origin='verified_task'").fetchall()
        expected = [(run["decision"]["evidence"][0]["record_id"], run["plan_id"])] if verified else []
        assert [tuple(row) for row in records] == expected


def interest_strength(mind):
    with mind.engine.db.connect() as conn:
        row, = conn.execute("SELECT data FROM mind_interests").fetchall()
        return json.loads(row[0])["strength"]


@pytest.mark.parametrize("verified", [True, False], ids=["completed", "failed"])
@pytest.mark.parametrize("crash", ["before-result", "after-result"])
def test_recovery_commits_only_missing_effects_once(env, config, monkeypatch, verified, crash):
    mind = env[0]
    request = produced(env, config, claim(env, config))
    rid = request["run_id"]
    review = Review(gap=None if verified else "unfinished")
    with mind.engine.db.connect(write=True) as conn:
        play.from_chat(conn, mind, ["clock"])
    strength = interest_strength(mind)
    record = Mock(wraps=reinforcement.record)
    activity = Mock(wraps=play.after_activity)
    monkeypatch.setattr(reinforcement, "record", record)
    monkeypatch.setattr(play, "after_activity", activity)
    ingest, emit = MemoryContinuity.ingest, ActionEvents.emit

    def fail_ingest(self, event):
        if event["kind"] == "task-result":
            raise RuntimeError("before-result")
        return ingest(self, event)

    def fail_emit(self, conn, kind, key, data, **kwargs):
        result = emit(self, conn, kind, key, data, **kwargs)
        if kind == "creation-result":
            raise RuntimeError("after-result")
        return result

    with monkeypatch.context() as fault:
        if crash == "before-result":
            fault.setattr(MemoryContinuity, "ingest", fail_ingest)
        else:
            fault.setattr(ActionEvents, "emit", fail_emit)
        with pytest.raises(RuntimeError, match=crash):
            accept_result(mind, config, request, review)
    saved = stored(mind, "mind_plan_runs", rid)
    assert saved["state"] == ("completed" if verified else "failed")
    assert saved["post_settle_effects_applied"] is False
    assert len(events(mind, "artifact-created")) == 1
    assert len(events(mind, "task-result")) == int(crash == "after-result")
    with mind.engine.db.connect() as conn:
        assert not conn.execute("SELECT 1 FROM mind_action_events WHERE kind='creation-result'").fetchone()
        assert not conn.execute("SELECT 1 FROM mind_reinforcement WHERE origin='verified_task'").fetchone()
    assert record.call_count == int(verified and crash == "after-result")
    assert activity.call_count == 0 and interest_strength(mind) == strength
    for attempt in (1, 2):
        again = restart(mind)
        report = AutonomousPlans(again).recover(workers_stopped=True)
        assert report["completed_needing_backfill"] == ([rid] if verified and attempt == 1 else [])
        assert not report["resumable_reviews"]
        assert stored(again, "mind_plan_runs", rid)["post_settle_effects_applied"] is True
        assert_effects(again, rid, verified)
        assert record.call_count == (1 + int(crash == "after-result") if verified else 0)
        assert activity.call_count == int(verified)
        assert interest_strength(again) == strength + (play.TOUCH if verified else 0)


def test_legacy_completed_run_with_existing_result_never_replays_effects(env, config, monkeypatch):
    mind = env[0]
    request = produced(env, config, claim(env, config))
    rid = request["run_id"]
    completed = accept_result(mind, config, request, Review())
    assert completed["post_settle_effects_applied"] is True
    assert_effects(mind, rid, True)
    with mind.engine.db.connect(write=True) as conn:
        conn.execute("UPDATE mind_plan_runs SET data=json_remove(data,'$.post_settle_effects_applied') WHERE id=?",
                     (rid,))
    activity = Mock(wraps=play.after_activity)
    record = Mock(wraps=reinforcement.record)
    monkeypatch.setattr(play, "after_activity", activity)
    monkeypatch.setattr(reinforcement, "record", record)
    for _ in range(2):
        assert not recover(mind)["completed_needing_backfill"]
        assert "post_settle_effects_applied" not in stored(mind, "mind_plan_runs", rid)
        assert_effects(mind, rid, True)
    activity.assert_not_called()
    record.assert_not_called()

