"""Synthetic end-to-end regressions for background work and memory reads."""
import json
import sqlite3
from contextlib import closing
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import httpx
import pytest
import test_evidence_refs as document_refs
import test_evidence_refs_tables as table_refs
from test_event_graph import (
    system as system,  # noqa: PLC0414 - re-export pytest fixture
)
from test_exploration_runs import FINDINGS, exploration_world
from test_kin_mind import setup as setup  # noqa: PLC0414 - re-export pytest fixture
from test_person_impressions import FakeProvider, person_a, person_b
from test_person_impressions import (
    world as world,  # noqa: PLC0414 - re-export pytest fixture
)

from eventmem.core import Engine, local_embedding, retrieval, transfer
from eventmem.core.db import Conflict, Missing, dumps, unrecorded
from eventmem.core.jobs import Worker
from eventmem.core.models import RecallRequest, RecordInput, RevisionInput, Scope
from eventmem.core.providers import Providers
from eventmem.core.read_policy import ReadPolicy
from eventmem.core.reading import read_segment
from kin_mind import (
    evidence_refs,
    lifecycle,
    maintenance,
    model_config,
    person_impressions,
)
from kin_mind.actions import ActionEvents
from kin_mind.adaptive_recall import AdaptiveRecall, RecallRanking
from kin_mind.context import Contexts
from kin_mind.dsh_executor import _wechat_receipt
from kin_mind.exploration import Explorations
from kin_mind.memory import MemoryContinuity
from kin_mind.state import DesireChange


@pytest.mark.parametrize("kind,action", [
    ("diary", "correct"), ("summary", "retract"), ("portrait", "replace"),
    ("self_narrative", "correct"), ("prediction", "retract"),
])
def test_narrative_loses_its_evidence_during_generation(tmp_path, monkeypatch, kind, action):
    engine = Engine(tmp_path)
    ids = [engine.add_record(RecordInput(kind="fact", content=word), word)["id"]
           for word in ("first", "second", "replacement")]

    def generate(self, role, instruction, payload):
        assert {r["id"] for r in payload["records"]} == set(ids)
        engine.revise(ids[1], RevisionInput(
            action=action, command_id="changed", expected_revision=1,
            content="new" if action == "correct" else None,
            replacement_id=ids[2] if action == "replace" else None))
        return {"content": "obsolete", "evidence_ids": ids[:2]}

    monkeypatch.setattr(Providers, "json", generate)
    jid = engine.enqueue(kind, {"scope": Scope().model_dump()}, "generate", priority=1)
    assert Worker(engine).run_once()
    with engine.db.connect() as conn:
        row = conn.execute("SELECT state,error FROM jobs WHERE id=?", (jid,)).fetchone()
        assert row["state"] == "retry" and "evidence changed" in row["error"], dict(row)
        assert not conn.execute("SELECT 1 FROM records WHERE kind=?", (kind,)).fetchone()


@pytest.mark.parametrize("days", [0, 30])
def test_compact_preserves_document_and_table_undo(setup, days):
    mind, _, clock = setup
    memory = MemoryContinuity(mind)
    document_refs.legacy(mind, clock)
    table_refs.legacy(mind, memory)
    before = document_refs.without_revision(document_refs.stored(mind)[1])
    tables = table_refs.every_table(mind)
    archives = {name: document_refs.table(mind, name) for name, _ in evidence_refs.SECTIONS.values()}
    evidence_refs.run(mind, apply=True)
    kept = document_refs.originals(mind)
    assert kept > 3
    clock[0] += timedelta(days=days)
    if days:
        with mind.engine.db.connect(write=True) as conn:
            conn.execute("DROP TABLE mind_evidence_ref_marks")
    assert maintenance.compact_db(mind)["steps"]["evidence_ref_originals_cleared"] == 0
    assert document_refs.originals(mind) == kept
    evidence_refs.run(mind, apply=True, undo=True)
    final = json.loads(document_refs.stored(mind)[1])
    moved = document_refs.table(mind, "mind_concern_archive")
    assert moved and final.pop("concern_archive") == {"count": len(moved)}
    final["concerns"].update({key: json.loads(raw) for key, raw in moved.items()})
    assert document_refs.without_revision(dumps(final)) == before
    assert table_refs.every_table(mind) == tables
    assert {name: document_refs.table(mind, name) for name in archives} == archives


