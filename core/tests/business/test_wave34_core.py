"""Regression and contract tests for Wave 3 + Wave 4 Core improvements.

All test fixtures use synthetic data only (no private chat text, names, local paths, or tokens).
"""
from __future__ import annotations

import importlib.util
import json
import os
import sqlite3
import sys
import threading
import time
import types
import wave
from array import array
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, nullcontext
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

from eventmem.core import Engine, transfer
from eventmem.core.db import Conflict, Missing, close_path, drain_path, dumps
from eventmem.core.models import RecordInput, RevisionInput, Scope, SourceInput
from eventmem.core.retrieval import RecallRequest, candidates
from kin_mind import concern_archive, host, maintenance, play, recall_admission, reinforcement, window_notes
from kin_mind.actions import ActionEvents
from kin_mind.context import Contexts
from kin_mind.continuity import ConcernChange, ContinuityConfig
from kin_mind.creation import accept_result
from kin_mind.exploration_decisions import compact_runtime, slim_settled_decisions
from kin_mind.memory import MemoryContinuity, fingerprint_file
from kin_mind.plans import AutonomousPlans
from kin_mind.procedures import Procedures
from kin_mind.state import DesireChange, Mind

SCOPE = Scope(project="personal", persona="Kin")


def _make_world(tmp_path: Path, name: str = "db"):
    clock = [datetime(2026, 9, 25, 10, 0, tzinfo=timezone.utc)]
    engine = Engine(tmp_path / name)
    mind = Mind(engine, SCOPE, clock=lambda: clock[0].isoformat(timespec="microseconds"))
    memory = MemoryContinuity(mind)
    init = engine.receive(
        SourceInput(
            namespace="synthetic",
            key="init",
            text="synthetic bootstrap record",
            scope=SCOPE,
            authority="explicit",
            occurred_at=mind.clock(),
            extract=False,
        )
    )["id"]
    mind.initialize(agent_version="wave34-v1", evidence_ids=[init])

    def add_source(key: str, text: str, *, role: str = "user", namespace: str = "kin-owner-input", **meta):
        return engine.receive(
            SourceInput(
                namespace=namespace,
                key=key,
                text=text,
                scope=SCOPE,
                authority="explicit",
                occurred_at=mind.clock(),
                extract=False,
                metadata={"role": role, "host_event": "message", **meta},
            )
        )["id"]

    return engine, mind, memory, clock, add_source, init


def _host_config(tmp_path: Path, engine: Engine) -> dict:
    creds = tmp_path / "creds.env"
    if not creds.exists():
        creds.write_text("EVENTMEM_API_KEY=synthetic-test-key\n")
    exp_dir = tmp_path / "exp"
    exp_dir.mkdir(exist_ok=True)
    return {
        "root": str(engine.db.root),
        "credentials_file": str(creds),
        "scope": SCOPE.model_dump(),
        "agent_version": "wave34-v1",
        "exploration_stop_file": str(exp_dir / "stop"),
        "exploration_directory": str(exp_dir),
    }


# ---------------------------------------------------------------------------
# A.1 DB Diet: Concern Archive, Dead-Data Bloat, Rev-1 Dedup & compact-db
# ---------------------------------------------------------------------------

def test_concern_archive_moves_old_terminal_reopens_and_erases(tmp_path):
    engine, mind, memory, clock, add_source, init = _make_world(tmp_path)
    mind.configure_continuity(
        ContinuityConfig(
            command_id="cc-1",
            agent_version="wave34-v1",
            expected_revision=mind.read()["revision"],
            evidence_ids=[init],
            features={"concerns": True},
            activation="active",
            reason="enable concerns",
        )
    )
    src_old = add_source("c-old", "synthetic old concern topic")
    src_active = add_source("c-act", "synthetic active concern topic")
    src_resolve = add_source("c-res", "synthetic outcome resolved")

    c1 = mind.manage_concern(
        ConcernChange(
            command_id="c1-create",
            agent_version="wave34-v1",
            expected_revision=mind.read()["revision"],
            action="create",
            key="old-topic",
            content="synthetic old topic secret phrase",
            topic="old",
            kind="care",
            intensity=55,
            basis="explicit",
            confidence=0.9,
            evidence_ids=[src_old],
        )
    )["concern_id"]
    mind.manage_concern(
        ConcernChange(
            command_id="c1-resolve",
            agent_version="wave34-v1",
            expected_revision=mind.read()["revision"],
            action="resolve",
            concern_id=c1,
            evidence_ids=[src_resolve],
            reason="settled",
        )
    )
    c2 = mind.manage_concern(
        ConcernChange(
            command_id="c2-create",
            agent_version="wave34-v1",
            expected_revision=mind.read()["revision"],
            action="create",
            key="active-topic",
            content="still active concern",
            topic="active",
            kind="care",
            intensity=70,
            basis="explicit",
            confidence=0.9,
            evidence_ids=[src_active],
        )
    )["concern_id"]

    # Advance past the 7-day retention window: resolved c1 moves, active c2 stays.
    clock[0] += timedelta(days=10)
    dry = concern_archive.archive(mind, apply=False, days=7, keep=10)
    assert dry["state"] == "dry-run" and dry["would_archive"] == [c1]

    moved = concern_archive.archive(mind, apply=True, days=7, keep=10)
    assert moved["state"] == "archived" and moved["moved"] == [c1]
    assert moved["archived"] == 1
    with engine.db.connect() as conn:
        st = mind._load(conn)
        assert c1 not in st["concerns"] and c2 in st["concerns"]
        assert st["concern_archive"] == {"count": 1}
        assert concern_archive.archived(conn, SCOPE.key(), c1)["status"] == "resolved"

    # Reopening an archived concern restores it cleanly into hot mind_state.concerns.
    src_reopen = add_source("c-reopen", "synthetic reopen reason")
    mind.manage_concern(
        ConcernChange(
            command_id="c1-reopen",
            agent_version="wave34-v1",
            expected_revision=mind.read()["revision"],
            action="reopen",
            concern_id=c1,
            evidence_ids=[src_reopen],
            reason="reopened",
        )
    )
    with engine.db.connect() as conn:
        st = mind._load(conn)
        assert c1 in st["concerns"] and st["concerns"][c1]["status"] == "active"
        assert concern_archive.count(conn, SCOPE.key()) == 0
        assert "concern_archive" not in st

    # Archive c1 again and verify erasure reaches mind_concern_archive.
    mind.manage_concern(
        ConcernChange(
            command_id="c1-arch",
            agent_version="wave34-v1",
            expected_revision=mind.read()["revision"],
            action="archive",
            concern_id=c1,
            evidence_ids=[src_reopen],
        )
    )
    clock[0] += timedelta(days=10)
    assert concern_archive.archive(mind, apply=True, days=7, keep=10)["moved"] == [c1]
    engine.delete(src_reopen)
    with engine.db.connect() as conn:
        row = conn.execute("SELECT data FROM mind_concern_archive WHERE id=?", (c1,)).fetchone()
        assert row is not None
        assert "secret phrase" not in row["data"]


