"""Automatic recall through the manifest, graph and lexical candidate pools."""
import json

import pytest
from eventmem.core import Engine
from eventmem.core.models import Scope, SourceInput
from kin_mind import recall_admission
from kin_mind.context import Contexts
from kin_mind.continuity_manifest import ContinuityManifest
from kin_mind.memory import DEFAULTS, MemoryContinuity
from kin_mind.state import DesireChange, Mind


@pytest.fixture
def system(tmp_path):
    engine = Engine(tmp_path / "db")
    mind = Mind(engine, Scope(persona="synthetic-emergence"), clock=lambda: "2026-08-10T12:00:00+00:00")

    def source(key, text):
        return engine.receive(SourceInput(
            scope=mind.scope, namespace="synthetic", key=key, text=text,
            authority="explicit", occurred_at=mind.clock(), extract=False,
        ))["id"]

    seed = source("seed", "Synthetic setup")
    mind.initialize(agent_version="fixture", evidence_ids=[seed])
    memory = MemoryContinuity(mind)
    memory.configure({"records": True, "context": True, "manifests": True, "recall_admission": "on"})
    return mind, memory, source


def build(mind, query, **options):
    packed = Contexts(mind).build(query, automatic=True, **options)
    with mind.engine.db.connect() as conn:
        [row] = conn.execute("SELECT data FROM mind_recall_observations").fetchall()
    return {item["id"] for item in packed["index"]}, json.loads(row[0])


@pytest.fixture
def desire(system):
    mind, _, _ = system
    return mind.manage_desire(DesireChange(
        command_id="kite", agent_version="fixture", expected_revision=mind.read()["revision"],
        action="create", subjective=True, kind="explore", topic="风筝", content="今天 测量 风",
        strength=60, expires_at="2026-08-11T12:00:00+00:00", completion="Measurement recorded",
        reason="Synthetic experiment",
    ))["desire_id"]


def test_desire_requires_meaningful_overlap(system, desire):
    mind, _, _ = system
    manifest = ContinuityManifest(mind)
    for query in ("风", "今天"):
        assert desire not in {i["id"] for i in manifest.select(query, gated=True)["items"]}
    assert desire in {i["id"] for i in manifest.select("风筝", gated=True)["items"]}


@pytest.mark.parametrize("passes", [True, False])
def test_ordinary_desire_requires_admission(system, desire, monkeypatch, passes):
    mind, _, _ = system

    def embed(engine, scope, entries, deadline):
        return [[1, 0] if key is None or passes else [0, 1] for key, _, _ in entries], len(entries)

    monkeypatch.setattr(recall_admission, "embed", embed)
    shown, observation = build(mind, "风筝")
    candidate = next(c for c in observation["candidates"] if c["id"] == desire)
    assert candidate["route"] == "desire"
    assert (desire in shown) == passes
    if passes:
        assert desire in observation["admitted"]
    else:
        assert {"id": desire, "reason": "below_threshold"} in observation["dropped"]


def test_active_desire_passes_directly_even_without_overlap(system, desire):
    mind, _, _ = system
    shown, observation = build(mind, "unrelated", intent={"concern_ids": [desire]})
    assert desire in shown
    assert desire not in {c["id"] for c in observation["candidates"]}


def test_graph_fallback_is_optional_only_for_queries_with_terms(system):
    mind, memory, source = system
    memory.configure({"graph": True, "graph_recall": True})
    graph = memory.graph
    old = "2026-08-01T12:00:00+00:00"
    sid = source("nodes", "Synthetic graph evidence")
    with mind.engine.db.connect(write=True) as conn:
        for key, kind, title, at in (
            ("graph_hit", "event", "beacon", old),
            ("graph_recent", "event", "meadow", mind.clock()),
            ("graph_thread", "thread", "valley", old),
        ):
            graph._put(conn, {
                "id": key, "kind": kind, "title": title, "text": title, "occurred_at": at,
                "source_ids": [sid], "evidence": graph.proof(conn, [sid]), "basis": "explicit",
            })

    fallback = {"graph_recent", "graph_thread"}
    with mind.engine.db.connect() as conn:
        def ids(query, **options):
            return {n["id"] for n in graph.candidates(conn, query, **options)}

        assert ids("beacon") == ids("beacon", include_recent_fallback=True) == fallback | {"graph_hit"}
        assert ids("beacon", include_recent_fallback=False) == {"graph_hit"}
        assert ids("missing", include_recent_fallback=False) == set()
        assert ids("") == ids("", include_recent_fallback=False) == fallback
        assert ids("  ", include_recent_fallback=False) == fallback

    assert {n["id"] for n in graph.read(query="beacon")["nodes"]} == fallback | {"graph_hit"}
    _, observation = build(mind, "beacon")
    assert {c["id"] for c in observation["candidates"] if c["route"] == "graph"} == {"graph_hit"}


def test_admission_defaults():
    assert recall_admission.POOL["lexical"] == 20
    assert recall_admission.POOL["desire"] == 2
    assert recall_admission.TOP_RERANK == 12
    assert DEFAULTS["recall_admission_quota"] == recall_admission.DEFAULT_QUOTA == 6
    assert DEFAULTS["recall_rerank_threshold"] == recall_admission.DEFAULT_RERANK_THRESHOLD == 0.60


def test_lexical_pool_considers_32_scores_20_and_reranks_12(system, monkeypatch):
    mind, memory, source = system
    memory.configure({"recall_reranker": True})
    for n in range(34):
        source(f"sample-{n}", f"Prism sample {n}")

    def embed(engine, scope, entries, deadline):
        return [[1, 0] for _ in entries], len(entries)

    def rerank(engine, query, documents, deadline):
        return [0.61] * 7 + [0.59] * (len(documents) - 7)

    monkeypatch.setattr(recall_admission, "embed", embed)
    monkeypatch.setattr(recall_admission, "rerank", rerank)
    _, observation = build(mind, "prism")
    lexical = [c for c in observation["candidates"] if c["route"] == "lexical"]
    assert len(lexical) == 32
    assert {d["id"] for d in observation["dropped"] if d["reason"] == "pool"} == {c["id"] for c in lexical[20:]}
    assert observation["timings"]["scored"] == 20
    assert observation["timings"]["reranked"] == 12
    assert observation["threshold"] == 0.60
    assert len(observation["admitted"]) == 6