def test_compact_keeps_opaque_replay_and_blob_and_releases_writer(system, monkeypatch):
    mind, _, source, clock = system
    engine = mind.engine
    blob = engine.db.blob(b"synthetic")
    rid = engine.add_record(RecordInput(kind="fact", scope=mind.scope, content="locator",
                                        locator={"blob": blob}), "standalone")["id"]
    with engine.db.connect(write=True) as conn:
        for i in range(205):
            engine._insert(conn, RecordInput(kind="fact", scope=mind.scope, content=f"item {i}"))
        conn.execute("DELETE FROM search")
        conn.execute("INSERT INTO search(rowid,id,tokens) VALUES(9999,'unlinked','obsolete')")
        original = conn.execute("SELECT result FROM commands WHERE id=?", (mind._key("initialize"),)).fetchone()[0]
    clock[0] += timedelta(days=30)
    tokenize = maintenance.tokenize
    observed = []

    def outside_writer(text):
        if text in {" item 1", " item 204"}:
            with closing(sqlite3.connect(engine.db.path, timeout=0)) as check:
                check.execute("BEGIN IMMEDIATE")
                observed.append(check.execute("SELECT count(*) FROM search").fetchone()[0])
        return tokenize(text)

    monkeypatch.setattr(maintenance, "tokenize", outside_writer)
    assert maintenance.compact_db(mind)["steps"]["fts_rebuilt"] >= 205
    assert observed == [1, 201]
    with engine.db.connect(write=True) as conn:
        conn.execute("UPDATE records SET data=json_remove(data,'$.locator') WHERE id=?", (rid,))
        assert blob in transfer._referenced_blobs(conn)
        assert not conn.execute("SELECT 1 FROM search WHERE id='unlinked'").fetchone()
    assert mind.initialize(agent_version="fixture-v1", evidence_ids=[source("retry")]) == json.loads(original)


@pytest.mark.parametrize("kind", ["wish-review", "idle-review"])
def test_pending_and_queued_progress_independently(system, kind):
    mind, _, source, _ = system
    actions = ActionEvents(mind)
    data = {"evidence_ids": [source("trigger")], "agent_version": "fixture-v1"}
    states = ["running"] * 16 + ["complete", "superseded", "failed", "canceled", "quarantined", "needs-repair", None]
    with mind.engine.db.connect(write=True) as conn:
        ids = [actions.emit(conn, kind, n, {**data, "job_id": str(n)}) for n in range(len(states))]
        conn.execute("UPDATE mind_action_events SET state='queued',created_at='2000-01-01'")
        pending = actions.emit(conn, kind, "new", data)
    jobs = SimpleNamespace(
        enqueue=lambda *args, **kwargs: {"id": "new"},
        status=lambda jid: [] if jid == "new" or not states[int(jid)] else {"state": states[int(jid)]})
    actions.drain(jobs)
    with mind.engine.db.connect() as conn:
        after = dict(conn.execute("SELECT id,state FROM mind_action_events"))
        assert [after[i] for i in ids] == ["queued"] * 16 + ["complete", "superseded"] + ["needs-review"] * 5
        assert after[pending] == "needs-review"
        assert conn.execute("SELECT json_extract(data,'$.job_id') FROM mind_action_events WHERE id=?",
                            (pending,)).fetchone()[0] == "new"


def digest_row(conn, mind, identifier, state="dirty", **data):
    conn.execute("INSERT INTO mind_event_digests(scope,event_id,state,generation,dirty_at,due_at,data) "
                 "VALUES(?,?,?,1,?,0,?)", (mind.scope.key(), identifier, state, mind.clock(), dumps(data)))


def test_digest_priority_busy_head_and_failed_retry_tail(system):
    mind, memory, _, clock = system
    memory.configure({"event_lifecycle": True})
    with mind.engine.db.connect(write=True) as conn:
        for n in range(40):
            identifier = f"low-{n:02d}"
            digest_row(conn, mind, identifier, dirty_reason="historical-backfill")
            if n < 20:
                jid = mind.engine.enqueue("event_digest", {"scope": mind.scope.model_dump(), "event_id": identifier},
                                          f"busy-{n}", conn=conn)
                conn.execute("UPDATE jobs SET state=? WHERE id=?",
                             (["waiting_config", "running", "pending", "retry"][n % 4], jid))
        clock[0] += timedelta(minutes=1)
        digest_row(conn, mind, "urgent", dirty_reason="source-revision")
        lifecycle.schedule(mind.engine, conn, mind.clock())
        assert conn.execute("SELECT count(*) FROM jobs WHERE kind='event_digest'").fetchone()[0] == 40
        assert conn.execute("SELECT priority FROM jobs WHERE json_extract(payload,'$.event_id')='urgent'").fetchone()[0] == 20
        for n in range(50):
            digest_row(conn, mind, f"exhausted-{n}", "failed", failed_retries=lifecycle.DIGEST_RETRY_LIMIT)
            digest_row(conn, mind, f"cooling-{n}", "failed", failed_at=mind.clock())
        digest_row(conn, mind, "eligible", "failed")
        assert lifecycle.retry_failed(conn, mind.scope.key(), mind.clock()) == ["eligible"]


