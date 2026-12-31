"""Regression tests for emergent memory, recall N+1 fixes, revision-keyed vector reuse,
SQLite lock/index optimizations, and HTTP connection pooling."""
from __future__ import annotations

import json
import threading
import time
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import httpx
from eventmem.core import Engine, local_embedding, providers, retrieval
from eventmem.core.db import dumps
from eventmem.core.models import RecallRequest, RecordInput, Scope, SourceInput
from kin_mind import moment, person_impressions, recall_admission
from kin_mind.adaptive_recall import AdaptiveRecall, RecallRanking
from kin_mind.context import Compression, Contexts, affect_projection
from kin_mind.graph import GraphAssessment, GraphNode
from kin_mind.memory import MemoryContinuity
from kin_mind.recall_facts import source_facts
from kin_mind.state import Mind

SCOPE = Scope(persona="synthetic-recall-perf")


def _make_world(tmp_path):
    clock = [datetime(2026, 10, 1, 9, 0, tzinfo=timezone.utc)]
    engine = Engine(tmp_path / "db")
    mind = Mind(engine, SCOPE, clock=lambda: clock[0].isoformat(timespec="microseconds"))
    memory = MemoryContinuity(mind)

    def add_source(key, text, *, owner=False, metadata=None, occurred_at=None):
        clock[0] += timedelta(minutes=1)
        meta = dict(metadata or {})
        if owner:
            meta.setdefault("role", "user")
            meta.setdefault("host_event", "message")
        return engine.receive(
            SourceInput(
                namespace="kin-owner-input" if owner else "synthetic",
                key=key,
                text=text,
                scope=SCOPE,
                authority="explicit",
                occurred_at=occurred_at or mind.clock(),
                extract=False,
                metadata=meta,
            )
        )["id"]

    init_sid = add_source("init", "synthetic baseline setup", owner=True)
    mind.initialize(agent_version="fixture-v1", evidence_ids=[init_sid])
    memory.configure({"records": True, "context": True, "manifests": True, "graph": True, "graph_recall": True})
    return engine, mind, memory, clock, add_source, init_sid


# --- 1. memory.py: strip bulky provenance from SourceInput.text only --------------------------------


def test_runtime_event_strips_bulky_provenance_from_source_text_and_keeps_erasure(tmp_path):
    engine, mind, memory, _, add_source, _ = _make_world(tmp_path)
    inputs = [add_source(f"inp-{i}", f"synthetic input {i}") for i in range(15)]
    shown = [{"source_id": sid} for sid in inputs]
    art_file = tmp_path / "poster.txt"
    art_file.write_text("synthetic poster body", encoding="utf-8")

    art_receipt = memory.ingest(
        {
            "id": "evt-art-1",
            "kind": "artifact-created",
            "at": mind.clock(),
            "task_id": "task-1",
            "text": "created synthetic poster",
            "input_source_ids": inputs,
            "shown_sources": shown,
            "artifact": {
                "artifact_id": "art_1",
                "name": "poster.txt",
                "path": str(art_file),
                "source_ids": inputs,
                "evaluated_sources": shown,
            },
        }
    )
    task_receipt = memory.ingest(
        {
            "id": "evt-task-1",
            "kind": "task-result",
            "at": mind.clock(),
            "task_id": "task-1",
            "text": "completed synthetic poster task",
            "input_source_ids": inputs,
            "shown_sources": shown,
        }
    )

    for rec in (art_receipt, task_receipt):
        source_text = engine.source(rec["source_id"], content=True).read_text(encoding="utf-8")
        parsed = json.loads(source_text)
        assert "input_source_ids" not in parsed
        assert "shown_sources" not in parsed
        assert isinstance(parsed.get("artifact"), dict)
        assert "source_ids" not in parsed["artifact"]
        assert "evaluated_sources" not in parsed["artifact"]
        if rec == art_receipt:
            assert parsed["artifact"]["artifact_id"] == "art_1"
        root_rec = engine.get(rec["record_id"])
        assert "input_source_ids" not in root_rec["content"]
        assert "shown_sources" not in root_rec["content"]

    # mind_runtime_events.data retains full provenance arrays.
    with engine.db.connect() as conn:
        rows = conn.execute(
            "SELECT kind, data FROM mind_runtime_events WHERE scope=?",
            (SCOPE.key(),),
        ).fetchall()
    by_kind = {r["kind"]: json.loads(r["data"]) for r in rows}
    assert set(by_kind["artifact-created"]["input_source_ids"]) == set(inputs)
    assert len(by_kind["artifact-created"]["shown_sources"]) == len(inputs)
    assert set(by_kind["artifact-created"]["artifact"]["source_ids"]) == set(inputs)
    assert set(by_kind["task-result"]["input_source_ids"]) == set(inputs)

    # Derived erasure still cascades through engine.receive(derived_from=..., shown=...).
    engine.delete(inputs[0])
    with engine.db.connect() as conn:
        for rec in (art_receipt, task_receipt):
            assert conn.execute("SELECT 1 FROM sources WHERE id=?", (rec["source_id"],)).fetchone() is None
            assert conn.execute("SELECT 1 FROM records WHERE id=?", (rec["record_id"],)).fetchone() is None


