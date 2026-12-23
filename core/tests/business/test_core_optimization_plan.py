"""Regression tests for Core provenance compaction, image/text artifact verification,
and Appraisal prompt caching, bloat reduction, transient retries, and HTTP client pooling."""

from __future__ import annotations

import json
import struct
import zlib
from copy import deepcopy
from datetime import datetime, timezone
from pathlib import Path

import httpx
import pytest
from pydantic import BaseModel

from eventmem.core import Engine
from eventmem.core.db import Conflict
from eventmem.core.models import ModelRole, Scope, SourceInput
from kin_mind import appraisal as A
from kin_mind.appraisal import (
    APPRAISAL_MODEL,
    Appraisal,
    Appraisals,
    DeepSeek,
    apply_anthropic_cache_control,
)
from kin_mind.creation import accept_result, _verify_raster_image_stdlib
from kin_mind.decision_context import compact_plan, model_brief
from kin_mind.erasure import ERASED
from kin_mind.exploration import Explorations
from kin_mind.host import dispatch
from kin_mind.memory import MemoryContinuity, fingerprint_file
from kin_mind.model_config import wire_request, wire_response
from kin_mind.model_runtime import close_client, request_client
from kin_mind.plans import AutonomousPlans
from kin_mind.state import Mind
from test_erasure import settle, texts_everywhere

pytest_plugins = ("test_kin_mind", "test_autonomous_plans")


def _count_cache_control(obj) -> int:
    if isinstance(obj, list):
        return sum(_count_cache_control(item) for item in obj)
    if isinstance(obj, dict):
        return int("cache_control" in obj) + sum(_count_cache_control(v) for v in obj.values())
    return 0


def _make_png(width: int, height: int) -> bytes:
    def chunk(tag: bytes, payload: bytes) -> bytes:
        crc = zlib.crc32(tag + payload) & 0xFFFFFFFF
        return struct.pack(">I", len(payload)) + tag + payload + struct.pack(">I", crc)

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    raw = b"".join(b"\x00" + b"\x00\x00\x00" * width for _ in range(height))
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b"")


def _make_gif(width: int, height: int) -> bytes:
    # Minimal valid GIF89a with 1x1 global color table + image descriptor + trailer.
    header = b"GIF89a" + struct.pack("<HHBBB", width, height, 0x80, 0, 0)
    gct = b"\x00\x00\x00\xff\xff\xff"
    img = b"\x2c" + struct.pack("<HHHHB", 0, 0, 1, 1, 0) + b"\x02\x02\x44\x01\x00"
    return header + gct + img + b"\x3b"


def _make_jpeg(width: int, height: int) -> bytes:
    # Minimal valid JPEG marker stream with APP0 + SOF0 + SOS + EOI.
    app0 = b"\xff\xe0" + struct.pack(">H", 16) + b"JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00"
    sof0 = b"\xff\xc0" + struct.pack(">HBHHB", 11, 8, height, width, 1) + b"\x01\x11\x00"
    sos = b"\xff\xda" + struct.pack(">HB", 8, 1) + b"\x01\x00\x00\x3f\x00"
    return b"\xff\xd8" + app0 + sof0 + sos + b"\x00\xff\xd9"


def _make_webp_vp8(width: int, height: int) -> bytes:
    # VP8 keyframe bitstream header with start code 9d 01 2a + 14-bit width/height.
    vp8_payload = bytes([0x10, 0x00, 0x00, 0x9D, 0x01, 0x2A]) + struct.pack("<HH", width, height) + b"\x00\x00"
    chunk = b"VP8 " + struct.pack("<I", len(vp8_payload)) + vp8_payload
    return b"RIFF" + struct.pack("<I", 4 + len(chunk)) + b"WEBP" + chunk


def _make_webp_vp8l(width: int, height: int) -> bytes:
    bits = ((width - 1) & 0x3FFF) | (((height - 1) & 0x3FFF) << 14)
    vp8l_payload = b"\x2f" + struct.pack("<I", bits) + b"\x00"
    chunk = b"VP8L" + struct.pack("<I", len(vp8l_payload)) + vp8l_payload
    return b"RIFF" + struct.pack("<I", 4 + len(chunk)) + b"WEBP" + chunk


def _make_webp_vp8x(width: int, height: int) -> bytes:
    vp8x_payload = b"\x00\x00\x00\x00" + (width - 1).to_bytes(3, "little") + (height - 1).to_bytes(3, "little")
    chunk = b"VP8X" + struct.pack("<I", len(vp8x_payload)) + vp8x_payload
    return b"RIFF" + struct.pack("<I", 4 + len(chunk)) + b"WEBP" + chunk


# ---------------------------------------------------------------------------
# 1. Model-facing brief & plan projection (decision_context, exploration, plans)
# ---------------------------------------------------------------------------