def test_digest_wait_cancel_and_generation(system):
    mind, memory, _, _ = system
    memory.configure({"event_lifecycle": True})
    worker = Worker(mind.engine)
    with mind.engine.db.connect(write=True) as conn:
        for name in ("cancel", "newer", "ready", "config"):
            digest_row(conn, mind, name)
        lifecycle.schedule(mind.engine, conn, mind.clock())
        jobs = {json.loads(r["payload"])["event_id"]: r for r in conn.execute("SELECT * FROM jobs WHERE kind='event_digest'")}
        conn.execute("UPDATE jobs SET updated_at='old'")
        conn.execute("UPDATE mind_event_digests SET state='refreshing'")
        conn.execute("UPDATE mind_event_digests SET generation=2 WHERE event_id IN ('newer','ready')")
        conn.execute("UPDATE mind_event_digests SET state='ready' WHERE event_id='ready'")
        conn.execute("UPDATE jobs SET state='waiting_config' WHERE id=?", (jobs["config"]["id"],))
        worker.settled(conn, jobs["config"], "waiting_config", "missing")
    for name in ("cancel", "newer", "ready"):
        worker.control(jobs[name]["id"], "cancel")
    # Even a claimed worker that reaches preparation after the cancel cannot
    # resurrect this digest as refreshing.
    worker.prepare(dict(jobs["cancel"]))
    assert not lifecycle.EventLifecycle(mind).read("cancel")["pending"]
    with mind.engine.db.connect(write=True) as conn:
        lifecycle.schedule(mind.engine, conn, mind.clock())
        assert dict(conn.execute("SELECT event_id,state FROM mind_event_digests")) == {
            "cancel": "canceled", "newer": "refreshing", "ready": "ready", "config": "dirty"}
        assert conn.execute("SELECT COUNT(*) FROM jobs WHERE kind='event_digest'").fetchone()[0] == 4
        assert conn.execute("SELECT updated_at FROM jobs WHERE id=?", (jobs["cancel"]["id"],)).fetchone()[0] != "old"


def test_temperature_cleanup_and_missing_config_and_digest(system):
    mind, memory, source, _ = system
    service = lifecycle.EventLifecycle(mind)
    event = table_refs.node(memory, "synthetic", [source("event")], kind="event")
    with mind.engine.db.connect(write=True) as conn:
        conn.execute("DELETE FROM mind_memory_config")
        conn.execute("DELETE FROM mind_event_digests")
    assert service.status()["shadow_days"] == 0
    with pytest.raises(Conflict, match="no longer scheduled"):
        service.prepare_digest(event["id"], provider=object())
    memory.configure({"temperature_shadow": True})
    apply = service.prepare_temperature()
    with mind.engine.db.connect(write=True) as conn:
        conn.execute("UPDATE mind_graph_nodes SET state='merged'")
        conn.execute("UPDATE records SET deleted=1 WHERE rowid=1")
        conn.execute("UPDATE records SET status='superseded' WHERE rowid=2")
        apply(conn)
        assert not conn.execute("SELECT 1 FROM mind_memory_temperature").fetchone()


@pytest.mark.parametrize("taken_over", [False, True])
def test_exploration_releases_only_own_claim_and_keeps_all_targets(tmp_path, taken_over):
    engine, mind, sid = exploration_world(tmp_path)
    observed = []

    def runner(command, topic, directory, **options):
        view = mind.read()
        did = view["desires"][0]["id"]
        mind.manage_desire(DesireChange(command_id="edit", agent_version="test-v1",
                                      expected_revision=view["revision"], evidence_ids=[sid],
                                      action="update", desire_id=did, content="updated question", reason="revision"))
        if taken_over:
            with engine.db.connect(write=True) as conn:
                conn.execute("UPDATE mind_explorations SET state='interrupted'")
                conn.execute("INSERT INTO mind_explorations SELECT 'next',scope,'running',?,data "
                             "FROM mind_explorations WHERE id=?", (mind.clock(), directory.name))
        receipt = _wechat_receipt({
            "locator": "wechat://event/wxev_first", "at": mind.clock(),
            "text": "wxconv_first " + "detail " * 5000 + " wxconv_last wxev_last",
        }, {"execution_id": directory.name, "attempt": 1})
        from kin_mind.wechat_archive import service
        store = service._archive(engine.db.root)
        with store._connect() as db:
            for suffix in ("first", "last"):
                cid = "wxconv_" + suffix
                db.execute("""INSERT INTO wx_conversations(internal_id,platform_key,display_name,kind,tier)
                              VALUES(?,?,?,'group','memory')""", (cid, suffix, suffix))
                db.execute("""INSERT INTO wx_events(id,conv_id,title,summary,conv_ids_json)
                              VALUES(?,?,'fixture','sample',?)""", ("wxev_" + suffix, cid, dumps([cid])))
        receipt["source_ids"] = service.observe(engine, mind.scope, {
            "event_id": "wxev_first", "event_ids": ["wxev_last"], "conv_ids": ["wxconv_first", "wxconv_last"]
        })["source_ids"]
        observed.append(receipt)
        return {"state": "complete", "result": FINDINGS, "wechat_observations": [receipt]}

    result = Explorations(mind).run(None, tmp_path / "jobs", "test-v1", runner=runner)
    assert result["state"] == "complete", result.get("error")
    receipt, = observed
    assert "wxconv_last" not in receipt["excerpt"]
    assert set(receipt["targets"]) == {"wxev_first", "wxconv_first", "wxev_last", "wxconv_last"}
    assert result["observation_ids"] == receipt["source_ids"] and len(result["observation_ids"]) == 1
    assert set(result["observation_ids"]) <= {ref.get("source_id") for ref in engine.source(result["source_id"])["derived_from"]}
    wish = mind.read()["desires"][0]
    assert wish["content"] == "updated question"
    assert wish["status"] == ("in_progress" if taken_over else "wanted")
    with engine.db.connect() as conn:
        stored = json.loads(conn.execute("SELECT data FROM sources WHERE namespace='kin-wechat-observation' AND id=?",
                                         (result["observation_ids"][0],)).fetchone()[0])
    assert set(stored["metadata"]["targets"]) == {"wxev_first", "wxconv_first", "wxev_last", "wxconv_last"}