def test_dead_data_bloat_controls_and_decision_slimming(tmp_path):
    engine, mind, memory, clock, _, _ = _make_world(tmp_path)
    # 1. metrics_name_ring is enabled by default.
    assert memory.settings()["metrics_name_ring"] is True
    with engine.db.connect() as conn:
        assert maintenance.ring_enabled(conn) is True
    memory.configure({"metrics_name_ring": False})
    with engine.db.connect() as conn:
        assert maintenance.ring_enabled(conn) is False

    # 2. reinforcement.observe stores lightweight summary instead of giant strengths dump.
    memory.configure({"usage_reinforcement": True})
    giant = {f"mem_{i:04d}": {"uses": 1 if i % 2 == 0 else 0, "strength": 0.5 if i % 2 == 0 else 0.0} for i in range(500)}
    with engine.db.connect(write=True) as conn:
        reinforcement.observe(conn, SCOPE.key(), mind.clock(), {"strengths": giant, "ranking_active": False})
        raw = conn.execute("SELECT data FROM mind_strength_observations WHERE scope=?", (SCOPE.key(),)).fetchone()[0]
    parsed = json.loads(raw)
    assert "strengths" not in parsed
    assert parsed["observed_count"] == 500 and parsed["nonzero_count"] == 250
    assert len(raw) < 256

    # 3. compact_runtime & slim_settled_decisions strip bulky runtime payloads and metadata-heavy evidence.
    state = {
        "exploration_decisions": {
            "explore_01": {
                "decision": "keep",
                "evidence": [{"source_id": "src_1", "record_id": "mem_1", "revision": 1, "metadata": {"huge": "x" * 500}, "authority": "explicit"}],
                "runtime": {"provider": "deepseek", "model": "deepseek-flash", "messages": [{"content": "y" * 2000}], "usage": {"input_tokens": 100}},
            }
        }
    }
    assert slim_settled_decisions(state) == 1
    dec = state["exploration_decisions"]["explore_01"]
    assert "messages" not in dec["runtime"] and dec["runtime"]["provider"] == "deepseek"
    assert "metadata" not in dec["evidence"][0] and dec["evidence"][0]["source_id"] == "src_1"
    assert compact_runtime({"provider": "p", "raw": "big" * 500}) == {"provider": "p"}


def test_revisions_rev1_dedup_update_historical_read_and_erasure(tmp_path):
    engine, mind, _, clock, add_source, _ = _make_world(tmp_path)
    before_t = (clock[0] - timedelta(minutes=1)).isoformat()
    sid = add_source("rev1-k", "initial synthetic fact alpha")
    rid = engine.source(sid)["record_ids"][0]

    # Initial insert writes 0 duplicate rows to `revisions`.
    with engine.db.connect() as conn:
        assert conn.execute("SELECT COUNT(*) FROM revisions WHERE record_id=?", (rid,)).fetchone()[0] == 0
        rec_row = conn.execute("SELECT received_at FROM records WHERE id=?", (rid,)).fetchone()
    after_rev1_t = rec_row["received_at"]

    # History, get(known_at=...), and historical retrieval all fall back cleanly to rev 1 in `records`.
    hist1 = engine.history(rid)
    assert len(hist1) == 1 and hist1[0]["revision"] == 1 and hist1[0]["data"]["content"] == "initial synthetic fact alpha"
    assert engine.get(rid, known_at=after_rev1_t)["content"] == "initial synthetic fact alpha"
    with pytest.raises(Missing):
        engine.get(rid, known_at=before_t)
    docs, _, _ = candidates(engine, RecallRequest(scope=SCOPE, query="alpha", known_at=after_rev1_t))
    assert any(d["id"] == rid and d["content"] == "initial synthetic fact alpha" for d in docs)

    # Updating rev 1 -> rev 2 snapshots rev 1 into `revisions` and writes rev 2.
    time.sleep(0.01)
    engine.revise(
        rid,
        RevisionInput(
            command_id="rev-cmd-1",
            expected_revision=1,
            action="correct",
            content="corrected synthetic fact beta",
            reason="fix typo",
        ),
    )
    with engine.db.connect() as conn:
        revs = [r[0] for r in conn.execute("SELECT revision FROM revisions WHERE record_id=? ORDER BY revision", (rid,))]
    assert revs == [1, 2]
    hist2 = engine.history(rid)
    assert [h["revision"] for h in hist2] == [2, 1]
    assert engine.get(rid, known_at=after_rev1_t)["content"] == "initial synthetic fact alpha"
    assert engine.get(rid)["content"] == "corrected synthetic fact beta"

    # Rollback to rev 1 succeeds using the persisted rev-1 snapshot.
    engine.revise(rid, RevisionInput(command_id="rev-cmd-2", expected_revision=2, action="rollback", target_revision=1, reason="undo"))
    assert engine.get(rid)["content"] == "initial synthetic fact alpha"

    # Erasure removes both `records` and `revisions`.
    engine.delete(sid)
    with engine.db.connect() as conn:
        assert conn.execute("SELECT COUNT(*) FROM revisions WHERE record_id=?", (rid,)).fetchone()[0] == 0
        row = conn.execute("SELECT deleted FROM records WHERE id=?", (rid,)).fetchone()
        assert row is None or row[0] == 1