# --- 2. recall_facts.py + ContinuityManifest deduplication ------------------------------------------


def test_source_facts_batches_large_source_lists_and_caches_sqlite_master(tmp_path):
    engine, mind, _, _, add_source, _ = _make_world(tmp_path)
    # Create companion annotations table to exercise all three tracked tables.
    with engine.db.connect(write=True) as conn:
        conn.execute(
            "CREATE TABLE IF NOT EXISTS mind_companion_sources("
            "scope TEXT NOT NULL, source_id TEXT NOT NULL, revision INTEGER NOT NULL, "
            "data TEXT NOT NULL, PRIMARY KEY(scope, source_id))"
        )
    sids = []
    for i in range(450):
        text = f"[图片] /synthetic/img_{i}.png" if i == 10 else f"synthetic note {i}"
        meta = {"speaker_person_id": f"person:p{i}", "host_event": "message"}
        sids.append(add_source(f"batch-{i}", text, metadata=meta))
    with engine.db.connect(write=True) as conn:
        conn.execute(
            "INSERT OR REPLACE INTO mind_companion_sources VALUES(?,?,1,?)",
            (SCOPE.key(), sids[0], dumps({"subject_ids": ["subj:first"]})),
        )

    now_iso = mind.clock()
    with engine.db.connect() as conn:
        sql_log_1: list[str] = []
        conn.set_trace_callback(sql_log_1.append)
        try:
            facts_1 = source_facts(conn, SCOPE.key(), sids, now_iso)
        finally:
            conn.set_trace_callback(None)

        sql_log_2: list[str] = []
        conn.set_trace_callback(sql_log_2.append)
        try:
            facts_2 = source_facts(conn, SCOPE.key(), sids, now_iso)
        finally:
            conn.set_trace_callback(None)

    assert facts_1 == facts_2
    assert len(facts_1["sources"]) == 2
    assert facts_1["sources"][0]["source_id"] == sids[0]
    assert facts_1["sources"][0]["subject_ids"] == ["subj:first"]
    assert facts_1["sources"][1]["source_id"] == sids[-1]
    assert facts_1["other_source_count"] == 448
    assert facts_1["artifact_paths"] == ["/synthetic/img_10.png"]
    # Batched in chunks of 400 -> handful of queries instead of 1,800+ N+1 queries.
    assert len(sql_log_1) < 20
    # Second call on the same connection executes zero sqlite_master lookups.
    assert not any("sqlite_master" in q for q in sql_log_2)