def test_adaptive_overviews_share_policy_and_missing_neighbor_is_skipped(system, monkeypatch):
    mind, _, source, _ = system
    source("violet")
    contexts = Contexts(mind)
    policy = ReadPolicy.load(mind.engine, mind.scope, "experience_recall")
    recall = AdaptiveRecall(contexts)
    seen = []
    disappeared = []
    overview = contexts._overviews
    get = mind.engine._get

    def batch(items, policy):
        seen.append(policy)
        return overview(items, policy)

    def rank(provider, payload, deadline, info):
        if payload["round"] == 1:
            def deleted(conn, rid):
                # It was still present at selection and disappeared before expansion.
                value = get(conn, rid)
                def missing(conn, key):
                    if key == rid:
                        disappeared.append(key)
                        raise Missing(key)
                    return get(conn, key)
                monkeypatch.setattr(mind.engine, "_get", missing)
                return value
            monkeypatch.setattr(mind.engine, "_get", deleted)
            return RecallRanking(ids=["c1"], followups=[{"candidate_id": "c1"}]), {}
        return RecallRanking(), {}

    monkeypatch.setattr(contexts, "_overviews", batch)
    monkeypatch.setattr(recall, "_rank", rank)
    _, info = recall.collect("violet", mode="deep", allow_model=True, provider=object(), policy=policy)
    assert info["rounds"] == 2
    assert disappeared
    assert seen and all(item is policy for item in seen)
    assert "rerank:Missing" not in info["degraded_reasons"]


@pytest.mark.parametrize("receipt", [False, True])
def test_nonrecording_build_has_no_delivery_or_session(system, receipt):
    mind, memory, source, _ = system
    memory.configure({"adaptive_recall": True, "temperature_shadow": True})
    source("newsearch")
    contexts = Contexts(mind)
    with mind.engine.db.connect() as conn:
        before = conn.execute("SELECT COUNT(*) FROM metrics").fetchone()[0]
    packed = contexts.build("newsearch", session="look", event_id="read", receipt_mode=receipt, record=False,
                            mode="deep" if receipt else "light")
    assert packed["covered_ids"] and "injection" not in packed and "delivery_state" not in packed
    with mind.engine.db.connect() as conn:
        assert not conn.execute("SELECT 1 FROM mind_context_windows WHERE session='look'").fetchone()
        assert conn.execute("SELECT COUNT(*) FROM metrics").fetchone()[0] == before


def test_empty_render_marks_nothing_seen(system, monkeypatch):
    mind, _, source, _ = system
    source("syntheticquery")
    contexts = Contexts(mind)
    pack = contexts.pack

    def oversized(*args, **kwargs):
        result = pack(*args, **kwargs)
        assert result["covered_ids"]
        result["budget_text"] = "large " * 20000
        return result

    monkeypatch.setattr(contexts, "pack", oversized)
    result = contexts.build("syntheticquery", session="tiny")
    assert result["rendered_text"] == "" and result["covered_ids"] == []
    assert contexts.window("tiny")["seen"] == {}