def test_model_brief_strips_bulky_provenance_without_mutating_input():
    huge_sources = [f"src_{i:032x}" for i in range(4100)]
    huge_records = [f"mem_{i:032x}" for i in range(4100)]
    huge_shown = [{"source_id": sid} for sid in huge_sources[:500]]
    runtime_event_text = json.dumps({
        "kind": "task-result",
        "text": "Finished synthetic comic draft",
        "summary": "All panels verified",
        "plan_id": "plan_demo",
        "step_id": "make",
        "verified": True,
        "completion_review": {"complete": True, "reason": "Looks solid"},
        "native_receipt": {"executor": "kin-swarm", "model": "synthetic-model"},
        "review_receipt": {"usage": {"input_tokens": 99999}},
        "input_source_ids": huge_sources,
        "shown_sources": huge_shown,
        "runtime_source_ids": huge_sources[:20],
        "artifact": {
            "artifact_id": "art_0",
            "path": "/synthetic/out.png",
            "bytes": 1024,
            "source_ids": huge_sources,
            "evaluated_sources": huge_shown,
        },
    })
    raw_brief = {
        "question": "Continue synthetic draft",
        "work_history": {
            "items": [{
                "id": "work_1",
                "title": "Synthetic work",
                "summary": "Prior draft summary",
                "source_ids": huge_sources,
                "record_ids": huge_records,
                "evaluated_sources": huge_shown,
                "share_coverage": {"state": "unshared", "source_ids": huge_sources},
            }],
            "total": 1,
        },
        "share_history": {
            "items": [{
                "id": "share_1",
                "text": "Shared synthetic note",
                "source_ids": huge_sources,
                "record_ids": huge_records,
                "input_source_ids": huge_sources,
            }],
            "total": 1,
        },
        "known_evidence": [
            {"id": "mem_1", "source_id": "src_1", "text": runtime_event_text},
            {"id": "mem_2", "source_id": "src_2", "text": "Plain text evidence"},
        ],
    }
    raw_size = len(json.dumps(raw_brief))
    snapshot = deepcopy(raw_brief)

    slim = model_brief(raw_brief)
    slim_size = len(json.dumps(slim))

    # Original brief is never mutated.
    assert raw_brief == snapshot
    # Massive reduction (>95% smaller).
    assert slim_size < raw_size * 0.05
    work_item = slim["work_history"]["items"][0]
    assert work_item["title"] == "Synthetic work" and work_item["summary"] == "Prior draft summary"
    for banned in ("source_ids", "record_ids", "evaluated_sources", "input_source_ids", "shown_sources"):
        assert banned not in work_item
    assert "source_ids" not in work_item["share_coverage"]
    share_item = slim["share_history"]["items"][0]
    assert share_item["text"] == "Shared synthetic note"
    assert "source_ids" not in share_item and "record_ids" not in share_item and "input_source_ids" not in share_item

    ev0 = json.loads(slim["known_evidence"][0]["text"])
    assert ev0["text"] == "Finished synthetic comic draft"
    assert ev0["summary"] == "All panels verified"
    assert ev0["completion_review"] == {"complete": True, "reason": "Looks solid"}
    assert ev0["native_receipt"]["executor"] == "kin-swarm"
    assert ev0["plan_id"] == "plan_demo" and ev0["step_id"] == "make" and ev0["verified"] is True
    assert ev0["artifact"]["artifact_id"] == "art_0" and ev0["artifact"]["bytes"] == 1024
    for banned in ("input_source_ids", "shown_sources", "runtime_source_ids", "review_receipt"):
        assert banned not in ev0
    assert "source_ids" not in ev0["artifact"] and "evaluated_sources" not in ev0["artifact"]
    assert slim["known_evidence"][1]["text"] == "Plain text evidence"


def test_exploration_runner_receives_model_brief_while_preserving_erasure(env, tmp_path):
    from test_autonomous_plans import create, decide

    mind, plans, source, _, initial = env
    memory = MemoryContinuity(mind)
    memory.configure({"records": True})
    secret_src = source("work-secret-clock")
    work_file = tmp_path / "clock.txt"
    work_file.write_text("Synthetic draft clock body", encoding="utf-8")
    memory.ingest({
        "id": "work-ev-1", "kind": "artifact-created", "at": mind.clock(),
        "work_id": "work_demo", "task_id": "task_1", "text": "Synthetic clock draft",
        "artifact": fingerprint_file(work_file, artifact_id="art_work_1"),
        "input_source_ids": [secret_src], "shown_sources": [{"source_id": secret_src}],
    })

    decide(env, create(env, actor="explore"))
    plans.sync_wishes()
    captured = []

    def runner(executable, payload, workdir, **kwargs):
        captured.append(deepcopy(payload))
        return {
            "state": "complete", "partial": False, "attempt": 1,
            "result": {
                "summary": "Synthetic exploration answer",
                "findings": ["Checked synthetic note"],
                "sources": [{"url": "memory://" + initial, "title": "Owner note"}],
                "open_questions": [], "suggested_share": None,
            },
        }

    ran = Explorations(mind).run("codex", str(tmp_path / "explore"), "planning-v1", runner=runner)
    assert ran["state"] == "complete"
    assert len(captured) == 1
    assert captured[0]["work_history"]["items"]
    for item in captured[0]["work_history"]["items"]:
        assert "source_ids" not in item and "record_ids" not in item
    # Provenance was still collected before model_brief stripping.
    assert any(ref.get("source_id") == secret_src for ref in ran["evaluated_sources"])


def test_compact_plan_and_execution_view_preserve_failure_code(env, tmp_path):
    from test_autonomous_plans import create, decide

    mind, plans, _, _, _ = env
    decide(env, create(env))
    run = plans.claim("create", "worker")["run"]
    plans.settle(
        run["id"], run["owner"], run["fence"], state="failed",
        result={"reason": "fork-failed", "failure_code": "context-window-exceeded", "verified": False},
    )
    loaded = plans.read(identifier=run["plan_id"])["plans"][0]
    assert loaded["steps"][0]["execution"]["latest_outcome"]["failure_code"] == "context-window-exceeded"
    compacted = compact_plan(loaded)
    assert compacted["steps"][0]["receipts"][-1]["failure_code"] == "context-window-exceeded"
    assert compacted["steps"][0]["receipts"][-1]["reason"] == "fork-failed"