def test_compact_db_cleans_bloated_store_with_vacuum_and_is_idempotent(tmp_path):
    engine, mind, memory, clock, add_source, init = _make_world(tmp_path)
    cfg = _host_config(tmp_path, engine)
    old_ts = (clock[0] - timedelta(days=20)).isoformat()
    old_epoch = (clock[0] - timedelta(days=20)).timestamp()

    # Seed bloated records/tables across all compact-db categories.
    sid = add_source("fts-k", "alpha beta gamma synthetic note")
    rid = engine.source(sid)["record_ids"][0]
    unv_rec = engine.add_record(
        RecordInput(scope=SCOPE, kind="fact", title="unv", content="unverified item", status="unverified", confirmation="inferred"),
        "cmd-unv",
    )
    with engine.db.connect(write=True) as conn:
        # 1. Old resolved concern in mind_state + bulky settled exploration_decision
        st = mind._load(conn)
        st.setdefault("concerns", {})["concern_old_1"] = {
            "id": "concern_old_1", "key": "k-old", "status": "resolved", "kind": "care",
            "content": "old concern", "updated_at": old_ts, "created_at": old_ts, "evidence": [], "revision": 1,
        }
        st.setdefault("exploration_decisions", {})["explore_old_1"] = {
            "decision": "keep", "updated_at": old_ts,
            "evidence": [{"source_id": sid, "record_id": rid, "revision": 1, "metadata": {"blob": "m" * 500}, "authority": "explicit"}],
            "runtime": {"provider": "deepseek", "messages": [{"text": "p" * 2000}]},
        }
        mind._save(conn, st)
        # 2. Aged terminal mind_appraisals (real Appraisals schema) with frozen_memory_context & giant evaluated_ids
        from kin_mind.appraisal import QUEUE_SCHEMA
        conn.executescript(QUEUE_SCHEMA)
        conn.execute(
            "INSERT INTO mind_appraisals(id,scope,state,available,lease,attempts,data) VALUES(?,?,?,?,?,?,?)",
            (
                "app_old_1", SCOPE.key(), "complete", old_epoch, 0.0, 1,
                dumps({
                    "frozen_memory_context": "f" * 5000,
                    "evaluated_ids": [f"mem_{i}" for i in range(120)],
                    "proposed_result": {"note": "derived synthetic appraisal prose"},
                }),
            ),
        )
        # Recent attempt_started_at is not slimmed prematurely even if available was older.
        conn.execute(
            "INSERT INTO mind_appraisals(id,scope,state,available,lease,attempts,data) VALUES(?,?,?,?,?,?,?)",
            (
                "app_recent_1", SCOPE.key(), "complete", old_epoch, 0.0, 1,
                dumps({
                    "attempt_started_at": datetime.now(timezone.utc).isoformat(),
                    "frozen_memory_context": "keep-recent",
                }),
            ),
        )
        # 3. Bloated mind_strength_observations
        conn.execute(
            "INSERT INTO mind_strength_observations VALUES(?,?,?,?,?)",
            (SCOPE.key(), reinforcement.VERSION, "2026-09-01", old_ts, dumps({"strengths": {f"id_{i}": {"uses": 1} for i in range(200)}, "ranking_active": False})),
        )
        # 4. Retired mind_continuity_manifests & completed mind_evidence_ref_originals
        conn.execute("CREATE TABLE IF NOT EXISTS mind_continuity_manifests(id TEXT PRIMARY KEY, data TEXT)")
        conn.execute("INSERT INTO mind_continuity_manifests VALUES('m1', ?)", ("x" * 2000,))
        conn.execute("INSERT OR REPLACE INTO mind_evidence_ref_marks VALUES(?,?,?,?)", (SCOPE.key(), "state", "trace", old_ts))
        conn.execute("INSERT OR REPLACE INTO mind_evidence_ref_originals VALUES(?,?,?,?,?)", (SCOPE.key(), "state", "e1", "p1", "y" * 2000))
        # 5. Aged completed job, kept-call command, mind_context_deliveries, legacy sha256 cache rows, stuck dirty, duplicate rev-1, duplicated FTS tokens
        conn.execute(
            "INSERT INTO jobs(id,kind,unique_key,payload,state,attempts,max_attempts,available,lease_until,owner,fence,error,created_at,updated_at) "
            "VALUES('job_old_1','embed','uk_old_1','{}','complete',1,5,0,NULL,NULL,0,NULL,?,?)",
            (old_ts, old_ts),
        )
        conn.execute("INSERT INTO commands VALUES('kept-call:job_old_1:1','','{}')")
        conn.execute(
            "CREATE TABLE IF NOT EXISTS mind_context_deliveries(scope TEXT NOT NULL,session TEXT NOT NULL,epoch TEXT NOT NULL,id TEXT NOT NULL,state TEXT NOT NULL,at TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(scope,session,epoch,id))"
        )
        conn.execute("INSERT INTO mind_context_deliveries VALUES(?,?,?,?,?,?,?)", (SCOPE.key(), "s1", "ep1", "d1", "accepted", old_ts, "{}"))
        conn.execute(
            "CREATE TABLE IF NOT EXISTS mind_context_cache(id TEXT PRIMARY KEY,scope TEXT NOT NULL,data TEXT NOT NULL,created_at TEXT NOT NULL)"
        )
        conn.execute("INSERT INTO mind_context_cache VALUES(?,?,?,?)", ("a" * 64, SCOPE.key(), "{}", old_ts))
        conn.execute("INSERT INTO mind_semantic_cache VALUES('sem_old', 1, ?, '{}')", (old_epoch,))
        conn.execute("INSERT OR REPLACE INTO dirty VALUES(?, 1)", (unv_rec["id"],))
        rec_data = conn.execute("SELECT data FROM records WHERE id=?", (rid,)).fetchone()[0]
        conn.execute("INSERT OR REPLACE INTO revisions VALUES(?,?,?,?,?,?)", (rid, 1, old_ts, "create", "", rec_data))
        rec_rowid = conn.execute("SELECT rowid FROM records WHERE id=?", (rid,)).fetchone()[0]
        conn.execute("DELETE FROM search WHERE rowid=?", (rec_rowid,))
        conn.execute("INSERT INTO search(rowid,id,tokens) VALUES(?,?,?)", (rec_rowid, rid, "alpha alpha beta beta gamma gamma"))

    # Dry run reports counts without mutating anything.
    dry = host.dispatch(cfg, "compact-db", {"dry_run": True, "vacuum": True})
    assert dry["ok"] is True and dry["dry_run"] is True and dry["vacuum"] is False
    assert dry["steps"]["concerns_archived"] == 1
    assert dry["steps"]["appraisals_slimmed"] == 1
    assert dry["steps"]["dirty_pruned"] >= 1
    assert dry["steps"]["revisions_deduped"] >= 1

    # Real run with vacuum=True compacts every layer and shrinks/checkpoints cleanly.
    res = host.dispatch(cfg, "compact-db", {"vacuum": True})
    assert res["ok"] is True and res["vacuum"] is True
    assert res["steps"]["concerns_archived"] == 1
    assert res["steps"]["decisions_slimmed"] == 1
    assert res["steps"]["appraisals_slimmed"] == 1
    assert res["steps"]["strength_observations_trimmed"] == 1
    assert res["steps"]["continuity_manifests_cleared"] == 1
    assert res["steps"]["evidence_ref_originals_cleared"] == 1
    assert res["steps"]["jobs_pruned"] >= 1
    assert res["steps"]["commands_pruned"] >= 1
    assert res["steps"]["context_deliveries_pruned"] == 1
    assert res["steps"]["legacy_cache_pruned"] >= 2
    assert res["steps"]["dirty_pruned"] >= 1
    assert res["steps"]["revisions_deduped"] >= 1
    assert res["steps"]["fts_rebuilt"] >= 1
    assert "db_bytes" in res["before"] and "db_bytes" in res["after"]

    with engine.db.connect() as conn:
        app_data = json.loads(conn.execute("SELECT data FROM mind_appraisals WHERE id='app_old_1'").fetchone()[0])
        assert "frozen_memory_context" not in app_data
        assert app_data["evaluated_ids"] == [] and app_data["evaluated_ids_count"] == 120
        assert app_data["evaluated_ids_compacted"] is True
        recent_data = json.loads(conn.execute("SELECT data FROM mind_appraisals WHERE id='app_recent_1'").fetchone()[0])
        assert recent_data["frozen_memory_context"] == "keep-recent"
        tokens_row = conn.execute("SELECT tokens FROM search WHERE id=?", (rid,)).fetchone()[0]
        assert tokens_row.split().count("alpha") == 1

    # Second run is strictly idempotent: 0 mutations.
    second = host.dispatch(cfg, "compact-db", {"vacuum": False})
    assert second["steps"].keys() == res["steps"].keys()
    assert all(v == 0 for v in second["steps"].values()), second["steps"]

    # Erasure still reaches compacted appraisals whose evaluated_ids list was dropped.
    engine.delete(sid)
    with engine.db.connect() as conn:
        erased_app = conn.execute("SELECT data FROM mind_appraisals WHERE id='app_old_1'").fetchone()[0]
        assert "derived synthetic appraisal prose" not in erased_app
        assert json.loads(erased_app).get("unnamed_erased") is True


# ---------------------------------------------------------------------------
# A.2 Sub-300ms Local Recall Pipeline
# ---------------------------------------------------------------------------