def test_filtered_context_reads_and_unrecorded_sessions(system, monkeypatch):
    mind, _, _, _ = system
    engine = mind.engine
    for kind in ("fact", "preference"):
        engine.add_record(RecordInput(scope=mind.scope, kind=kind, content="scopefilter"), kind)
    connect = engine.db.connect

    def readonly(write=False):
        assert not write
        return connect()

    monkeypatch.setattr(engine.db, "connect", readonly)
    def read(**kwargs):
        return engine.recall(RecallRequest(scope=mind.scope, query="scopefilter", session="test", **kwargs),
                             record=False)["items"]
    assert read()
    assert [item["kind"] for item in read(kinds=["fact"])] == ["fact"]
    assert len(read(limit=1)) == 1
    assert read(at="2001-01-01T00:00:00Z") == []
    assert read(known_at="2001-01-01T00:00:00Z") == []
    with unrecorded():
        assert engine.recall(RecallRequest(scope=mind.scope, query="scopefilter", session="test", limit=20))["items"]
    with connect() as conn:
        assert conn.execute("SELECT COUNT(*) FROM sessions").fetchone()[0] == 0


def test_deep_and_followup_fts_keep_active_history_and_replacements(tmp_path, monkeypatch):
    engine = Engine(tmp_path)
    with engine.db.connect(write=True) as conn:
        for _ in range(245):
            engine._insert(conn, RecordInput(kind="fact", content="matchword", status="retracted"))
        current = engine._insert(conn, RecordInput(kind="fact", content="matchword " + "extra " * 100))
        for _ in range(50):
            engine._insert(conn, RecordInput(kind="fact", content="previousword " + "extra " * 100))
        old = engine._insert(conn, RecordInput(kind="fact", content="previousword"))
        replacement = engine._insert(conn, RecordInput(kind="fact", content="newword"))
    engine.revise(old["id"], RevisionInput(command_id="replace", action="replace", expected_revision=1,
                                          replacement_id=replacement["id"]))
    monkeypatch.setattr(retrieval, "deep_inputs", lambda *args: {
        "vector": None, "visual": None, "followups": ["matchword"]})
    with unrecorded():
        docs, trace, _ = retrieval.candidates(engine, RecallRequest(query="matchword", mode="deep"))
        assert current["id"] in [r["id"] for r in docs]
        assert trace["channels"]["followup_1"][0] == current["id"]
        historic, _, _ = retrieval.candidates(engine, RecallRequest(query="matchword", mode="deep", history=True))
        assert any(r["status"] == "retracted" for r in historic)
        docs, _, _ = retrieval.candidates(engine, RecallRequest(query="previousword", mode="deep"))
        assert replacement["id"] in [r["id"] for r in docs]


def test_graph_pagination_ties_and_filtered_lookahead(system, monkeypatch):
    _, memory, source, _ = system
    sid = source("nodes")
    ids = sorted((table_refs.node(memory, f"key-{i}", [sid])["id"] for i in range(7)), reverse=True)
    graph = memory.graph
    visible = graph.visible
    checked = []

    def filtered(conn, values, policy):
        checked.extend(v["id"] for v in values)
        return [v for v in visible(conn, values, policy) if v["id"] != ids[0]]

    monkeypatch.setattr(graph, "visible", filtered)
    cursor, result = 0, []
    while cursor is not None:
        page = graph.read(limit=2, cursor=cursor)
        result.extend(n["id"] for n in page["nodes"])
        cursor = page["cursor"]
    assert checked == ids
    assert result == ids[1:]


def test_tiny_segment_and_empty_search(tmp_path):
    engine = Engine(tmp_path)
    rid = engine.add_record(RecordInput(kind="fact", content="🪐 orbit"), "planet")["id"]
    with pytest.raises(ValueError, match="budget"):
        read_segment(engine, rid, session="small", budget=1)
    with engine.db.connect() as conn:
        assert not conn.execute("SELECT 1 FROM sessions").fetchone()
    assert engine.list_records(Scope(), query="！！！") == {"items": [], "cursor": None}


@pytest.mark.parametrize("service", ["memorypalace-embedding", "foreign", None])
def test_embedding_rechecks_service_after_rotation(tmp_path, monkeypatch, service):
    before = local_embedding.token(tmp_path)
    headers = []
    def health(request):
        headers.append(request.headers["Authorization"])
        if len(headers) == 1:
            (tmp_path / "embedding-token").unlink()
            local_embedding.token(tmp_path)
            return httpx.Response(401)
        return httpx.Response(200, json={"service": service}) if service else httpx.Response(401)
    client = httpx.Client
    monkeypatch.setattr(httpx, "Client", lambda **kw: client(transport=httpx.MockTransport(health), **kw))
    args = (tmp_path, "http://127.0.0.1:8321/v1", local_embedding.MODEL)
    if service == "memorypalace-embedding":
        assert local_embedding.ensure_started(*args) == local_embedding.token(tmp_path) != before
    else:
        with pytest.raises(local_embedding.LocalEmbeddingUnavailable):
            local_embedding.ensure_started(*args)
    assert headers == ["Bearer " + before, "Bearer " + local_embedding.token(tmp_path)]