def test_plan_step_receipts_stay_compact_while_multihop_erasure_and_source_graph_hold(env, tmp_path):
    from test_autonomous_plans import create, decide

    mind, plans, source, _, initial = env
    # Build a multi-hop derived chain S0 -> S1 -> creation artifact -> mind_plans / mind_plan_runs
    s0 = mind.engine.receive(SourceInput(
        namespace="planning-test", key="hop-root", text="SecretOriginToken alpha",
        scope=mind.scope, authority="explicit", occurred_at=mind.clock(),
        metadata={"role": "user", "host_event": "message"},
    ))["id"]
    s1 = mind.engine.receive(
        SourceInput(namespace="synthetic", key="hop-1", text="Derived intermediate SecretOriginToken",
                    scope=mind.scope, authority="model", occurred_at=mind.clock(), extract=False),
        derived_from=[s0],
    )["id"]
    # Also add many synthetic sources so inputs has >100 entries.
    extra_sources = [source(f"bulk-{i}") for i in range(90)]
    # Make s_hub derive from all extra_sources + s1 to simulate transitive fan-in.
    s_hub = mind.engine.receive(
        SourceInput(namespace="synthetic", key="hop-hub", text="Hub summary",
                    scope=mind.scope, authority="model", occurred_at=mind.clock(), extract=False),
        derived_from=[s1, *extra_sources],
    )["id"]

    decide(env, create(env, evidence_ids=[s_hub]))
    claimed = dispatch(
        {"root": str(mind.engine.db.root), "scope": mind.scope.model_dump(),
         "creation_directory": str(tmp_path / "creator"), "creation_model": "kin/task",
         "agent_version": "planning-v1"},
        "plan-claim", {"actor": "create", "owner": "worker"},
    )
    assert claimed["state"] == "claimed"
    assert s0 in claimed["provenance"]["input_source_ids"]
    env[3][0] = datetime.now(timezone.utc)

    root = tmp_path / "creator" / "work1"
    root.mkdir(parents=True)
    art_path = root / "panel.png"
    art_path.write_bytes(_make_png(32, 24))
    run = claimed["run"]
    request = {
        "run_id": run["id"], "owner": run["owner"], "fence": run["fence"],
        "result": {
            "state": "produced",
            "summary": "Synthetic comic with SecretOriginToken",
            "remaining": [], "verification": ["Inspected panel visually"],
            "produced_at": mind.clock(),
            "artifacts": [fingerprint_file(art_path, artifact_id="art_panel_0")],
            "receipt": {
                "executor": "kin-swarm", "configured_route": "kin/task", "model": "fixture-model",
                "thread_id": "ephemeral_creation:" + run["id"], "workspace": str(root),
                "exit_code": 0, "run_id": run["id"], "specialists_used": ["illustrator"],
                "gate_receipts": [{"verdict": "passed"}],
            },
        },
    }
    config = {"creation_directory": str(tmp_path / "creator"), "creation_model": "kin/task", "agent_version": "planning-v1"}

    class FakeReview:
        def __init__(self):
            self.seen_payloads = []
            self.seen_prompts = []

        def structured(self, name, schema, system, context, **kwargs):
            self.seen_prompts.append(system)
            self.seen_payloads.append(deepcopy(context))
            return schema.model_validate({
                "complete": True,
                "reason": "Verified SecretOriginToken panel dimensions",
                "artifact_ids": [a["artifact_id"] for a in context["verified_artifacts"]],
            }), {"provider": "synthetic", "reasoning": "high"}

    reviewer = FakeReview()
    settled = accept_result(mind, config, request, reviewer)
    assert settled["state"] == "completed" and settled["result"]["verified"] is True

    # Review payload verified_artifacts stripped bulky provenance while keeping result & inspection!
    rev_art = reviewer.seen_payloads[0]["verified_artifacts"][0]
    assert "source_ids" not in rev_art and "evaluated_sources" not in rev_art
    assert rev_art["inspection"]["image_verified"] is True
    assert rev_art["inspection"]["content_verified"] is True
    assert (rev_art["inspection"]["width"], rev_art["inspection"]["height"]) == (32, 24)
    assert reviewer.seen_payloads[0]["result"] == request["result"]
    assert "image_verified=true" in reviewer.seen_prompts[0]

    # mind_plan_runs keeps full provenance, while mind_plans & mind_plan_history keep compact receipt!
    with mind.engine.db.connect() as conn:
        run_row = json.loads(conn.execute("SELECT data FROM mind_plan_runs WHERE id=?", (run["id"],)).fetchone()[0])
        plan_row = json.loads(conn.execute("SELECT data FROM mind_plans WHERE id=?", (run["plan_id"],)).fetchone()[0])
        hist_row = json.loads(conn.execute(
            "SELECT data FROM mind_plan_history WHERE id=? ORDER BY revision DESC LIMIT 1", (run["plan_id"],),
        ).fetchone()[0])
    assert len(run_row["source_ids"]) >= 92
    step_receipt = plan_row["steps"][0]["receipts"][-1]
    assert "evaluated_sources" not in step_receipt
    assert "evidence_ids" not in step_receipt
    assert "review_receipt" not in step_receipt
    assert "source_ids" not in step_receipt  # covered by receipt["source_id"]!
    assert "source_ids" not in step_receipt["artifacts"][0]
    assert "evaluated_sources" not in step_receipt["artifacts"][0]
    assert step_receipt == hist_row["steps"][0]["receipts"][-1]

    # Multi-hop erasure: deleting S0 MUST reach mind_plans, mind_plan_history, and mind_plan_runs!
    mind.engine.delete(s0)
    settle(mind.engine)
    assert texts_everywhere(mind.engine, "SecretOriginToken") == set()
    with mind.engine.db.connect() as conn:
        plan_after = json.loads(conn.execute("SELECT data FROM mind_plans WHERE id=?", (run["plan_id"],)).fetchone()[0])
    assert plan_after["steps"][0]["receipts"][-1]["summary"] == ERASED