def test_recall_admission_reuses_lancedb_and_revision_vectors(tmp_path, monkeypatch):
    import httpx
    from eventmem.core import local_embedding, providers, vectors

    engine, mind, memory, _, add_source, _ = _make_world(tmp_path)
    sid1 = add_source("vec-1", "indexed mountain sunrise text")
    sid2 = add_source("vec-2", "uncached riverside evening text")
    rid1 = engine.source(sid1)["record_ids"][0]
    rid2 = engine.source(sid2)["record_ids"][0]

    prep = f"qwen3-{local_embedding.REVISION_MARK}-w34"
    engine.settings(
        "models",
        {
            "embedding": {
                "endpoint": "http://127.0.0.1:8321/v1",
                "model": local_embedding.MODEL,
                "local_embedding": True,
                "dimensions": 4,
                "preprocessing": prep,
            }
        },
    )
    (engine.db.root / "embedding-token").write_text("synthetic-token")
    idx_id = vectors.VectorIndex.register(engine, local_embedding.MODEL, 4, prep)
    idx = vectors.VectorIndex(engine, idx_id)
    idx.upsert([{"id": rid1, "scope": SCOPE.key(), "revision": 1, "vector": [0.9, 0.1, 0.0, 0.0]}])
    idx.build()

    # Also pre-populate a revision-keyed vector in mind_recall_vectors for rid2 rev 1.
    recall_admission.ensure(engine)
    with engine.db.connect(write=True) as conn:
        vec_bytes = array("f", [0.1, 0.9, 0.0, 0.0]).tobytes()
        conn.execute(
            "INSERT INTO mind_recall_vectors VALUES(?,?,?,?,?)",
            (SCOPE.key(), f"rev:{local_embedding.MODEL}:4:{rid2}:1", rid2, time.time(), vec_bytes),
        )

    http_inputs = []

    class FakeClient:
        def __call__(self, *args, **kwargs):
            class _C:
                def __enter__(self):
                    return self

                def __exit__(self, *exc):
                    return False

                def post(self, url, headers=None, json=None, **kwargs):
                    http_inputs.extend(json["input"])
                    return httpx.Response(
                        200,
                        json={"data": [{"index": i, "embedding": [0.0, 0.0, 1.0, 0.0]} for i in range(len(json["input"]))]},
                    )

            return _C()

    monkeypatch.setattr(local_embedding, "ensure_started", lambda *a, **k: "synthetic-token")
    monkeypatch.setattr(providers.httpx, "Client", FakeClient())

    entries = [
        (None, "query sunrise", None),
        (rid1, "indexed mountain sunrise text", 1),
        (rid2, "uncached riverside evening text", 1),
        ("mem_uncached", "brand new text", 1),
    ]
    vecs, missing_count = recall_admission.embed(engine, SCOPE.key(), entries, time.monotonic() + 5)
    assert missing_count == 2  # only query + mem_uncached hit HTTP!
    assert http_inputs == ["query sunrise", "brand new text"]
    assert pytest.approx(list(vecs[1]), abs=1e-4) == [0.9, 0.1, 0.0, 0.0]
    assert pytest.approx(list(vecs[2]), abs=1e-4) == [0.1, 0.9, 0.0, 0.0]


def test_local_embedding_separates_embed_and_rerank_locks_and_uses_mps_fp16(tmp_path, monkeypatch):
    from eventmem.core import local_embedding
    from fastapi.testclient import TestClient

    # Run the embedding loader against a synthetic offline cache and MPS device.
    for name in ("model.safetensors", "config.json", "modules.json", "tokenizer.json",
                 "tokenizer_config.json", "1_Pooling/config.json"):
        path = tmp_path / name
        path.parent.mkdir(exist_ok=True)
        path.touch()
    loaded = []

    class EmbedModel:
        def __init__(self, path, **kwargs):
            loaded.append(kwargs)

        def encode(self, texts, **kwargs):
            return [[1.0] * 32 for _ in texts]

    mps = types.SimpleNamespace(is_available=lambda: True, synchronize=lambda: None)
    torch = types.SimpleNamespace(backends=types.SimpleNamespace(mps=mps), mps=mps, float16=object())
    with monkeypatch.context() as patch:
        patch.setenv("HF_HUB_OFFLINE", "1")
        patch.setitem(sys.modules, "torch", torch)
        patch.setitem(sys.modules, "sentence_transformers", types.SimpleNamespace(SentenceTransformer=EmbedModel))
        patch.setitem(sys.modules, "huggingface_hub", types.SimpleNamespace(snapshot_download=lambda *a, **k: tmp_path))
        patch.setitem(sys.modules, "huggingface_hub.errors", types.SimpleNamespace(LocalEntryNotFoundError=FileNotFoundError))
        client = TestClient(local_embedding.create_app(tmp_path))
        response = client.post("/v1/embeddings", headers={"Authorization": "Bearer " + local_embedding.token(tmp_path)},
                               json={"model": local_embedding.MODEL, "input": "example", "dimensions": 32})
    assert response.status_code == 200
    options, = loaded
    assert options["device"] == "mps" and options["model_kwargs"]["dtype"] is torch.float16

    # Verify embed and rerank do NOT block behind a single shared lock.
    embed_entered = threading.Event()
    release_embed = threading.Event()

    class SlowEmbedModel:
        def encode(self, texts, **kwargs):
            embed_entered.set()
            release_embed.wait()
            return [[1.0, 0.0, 0.0, 0.0] for _ in texts]

    class FastReranker:
        def predict(self, pairs, **kwargs):
            return [2.0 for _ in pairs]

    app = local_embedding.create_app(tmp_path, loader=lambda: SlowEmbedModel(), rerank_loader=lambda: FastReranker())
    tok = local_embedding.token(tmp_path)
    auth = f"Bearer {tok}"

    # Extract the FastAPI route handlers to invoke them truly concurrently on separate OS threads.
    embed_route = next(r for r in app.routes if getattr(r, "path", None) == "/v1/embeddings")
    rerank_route = next(r for r in app.routes if getattr(r, "path", None) == "/v1/rerank")
    with ThreadPoolExecutor(max_workers=2) as pool:
        embed = pool.submit(embed_route.endpoint, types.SimpleNamespace(
            model=local_embedding.MODEL, input=["hello"], dimensions=4, input_type=None, input_types=None
        ), authorization=auth)
        try:
            assert embed_entered.wait(timeout=3)
            rerank = pool.submit(rerank_route.endpoint, types.SimpleNamespace(
                model=local_embedding.RERANKER_MODEL, query="q", documents=["d1"], instruction=None
            ), authorization=auth)
            assert rerank.result(timeout=3)["results"] and not embed.done()
        finally:
            release_embed.set()
        assert len(embed.result(timeout=3)["data"]) == 1


def test_contexts_build_deduplicates_graph_and_history_with_manifests(tmp_path, monkeypatch):
    engine, mind, memory, _, add_source, _ = _make_world(tmp_path)
    memory.configure({"records": True, "context": True, "graph": True, "graph_recall": True, "manifests": True})
    add_source("g-1", "synthetic lantern walk story")
    ctxs = Contexts(mind)

    graph_calls = []
    orig_graph_read = ctxs.memory.graph.read

    def spy_graph_read(*args, **kwargs):
        graph_calls.append(kwargs)
        return orig_graph_read(*args, **kwargs)

    hist_calls = []
    orig_history = ctxs.memory.history

    def spy_history(kind, *args, **kwargs):
        hist_calls.append((kind, kwargs.get("query")))
        return orig_history(kind, *args, **kwargs)

    monkeypatch.setattr(ctxs.memory.graph, "read", spy_graph_read)
    monkeypatch.setattr(ctxs.memory, "history", spy_history)

    ctxs.build("lantern walk", purpose="chat", mode="light")
    assert len([c for c in graph_calls if c.get("query") == "lantern walk"]) == 1
    assert hist_calls.count(("work", "lantern walk")) == 1
    assert hist_calls.count(("share", "lantern walk")) == 1


# ---------------------------------------------------------------------------
# A.3 SQLite Performance, Pooling, Write-Lock Reductions & 5 Missing Indexes
# ---------------------------------------------------------------------------