def test_describe_reserved_path_readonly_and_closed(tmp_path, monkeypatch):
    root = tmp_path / "db?# %"
    engine = Engine(root)
    engine.settings("models", {"query": {"endpoint": "https://example.invalid", "model": "synthetic"}})
    opened = []
    connect = sqlite3.connect
    def observe(*args, **kwargs):
        conn = connect(*args, **kwargs)
        opened.append(conn)
        return conn
    monkeypatch.setattr(sqlite3, "connect", observe)
    assert model_config.describe(root, tmp_path / "absent")["memoryQuery"]["model"] == "synthetic"
    with pytest.raises(sqlite3.ProgrammingError):
        opened[0].execute("SELECT 1")


@pytest.mark.parametrize("thinking", [True, False])
def test_anthropic_thinking_temperature(tmp_path, monkeypatch, thinking):
    provider = Providers(Engine(tmp_path))
    monkeypatch.setattr(provider, "role", lambda role: SimpleNamespace(protocol="anthropic", model="example"))
    monkeypatch.setattr(provider, "thinks", lambda *args: thinking)
    def capture(role, route, *, json_):
        if thinking:
            assert json_["thinking"]["type"] == "enabled" and "temperature" not in json_
        else:
            assert json_["temperature"] == 0
        return {"content": [{"type": "text", "text": '{"ok":true}'}]}
    monkeypatch.setattr(provider, "request", capture)
    assert provider._json_once("query", "synthetic", {}) == {"ok": True}


@pytest.mark.parametrize("case", ["other-speakers", "dialogue-budget", "record-budget"])
def test_incremental_impressions_resume_until_every_matching_item_is_shown(world, case, monkeypatch):
    mind, clock = world["mind"], world["clock"]
    clock[0] = datetime.now(timezone.utc)
    provider = FakeProvider(lambda *_: {"no_change": True, "upserts": [], "retire_ids": []})
    world["add_turn"]("initial", "start")
    assert person_impressions.run(mind, provider, person_id=person_a)["model_calls"] == 1
    provider.calls.clear()
    monkeypatch.setattr(person_impressions, "INPUT_TOKEN_CAP", 1100)
    clock[0] += timedelta(hours=1)
    if case == "other-speakers":
        for index in range(120):
            world["add_turn"](f"other-{index}", "other dialogue", speaker=person_b)
        wanted = [world["add_turn"]("tail", "the real tail")]
    elif case == "dialogue-budget":
        wanted = [world["add_turn"](f"dialogue-{index}", "piece " * 70) for index in range(15)]
    else:
        sid = world["add_source"]("shared", "records")
        wanted = [world["add_record"]("fact", f"record {index}", "piece " * 60, source_ids=[sid])
                  for index in range(15)]
        with mind.engine.db.connect(write=True) as conn:
            conn.execute("UPDATE records SET updated_at=? WHERE kind='fact'", (mind.clock(),))
    with mind.engine.db.connect(write=True) as conn:
        person_impressions.mark_dirty(conn, mind.scope.key(), person_a, immediate=True)
    # With the offline UTF-8 byte counter, a page can hold just one item.
    # Ingest also adds one source record per turn.
    for _ in range(2 * len(wanted) + 2):
        outcome = person_impressions.run(mind, provider)
        assert not outcome["failed"]
        with mind.engine.db.connect() as conn:
            if not conn.execute("SELECT dirty FROM mind_person_impressions WHERE person_id=?", (person_a,)).fetchone()[0]:
                break
        clock[0] += timedelta(hours=7)
    else:
        pytest.fail("refresh did not finish")
    seen = []
    for call in provider.calls:
        payload = call["context"]
        assert retrieval.tokens(dumps(payload)) <= 1100
        seen.extend(t["source_id"] for t in payload.get("dialogue_turns", []))
        if case == "record-budget":
            seen.extend(r["record_id"] for r in payload.get("memory_records", []) if r["kind"] == "fact")
    assert sorted(seen) == sorted(wanted)
    if case != "other-speakers":
        assert len(provider.calls) > 1