def test_interrupted_receipt_collapses_transitive_sources_and_still_erases_and_resolves(env, tmp_path):
    from test_autonomous_plans import create, decide

    mind, plans, source, _, initial = env
    root_s = mind.engine.receive(SourceInput(
        namespace="kin-wechat-observation", key="wx-root", text="SensitiveToken root",
        scope=mind.scope, authority="document", occurred_at=mind.clock(), extract=False,
    ))["id"]
    extras = [source(f"leaf-{i}") for i in range(70)]
    hub = mind.engine.receive(
        SourceInput(namespace="synthetic", key="hub-node", text="Hub summary",
                    scope=mind.scope, authority="model", occurred_at=mind.clock(), extract=False),
        derived_from=[root_s, *extras],
    )["id"]
    all_inputs = [root_s, *extras, hub]
    plan = decide(env, create(env))
    run = plans.claim("create", "worker")["run"]
    plans.settle(
        run["id"], run["owner"], run["fence"], state="interrupted",
        result={
            "source_ids": all_inputs,
            "evaluated_sources": [{"source_id": sid} for sid in all_inputs],
            "summary": "Interrupted SensitiveToken draft",
            "verified": False,
        },
    )
    with mind.engine.db.connect() as conn:
        plan_row = json.loads(conn.execute("SELECT data FROM mind_plans WHERE id=?", (plan["id"],)).fetchone()[0])
    receipt = plan_row["steps"][0]["receipts"][-1]
    assert "evaluated_sources" not in receipt
    # Transitive ancestors covered by `hub` are collapsed!
    assert receipt["source_ids"] == [hub]

    # Next claim's SourceGraph still resolves sensitive `root_s` through `hub` / `mind_plan_runs`!
    decide(env, plans.read(identifier=plan["id"])["plans"][0])
    claimed2 = dispatch(
        {"root": str(mind.engine.db.root), "scope": mind.scope.model_dump(),
         "creation_directory": str(tmp_path / "creator"), "creation_model": "kin/task",
         "agent_version": "planning-v1"},
        "plan-claim", {"actor": "create", "owner": "worker-2"},
    )
    assert claimed2["state"] == "claimed"
    assert root_s in claimed2["provenance"]["sensitive_source_ids"]
    assert claimed2["provenance"]["requires_erasable_storage"] is True

    # Deleting root_s erases the collapsed receipt summary too!
    mind.engine.delete(root_s)
    settle(mind.engine)
    assert texts_everywhere(mind.engine, "SensitiveToken") == set()


def test_corrupt_jsonl_artifact_rejected(env, tmp_path):
    from test_autonomous_plans import create, decide

    mind, plans, _, _, _ = env
    decide(env, create(env))
    run = plans.claim("create", "worker")["run"]
    root = tmp_path / "creator"
    root.mkdir()
    bad_jsonl = root / "bad.jsonl"
    bad_jsonl.write_text('{"ok": 1}\n{not valid json\n', encoding="utf-8")
    request = {
        "run_id": run["id"], "owner": "worker", "fence": 1,
        "result": {
            "state": "produced", "summary": "Bad jsonl", "remaining": [], "verification": [],
            "artifacts": [fingerprint_file(bad_jsonl, artifact_id="bad_jsonl")],
            "receipt": {"model": "gpt-6-astra", "run_id": run["id"], "thread_id": "t-1",
                        "exit_code": 0, "workspace": str(root)},
        },
    }
    config = {"creation_directory": str(root), "creation_model": "gpt-6-astra", "agent_version": "v1"}
    with pytest.raises(Conflict) as exc:
        accept_result(mind, config, request, object())
    assert exc.value.code == "creation-artifact-invalid"