def test_contexts_build_reuses_graph_node_items_and_shadow_graph_read(tmp_path, monkeypatch):
    engine, mind, memory, _, add_source, _ = _make_world(tmp_path)
    sid = add_source("g-src", "harbour lantern festival plan", owner=True)
    with engine.db.connect(write=True) as conn:
        refs = memory.graph.proof(conn, [sid])
        memory.graph.apply(
            conn,
            GraphAssessment(
                nodes=[
                    GraphNode(
                        key="lantern",
                        kind="finding",
                        title="harbour lantern",
                        text="harbour lantern evening plan",
                        evidence_ids=[sid],
                    )
                ]
            ),
            refs,
            "evt-g1",
            {},
        )
    art_path = tmp_path / "lantern.txt"
    art_path.write_text("harbour lantern guide", encoding="utf-8")
    memory.ingest(
        {
            "id": "work-lantern-1",
            "kind": "artifact-created",
            "at": mind.clock(),
            "task_id": "t-lantern",
            "text": "harbour lantern guide",
            "input_source_ids": [sid],
            "artifact": {"artifact_id": "art_lantern", "name": "harbour lantern", "path": str(art_path)},
        }
    )
    memory.configure({"recall_admission": "shadow"})

    ctxs = Contexts(mind)
    graph_reads = []
    graph_item_ids = []
    node_item_ids = []

    orig_graph_read = ctxs.memory.graph.read
    orig_graph_item = ctxs.graph_item
    orig_node_item = ctxs.node_item

    def spy_graph_read(*args, **kwargs):
        graph_reads.append(kwargs)
        return orig_graph_read(*args, **kwargs)

    def spy_graph_item(node, *args, **kwargs):
        graph_item_ids.append(node["id"])
        return orig_graph_item(node, *args, **kwargs)

    def spy_node_item(node, *args, **kwargs):
        node_item_ids.append(node["id"])
        return orig_node_item(node, *args, **kwargs)

    monkeypatch.setattr(ctxs.memory.graph, "read", spy_graph_read)
    monkeypatch.setattr(ctxs, "graph_item", spy_graph_item)
    monkeypatch.setattr(ctxs, "node_item", spy_node_item)

    ctxs.build("harbour lantern", purpose="chat", mode="light", automatic=True)
    # Shadow mode + ContinuityManifest share the single query graph.read().
    query_reads = [c for c in graph_reads if c.get("query") == "harbour lantern"]
    assert len(query_reads) == 1
    # No duplicate graph_item or node_item builds for the same ID.
    assert len(graph_item_ids) == len(set(graph_item_ids))
    assert len(node_item_ids) == len(set(node_item_ids))


# --- 3. adaptive_recall.py: stop after round 1, defer record_item, drop source_ids ------------------


def test_adaptive_recall_stops_at_round1_defers_record_item_and_drops_source_ids(tmp_path, monkeypatch):
    _, mind, memory, _, add_source, _ = _make_world(tmp_path)
    memory.configure({"adaptive_recall": True})
    for i in range(55):
        add_source(f"lantern-{i}", f"lantern harbour story entry number {i}", owner=True)

    monkeypatch.setattr("eventmem.core.providers.Providers.embed", lambda *a, **k: (_ for _ in ()).throw(RuntimeError("off")))

    ctxs = Contexts(mind)
    record_item_calls = []
    orig_record_item = ctxs.record_item

    def spy_record_item(record, *args, **kwargs):
        record_item_calls.append(record["id"])
        return orig_record_item(record, *args, **kwargs)

    monkeypatch.setattr(ctxs, "record_item", spy_record_item)

    class OneRoundRanker:
        def __init__(self):
            self.calls = 0
            self.payloads = []
            self.timeout = None
            self.absolute_deadline = None

        def structured(self, name, schema, prompt, payload, **kwargs):
            self.calls += 1
            self.payloads.append(payload)
            return RecallRanking(ids=["c1", "c2"], queries=[], followups=[]), {"usage": {"input_tokens": 10, "output_tokens": 5}}

    ranker = OneRoundRanker()
    selected, info = AdaptiveRecall(ctxs).collect("lantern harbour", mode="deep", allow_model=True, provider=ranker)

    assert len(selected) == 40
    # Must NOT force a 2nd LLM round just because 40 > 24 candidates exist.
    assert ranker.calls == 1
    assert info["rounds"] == 1
    # record_item deferred until after RRF pruning to <=40 candidates.
    assert len(record_item_calls) <= 40
    # Reranker candidate facts must never include source_ids.
    assert ranker.payloads
    candidates = ranker.payloads[0]["candidates"]
    assert {"c1", "c2"} <= {candidate["id"] for candidate in candidates}
    for cand in candidates:
        assert "source_ids" not in cand["facts"]

    # Round 2 STILL runs when round 1 returns follow-up queries.
    class QueryFollowupRanker:
        def __init__(self):
            self.calls = 0
            self.timeout = None
            self.absolute_deadline = None

        def structured(self, name, schema, prompt, payload, **kwargs):
            self.calls += 1
            queries = ["story entry"] if self.calls == 1 else []
            return RecallRanking(ids=["c1"], queries=queries, followups=[]), {"usage": {"input_tokens": 10, "output_tokens": 5}}

    q_ranker = QueryFollowupRanker()
    _, q_info = AdaptiveRecall(ctxs).collect("lantern harbour", mode="deep", allow_model=True, provider=q_ranker)
    assert q_ranker.calls == 2
    assert q_info["rounds"] == 2