def test_cold_sample_tail_is_still_due_after_an_empty_urgent_check(world, monkeypatch):
    mind, clock = world["mind"], world["clock"]
    monkeypatch.setattr(person_impressions, "INPUT_TOKEN_CAP", 1150)
    provider = FakeProvider(lambda *_: {"no_change": True, "upserts": [], "retire_ids": []})
    turns = {world["add_turn"](f"seed-{n}", "seed " * 70) for n in range(12)}
    sid = world["add_source"]("source", "facts")
    facts = {world["add_record"]("fact", f"seed {n}", "detail " * 70, source_ids=[sid]) for n in range(10)}
    assert person_impressions.run(mind, provider, person_id=person_a, force=True, max_batches=1)["model_calls"] == 1
    with mind.engine.db.connect(write=True) as conn:
        person_impressions.mark_dirty(conn, mind.scope.key(), person_a, immediate=True)
    assert person_impressions.run(mind, provider)["model_calls"] == 0
    for _ in range(2 * len(turns) + len(facts) + 2):
        clock[0] += timedelta(hours=7)
        if not person_impressions.due(mind):
            break
        assert not person_impressions.run(mind, provider)["failed"]
    assert not person_impressions.due(mind)
    with mind.engine.db.connect() as conn:
        assert not conn.execute("SELECT 1 FROM mind_person_impressions WHERE dirty=1").fetchone()
    assert turns <= {t["source_id"] for c in provider.calls for t in c["context"].get("dialogue_turns", [])}
    assert facts <= {r["record_id"] for c in provider.calls for r in c["context"].get("memory_records", [])}



@pytest.mark.parametrize("invalid", [False, True])
def test_narrative_rejects_changed_uncited_input_and_mixed_invalid_citations(tmp_path, monkeypatch, invalid):
    engine = Engine(tmp_path)
    first, second = [engine.add_record(RecordInput(kind="fact", content=word), word)["id"]
                     for word in ("first", "second")]

    def generate(self, role, instruction, payload):
        assert {r["id"] for r in payload["records"]} == {first, second}
        if not invalid:
            engine.revise(first, RevisionInput(action="retract", command_id="withdraw", expected_revision=1))
        return {"content": "first and second", "evidence_ids": [second, "unknown"] if invalid else [second]}

    monkeypatch.setattr(Providers, "json", generate)
    jid = engine.enqueue("summary", {"scope": Scope().model_dump()}, "generate", priority=1)
    assert Worker(engine).run_once()
    with engine.db.connect() as conn:
        job = conn.execute("SELECT state,error FROM jobs WHERE id=?", (jid,)).fetchone()
        assert ("unknown evidence" if invalid else "evidence changed") in job["error"]
        assert not conn.execute("SELECT 1 FROM records WHERE kind='summary'").fetchone()


def test_query_only_fastmcp_recall_uses_context(tmp_path):
    import asyncio

    from eventmem.core.mcp import create_mcp
    from eventmem.core.models import SourceInput
    from kin_mind.state import Mind

    engine = Engine(tmp_path)
    mind = Mind(engine, Scope())
    sid = engine.receive(SourceInput(namespace="synthetic", key="setup", text="sample"))["id"]
    mind.initialize(agent_version="test-v1", evidence_ids=[sid])
    memory = MemoryContinuity(mind)
    memory.configure({"context": True, "records": True, "graph": True, "graph_recall": True})
    node = table_refs.node(memory, "syntheticneedle", [sid], kind="event")
    engine.add_record(RecordInput(kind="fact", content="syntheticneedle"), "fact")
    server = create_mcp(engine)

    def recall(**kwargs):
        response = asyncio.run(server.call_tool("recall_memory", {"request": {"query": "syntheticneedle", **kwargs}}))
        return response[1] if isinstance(response, tuple) else json.loads(response[0].text)

    result = recall()
    assert result["index"] == result["items"] and node["id"] in result["text"]
    assert "index" not in recall(limit=20)


@pytest.mark.parametrize("original", [True, False])
def test_unrecorded_segment_never_registers_session(system, original):
    mind, _, _, _ = system
    engine = mind.engine
    rid = engine.add_record(RecordInput(scope=mind.scope, kind="fact", content="readable"), "sample")["id"]
    Contexts(mind)
    with unrecorded():
        content = read_segment(engine, rid, session="quiet", original=original)["content"]
        assert (content if original else json.loads(content)["text"]) == "readable"
    with engine.db.connect() as conn:
        assert not conn.execute("SELECT 1 FROM sessions WHERE id='quiet'").fetchone()
        assert not conn.execute("SELECT 1 FROM mind_context_windows WHERE session='quiet'").fetchone()


def test_impression_reserves_room_for_new_fact_under_byte_budget(world, monkeypatch):
    mind = world["mind"]
    provider = FakeProvider(lambda *_: {"no_change": True, "upserts": [], "retire_ids": []})
    world["add_turn"]("setup", "start")
    person_impressions.run(mind, provider, person_id=person_a)
    for i in range(24):
        person_impressions.edit_item(mind, person_id=person_a, bucket="fact", text=f"item {i} " + "示例" * 70)
    monkeypatch.setattr(person_impressions, "tokens", lambda text: len(text.encode()))
    sid = world["add_source"]("fresh", "new evidence")
    rid = world["add_record"]("fact", "fresh", "最新材料" * 85, source_ids=[sid])
    with mind.engine.db.connect(write=True) as conn:
        person_impressions.mark_dirty(conn, mind.scope.key(), person_a, immediate=True)
    assert person_impressions.run(mind, provider, limit=1)["model_calls"] == 1
    payload = provider.calls[-1]["context"]
    assert len(dumps(payload).encode()) <= person_impressions.INPUT_TOKEN_CAP
    assert len(payload["current_items"]) < 24
    assert rid in {row["record_id"] for row in payload["memory_records"]}