def test_compact_step_receipt_handles_partial_cover_runtime_sources_mem_ids_and_large_per_artifact(env, tmp_path):
    from kin_mind.plans import _compact_step_receipt, _minimal_erasure_sources
    from test_autonomous_plans import create, decide

    mind, plans, source, _, initial = env
    s_covered = source("cov-1")
    s_uncovered = source("uncov-1")
    s_runtime = source("rt-1")
    mem_anchor = mind.engine.source(s_uncovered)["record_ids"][0]
    # A derived source with empty derived_from:[] must NEVER cover anything!
    empty_cover = mind.engine.receive(
        SourceInput(namespace="synthetic", key="empty-derived", text="Empty derived",
                    scope=mind.scope, authority="operation", occurred_at=mind.clock(), extract=False),
        derived_from=[],
    )["id"]
    # A partial cover that covers only s_covered (NOT s_uncovered or s_runtime).
    partial_cover = mind.engine.receive(
        SourceInput(namespace="synthetic", key="partial-derived", text="Partial derived",
                    scope=mind.scope, authority="operation", occurred_at=mind.clock(), extract=False),
        derived_from=[s_covered],
    )["id"]
    # A large (>64) per_artifact_provenance source list derived from a hub + root.
    root_p = source("art-root-secret")
    leaves = [source(f"art-leaf-{i}") for i in range(70)]
    art_hub = mind.engine.receive(
        SourceInput(namespace="synthetic", key="art-hub", text="Artifact hub",
                    scope=mind.scope, authority="model", occurred_at=mind.clock(), extract=False),
        derived_from=[root_p, *leaves],
    )["id"]
    art_own_sources = [root_p, *leaves, art_hub]
    # A live derived artifact_source_id covering all of art_own_sources.
    art_derived_sid = mind.engine.receive(
        SourceInput(namespace="synthetic", key="art-derived", text="Artifact node",
                    scope=mind.scope, authority="operation", occurred_at=mind.clock(), extract=False),
        derived_from=art_own_sources,
    )["id"]

    with mind.engine.db.connect() as conn:
        # 1. _minimal_erasure_sources preserves non-src_ mem_ IDs alongside reduced src_ frontier.
        reduced = _minimal_erasure_sources(conn, mind.scope.key(), [*art_own_sources, mem_anchor], threshold=0)
        assert reduced == [art_hub, mem_anchor]

        # 2. Empty derived_from:[] covers nothing; partial cover keeps uncovered & runtime sources;
        # runtime_source_ids is stripped from step receipt while folded into source_ids!
        receipt = _compact_step_receipt(conn, mind.scope.key(), "plan_run_x", "completed", {
            "summary": "Synthetic PartialMarker summary",
            "source_id": empty_cover,
            "source_ids": [s_covered, s_uncovered, mem_anchor],
            "runtime_source_ids": [s_runtime],
            "artifacts": [
                {"artifact_id": "a_empty", "artifact_source_id": empty_cover},
                {"artifact_id": "a_partial", "artifact_source_id": partial_cover},
                {"artifact_id": "a_iso_with_sid", "per_artifact_provenance": True,
                 "source_ids": art_own_sources, "artifact_source_id": art_derived_sid,
                 "evaluated_sources": [{"source_id": s} for s in art_own_sources]},
                {"artifact_id": "a_iso_no_sid", "per_artifact_provenance": True,
                 "source_ids": art_own_sources},
            ],
        })
    assert "runtime_source_ids" not in receipt
    # s_covered collapsed into partial_cover, while s_uncovered, s_runtime, and mem_anchor stayed!
    assert s_covered not in receipt["source_ids"]
    assert {partial_cover, s_uncovered, s_runtime, mem_anchor} <= set(receipt["source_ids"])
    # Empty cover was not mistakenly kept as a covering anchor.
    assert empty_cover not in receipt["source_ids"]
    # Large per_artifact_provenance artifacts compacted cleanly!
    iso_with_sid = next(a for a in receipt["artifacts"] if a["artifact_id"] == "a_iso_with_sid")
    assert "evaluated_sources" not in iso_with_sid and "source_ids" not in iso_with_sid
    iso_no_sid = next(a for a in receipt["artifacts"] if a["artifact_id"] == "a_iso_no_sid")
    assert iso_no_sid["source_ids"] == [art_hub]

    # 3. End-to-end erasure through plans.settle: deleting s_runtime scrubs the step receipt!
    plan = decide(env, create(env))
    run = plans.claim("create", "worker")["run"]
    plans.settle(run["id"], run["owner"], run["fence"], state="interrupted", result={
        "summary": "Synthetic RuntimeMarker draft",
        "source_ids": [s_covered],
        "runtime_source_ids": [s_runtime],
        "artifacts": [{"artifact_id": "a_iso", "per_artifact_provenance": True,
                       "source_ids": art_own_sources, "inspection": {"excerpt": "Synthetic ArtMarker text"}}],
        "verified": False,
    })
    with mind.engine.db.connect() as conn:
        saved_plan = json.loads(conn.execute("SELECT data FROM mind_plans WHERE id=?", (plan["id"],)).fetchone()[0])
    step_rcpt = saved_plan["steps"][0]["receipts"][-1]
    assert "runtime_source_ids" not in step_rcpt
    assert s_runtime in step_rcpt["source_ids"]
    assert step_rcpt["artifacts"][0]["source_ids"] == [art_hub]

    mind.engine.delete(s_runtime)
    mind.engine.delete(root_p)
    settle(mind.engine)
    assert texts_everywhere(mind.engine, "RuntimeMarker") == set()
    assert texts_everywhere(mind.engine, "ArtMarker") == set()


# ---------------------------------------------------------------------------
# 2. Image & text content_verified (creation.py)
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("suffix,payload,dims", [
    (".png", _make_png(16, 12), (16, 12)),
    (".gif", _make_gif(20, 10), (20, 10)),
    (".jpg", _make_jpeg(32, 24), (32, 24)),
    (".jpeg", _make_jpeg(48, 36), (48, 36)),
    (".webp", _make_webp_vp8(40, 30), (40, 30)),
    (".webp", _make_webp_vp8l(64, 48), (64, 48)),
    (".webp", _make_webp_vp8x(120, 90), (120, 90)),
])
def test_stdlib_raster_image_parser_extracts_real_dimensions(tmp_path, suffix, payload, dims):
    file = tmp_path / f"sample{suffix}"
    file.write_bytes(payload)
    assert _verify_raster_image_stdlib(file, suffix) == dims