def test_sqlite_pooling_synchronous_normal_eviction_and_all_five_indexes(tmp_path):
    engine, mind, memory, _, add_source, _ = _make_world(tmp_path)
    # Initialize Contexts and EventGraph schemas so all tables & indexes exist.
    Contexts(mind)
    memory.graph.read(limit=5)

    with engine.db.connect() as conn1:
        sync_mode = conn1.execute("PRAGMA synchronous").fetchone()[0]
        assert sync_mode == 1  # NORMAL
        raw_id1 = id(conn1)
    with engine.db.connect() as conn2:
        assert id(conn2) == raw_id1  # pooled connection reused in same thread!

    # Nested connect in same thread opens a secondary connection cleanly without locking/erroring.
    with engine.db.connect() as outer:
        with engine.db.connect() as inner:
            assert id(inner) != id(outer)
            assert inner.execute("SELECT 1").fetchone()[0] == 1

    # Replacing the DB file on disk (new inode) evicts the stale pooled connection automatically.
    # Empty the WAL without retiring the old handle.
    with closing(sqlite3.connect(engine.db.path)) as db:
        assert db.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()[0] == 0
    alt = tmp_path / "replacement.sqlite3"
    with closing(sqlite3.connect(alt)) as db:
        db.execute("CREATE TABLE replacement_marker(id INTEGER)")
    assert conn1.execute("SELECT 1").fetchone()[0] == 1
    os.replace(alt, engine.db.path)
    engine_reopened = Engine(tmp_path / "db")
    _assert_closed(conn1)
    with engine_reopened.db.connect() as conn3:
        assert conn3 is not conn1
        assert conn3.execute("SELECT COUNT(*) FROM replacement_marker").fetchone()[0] == 0
        assert conn3.execute("SELECT value FROM meta WHERE key='schema_version'").fetchone()[0] == 1
    # Re-init mind/context/graph schemas on fresh DB for EXPLAIN QUERY PLAN checks.
    mind2 = Mind(engine_reopened, SCOPE)
    memory2 = MemoryContinuity(mind2)
    Contexts(mind2)
    memory2.graph.read(limit=5)

    def plan_text(conn, sql, params=()):
        return " | ".join(str(r["detail"]) for r in conn.execute("EXPLAIN QUERY PLAN " + sql, params).fetchall())

    with engine_reopened.db.connect() as conn:
        # (1) mind_context_cache lookup index
        p1 = plan_text(conn, "SELECT data FROM mind_context_cache WHERE scope=? AND id=?", (SCOPE.key(), "k1"))
        assert "mind_context_cache_lookup" in p1 or "sqlite_autoindex_mind_context_cache_1" in p1, p1
        p1_in = plan_text(conn, "SELECT id,data FROM mind_context_cache WHERE scope=? AND id IN ('k1','k2')", (SCOPE.key(),))
        assert "mind_context_cache_lookup" in p1_in, p1_in

        # (2) records(scope, deleted, status, valid_from)
        p2 = plan_text(conn, "SELECT id FROM records WHERE scope=? AND deleted=0 AND status='active' AND valid_from>=?", (SCOPE.key(), "2026-01-01"))
        assert "record_scope_valid" in p2, p2

        # (3) graph.candidates UNION ALL uses indexes on both branches (no full SCAN of mind_graph_nodes)
        statements = []
        conn.set_trace_callback(statements.append)
        try:
            memory2.graph.candidates(conn, limit=20)
        finally:
            conn.set_trace_callback(None)
        query, = [sql for sql in statements if "FROM mind_graph_nodes" in sql and "UNION ALL" in sql]
        p3 = plan_text(conn, query)
        assert "SCAN mind_graph_nodes" not in p3, p3
        assert "mind_graph_node_recent" in p3 and "mind_graph_node_scope" in p3, p3

        # (4) mind_runtime_events(json_extract(data, '$.source_id'))
        p4 = plan_text(conn, "SELECT data FROM mind_runtime_events WHERE scope=? AND json_extract(data,'$.source_id')=?", (SCOPE.key(), "src_1"))
        assert "mind_runtime_scope_source" in p4 or "mind_runtime_source" in p4, p4

        # (5) sources(blob) and records(json_extract(data, '$.locator.blob'))
        p5a = plan_text(conn, "SELECT 1 FROM sources WHERE blob=?", ("blob_1",))
        assert "source_blob" in p5a, p5a
        p5b = plan_text(conn, "SELECT 1 FROM records WHERE json_extract(data,'$.locator.blob')=?", ("blob_1",))
        assert "record_locator_blob" in p5b, p5b


def _assert_closed(conn):
    with pytest.raises(sqlite3.ProgrammingError, match="closed"):
        conn.execute("SELECT 1")


@pytest.mark.parametrize("by_path", [True, False])
@pytest.mark.parametrize("rollback", [True, False])
def test_retiring_a_borrowed_handle_finishes_the_transaction_then_closes(tmp_path, by_path, rollback):
    db = Engine(tmp_path / "store").db
    outcome = pytest.raises(ValueError, match="abort write") if rollback else nullcontext()
    with outcome, db.connect(write=True) as old:
        if by_path:
            close_path(db.path)
        else:
            db.close_pooled()
        with db.connect() as nested:
            assert nested is not old
        _assert_closed(nested)
        db.bump(old)
        if rollback:
            raise ValueError("abort write")
    _assert_closed(old)
    with db.connect() as fresh:
        assert fresh is not old
        assert db.generation(fresh) == (0 if rollback else 1)


def test_external_store_replacement_retires_an_idle_handle(tmp_path):
    db = Engine(tmp_path / "store").db
    other = Engine(tmp_path / "replacement").db
    with other.connect(write=True) as conn:
        other.bump(conn)
    other.close_pooled()
    with db.connect() as old:
        assert db.generation(old) == 0
    db.root.rename(tmp_path / "previous")
    other.root.rename(db.root)
    with db.connect(write=True) as fresh:
        _assert_closed(old)
        assert db.generation(fresh) == 1
        db.bump(fresh)
    assert db.generation() == 2


def test_switch_refuses_own_transaction_and_surfaces_close_failure(tmp_path, monkeypatch):
    connect = sqlite3.connect

    class FailingClose(sqlite3.Connection):
        fail = True

        def close(self):
            if self.fail:
                self.fail = False
                raise sqlite3.OperationalError("close failed")
            super().close()

    with monkeypatch.context() as patch:
        patch.setattr(sqlite3, "connect", lambda *a, **kw: connect(*a, factory=FailingClose, **kw))
        db = Engine(tmp_path / "store").db
    with db.connect() as old, pytest.raises(Conflict, match="busy"), drain_path(db.path, timeout=0):
        pytest.fail("switched inside a transaction")
    with pytest.raises(sqlite3.OperationalError, match="close failed"), drain_path(db.path, timeout=0):
        pytest.fail("switched despite failed close")
    with drain_path(db.path, timeout=0):
        _assert_closed(old)
    assert db.generation() == 0


def test_switch_drains_writer_and_idle_worker_before_reopening(tmp_path, monkeypatch):
    paused = threading.Event()
    writing = threading.Event()
    idle = threading.Event()
    connect = sqlite3.connect

    class MaintenanceConnection(sqlite3.Connection):
        def close(self):
            super().close()
            paused.set()

    # The maintainer's idle handle closes once admission has stopped.
    with monkeypatch.context() as patch:
        patch.setattr(sqlite3, "connect", lambda *a, **kw: connect(*a, factory=MaintenanceConnection, **kw))
        db = Engine(tmp_path / "store").db
    with db.connect() as local:
        assert db.generation(local) == 0
    replacement = Engine(tmp_path / "replacement").db
    with replacement.connect(write=True) as conn:
        conn.execute("UPDATE meta SET value=20 WHERE key='generation'")
    replacement.close_pooled()

    def writer():
        with db.connect(write=True) as old:
            writing.set()
            assert paused.wait(5)
            db.bump(old)
        _assert_closed(old)

    def reader():
        with db.connect() as old:
            assert db.generation(old) == 0
        idle.set()
        assert paused.wait(5)
        with db.connect(write=True) as new:
            _assert_closed(old)
            assert db.generation(new) == 20
            db.bump(new)

    with ThreadPoolExecutor(max_workers=2) as workers:
        futures = [workers.submit(writer), workers.submit(reader)]
        assert writing.wait(5) and idle.wait(5)
        with drain_path(db.path, timeout=5):
            _assert_closed(local)
            with closing(sqlite3.connect(db.path)) as old:
                assert db.generation(old) == 1
            os.replace(replacement.path, db.path)
        for future in futures:
            future.result(timeout=5)
    # The last reader exited with a cached connection.
    with drain_path(db.path, timeout=0):
        pass
    assert db.generation() == 21