@pytest.mark.parametrize("fail", [False, True])
def test_impression_preserves_second_urgent_correction_during_model_call(world, fail):
    mind = world["mind"]
    world["add_turn"]("first", "initial material")
    with mind.engine.db.connect(write=True) as conn:
        person_impressions.mark_dirty(conn, mind.scope.key(), person_a, immediate=True, reason="first")

    def correct(context, number):
        if number == 1:
            world["clock"][0] += timedelta(seconds=2)
            world["add_turn"]("second", "second correction")
            with mind.engine.db.connect(write=True) as conn:
                person_impressions.mark_dirty(conn, mind.scope.key(), person_a, immediate=True, reason="second")
            if fail:
                raise RuntimeError("temporary")
        return {"no_change": True, "upserts": [], "retire_ids": []}

    provider = FakeProvider(correct)
    assert person_impressions.run(mind, provider, limit=1)["model_calls"] == 1
    with mind.engine.db.connect() as conn:
        row = conn.execute("SELECT * FROM mind_person_impressions WHERE person_id=?", (person_a,)).fetchone()
        assert row["dirty"] and row["next_at"] == 0 and row["attempts"] == 0
        assert json.loads(row["data"])["urgent_dirty"] and json.loads(row["data"])["force_reason"] == "second"
    assert person_impressions.run(mind, provider, limit=1)["model_calls"] == 1
    assert "second correction" in dumps(provider.calls[-1]["context"])


def test_host_duplex_process_keeps_stdin_open_and_accepts_multiline_status(world, tmp_path):
    import select
    import subprocess
    import sys

    world["add_turn"]("test", "fixture")
    credentials = tmp_path / "empty"
    credentials.touch()
    config = tmp_path / "host.json"
    config.write_text(dumps({**world["config"], "credentials_file": str(credentials), "main_session_review": True}))
    cmd = [sys.executable, "-B", "-m", "kin_mind.host", "--config", str(config)]
    status = subprocess.run([*cmd, "archive-memory"], input='{\n  "limit": 1\n}\n', text=True,
                            capture_output=True, timeout=20, check=True)
    assert "error" not in json.loads(status.stdout), status.stdout
    profile = {"model": "synthetic", "modelContextWindow": 32000, "outputReserve": 2000, "toolReserve": 1000}
    with subprocess.Popen([*cmd, "person-impressions-refresh"], stdin=subprocess.PIPE,
                          stdout=subprocess.PIPE, text=True) as worker:
        try:
            def exchange(frame):
                worker.stdin.write(dumps(frame) + "\n")
                worker.stdin.flush()
                assert select.select([worker.stdout], [], [], 20)[0], "host blocked on stdin"
                return json.loads(worker.stdout.readline())

            start = exchange({"person_id": person_a, "native_review_profile": profile})
            assert "native_review" in start, start
            done = exchange({"id": start["native_review"]["id"], "state": "complete",
                             "receipt": {"native_turn_id": "synthetic", "model": profile["model"]},
                             "result": {"no_change": True, "upserts": [], "retire_ids": []}})
            assert done["model_calls"] == 1 and not done["failed"], done
            assert not worker.stdin.closed and worker.wait(timeout=10) == 0
        finally:
            if worker.poll() is None:
                worker.kill()


def test_impression_cursor_that_cannot_fit_yields_to_next_person(world, monkeypatch):
    mind = world["mind"]
    world["add_turn"]("long", "sample " * 50)
    provider = FakeProvider(lambda *_: {"no_change": True, "upserts": [], "retire_ids": []})
    monkeypatch.setattr(person_impressions, "INPUT_TOKEN_CAP", 1)
    with mind.engine.db.connect(write=True) as conn:
        for person in (person_a, person_b):
            person_impressions.mark_dirty(conn, mind.scope.key(), person, immediate=True)
    for _ in range(2):
        assert person_impressions.run(mind, provider, person_id=person_a)["model_calls"] == 0
    with mind.engine.db.connect() as conn:
        row = conn.execute("SELECT dirty,next_at FROM mind_person_impressions WHERE person_id=?", (person_a,)).fetchone()
        assert row["dirty"] and row["next_at"] > world["clock"][0].timestamp()
    assert person_impressions.run(mind, provider, limit=1)["skipped"] == [person_b]