@pytest.mark.parametrize("suffix,bad_bytes", [
    (".png", b"not-a-png-file-at-all"),
    (".png", _make_png(16, 12)[:28]),  # truncated before IEND
    (".gif", b"GIF89a\x00\x00\x00\x00\x00\x00\x00\x00"),  # zero dimensions & no trailer
    (".jpg", b"\xff\xd8\xff\xe0\x00\x04\x00\x00\xff\xd9"),  # missing SOF
    (".webp", b"RIFF\x10\x00\x00\x00WEBPBAD!\x00\x00\x00\x00\x00\x00\x00\x00"),
])
def test_corrupt_raster_images_fail_creation_verification(env, tmp_path, suffix, bad_bytes):
    from test_autonomous_plans import create, decide

    mind, plans, _, _, _ = env
    decide(env, create(env))
    run = plans.claim("create", "worker")["run"]
    root = tmp_path / "creator"
    root.mkdir()
    bad_file = root / f"broken{suffix}"
    bad_file.write_bytes(bad_bytes)
    request = {
        "run_id": run["id"], "owner": "worker", "fence": 1,
        "result": {
            "state": "produced", "summary": "Broken image", "remaining": [], "verification": [],
            "artifacts": [fingerprint_file(bad_file, artifact_id="bad_img")],
            "receipt": {"model": "gpt-6-astra", "run_id": run["id"], "thread_id": "t-1",
                        "exit_code": 0, "workspace": str(root)},
        },
    }
    config = {"creation_directory": str(root), "creation_model": "gpt-6-astra", "agent_version": "v1"}
    with pytest.raises(Conflict) as exc:
        accept_result(mind, config, request, object())
    assert exc.value.code == "creation-artifact-invalid"


@pytest.mark.parametrize("filename,body", [
    ("app.ts", "export const answer: number = 42;\n"),
    ("view.tsx", "export const View = () => <div />;\n"),
    ("styles.scss", "$accent: #123456; body { color: $accent; }\n"),
    ("config.yaml", "mode: synthetic\nitems: [1, 2]\n"),
    ("pyproject.toml", "[tool.synthetic]\nenabled = true\n"),
    ("records.jsonl", '{"k": 1}\n{"k": 2}\n'),
    ("query.sql", "SELECT 1;\n"),
    ("run.sh", "#!/usr/bin/env bash\necho ok\n"),
])
def test_expanded_text_artifact_formats_verify_content(env, tmp_path, filename, body):
    from test_autonomous_plans import create, decide

    mind, plans, _, _, _ = env
    decide(env, create(env))
    run = plans.claim("create", "worker")["run"]
    root = tmp_path / "creator"
    root.mkdir()
    file = root / filename
    file.write_text(body, encoding="utf-8")
    request = {
        "run_id": run["id"], "owner": "worker", "fence": 1,
        "result": {
            "state": "produced", "summary": "Text output", "remaining": [], "verification": [],
            "artifacts": [fingerprint_file(file, artifact_id="txt_0")],
            "receipt": {"model": "gpt-6-astra", "run_id": run["id"], "thread_id": "t-1",
                        "exit_code": 0, "workspace": str(root)},
        },
    }
    config = {"creation_directory": str(root), "creation_model": "gpt-6-astra", "agent_version": "v1"}

    class Reviewer:
        def structured(self, name, schema, system, context, **kwargs):
            art = context["verified_artifacts"][0]
            assert art["inspection"]["content_verified"] is True
            assert art["inspection"]["excerpt"] == body
            assert kwargs.get("max_tokens") == 16384
            return schema.model_validate({
                "complete": True, "reason": "Verified text", "artifact_ids": [art["artifact_id"]],
            }), {"provider": "synthetic", "reasoning": "high"}

    settled = accept_result(mind, config, request, Reviewer())
    assert settled["state"] == "completed"


# ---------------------------------------------------------------------------
# 3. Appraisal Prompt Caching, Bloat Reduction, Retries & HTTP Pooling
# ---------------------------------------------------------------------------


def test_anthropic_cache_control_breakpoints_never_exceed_four_across_recall_rounds(tmp_path, monkeypatch):
    engine = Engine(tmp_path / "memory")
    engine.settings("models", {"summary": ModelRole(
        endpoint="https://api.deepseek.com/v1", model="deepseek-flash",
        protocol="anthropic", api_key_env="EVENTMEM_API_KEY",
    ).model_dump()})
    cfg_file = tmp_path / "state" / "model-config.json"
    cfg_file.parent.mkdir()
    (cfg_file.parent / "credentials").mkdir()
    (cfg_file.parent / "credentials" / "relay.env").write_text("RESPONSES_RELAY_API_KEY=synthetic")
    cfg_file.write_text(json.dumps({
        "version": 1,
        "roleProfiles": {"memoryStructured": {"mode": "independent", "model": "claude-sonnet-4-5", "reasoningEffort": "high"}},
        "responsesRelay": {
            "id": "anthropic-relay", "baseUrl": "https://relay.invalid/v1",
            "protocol": "anthropic-messages", "models": ["claude-sonnet-4-5"], "credentialFile": "relay.env",
        },
    }))
    engine.model_config_file = str(cfg_file)
    provider = DeepSeek.from_engine(engine)
    provider.memory_recall = True
    monkeypatch.setattr("eventmem.core.db.recording", lambda: True)

    sent = []

    def handle(request):
        body = json.loads(request.content)
        sent.append(body)
        idx = len(sent)
        if idx <= 2:
            content = [
                {"type": "thinking", "thinking": f"round {idx}", "signature": f"sig-{idx}"},
                {"type": "tool_use", "id": f"call_{idx}", "name": "recall_memory", "input": {"query": f"q{idx}"}},
            ]
        else:
            content = [
                {"type": "thinking", "thinking": "submit", "signature": "sig-3"},
                {"type": "tool_use", "id": "call_3", "name": "submit_appraisal", "input": {"reason": "ok", "values": {}}},
            ]
        return httpx.Response(200, json={
            "id": f"msg-{idx}", "model": "claude-sonnet-4-5", "stop_reason": "tool_use",
            "usage": {"input_tokens": 1000, "output_tokens": 50, "cache_read_input_tokens": 800},
            "content": content,
        })

    provider.transport = httpx.MockTransport(handle)
    ctx = {
        "state": {"scope": {"persona": "synthetic"}, "revision": 1, "dimensions": {}, "desires": [], "concerns": []},
        "definitions": {"joy": {"label": "joy"}},
        "clock": {"current_time": "2026-10-15T04:00:00+00:00"},
        "new_evidence": [],
    }
    proposal, _ = provider.appraise(ctx)
    assert proposal.reason == "ok" and len(sent) == 3

    for round_idx, req in enumerate(sent):
        # Strictly <= 4 total cache_control breakpoints per request!
        assert _count_cache_control(req) == 4, f"round {round_idx}: {_count_cache_control(req)}"
        assert isinstance(req["system"], list) and req["system"][0]["cache_control"] == {"type": "ephemeral"}
        assert req["tools"][-1]["cache_control"] == {"type": "ephemeral"}
        assert req["messages"][0]["content"][0]["cache_control"] == {"type": "ephemeral"}

    # Round 1 puts breakpoint #4 on block[1]; rounds 2 & 3 roll breakpoint #4 to the latest user turn!
    assert sent[0]["messages"][0]["content"][1]["cache_control"] == {"type": "ephemeral"}
    assert "cache_control" not in sent[1]["messages"][0]["content"][1]
    assert sent[1]["messages"][-1]["content"][-1]["cache_control"] == {"type": "ephemeral"}
    assert "cache_control" not in sent[2]["messages"][2]["content"][-1]
    assert sent[2]["messages"][-1]["content"][-1]["cache_control"] == {"type": "ephemeral"}