def test_exiting_worker_closes_idle_handles_even_with_a_retained_exception(tmp_path):
    db = Engine(tmp_path / "store").db
    other = Engine(tmp_path / "other").db
    other.close_pooled()
    other.root.rename(tmp_path / "moved")

    def worker():
        assert db.generation() == 0
        other.generation()

    with ThreadPoolExecutor(max_workers=1) as workers:
        failed = workers.submit(worker)
    assert isinstance(failed.exception(), sqlite3.OperationalError)
    with drain_path(db.path, timeout=0):
        pass


@pytest.mark.parametrize("idle", [False, True])
def test_switch_timeout_preserves_the_original_and_resumes_borrowers(tmp_path, idle):
    db = Engine(tmp_path / "store").db
    original = db.path.stat()
    replacement = tmp_path / "replacement.sqlite3"
    sqlite3.connect(replacement).close()
    ready, release = threading.Event(), threading.Event()

    def hold():
        with db.connect() as old:
            if not idle:
                ready.set()
                assert release.wait(5)
        if idle:
            ready.set()
            assert release.wait(5)
            with db.connect() as new:
                assert new is not old
        _assert_closed(old)

    with ThreadPoolExecutor(max_workers=1) as workers:
        task = workers.submit(hold)
        try:
            assert ready.wait(5)
            with pytest.raises(Conflict, match="busy"), drain_path(db.path, timeout=0.05):
                os.replace(replacement, db.path)
            assert replacement.exists() and os.path.samestat(original, db.path.stat())
            with db.connect(write=True) as conn:
                db.bump(conn)
        finally:
            release.set()
        task.result(timeout=5)
    assert db.generation() == 1


@pytest.mark.parametrize("interrupted", [False, True])
def test_restore_closes_all_stage_handles_before_publish_or_cleanup(tmp_path, monkeypatch, interrupted):
    archive, target = tmp_path / "backup.tar.gz", tmp_path / "restored"
    source = Engine(tmp_path / "source")
    with source.db.connect(write=True) as conn:
        source.db.bump(conn)
    transfer.backup(source, archive)
    target.mkdir()
    handles = []
    checked = []
    connect, rename, remove = sqlite3.connect, Path.rename, transfer.shutil.rmtree

    def track(*args, **kwargs):
        conn = connect(*args, **kwargs)
        handles.append(conn)
        return conn

    def verify_then_move(stage, *args, **kwargs):
        assert len(handles) >= 2  # read-only validation and the stage engine
        for conn in handles:
            _assert_closed(conn)
        checked.append(stage)
        return (remove if interrupted else rename)(stage, *args, **kwargs)

    def interrupt(*args, **kwargs):
        raise RuntimeError("interrupted recovery")

    with monkeypatch.context() as patch:
        patch.setattr(sqlite3, "connect", track)
        if interrupted:
            patch.setattr(transfer, "requeue_embeddings", interrupt)
            patch.setattr(transfer.shutil, "rmtree", verify_then_move)
            with pytest.raises(RuntimeError, match="interrupted recovery"):
                transfer.restore(archive, target)
            assert not any(target.iterdir())
        else:
            patch.setattr(Path, "rename", verify_then_move)
            assert transfer.restore(archive, target)["status"] == "restored"
    stage, = checked
    assert stage.name.startswith(".memorypalace-restore-")
    assert not list(tmp_path.glob(".memorypalace-restore-*"))
    if not interrupted:
        assert (target / source.db.path.name).is_file()
        db = Engine(target).db
        assert db.generation() == 1
        with db.connect(write=True) as conn:
            db.bump(conn)
        assert db.generation() == 2


def test_queue_repair_respects_connection_variable_limit(tmp_path):
    from eventmem.core import repair

    engine = Engine(tmp_path / "db")
    with engine.db.connect(write=True) as conn:
        if hasattr(conn, "setlimit"):
            conn.setlimit(sqlite3.SQLITE_LIMIT_VARIABLE_NUMBER, 64)
        conn.executemany("INSERT INTO dirty VALUES(?,1)", [(f"mem_{i}",) for i in range(2001)])
        plan = repair.plan_queues(conn)
    assert repair.apply_queues(engine, plan)["dirty"] == 2001
    with engine.db.connect() as conn:
        assert not conn.execute("SELECT 1 FROM dirty").fetchone()


def test_worker_claim_idle_no_write_lock_and_vector_register_and_purge_watermark(tmp_path, monkeypatch):
    from eventmem.core import jobs, vectors

    engine, *_ = _make_world(tmp_path)
    # Clear any pending jobs so worker is idle.
    with engine.db.connect(write=True) as conn:
        conn.execute("UPDATE jobs SET state='complete'")

    write_calls = []
    orig_connect = engine.db.connect

    def spy_connect(write=False):
        if write:
            write_calls.append(True)
        return orig_connect(write=write)

    monkeypatch.setattr(engine.db, "connect", spy_connect)
    worker = jobs.Worker(engine)
    assert worker.claim() is None
    assert write_calls == []  # Idle Worker.claim() took ZERO write locks!

    # VectorIndex.register caches in memory: second call takes ZERO write locks.
    idx_id = vectors.VectorIndex.register(engine, "synthetic-embed", 4, "v1")
    write_calls.clear()
    assert vectors.VectorIndex.register(engine, "synthetic-embed", 4, "v1") == idx_id
    assert write_calls == []


def test_vector_purge_deletes_rows_and_skips_optimization_at_watermark(tmp_path, monkeypatch):
    from eventmem.core import vectors

    engine, mind, *_ = _make_world(tmp_path)
    idx_id = vectors.VectorIndex.register(engine, "synthetic-embed", 4, "v1")
    idx = vectors.VectorIndex(engine, idx_id)
    idx.upsert([{"id": rid, "scope": SCOPE.key(), "revision": 1, "vector": [1.0, 0.0, 0.0, 0.0]}
                for rid in ("mem_a", "mem_keep")])
    assert idx.table().count_rows("id = 'mem_a'") == 1
    with engine.db.connect(write=True) as conn:
        conn.execute("INSERT INTO tombstones VALUES('mem_a', ?)", (mind.clock(),))
    assert idx.purge() == 1
    assert idx.table().count_rows("id = 'mem_a'") == 0
    assert idx.table().count_rows("id = 'mem_keep'") == 1

    optimize_calls = []
    orig_table = idx.table

    class SpyTable:
        def __init__(self, inner):
            self._inner = inner

        def delete(self, *a, **k):
            return self._inner.delete(*a, **k)

        def optimize(self, *a, **k):
            optimize_calls.append(True)
            return self._inner.optimize(*a, **k)

    monkeypatch.setattr(idx, "table", lambda: SpyTable(orig_table()))
    assert idx.purge() == 0
    assert optimize_calls == []


def test_contexts_build_batches_memory_access_into_single_write(tmp_path, monkeypatch):
    engine, mind, memory, _, add_source, _ = _make_world(tmp_path)
    memory.configure({"records": True, "context": True})
    for i in range(5):
        add_source(f"acc-{i}", f"synthetic origami story number {i}")
    ctxs = Contexts(mind)

    access_many_calls = []
    orig_access_many = ctxs.memory.access_many

    def spy_access_many(*args, **kwargs):
        access_many_calls.append((len(args[1]), kwargs.get("conn") is not None))
        return orig_access_many(*args, **kwargs)

    monkeypatch.setattr(ctxs.memory, "access_many", spy_access_many)
    ctxs.build("origami story", purpose="chat", session="sess-batch", event_id="ev-1", mode="light")
    assert len(access_many_calls) == 1
    assert access_many_calls[0][0] >= 5 and access_many_calls[0][1] is True