# --- 4. recall_admission.py: composite string revision vector reuse, write-back & erasure -----------


def test_revision_keyed_vector_cache_for_graph_and_work_nodes_and_erasure(tmp_path, monkeypatch):
    engine, _, memory, _, add_source, _ = _make_world(tmp_path)
    sid = add_source("vec-node-src", "harbour lighthouse beacon", owner=True)
    with engine.db.connect(write=True) as conn:
        refs = memory.graph.proof(conn, [sid])
        memory.graph.apply(
            conn,
            GraphAssessment(
                nodes=[
                    GraphNode(
                        key="beacon",
                        kind="entity",
                        title="harbour beacon",
                        text="harbour lighthouse beacon",
                        entity_type="place",
                        evidence_ids=[sid],
                    )
                ]
            ),
            refs,
            "evt-vec",
            {},
        )
        node_id = memory.graph.identifier("entity", ["evt-vec", "beacon"])

    engine.settings(
        "models",
        {
            "embedding": {
                "endpoint": "http://127.0.0.1:8321/v1",
                "model": local_embedding.MODEL,
                "local_embedding": True,
                "dimensions": 4,
            }
        },
    )
    (engine.db.root / "embedding-token").write_text("synthetic-token", encoding="utf-8")
    recall_admission.ensure(engine)

    embedded_texts: list[str] = []

    class FakeClient:
        def __call__(self, *args, **kwargs):
            class _C:
                def __enter__(self):
                    return self

                def __exit__(self, *exc):
                    return False

                def post(self, url, headers=None, json=None, **kwargs):
                    embedded_texts.extend(json["input"])
                    return httpx.Response(
                        200,
                        json={"data": [{"index": i, "embedding": [0.25, 0.5, 0.75, 0.1]} for i in range(len(json["input"]))]},
                    )

            return _C()

    monkeypatch.setattr(local_embedding, "ensure_started", lambda *a, **k: "synthetic-token")
    monkeypatch.setattr(providers.httpx, "Client", FakeClient())

    entries = [
        (None, "query lighthouse", None),
        (node_id, "harbour lighthouse beacon", "1:0:::"),
        ("work_synthetic_1", "beacon blueprint", 1),
    ]
    vecs1, missing1 = recall_admission.embed(engine, SCOPE.key(), entries, time.monotonic() + 5)
    assert missing1 == 3
    assert len(vecs1) == 3

    # Verify stored strictly under rev: keys (no content hashes).
    with engine.db.connect() as conn:
        rows = conn.execute("SELECT key, item_id FROM mind_recall_vectors WHERE scope=?", (SCOPE.key(),)).fetchall()
    keys_by_item = {r["item_id"]: r["key"] for r in rows}
    assert keys_by_item[node_id] == f"rev:{local_embedding.MODEL}:4:{node_id}:1:0:::"
    assert keys_by_item["work_synthetic_1"] == f"rev:{local_embedding.MODEL}:4:work_synthetic_1:1"

    # Second call reuses both composite-string graph revision and int work revision!
    embedded_texts.clear()
    vecs2, missing2 = recall_admission.embed(engine, SCOPE.key(), entries, time.monotonic() + 5)
    assert missing2 == 1  # only the query hit HTTP
    assert embedded_texts == ["query lighthouse"]
    assert list(vecs2[1]) == list(vecs1[1])
    assert list(vecs2[2]) == list(vecs1[2])

    # Revision bump invalidates and replaces the old row.
    embedded_texts.clear()
    bumped = [(node_id, "updated lighthouse beacon", "2:0:::")]
    _, missing3 = recall_admission.embed(engine, SCOPE.key(), bumped, time.monotonic() + 5)
    assert missing3 == 1
    with engine.db.connect() as conn:
        node_keys = [
            r["key"]
            for r in conn.execute(
                "SELECT key FROM mind_recall_vectors WHERE scope=? AND item_id=?",
                (SCOPE.key(), node_id),
            ).fetchall()
        ]
    assert node_keys == [f"rev:{local_embedding.MODEL}:4:{node_id}:2:0:::"]

    # Trim respects VECTORS_KEPT.
    monkeypatch.setattr(recall_admission, "VECTORS_KEPT", 2)
    recall_admission.embed(
        engine,
        SCOPE.key(),
        [("share_synthetic_9", "shared card", 1)],
        time.monotonic() + 5,
    )
    with engine.db.connect() as conn:
        assert conn.execute("SELECT COUNT(*) FROM mind_recall_vectors WHERE scope=?", (SCOPE.key(),)).fetchone()[0] == 2

    # Erasure removes the graph node's cached vector by item_id.
    engine.delete(sid)
    with engine.db.connect() as conn:
        assert not conn.execute(
            "SELECT 1 FROM mind_recall_vectors WHERE item_id=?",
            (node_id,),
        ).fetchone()


