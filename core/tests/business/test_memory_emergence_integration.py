"""End-to-end integration tests for automatic memory emergence budget, excerpting, MPS lock, and rerank cues."""

from __future__ import annotations

import json
import threading
import time
from datetime import timedelta

import pytest
from eventmem.core import Engine
from eventmem.core.local_embedding import MODEL, RERANKER_MODEL, create_app, token
from eventmem.core.models import RecallRequest, RecordInput, Scope, SourceInput
from eventmem.core.retrieval import candidates, tokens
from fastapi.testclient import TestClient
from kin_mind import recall_admission
from kin_mind.context import Contexts
from kin_mind.memory import MemoryContinuity
from kin_mind.state import Mind


@pytest.fixture
def env(tmp_path):
    clock = [0]
    base = "2026-06-15T12:00:00+00:00"

    def tick():
        from datetime import datetime, timezone

        dt = datetime.fromisoformat(base) + timedelta(minutes=clock[0])
        return dt.astimezone(timezone.utc).isoformat()

    engine = Engine(tmp_path / "db")
    scope = Scope(project="test", persona="Kin", collection="default", world="real")
    mind = Mind(engine, scope, clock=tick)
    seed = engine.receive(
        SourceInput(scope=scope, namespace="synthetic", key="seed", text="init", authority="explicit", occurred_at=tick(), extract=False)
    )["id"]
    mind.initialize(agent_version="fixture", evidence_ids=[seed])
    memory = MemoryContinuity(mind)
    memory.configure({"records": True, "context": True, "recall_admission": "on", "recall_reranker": True})
    return engine, scope, mind, memory, clock


def test_budget_line_strips_recalled_facts_and_packs_five_memories_in_1800(env):
    _, _, mind, _, _ = env
    contexts = Contexts(mind)
    affect = {
        "id": "affect",
        "revision": 10,
        "basis": "inferred",
        "text": json.dumps(
            {
                "affect_layers": {"feeling": "calm"},
                "dimensions": {f"d{i}": {"value": 50} for i in range(25)},
                "energy_context": {"value": 60, "tier": "normal", "fatigue": 5.0},
                "concerns": [],
            },
            ensure_ascii=False,
        ),
    }
    artifact = {
        "id": "art_session-1:g1",
        "revision": "1:0:::",
        "basis": "observed",
        "text": "report_draft_v2.docx",
        "facts": {
            "artifact_paths": ["/synthetic/works/w1/report_draft_v2.docx"],
            "as_of": "2026-06-15T12:00:00+00:00",
            "kind": "artifact",
            "relations_available": 1,
            "state": "active",
            "state_basis": "memory-node-validity",
            "time": {
                "as_of": "2026-06-15T12:00:00+00:00",
                "basis": "unspecified",
                "event_at": None,
                "record_updated_at": "2026-06-15T12:00:00+00:00",
                "stored_time": "2026-06-15T12:00:00+00:00",
            },
            "sources": [
                {
                    "recipient_person_id": "person:friend_a",
                    "recorded_at": "2026-06-15T12:00:00+00:00",
                    "source_age_hours": 0.0,
                    "source_at": "2026-06-15T12:00:00+00:00",
                    "source_id": "src_artifact_001",
                    "speaker_person_id": "agent:kin",
                }
            ],
        },
    }
    memories = [
        {
            "id": f"mem_{i}",
            "revision": 1,
            "basis": "explicit",
            "text": f"Memory note {i}: project lantern schedule confirmed for next Friday afternoon.",
            "facts": {
                "as_of": "2026-06-15T12:00:00+00:00",
                "kind": "episode",
                "relations_available": 2,
                "state": "active",
                "state_basis": "memory-node-validity",
                "time": {
                    "as_of": "2026-06-15T12:00:00+00:00",
                    "basis": "source",
                    "event_at": "2026-06-14T10:00:00+00:00",
                    "record_updated_at": "2026-06-14T10:01:00+00:00",
                    "stored_time": "2026-06-14T10:01:00+00:00",
                },
                "sources": [
                    {
                        "recipient_person_id": "person:person_a",
                        "recorded_at": "2026-06-14T10:01:00+00:00",
                        "source_age_hours": 26.0,
                        "source_at": "2026-06-14T10:00:00+00:00",
                        "source_id": f"src_mem_{i}",
                        "speaker_person_id": "person:person_a",
                    }
                ],
            },
        }
        for i in range(5)
    ]

    # Invisible provenance JSON should not inflate _budget_line.
    assert tokens(contexts._budget_line(artifact)) < tokens(contexts._line(artifact)) // 2
    assert tokens(contexts._budget_line(memories[0])) < tokens(contexts._line(memories[0]))

    packed = contexts.pack([affect, *memories, artifact], "lantern", 1300, allow_model=False, persist=False, compact_recalled=True)
    assert packed["omitted_ids"] == []
    assert set(packed["covered_ids"]) == {"affect", "art_session-1:g1", *(f"mem_{i}" for i in range(5))}
    # Full wire text still carries provenance sources for erasure / renderer attribution.
    assert '"source_id":"src_mem_0"' in packed["text"]

    # Explicit pack (compact_recalled=False default) respects full JSON wire budget.
    explicit_packed = contexts.pack([affect, *memories, artifact], "lantern", 1300, allow_model=False, persist=False)
    assert tokens(explicit_packed["text"]) <= 1300 or len(explicit_packed["omitted_ids"]) > 0