# ---------------------------------------------------------------------------
# B.4 Exact 3 Wave 4 UI Host Actions
# ---------------------------------------------------------------------------

def test_ui_host_actions_window_notes_list_explore_controls_and_erase_memory(tmp_path):
    engine, mind, memory, clock, add_source, _ = _make_world(tmp_path)
    cfg = _host_config(tmp_path, engine)

    # All 3 new actions must be registered in RESIDENT_ACTIONS for serve().
    assert {"window-notes-list", "explore-controls", "erase-memory", "compact-db"} <= host.RESIDENT_ACTIONS

    # 1. window-notes-list
    memory.configure({"window_notes": True})
    s1 = add_source("wn-turn-1", "synthetic conversation turn one")
    s2 = add_source("wn-turn-2", "synthetic conversation turn two")
    note_id = "wn_synthetic_1"
    written_src = engine.receive(
        SourceInput(
            namespace=window_notes.NAMESPACE,
            key=note_id,
            scope=SCOPE,
            occurred_at=mind.clock(),
            authority="model",
            kind="episode",
            title="Kin 写给下一段的便签",
            text="这是合成的一段便签摘要。",
            metadata={"role": "assistant", "basis": "internal_thought", "host_event": "window-note"},
        ),
        derived_from=[{"source_id": s1}, {"source_id": s2}],
    )["id"]
    with engine.db.connect(write=True) as conn:
        window_notes._ensure(conn)
        conn.execute(
            "INSERT INTO mind_window_notes VALUES(?,?,?,?,?,?,?,?,?,?)",
            (
                SCOPE.key(), note_id, "conv-main", window_notes.WRITTEN, 1, 0.0,
                mind.clock(), written_src, mind.clock(),
                dumps({"conversation_id": "conv-main", "evidence": [{"source_id": s1}, {"source_id": s2}]}),
            ),
        )
    wn_res = host.dispatch(cfg, "window-notes-list", {"limit": 10})
    assert wn_res["enabled"] is True and wn_res["total"] == 1
    assert wn_res["notes"][0]["id"] == note_id
    assert "合成的一段便签摘要" in wn_res["notes"][0]["summary"]
    assert wn_res["notes"][0]["conversation_id"] == "conv-main"
    assert wn_res["notes"][0]["exchanges"] == 2

    # 2. explore-controls (read & update, including low/normal/high/emotion-driven + interests)
    from eventmem.core.models import now as utc_now
    with engine.db.connect(write=True) as conn:
        conn.execute(play.SCHEMA)
        play._add(conn, SCOPE.key(), utc_now(), play.config(conn), "手工折纸", 72.0, "persona")
    ec_read = host.dispatch(cfg, "explore-controls", {"action": "read"})
    assert ec_read["paused"] is False and ec_read["frequency"] == "emotion-driven"
    assert len(ec_read["interests"]) == 1
    assert ec_read["interests"][0]["tag"] == "手工折纸" and ec_read["interests"][0]["kind"] == "persona"
    assert ec_read["interests"][0]["strength"] == pytest.approx(0.72, abs=0.01)

    for freq in ("low", "normal", "high", "emotion-driven"):
        ec_upd = host.dispatch(
            cfg,
            "explore-controls",
            {
                "action": "update",
                "paused": freq == "low",
                "directions": ["手作", "音乐"],
                "frequency": freq,
                "minIntervalMinutes": 45,
                "command_id": f"ec-{freq}",
            },
        )
        assert ec_upd["paused"] is (freq == "low")
        assert ec_upd["directions"] == ["手作", "音乐"]
        assert ec_upd["frequency"] == freq
        assert ec_upd["minIntervalMinutes"] == 45

    # 3. erase-memory (deletes source + derived window note, returns source_ids)
    erased = host.dispatch(cfg, "erase-memory", {"id": s1, "kind": "source", "reason": "owner requested"})
    assert erased["ok"] is True
    assert s1 in erased["source_ids"]
    assert written_src in erased["source_ids"]
    # Window note derived from s1 is now gone from window-notes-list!
    wn_after = host.dispatch(cfg, "window-notes-list", {"limit": 10})
    assert wn_after["total"] == 0 and wn_after["notes"] == []


# ---------------------------------------------------------------------------
# B.5 Autonomy Vitality, Procedure Graduation, Creation Retry & SILK Decoder
# ---------------------------------------------------------------------------

def test_play_fairness_balance_gives_gentle_tendency_without_rigid_override(tmp_path):
    engine, mind, memory, clock, add_source, _ = _make_world(tmp_path)
    src = add_source("play-seed", "synthetic curiosity seed")

    # Seed 5 recent completed knowledge explorations and 0 play explorations.
    from kin_mind.exploration import Explorations
    Explorations(mind)
    with engine.db.connect(write=True) as conn:
        for i in range(5):
            at = (clock[0] - timedelta(hours=5 - i)).isoformat()
            conn.execute(
                "INSERT INTO mind_explorations(id,scope,state,created_at,data) VALUES(?,?,?,?,?)",
                (f"exp_k_{i}", SCOPE.key(), "complete", at, dumps({"exploration_target": "knowledge", "origin": "autonomous"})),
            )

    ctx = play.context(mind)
    assert ctx["recent_mix"] == {"knowledge": 5, "play": 0, "play_lean": True}

    # Create a knowledge wish (strength 75) and a play wish (strength 68).
    # Gentle +15 tendency surfaces the play wish (68 + 15 = 83 > 75).
    k_wish = mind.manage_desire(
        DesireChange(
            command_id="w-k",
            agent_version="wave34-v1",
            expected_revision=mind.read()["revision"],
            action="create",
            kind="explore",
            exploration_target="knowledge",
            topic="science",
            content="study astronomy",
            strength=75,
            completion="read one article",
            expires_at=(clock[0] + timedelta(days=2)).isoformat(),
            evidence_ids=[src],
        )
    )["desire_id"]
    p_wish = mind.manage_desire(
        DesireChange(
            command_id="w-p",
            agent_version="wave34-v1",
            expected_revision=mind.read()["revision"],
            action="create",
            kind="explore",
            exploration_target="play",
            topic="origami",
            content="browse fun paper crafts",
            strength=68,
            completion="browse for fun",
            expires_at=(clock[0] + timedelta(days=2)).isoformat(),
            evidence_ids=[src],
        )
    )["desire_id"]
    cand = ActionEvents(mind).exploration_candidate()
    assert cand["state"] == "ready" and cand["desire"]["id"] == p_wish

    # A much stronger knowledge wish (strength 95 > 68 + 15 = 83) still wins: pure tendency, never rigid script!
    k_urgent = mind.manage_desire(
        DesireChange(
            command_id="w-k-high",
            agent_version="wave34-v1",
            expected_revision=mind.read()["revision"],
            action="create",
            kind="explore",
            exploration_target="knowledge",
            topic="physics",
            content="deep curiosity question",
            strength=95,
            completion="investigate",
            expires_at=(clock[0] + timedelta(days=2)).isoformat(),
            evidence_ids=[src],
        )
    )["desire_id"]
    cand2 = ActionEvents(mind).exploration_candidate()
    assert cand2["state"] == "ready" and cand2["desire"]["id"] == k_urgent and k_wish != k_urgent