def test_wire_request_flattens_system_blocks_and_wire_response_preserves_cached_tokens():
    blocks = [{"type": "text", "text": "Static prompt", "cache_control": {"type": "ephemeral"}}]
    for protocol in ("responses", "chat-completions"):
        _, req = wire_request({"model": "gpt-5", "effort": "high", "protocol": protocol},
                              {"system": blocks, "messages": [{"role": "user", "content": "hi"}]})
        first = (req.get("input") or req["messages"])[0]
        assert first == {"role": "system", "content": "Static prompt"}

    chat_resp = wire_response({
        "id": "cmpl-1", "model": "gpt-5",
        "choices": [{"finish_reason": "stop", "message": {"content": "ok"}}],
        "usage": {"prompt_tokens": 1200, "completion_tokens": 40, "prompt_tokens_details": {"cached_tokens": 900}},
    }, "chat-completions")
    assert chat_resp["usage"]["cached_tokens"] == 900
    assert chat_resp["usage"]["cache_read_input_tokens"] == 900
    assert chat_resp["usage"]["prompt_tokens_details"] == {"cached_tokens": 900}

    resp_api = wire_response({
        "id": "resp-1", "model": "gpt-5", "status": "completed", "output": [],
        "usage": {"input_tokens": 2000, "output_tokens": 80, "input_tokens_details": {"cached_tokens": 1500}},
    }, "responses")
    assert resp_api["usage"]["cached_tokens"] == 1500
    assert resp_api["usage"]["cache_read_input_tokens"] == 1500
    assert resp_api["usage"]["input_tokens_details"] == {"cached_tokens": 1500}


def test_appraisal_context_trims_works_shares_and_non_historical_graph_candidates():
    huge_ids = [f"src_{i:032x}" for i in range(100)]
    huge_refs = [{"unit_id": f"u_{i}", "excerpt": "x" * 200} for i in range(40)]
    ctx = {
        "stimulus": "idle-review",
        "state": {"scope": {"persona": "synthetic"}, "revision": 1, "dimensions": {}, "desires": [], "concerns": []},
        "memory_context": {
            "works": [{
                "id": "work_1", "kind": "work", "title": "Sketch", "summary": "Done",
                "created_by": "agent:kin", "last_event": "artifact-created",
                "source_ids": huge_ids, "record_ids": huge_ids, "evidence": [{"source_id": "src_1"}],
                "evaluated_sources": [{"source_id": "src_1"}],
                "share_coverage": {"state": "unshared", "deliveries": [{"share_id": "s1"}, {"share_id": "s2"}, {"share_id": "s3"}]},
            }],
            "shares": [{
                "id": "share_1", "kind": "share", "text": "Shared sketch",
                "content_references": huge_refs,
                "source_ids": huge_ids, "record_ids": huge_ids,
                "assessment_receipt": {"provider": "deepseek", "model": "m", "usage": {"input_tokens": 999}},
            }],
            "graph_candidates": [{
                "id": "ev_1", "kind": "event", "text": "Synthetic event",
                "source_ids": huge_ids, "record_ids": huge_ids,
            }],
        },
    }
    projected = A._appraisal_context(ctx)
    mc = projected["memory_context"]
    work = mc["works"][0]
    assert work["title"] == "Sketch" and len(work["source_ids"]) == 4
    assert work["created_by"] == "agent:kin" and work["last_event"] == "artifact-created"
    assert "record_ids" not in work and "evidence" not in work and "evaluated_sources" not in work
    assert len(work["share_coverage"]["messages"]) == 2
    share = mc["shares"][0]
    assert "content_references" not in share and "record_ids" not in share
    assert len(share["source_ids"]) == 4 and share["assessment_provenance"]["provider"] == "deepseek"
    node = mc["graph_candidates"][0]
    assert len(node["source_ids"]) == 6 and len(node["record_ids"]) == 6