# --- 5. Hot-path SQL index, HTTP client pooling, moment read-first, light affect, prefetch,
#        person impressions & pack/keep fixes --------------------------------------------------------


def test_sources_composite_index_exists_and_used(tmp_path):
    engine, mind, *_ = _make_world(tmp_path)
    statements = []
    with engine.db.connect() as conn:
        idx = conn.execute(
            "SELECT name FROM sqlite_master WHERE type='index' AND name='idx_sources_scope_ns_del_occ'"
        ).fetchone()
        assert idx is not None
        conn.set_trace_callback(statements.append)
    try:
        mind.read()
    finally:
        with engine.db.connect() as conn:
            conn.set_trace_callback(None)
    query, = [s for s in statements if "FROM sources" in s and "kin-owner-input" in s and "ORDER BY occurred_at DESC LIMIT" in s]
    with engine.db.connect() as conn:
        plan = " | ".join(r["detail"] for r in conn.execute("EXPLAIN QUERY PLAN " + query))
        assert "idx_sources_scope_ns_del_occ" in plan


def test_providers_pools_httpx_client_across_varying_timeouts(tmp_path):
    received_auth: list[str | None] = []

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            length = int(self.headers.get("Content-Length", "0"))
            body = json.loads(self.rfile.read(length).decode("utf-8"))
            received_auth.append(self.headers.get("Authorization"))
            payload = {"data": [{"index": i, "embedding": [0.1, 0.2]} for i in range(len(body["input"]))]}
            raw = json.dumps(payload).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def log_message(self, format, *args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        providers.close_http_clients()
        engine = Engine(tmp_path / "db")
        endpoint = f"http://127.0.0.1:{port}/v1"
        engine.settings(
            "models",
            {
                "embedding": {
                    "endpoint": endpoint,
                    "model": "synthetic-embed",
                    "dimensions": 2,
                }
            },
        )
        res1 = providers.Providers(engine, timeout=2.5).request(
            "embedding", "embeddings", json_={"model": "synthetic-embed", "input": ["hello"]}
        )
        pool_size_1 = len(providers._HTTP_CLIENT_POOL)
        key1, client1 = providers._pooled_http_client(endpoint, trust_env=True, timeout=None)

        res2 = providers.Providers(engine, timeout=1.37).request(
            "embedding", "embeddings", json_={"model": "synthetic-embed", "input": ["world"]}
        )
        key2, client2 = providers._pooled_http_client(endpoint, trust_env=True, timeout=None)

        assert res1["data"] and res2["data"]
        assert len(received_auth) == 2
        assert key1 == key2
        assert client1 is client2
        assert len(providers._HTTP_CLIENT_POOL) == pool_size_1 == 1
    finally:
        providers.close_http_clients()
        server.shutdown()
        server.server_close()


def test_moment_current_skips_write_lock_when_no_rested_due(tmp_path, monkeypatch):
    engine, mind, _, _, add_source, _ = _make_world(tmp_path)
    view = mind.read_affect_light()

    writes: list[bool] = []
    orig_connect = engine.db.connect

    def spy_connect(write=False):
        writes.append(bool(write))
        return orig_connect(write=write)

    monkeypatch.setattr(engine.db, "connect", spy_connect)
    moment.current(mind, view, record=True)
    assert True not in writes

    # Add a due rested choice and verify write=True IS used to mark reminded_at.
    sid = add_source("rested-1", "tired earlier message", owner=True)
    with orig_connect(write=True) as conn:
        conn.execute(
            "CREATE TABLE IF NOT EXISTS mind_reply_choices("
            "scope TEXT NOT NULL, input_id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(scope, input_id))"
        )
        conn.execute(
            "INSERT INTO mind_reply_choices VALUES(?,?,?)",
            (
                SCOPE.key(),
                "inp-rest-1",
                dumps({"source_id": sid, "resting": True, "reminded_at": None, "at": mind.clock()}),
            ),
        )
    writes.clear()
    block = moment.current(mind, view, record=True)
    assert "inp-rest-1" in block
    assert True in writes
    # Next turn has nothing due -> zero write transactions again.
    writes.clear()
    moment.current(mind, view, record=True)
    assert True not in writes


def test_read_affect_light_matches_full_read_projections(tmp_path):
    engine, mind, _, _, add_source, _ = _make_world(tmp_path)
    sid = add_source("concern-1", "synthetic concern topic", owner=True)
    with engine.db.connect(write=True) as conn:
        refs = mind._evidence(conn, [sid])
        state = mind._load(conn)
        state.setdefault("concerns", {})["c1"] = {
            "id": "c1",
            "status": "active",
            "kind": "care",
            "topic": "synthetic",
            "content": "watching the harbour tide",
            "basis": "inferred",
            "evidence": refs,
            "intensity": 65,
            "revision": 1,
            "created_at": mind.clock(),
            "updated_at": mind.clock(),
        }
        mind._save(conn, state)

    full = mind.read(query="harbour")
    light = mind.read_affect_light(query="harbour")
    assert light["revision"] == full["revision"]
    assert affect_projection(light) == affect_projection(full)
    assert moment.current(mind, light, record=False) == moment.current(mind, full, record=False)
    assert Contexts._ledger_items(light) == Contexts._ledger_items(full)
    assert "desires" not in light
    assert "exploration_decisions" not in light


def test_retrieval_prefetch_batches_cues_in_one_query(tmp_path):
    engine = Engine(tmp_path / "db")
    rec_ids = []
    for i in range(12):
        rec = engine.add_record(
            RecordInput(scope=SCOPE, kind="fact", title=f"t{i}", content=f"cueword{i} synthetic fact"),
            f"pref-{i}",
        )
        rec_ids.append(rec["id"])
    with engine.db.connect(write=True) as conn:
        for i, rid in enumerate(rec_ids):
            conn.execute(
                "INSERT INTO prefetch VALUES(?,?,?,1)",
                (SCOPE.key(), f"cueword{i}", rid),
            )
    query = " ".join(f"cueword{i}" for i in range(12))
    prefetch_sql: list[str] = []
    with engine.db.connect() as conn:
        conn.set_trace_callback(lambda s: prefetch_sql.append(s) if "FROM prefetch" in s else None)
    try:
        # Trace on the thread-local pooled connection used inside retrieval.candidates.
        _, trace, _ = retrieval.candidates(
            engine, RecallRequest(scope=SCOPE, query=query, scenario="companion", mode="fast")
        )
    finally:
        with engine.db.connect() as conn:
            conn.set_trace_callback(None)
    assert len(prefetch_sql) == 1
    assert "p.cue IN (" in prefetch_sql[0]
    assert set(rec_ids) <= set(trace["channels"]["prefetch"])


def test_pack_strips_person_impressions_ids_while_standing_item_keeps_per_person_refs(tmp_path):
    engine, mind, memory, _, add_source, _ = _make_world(tmp_path)
    memory.configure({"person_impressions": True})
    sid = add_source("imp-src", "loves oolong tea", owner=True)
    rid = engine.source(sid)["record_ids"][0]
    with engine.db.connect(write=True) as conn:
        person_impressions._ensure(conn)
        conn.execute(
            "INSERT INTO mind_person_impressions VALUES(?,?,?,?,?,?,?,?,?)",
            (SCOPE.key(), "person:person_a", 1, 0, mind.clock(), None, 0.0, 0, "{}"),
        )
        conn.execute(
            "INSERT INTO mind_person_impression_items VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
            (
                SCOPE.key(),
                "imp_tea_1",
                "person:person_a",
                "preference",
                "喜欢喝乌龙茶" + "，平时喜欢泡功夫茶" * 40,
                None,
                None,
                "explicit",
                "active",
                1,
                mind.clock(),
                dumps({"evidence_ids": [sid, rid]}),
            ),
        )
        item = person_impressions.standing_item(mind, conn, active_recipient="person:person_a")

    assert item is not None
    assert sid in item["source_ids"]
    assert rid in item["record_ids"]
    parsed = json.loads(item["text"])
    assert len(parsed["people"]) == 1
    assert sid in parsed["people"][0]["source_ids"]
    assert rid in parsed["people"][0]["record_ids"]

    # When Contexts.pack() compresses person-impressions, per-person source_ids/record_ids
    # and top-level host provenance keys are stripped before reaching submit_compression.
    ctxs = Contexts(mind)
    captured = []

    class FakeCompressor:
        timeout = 30

        def structured(self, tool, schema, system, payload, **kwargs):
            captured.append(payload)
            return (
                Compression(
                    entries=[{"item_ids": payload["allowed_item_ids"], "summary": "喜欢喝乌龙茶"}],
                    omitted_ids=[],
                ),
                {"provider": "synthetic", "model": "synthetic", "requests": 1},
            )

    packed = ctxs.pack([item], "乌龙茶", 160, provider=FakeCompressor(), allow_model=True)
    assert packed["state"] == "compressed"
    assert captured
    sent = captured[0]["items"][0]
    assert "source_ids" not in sent and "record_ids" not in sent
    sent_payload = json.loads(sent["text"])
    assert "source_ids" not in sent_payload["people"][0]
    assert "record_ids" not in sent_payload["people"][0]
    assert "喜欢喝乌龙茶" in sent_payload["people"][0]["rendered"]


def test_pack_strips_host_keys_keep_none_uses_read_conn_and_budget_line_needed(tmp_path, monkeypatch):
    engine, mind, memory, _, add_source, _ = _make_world(tmp_path)
    sid = add_source("pack-src", "synthetic compression body " * 200, owner=True)
    rid = engine.source(sid)["record_ids"][0]
    with engine.db.connect(write=True) as conn:
        refs = memory.graph.proof(conn, [sid])
        memory.graph.apply(
            conn,
            GraphAssessment(
                nodes=[
                    GraphNode(
                        key="packnode",
                        kind="entity",
                        title="pack node",
                        text="synthetic node",
                        entity_type="project",
                        evidence_ids=[sid],
                    )
                ]
            ),
            refs,
            "evt-pack",
            {},
        )
        gnode_id = memory.graph.identifier("entity", ["evt-pack", "packnode"])

    ctxs = Contexts(mind)
    item = ctxs.record_item(engine.get(rid))
    item["source_ids"] = [sid]
    item["record_ids"] = [rid]
    item["graph_dependencies"] = [{"id": gnode_id, "revision": 1}]
    item["evidence"] = [{"source_id": sid, "record_id": rid, "revision": 1}]

    captured_payloads = []

    class FakeCompressor:
        timeout = 30

        def structured(self, tool, schema, system, payload, **kwargs):
            captured_payloads.append(payload)
            return (
                Compression(
                    entries=[{"item_ids": payload["allowed_item_ids"], "summary": "compact synthetic summary"}],
                    omitted_ids=[],
                ),
                {"provider": "synthetic", "model": "synthetic", "requests": 1},
            )

    # Track write flags during pack() compression and _keep(None, ...).
    writes: list[bool] = []
    orig_connect = engine.db.connect

    def spy_connect(write=False):
        writes.append(bool(write))
        return orig_connect(write=write)

    # First verify _keep(None, ...) uses write=False.
    monkeypatch.setattr(engine.db, "connect", spy_connect)
    ok = ctxs._keep(None, {"value": {"entries": [], "omitted_ids": []}}, [item], policy=None)
    assert ok is True
    assert True not in writes

    # Verify pack() strips host-only provenance keys from submit_compression items while preserving facts.
    monkeypatch.setattr(engine.db, "connect", orig_connect)
    packed = ctxs.pack([item], "synthetic", 400, provider=FakeCompressor(), allow_model=True)
    assert packed["state"] == "compressed"
    assert captured_payloads
    sent_item = captured_payloads[0]["items"][0]
    for forbidden in ("source_ids", "record_ids", "dependencies", "graph_dependencies", "evidence", "origin_id", "historical"):
        assert forbidden not in sent_item
    assert "facts" in sent_item and "sources" in sent_item["facts"]

    # Verify automatic_budget `needed` uses _budget_line (not bloated _line).
    memory.configure({"native_window_context": True, "person_impressions": True})
    person_impressions.edit_item(mind, person_id="person:person_a", bucket="fact", text="喜欢在海边散步")
    built = ctxs.build("海边", purpose="chat", mode="light", runtime={"contextAvailableTokens": 4000})
    assert built["budget"] <= 4000
    assert built["tokens"] <= built["budget"]