def test_automatic_build_excerpts_oversized_memory_while_explicit_read_stays_verbatim(env, monkeypatch):
    engine, scope, mind, _, _ = env
    long_body = ("Background chatter before main note. " * 25) + "LANTERN_KEY_DETAIL: bring spare batteries for the ridge camp. " + ("Trailing notes after main note. " * 25)
    assert len(long_body) > 1000
    src = engine.receive(
        SourceInput(
            scope=scope,
            namespace="synthetic",
            key="long-1",
            text=long_body,
            authority="explicit",
            occurred_at=mind.clock(),
            extract=False,
        )
    )
    engine.add_record(
        RecordInput(
            scope=scope,
            kind="episode",
            content=long_body,
            valid_from=mind.clock(),
            source_ids=[src["id"]],
        ),
        command_id="cmd_long_1",
    )

    monkeypatch.setattr(recall_admission, "embed", lambda eng, sc, entries, deadline: ([[1.0, 0.0] for _ in entries], len(entries)))
    monkeypatch.setattr(recall_admission, "rerank", lambda eng, q, docs, deadline: [0.95 for _ in docs])

    contexts = Contexts(mind)
    auto_res = contexts.build(
        query="LANTERN_KEY_DETAIL ridge camp",
        purpose="chat",
        mode="light",
        budget=1800,
        session="sess-auto-excerpt",
        allow_model=False,
        automatic=True,
    )
    auto_lines = [json.loads(line) for line in auto_res["rendered_text"].splitlines() if line.startswith("{")]
    mem_auto = [item for item in auto_lines if item["id"].startswith("mem_") and "LANTERN_KEY_DETAIL" in item["text"]]
    assert mem_auto, "Expected admitted oversized memory to appear in automatic context"
    assert len(mem_auto[0]["text"]) < len(long_body)
    assert "kin_recall" in mem_auto[0]["text"]
    assert mem_auto[0]["facts"].get("truncated") is True
    idx_entry = next(entry for entry in auto_res["index"] if entry["id"] == mem_auto[0]["id"])
    assert idx_entry["depth"] == "summary"

    # Unspaced Chinese query still centers oversized excerpt on matching CJK bigrams.
    from kin_mind.budget_excerpt import excerpt_oversized_item

    cjk_item = {"id": "mem_cjk_1", "text": ("背景铺垫" * 150) + "蓝鲸项目周五交付验收"}
    cjk_ex = excerpt_oversized_item(cjk_item, "蓝鲸项目什么时候交付？")
    assert "蓝鲸" in cjk_ex["text"]
    assert cjk_ex["facts"]["truncated"] is True

    explicit_res = contexts.build(
        query="LANTERN_KEY_DETAIL ridge camp",
        purpose="read",
        mode="deep",
        budget=4000,
        session="sess-explicit-read",
        allow_model=False,
        automatic=False,
    )
    exp_lines = [json.loads(line) for line in explicit_res["text"].splitlines() if line.startswith("{")]
    mem_exp = [item for item in exp_lines if item["id"].startswith("mem_") and "LANTERN_KEY_DETAIL" in item["text"]]
    assert mem_exp, "Expected explicit read to return full original record"
    assert long_body in mem_exp[0]["text"]
    assert not mem_exp[0].get("facts", {}).get("truncated")