def test_memory_enrichment_skips_redundant_semantic_context_and_completed_row_dedups_proposal(setup, monkeypatch):
    mind, source, clock = setup
    memory = MemoryContinuity(mind)
    memory.configure({"records": True, "semantic": True, "graph": True, "operational_lanes": True})
    sid = source("enrich-item", "Synthetic memory to organize")

    seen_calls = []
    orig_semantic = MemoryContinuity.semantic_context

    def spy_semantic(self, *args, **kwargs):
        seen_calls.append(kwargs)
        return orig_semantic(self, *args, **kwargs)

    monkeypatch.setattr(MemoryContinuity, "semantic_context", spy_semantic)

    class Organizer:
        def appraise(self, context):
            return Appraisal(
                reason="Organized synthetic note",
                values={"curiosity": 60},
                memory={"notes": []},
            ), {"provider": "deepseek", "model": APPRAISAL_MODEL, "reasoning": "high"}

    jobs = Appraisals(mind)
    job = jobs.enqueue([sid], "v1", origin="reflection", stimulus="memory-enrichment")
    res = jobs.run_one(Organizer(), lane="enrichment")
    assert res["state"] == "complete", res
    assert seen_calls == [{"event_limit": 0, "operational": True}]

    with mind.engine.db.connect() as conn:
        row = json.loads(conn.execute("SELECT data FROM mind_appraisals WHERE id=?", (job["id"],)).fetchone()[0])
    # Completed row retains full proposal under result.proposal and trims proposed_result to reason only!
    assert row["result"]["proposal"]["reason"] == "Organized synthetic note"
    assert row["proposed_result"] == {"reason": "Organized synthetic note"}


def test_structured_transient_retry_recovers_on_429_503_and_network_error(tmp_path, monkeypatch):
    monkeypatch.setenv("KIN_TEST_RETRY_KEY", "synthetic")
    monkeypatch.setattr("eventmem.core.db.recording", lambda: True)

    class Out(BaseModel):
        ok: bool

    for failure_kind in ("429", "503", "network"):
        attempts_made = []

        def handle(request, kind=failure_kind):
            attempts_made.append(1)
            if len(attempts_made) == 1:
                if kind == "network":
                    raise httpx.ConnectError("transient", request=request)
                return httpx.Response(int(kind), json={"error": "transient"})
            return httpx.Response(200, json={
                "id": "msg-ok", "model": APPRAISAL_MODEL, "stop_reason": "tool_use",
                "usage": {"input_tokens": 50, "output_tokens": 10},
                "content": [{"type": "tool_use", "id": "t1", "name": "narrow_tool", "input": {"ok": True}}],
            })

        provider = DeepSeek("https://api.deepseek.com", APPRAISAL_MODEL, "KIN_TEST_RETRY_KEY",
                            transport=httpx.MockTransport(handle))
        result, _ = provider.structured("narrow_tool", Out, "System", {"k": 1})
        assert result.ok is True and len(attempts_made) == 2

    # Explicit retries=0 does not retry.
    calls = []
    provider_no_retry = DeepSeek(
        "https://api.deepseek.com", APPRAISAL_MODEL, "KIN_TEST_RETRY_KEY",
        transport=httpx.MockTransport(lambda req: (calls.append(1), httpx.Response(503))[1]),
    )
    with pytest.raises(RuntimeError, match="deepseek-http-503"):
        provider_no_retry.structured("narrow_tool", Out, "System", {"k": 1}, retries=0)
    assert len(calls) == 1


def test_model_runtime_pools_clients_across_instances_and_fixes_timeout_receipt(tmp_path):
    engine = Engine(tmp_path / "memory")
    engine.settings("models", {"summary": ModelRole(
        endpoint="https://api.deepseek.com/v1", model="deepseek-flash",
        protocol="anthropic", api_key_env="EVENTMEM_API_KEY",
    ).model_dump()})
    p1 = DeepSeek.from_engine(engine)
    p2 = DeepSeek.from_engine(engine)
    try:
        with request_client(p1, 30, "test-pool") as c1:
            pass
        with request_client(p2, 45, "test-pool") as c2:
            assert c1 is c2
            assert c2.timeout.read == 45
    finally:
        close_client(p1)

    # Custom transports are never shared across provider instances.
    t1 = httpx.MockTransport(lambda r: httpx.Response(200))
    t2 = httpx.MockTransport(lambda r: httpx.Response(200))
    p1.transport, p2.transport = t1, t2
    with request_client(p1, 10, "test-mock") as m1, request_client(p2, 10, "test-mock") as m2:
        assert m1 is not m2

    # Timeout failure_receipt records actual provider_id and effort!
    def raise_timeout(request):
        raise httpx.ReadTimeout("synthetic timeout", request=request)

    p3 = DeepSeek("https://api.deepseek.com", "custom-model", "EVENTMEM_API_KEY",
                  transport=httpx.MockTransport(raise_timeout))
    p3.provider_id = "custom-relay"
    p3.effort = "medium"
    with pytest.raises(httpx.ReadTimeout):
        with request_client(p3, 5, "test-timeout") as client:
            client.post("https://api.deepseek.com/v1/messages")
    assert p3.failure_receipt["provider"] == "custom-relay"
    assert p3.failure_receipt["model"] == "custom-model"
    assert p3.failure_receipt["reasoning"] == "medium"
    assert p3.failure_receipt["outcome"] == "timeout"