def test_completed_plan_runs_need_attribution_and_replay_to_graduate_procedure(tmp_path):
    from kin_mind.autonomy_models import ActionDecision, PlanChange, PlanStep, ProcedureCandidate
    from test_autonomous_plans import create as create_plan
    from test_autonomous_plans import decide as decide_plan

    engine, mind, memory, clock, add_source, init = _make_world(tmp_path)
    memory.configure({"records": True, "semantic": True, "semantic_actions": True, "autonomous_plans": True, "creative_execution": True, "procedure_learning": True})
    plans = AutonomousPlans(mind)
    methods = Procedures(mind)

    def source_fn(key, authority="explicit"):
        return add_source(key, f"synthetic {key}", role="user" if authority == "explicit" else "assistant")

    src = source_fn("proc-seed")
    env = (mind, plans, source_fn, clock, init)

    def run_and_complete_plan(idx: int):
        res_src = source_fn(f"res-{idx}")
        plan = decide_plan(env, create_plan(env, actor="create", key=f"card-plan-{idx}"))
        claimed = plans.claim("create", f"worker-{idx}")["run"]
        plans.settle(
            claimed["id"],
            f"worker-{idx}",
            claimed["fence"],
            state="completed",
            result={"verified": True, "source_id": res_src, "summary": f"card {idx} done"},
        )
        return claimed["id"]

    run1 = run_and_complete_plan(1)
    # Propose a candidate procedure backed by run1 (1 case -> remains candidate).
    with engine.db.connect(write=True) as conn:
        refs = mind._evidence(conn, [src])
        proc = methods.propose(
            conn,
            ProcedureCandidate(
                key="greeting-card-method",
                title="Greeting card craft workflow",
                applicable_when="making a greeting card",
                steps=["draft layout", "write markdown"],
                tools=["create"],
                environment={},
                success_criteria="nonempty markdown card",
                reason="verified card creation workflow",
                evidence_ids=[src],
                result_ids=[run1],
            ),
            "proc-cmd-1",
            {"provider": "synthetic"},
            refs,
        )
    assert proc["status"] == "candidate"

    # Two plan runs using the same generic actor are not proof of method use.
    from test_memory_learning import review_additional_case
    run2 = run_and_complete_plan(2)
    assert run2 != run1
    completion = memory.ingest({"id": run2 + ":result", "kind": "task-result", "task_id": run2,
                                "at": mind.clock(), "verified": True, "text": "Drafted the layout and wrote markdown."})
    with engine.db.connect() as conn:
        assert methods.outcome(conn, run2) == methods.outcome(conn, completion["id"])
        assert methods.get(conn, proc["id"])["status"] == "candidate"
        assert not conn.execute("SELECT 1 FROM mind_procedure_trials WHERE procedure_id=?", (proc["id"],)).fetchone()
    review_additional_case(methods, proc, run2)
    with engine.db.connect() as conn:
        graduated = methods.get(conn, proc["id"])
        assert graduated["status"] == "active"
        trials = conn.execute(
            "SELECT COUNT(*) FROM mind_procedure_trials WHERE scope=? AND procedure_id=?",
            (SCOPE.key(), proc["id"]),
        ).fetchone()[0]
        assert trials >= 2


def test_creation_transient_review_retry_and_resume_preserving_artifacts(tmp_path):
    from test_creation import Review, ready

    engine, mind, memory, clock, add_source, init = _make_world(tmp_path)
    memory.configure({"records": True, "semantic": True, "semantic_actions": True, "autonomous_plans": True, "creative_execution": True})
    plans = AutonomousPlans(mind)

    def source_fn(key, authority="explicit"):
        return engine.receive(
            SourceInput(
                namespace="planning-test",
                key=key,
                text=key,
                scope=SCOPE,
                authority=authority,
                occurred_at=mind.clock(),
                metadata={"role": "user" if authority == "explicit" else "assistant", "host_event": "message"},
            )
        )["id"]

    env = (mind, plans, source_fn, clock, init)
    # 1. Transient TimeoutError once -> retries in place and completes cleanly on attempt 2.
    (tmp_path / "run1").mkdir()
    _, _, run1, result1, cfg1 = ready(env, tmp_path / "run1")

    class FlakyOnce(Review):
        def __init__(self):
            self.calls = 0

        def structured(self, *args, **kwargs):
            self.calls += 1
            if self.calls == 1:
                raise TimeoutError("transient review timeout")
            return super().structured(*args, **kwargs)

    flaky = FlakyOnce()
    settled1 = accept_result(mind, cfg1, {"run_id": run1["id"], "owner": "worker", "fence": 1, "result": result1}, flaky)
    assert settled1["state"] == "completed" and flaky.calls == 2

    # 2. Persistent outage interrupts with preserved workspace artifacts, then `resume_review=True` completes cleanly!
    engine2, mind2, memory2, clock2, _, init2 = _make_world(tmp_path, name="db2")
    memory2.configure({"records": True, "semantic": True, "semantic_actions": True, "autonomous_plans": True, "creative_execution": True})
    plans2 = AutonomousPlans(mind2)

    def source_fn2(key, authority="explicit"):
        return engine2.receive(
            SourceInput(
                namespace="planning-test",
                key=key,
                text=key,
                scope=SCOPE,
                authority=authority,
                occurred_at=mind2.clock(),
                metadata={"role": "user" if authority == "explicit" else "assistant", "host_event": "message"},
            )
        )["id"]

    env2 = (mind2, plans2, source_fn2, clock2, init2)
    (tmp_path / "run2").mkdir()
    _, _, run2, result2, cfg2 = ready(env2, tmp_path / "run2")

    class AlwaysTimeout:
        def structured(self, *args, **kwargs):
            raise TimeoutError("reviewer down")

    interrupted = accept_result(
        mind2, cfg2, {"run_id": run2["id"], "owner": "worker", "fence": 1, "result": result2}, AlwaysTimeout()
    )
    assert interrupted["state"] == "interrupted"
    assert interrupted["result"]["resume_action"] == "review-existing-artifacts"
    assert Path(result2["artifacts"][0]["path"]).is_file()

    resumed = accept_result(
        mind2,
        cfg2,
        {"run_id": run2["id"], "owner": "worker", "fence": 1, "result": result2, "resume_review": True},
        Review(),
    )
    assert resumed["state"] == "completed" and resumed["result"]["verified"] is True


def test_transcribe_silk_v3_detection_pilk_decode_and_missing_diagnostic(tmp_path, monkeypatch):
    script_path = Path(__file__).resolve().parents[2] / "scripts" / "transcribe.py"
    spec = importlib.util.spec_from_file_location("kin_transcribe_script", script_path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)

    silk_raw = tmp_path / "voice1.silk"
    silk_raw.write_bytes(b"#!SILK_V3" + b"\x00" * 32)
    silk_wechat = tmp_path / "voice2.silk"
    silk_wechat.write_bytes(b"\x02#!SILK_V3" + b"\x00" * 32)
    plain_wav = tmp_path / "plain.wav"
    plain_wav.write_bytes(b"RIFF\x00\x00\x00\x00WAVEfmt ")

    assert mod.is_silk_v3(str(silk_raw)) is True
    assert mod.is_silk_v3(str(silk_wechat)) is True
    assert mod.is_silk_v3(str(plain_wav)) is False

    # Missing `pilk` returns a clear diagnostic RuntimeError.
    monkeypatch.setitem(sys.modules, "pilk", None)
    with pytest.raises(RuntimeError, match="pilk"):
        mod.decode_silk_to_wav(str(silk_wechat))

    # When `pilk` is installed, decodes to a valid 24kHz mono 16-bit WAV temp file.
    fake_pilk = types.SimpleNamespace(
        decode=lambda src, dst, pcm_rate=24000: Path(dst).write_bytes(b"\x00\x00" * (pcm_rate // 2))
    )
    monkeypatch.setitem(sys.modules, "pilk", fake_pilk)
    wav_path, duration = mod.prepare_wav(str(silk_wechat))
    try:
        assert duration == pytest.approx(0.5, abs=0.01)
        with wave.open(wav_path, "rb") as w:
            assert (w.getnchannels(), w.getsampwidth(), w.getframerate()) == (1, 2, 24000)
    finally:
        os.unlink(wav_path)