def test_mps_local_embedding_app_serializes_embed_and_rerank(tmp_path):
    active = 0
    max_active = 0
    gate = threading.Lock()

    class SlowEmbedder:
        def encode(self, texts, **_kwargs):
            nonlocal active, max_active
            with gate:
                active += 1
                max_active = max(max_active, active)
            time.sleep(0.08)
            with gate:
                active -= 1
            return [[1.0] * 32 for _ in texts]

    class SlowReranker:
        def predict(self, pairs, **_kwargs):
            nonlocal active, max_active
            with gate:
                active += 1
                max_active = max(max_active, active)
            time.sleep(0.08)
            with gate:
                active -= 1
            return [2.0 for _ in pairs]

    app = create_app(tmp_path, loader=SlowEmbedder, rerank_loader=SlowReranker, device="mps")
    auth = {"Authorization": f"Bearer {token(tmp_path)}"}
    client = TestClient(app)

    errors = []
    statuses = {}

    def post(path, payload):
        try:
            statuses[path] = client.post(path, headers=auth, json=payload).status_code
        except BaseException as exc:
            errors.append(exc)

    t1 = threading.Thread(target=post, args=("/v1/embeddings", {"model": MODEL, "input": ["alpha"], "dimensions": 32}))
    t2 = threading.Thread(target=post, args=("/v1/rerank", {
        "model": RERANKER_MODEL, "query": "alpha", "documents": ["alpha doc"]}))
    t1.start()
    t2.start()
    t1.join(timeout=5)
    t2.join(timeout=5)
    assert not t1.is_alive() and not t2.is_alive()
    if errors:
        raise errors[0]
    assert statuses == {"/v1/embeddings": 200, "/v1/rerank": 200}
    assert max_active == 1


def test_reranker_receives_date_and_speaker_metadata_prefix(env, monkeypatch):
    _, _, mind, _, _ = env
    seen_docs = []

    monkeypatch.setattr(recall_admission, "embed", lambda eng, sc, entries, deadline: ([[1.0, 0.0] for _ in entries], len(entries)))

    def capture_rerank(eng, q, docs, deadline):
        seen_docs.extend(docs)
        return [0.91 for _ in docs]

    monkeypatch.setattr(recall_admission, "rerank", capture_rerank)
    contexts = Contexts(mind)
    adm = recall_admission.Admission(contexts)
    item = {
        "id": "mem_meta_1",
        "revision": 1,
        "text": "Tent poles packed in the garage.",
        "facts": {
            "sources": [
                {
                    "source_at": "2026-06-10T08:30:00+00:00",
                    "speaker_person_id": "person:person_a",
                }
            ]
        },
    }
    res = adm.run(
        "tent poles",
        [(item, "lexical")],
        settings={"recall_reranker": True, "recall_rerank_threshold": 0.60, "recall_admission_quota": 6},
        seen={},
        record=True,
    )
    assert len(res["admitted"]) == 1
    assert seen_docs and seen_docs[0].startswith("[2026-06-10 | 小光] ")


def test_retrieval_recency_tie_break_prefers_recent_over_old(tmp_path):
    engine = Engine(tmp_path / "ret")
    scope = Scope(project="test", persona="Kin", collection="default", world="real")
    src_old = engine.receive(
        SourceInput(
            scope=scope,
            namespace="synthetic",
            key="old-rec",
            text="old",
            authority="explicit",
            occurred_at="2025-01-01T00:00:00+00:00",
            extract=False,
        )
    )
    old_rec = engine.add_record(
        RecordInput(
            scope=scope,
            kind="episode",
            content="camping lantern battery pack note",
            valid_from="2025-01-01T00:00:00+00:00",
            importance=0.5,
            source_ids=[src_old["id"]],
        ),
        command_id="cmd_old_rec",
    )
    src_new = engine.receive(
        SourceInput(
            scope=scope,
            namespace="synthetic",
            key="new-rec",
            text="new",
            authority="explicit",
            occurred_at="2026-06-14T00:00:00+00:00",
            extract=False,
        )
    )
    new_rec = engine.add_record(
        RecordInput(
            scope=scope,
            kind="episode",
            content="camping lantern battery pack note",
            valid_from="2026-06-14T00:00:00+00:00",
            importance=0.5,
            source_ids=[src_new["id"]],
        ),
        command_id="cmd_new_rec",
    )
    docs, _, _ = candidates(
        engine,
        RecallRequest(scope=scope, query="camping lantern battery pack", scenario="companion", mode="fast", at="2026-06-15T00:00:00+00:00"),
        full_lexical=True,
    )
    ids = [d["id"] for d in docs]
    assert ids.index(new_rec["id"]) < ids.index(old_rec["id"])
