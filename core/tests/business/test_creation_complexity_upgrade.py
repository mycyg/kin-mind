"""Regression tests for autonomous creation complexity, aesthetic craft, and DIY workbench pause-resume upgrades."""
import json
from datetime import timedelta
from pathlib import Path

import pytest

from eventmem.core.db import Conflict
from kin_mind.actions import ActionEvents
from kin_mind.creation import (
    COMPLETION_REVIEW_TIMEOUT_SECONDS,
    MAX_CREATOR_ARTIFACTS,
    MAX_EXCERPT_CHARS,
    MAX_FULL_TEXT_INSPECT_BYTES,
    MAX_REVIEW_ARTIFACT_IDS,
    MAX_STDLIB_IMAGE_BYTES,
    REVIEW_TOTAL_EXCERPT_BUDGET,
    CompletionReview,
    _excerpt_text,
    _fingerprint_file,
    _verify_raster_image,
    _verify_raster_image_stdlib,
    accept_result,
)
from kin_mind.erasure import ERASED
from kin_mind.memory import MemoryContinuity, fingerprint_file as verified_file
from test_autonomous_plans import create, decide, env  # noqa: F401
from test_erasure import settle, texts_everywhere


def _fp(path: Path, aid: str) -> dict:
    return verified_file(path, artifact_id=aid)


def _setup_run(env, tmp_path):
    mind, plans, source, clock, initial = env
    decide(env, create(env, goal="Build a modular interactive synth & mini-game"))
    run = plans.claim("create", "worker")["run"]
    root = tmp_path / "creator"
    root.mkdir(parents=True, exist_ok=True)
    config = {
        "creation_directory": str(root),
        "creation_model": "gpt-6-astra",
        "agent_version": "planning-v1",
    }
    return mind, plans, run, root, config


def _make_request(run: dict, root: Path, artifacts: list[dict], summary: str = "Modular interactive project ready"):
    return {
        "run_id": run["id"],
        "owner": run["owner"],
        "fence": run["fence"],
        "result": {
            "state": "produced",
            "summary": summary,
            "remaining": [],
            "verification": ["node --check src/main.js", "python3 tests/smoke.py passed"],
            "artifacts": artifacts,
            "receipt": {
                "model": "gpt-6-astra",
                "run_id": run["id"],
                "thread_id": "isolated-native",
                "exit_code": 0,
                "workspace": str(root),
            },
        },
    }


def test_multi_file_project_accepts_up_to_48_artifacts_and_rejects_49(env, tmp_path):
    mind, plans, run, root, config = _setup_run(env, tmp_path)
    src_dir = root / "src"
    src_dir.mkdir()
    files = []
    for i in range(30):
        f = src_dir / f"mod_{i:02d}.js"
        f.write_text(f"export const moduleIndex = {i};\n", encoding="utf-8")
        files.append(_fp(f, f"art_{i}"))

    seen = {}

    class CaptureReview:
        def __init__(self):
            self.timeout = None
            self.background = False

        def structured(self, name, schema, system, context, **kwargs):
            seen["system"] = system
            seen["count"] = len(context["verified_artifacts"])
            seen["timeout"] = self.timeout
            return schema.model_validate({
                "complete": True,
                "reason": "All 30 modular files verified",
                "artifact_ids": [a["artifact_id"] for a in context["verified_artifacts"]],
            }), {"provider": "synthetic", "reasoning": "high"}

    reviewer = CaptureReview()
    settled = accept_result(mind, config, _make_request(run, root, files), reviewer)
    assert settled["state"] == "completed" and settled["result"]["verified"] is True
    assert seen["count"] == 30
    assert seen["timeout"] == COMPLETION_REVIEW_TIMEOUT_SECONDS == 180
    assert "多文件交互网页应用" in seen["system"]
    assert "WORKBENCH.md" in seen["system"] and "断点续做" in seen["system"]
    assert "excerpt_complete=false" in seen["system"]
    assert "step_remaining" in seen["system"] and "后续" in seen["system"] and "image_verified=true" in seen["system"]

    # Backfill lists the first 8 visible files plus the total file count for rich multi-file projects.
    memory = MemoryContinuity(mind)
    with mind.engine.db.connect() as conn:
        row = conn.execute(
            "SELECT data FROM mind_runtime_events WHERE scope=? AND id=?",
            (mind.scope.key(), memory._id("runtime", run["id"] + ":result")),
        ).fetchone()
    event_text = json.loads(row["data"]).get("text") or ""
    assert "手作产物：" in event_text
    assert "等共 30 个文件" in event_text

    # 49 creator artifacts exceeds MAX_CREATOR_ARTIFACTS (48).
    decide(env, create(env, key="too-many-files", goal="Overbound test"))
    run2 = plans.claim("create", "worker")["run"]
    root2 = tmp_path / "creator_over"
    root2.mkdir()
    over_files = []
    for i in range(MAX_CREATOR_ARTIFACTS + 1):
        f = root2 / f"f_{i:02d}.txt"
        f.write_text(f"item {i}\n", encoding="utf-8")
        over_files.append(_fp(f, f"over_{i}"))
    cfg2 = {**config, "creation_directory": str(root2)}
    with pytest.raises(Conflict) as exc:
        accept_result(mind, cfg2, _make_request(run2, root2, over_files), CaptureReview())
    assert exc.value.code == "creation-artifacts-out-of-bounds"

    # CompletionReview schema allows up to 64 artifact_ids (48 creator files + host renders).
    review_ok = CompletionReview(
        complete=True,
        reason="ok",
        artifact_ids=[f"art_{i}" for i in range(MAX_REVIEW_ARTIFACT_IDS)],
    )
    assert len(review_ok.artifact_ids) == 64


def test_head_tail_excerpt_exposes_bottom_script_and_review_budget_bounds_multi_file_payload(env, tmp_path):
    # Single large HTML file: both leading styles and trailing game script remain visible.
    head_css = "<!doctype html><style>" + ("/* css */" * 2400) + "</style>\n"
    middle_body = "<div>" + ("grid-cell " * 1200) + "</div>\n"
    tail_js = "<script>function gameLoop(dt){ return dt * 60; } window.startGame = gameLoop;</script></html>"
    full_html = head_css + middle_body + tail_js
    assert len(full_html) > MAX_EXCERPT_CHARS

    excerpt, complete = _excerpt_text(full_html, MAX_EXCERPT_CHARS)
    assert complete is False
    assert len(excerpt) <= MAX_EXCERPT_CHARS
    assert "<!doctype html>" in excerpt
    assert "window.startGame = gameLoop;" in excerpt
    assert "</html>" in excerpt

    # Small file stays verbatim.
    short_text = "console.log('ready');\n"
    assert _excerpt_text(short_text, MAX_EXCERPT_CHARS) == (short_text, True)

    # Multi-file review view bounds combined excerpts to REVIEW_TOTAL_EXCERPT_BUDGET without mutating originals.
    mind, plans, run, root, config = _setup_run(env, tmp_path)
    big_files = []
    for i in range(18):
        f = root / f"module_{i:02d}.js"
        f.write_text(f"// header {i}\n" + ("const v = 1;\n" * 1000) + f"export const tail_{i} = true;\n", encoding="utf-8")
        big_files.append(_fp(f, f"big_{i}"))

    captured_view = []

    class BudgetReviewer:
        def structured(self, name, schema, system, context, **kwargs):
            captured_view.extend(context["verified_artifacts"])
            return schema.model_validate({
                "complete": True,
                "reason": "Checked bounded multi-file view",
                "artifact_ids": [a["artifact_id"] for a in context["verified_artifacts"]],
            }), {"provider": "synthetic", "reasoning": "high"}

    settled = accept_result(mind, config, _make_request(run, root, big_files), BudgetReviewer())
    assert settled["state"] == "completed"
    view_chars = sum(len(a["inspection"]["excerpt"]) for a in captured_view)
    assert view_chars <= REVIEW_TOTAL_EXCERPT_BUDGET
    assert all(a["inspection"].get("review_excerpt_trimmed") is True for a in captured_view)
    assert all(f"tail_{i}" in captured_view[i]["inspection"]["excerpt"] for i in range(18))

    # Stored mind_plan_runs keeps full excerpts (up to MAX_EXCERPT_CHARS), while mind_plans compacts them <= 2000 chars.
    with mind.engine.db.connect() as conn:
        run_row = json.loads(conn.execute("SELECT data FROM mind_plan_runs WHERE id=?", (run["id"],)).fetchone()[0])
        plan_row = json.loads(conn.execute("SELECT data FROM mind_plans WHERE id=?", (run["plan_id"],)).fetchone()[0])
    full_stored = run_row["result"]["artifacts"][0]["inspection"]
    compact_stored = plan_row["steps"][0]["receipts"][-1]["artifacts"][0]["inspection"]
    assert full_stored["chars"] > 12000 and full_stored["lines"] > 1000
    assert len(full_stored["excerpt"]) > 12000
    assert len(compact_stored["excerpt"]) == 2000
    assert compact_stored["excerpt_complete"] is False


@pytest.mark.parametrize("filename,body", [
    ("scene.htm", "<!doctype html><html><body>scene</body></html>\n"),
    ("shader.glsl", "void main() { gl_FragColor = vec4(1.0); }\n"),
    ("compute.wgsl", "@compute fn main() {}\n"),
    ("mesh.obj", "v 0.0 0.0 0.0\nv 1.0 0.0 0.0\n"),
    ("map.geojson", '{"type":"FeatureCollection","features":[]}\n'),
    ("Widget.svelte", "<script>let count = 0;</script><button>{count}</button>\n"),
    ("theme.less", "@accent: #3b82f6; body { color: @accent; }\n"),
    ("script.lua", "local x = 42\nreturn x\n"),
])
def test_creative_shader_and_web_text_suffixes_verify_with_scale_metadata(env, tmp_path, filename, body):
    mind, plans, run, root, config = _setup_run(env, tmp_path)
    file = root / filename
    file.write_text(body, encoding="utf-8")

    class Inspector:
        def structured(self, name, schema, system, context, **kwargs):
            art = context["verified_artifacts"][0]
            assert art["inspection"]["content_verified"] is True
            assert art["inspection"]["excerpt"] == body
            assert art["inspection"]["chars"] == len(body)
            assert art["inspection"]["lines"] == body.count("\n") + 1
            return schema.model_validate({
                "complete": True,
                "reason": "Verified creative source format",
                "artifact_ids": [art["artifact_id"]],
            }), {"provider": "synthetic", "reasoning": "high"}

    settled = accept_result(mind, config, _make_request(run, root, [_fp(file, "creative_0")]), Inspector())
    assert settled["state"] == "completed"


def test_compact_plan_artifact_excerpt_still_scrubs_on_source_erasure(env, tmp_path):
    mind, plans, source, _, _ = env
    marker = "SyntheticLargeTokenAlpha"
    sid = source(f"idea about {marker}")
    plan = decide(env, create(env, key="erase-large", evidence_ids=[sid]))
    run = plans.claim("create", "worker")["run"]
    root = tmp_path / "creator_erase"
    root.mkdir()
    big = root / "app.js"
    big.write_text(f"// {marker}\n" + ("let n = 1;\n" * 400), encoding="utf-8")
    config = {"creation_directory": str(root), "creation_model": "gpt-6-astra", "agent_version": "planning-v1"}

    class OkReview:
        def structured(self, name, schema, system, context, **kwargs):
            return schema.model_validate({
                "complete": True,
                "reason": "ok",
                "artifact_ids": [a["artifact_id"] for a in context["verified_artifacts"]],
            }), {"provider": "synthetic", "reasoning": "high"}

    settled = accept_result(mind, config, _make_request(run, root, [_fp(big, "big_erase")], summary=f"Built {marker}"), OkReview())
    assert settled["state"] == "completed"
    mind.engine.delete(sid)
    settle(mind.engine)
    assert texts_everywhere(mind.engine, marker) == set()
    with mind.engine.db.connect() as conn:
        plan_row = json.loads(conn.execute("SELECT data FROM mind_plans WHERE id=?", (plan["id"],)).fetchone()[0])
    assert plan_row["steps"][0]["receipts"][-1]["artifacts"][0]["inspection"]["excerpt"] == ERASED


def test_staged_diy_workbench_pause_play_other_and_resume_days_later(env, tmp_path):
    """Paused multi-step DIY plans never expire, never nag, never block another playful creation,
    and resume cleanly days later with Step 1's verified checkpoint intact."""
    mind, plans, source, clock, initial = env
    actions = ActionEvents(mind)

    diy = create(
        env,
        key="diy-music-box",
        goal="Build an atmospheric interactive desktop music box",
        steps=[
            {"id": "skeleton", "actor": "create", "goal": "Build core synth engine + WORKBENCH.md", "completion": "Core synth runs and WORKBENCH.md left for next sitting"},
            {"id": "aesthetics", "actor": "create", "depends_on": ["skeleton"], "goal": "Polish palette, typography, motion and audio feel", "completion": "Visual and tactile polish complete"},
        ],
    )
    diy = decide(env, diy, "execute", step_id="skeleton")
    claim1 = plans.claim("create", "worker")
    assert claim1["state"] == "claimed" and claim1["step"]["id"] == "skeleton"

    root = tmp_path / "workbench"
    step1_dir = root / "step1"
    step1_dir.mkdir(parents=True)
    wb = step1_dir / "WORKBENCH.md"
    wb.write_text("# Workbench\n- Done: core synth\n- Next: warm amber palette & spring key feel\n", encoding="utf-8")
    cfg = {"creation_directory": str(root), "creation_model": "gpt-6-astra", "agent_version": "planning-v1"}

    class StageReview:
        def structured(self, name, schema, system, context, **kwargs):
            return schema.model_validate({
                "complete": True,
                "reason": "Milestone skeleton + workbench note verified",
                "downstream": ["Polish palette, typography, and motion feel in next sitting"],
                "artifact_ids": [a["artifact_id"] for a in context["verified_artifacts"]],
            }), {"provider": "synthetic", "reasoning": "high"}

    settled1 = accept_result(mind, cfg, _make_request(claim1["run"], step1_dir, [_fp(wb, "wb_1")], summary="Skeleton ready"), StageReview())
    assert settled1["state"] == "completed"

    # Pause DIY plan on workbench.
    cur_diy = plans.read(identifier=diy["id"])["plans"][0]
    assert cur_diy["status"] == "active"
    paused = plans.manage({
        "command_id": "pause-diy",
        "action": "pause",
        "id": cur_diy["id"],
        "expected_revision": cur_diy["revision"],
        "reason": "Pause workbench piece to play with something else",
        "evidence_ids": [initial],
    })
    assert paused["status"] == "paused"

    # 10 days pass: paused DIY plan never expires and never nags in tick(), yet stays visible in plans.read().
    clock[0] += timedelta(days=10)
    assert plans.tick(actions) == []
    visible = {p["id"]: p for p in plans.read()["plans"]}
    assert diy["id"] in visible and visible[diy["id"]]["status"] == "paused"
    assert "expires_at" not in visible[diy["id"]]

    # While DIY plan sits paused, another quick playful creation runs completely unblocked!
    quick = decide(env, create(env, key="quick-doodle", goal="Quick playful ASCII cat card"))
    claim_quick = plans.claim("create", "worker")
    assert claim_quick["state"] == "claimed" and claim_quick["plan"]["id"] == quick["id"]
    quick_dir = root / "quick"
    quick_dir.mkdir()
    doodle = quick_dir / "cat.md"
    doodle.write_text("(=^.^=)\n", encoding="utf-8")
    assert accept_result(mind, cfg, _make_request(claim_quick["run"], quick_dir, [_fp(doodle, "cat_1")], summary="Quick cat"), StageReview())["state"] == "completed"

    # Kin returns to her workbench, resumes the DIY plan, and executes Step 2 (aesthetics).
    cur_paused = plans.read(identifier=diy["id"])["plans"][0]
    resumed = plans.manage({
        "command_id": "resume-diy",
        "action": "resume",
        "id": cur_paused["id"],
        "expected_revision": cur_paused["revision"],
        "reason": "Back at the workbench to polish aesthetics",
        "evidence_ids": [initial],
    })
    assert resumed["status"] == "active"
    resumed = decide(env, resumed, "execute", step_id="aesthetics")
    claim2 = plans.claim("create", "worker")
    assert claim2["state"] == "claimed" and claim2["step"]["id"] == "aesthetics"
    step1_view = next(s for s in claim2["plan"]["steps"] if s["id"] == "skeleton")
    assert step1_view["state"] == "completed"
    assert step1_view["receipts"][-1]["checkpoint"] == str(step1_dir)
    assert step1_view["receipts"][-1]["completion_review"]["downstream"] == ["Polish palette, typography, and motion feel in next sitting"]


def test_streaming_fingerprint_and_large_text_memory_guardrail(env, tmp_path, monkeypatch):
    import hashlib
    import kin_mind.creation as creation_mod

    assert MAX_FULL_TEXT_INSPECT_BYTES == 16 * 1024 * 1024
    assert MAX_STDLIB_IMAGE_BYTES == 32 * 1024 * 1024

    # 1. Chunked streaming SHA-256 matches exact hash across multiple 1 MiB chunks without calling Path.read_bytes().
    multi_chunk = tmp_path / "chunked.bin"
    payload = (b"0123456789abcdef" * 65536) + b"tail-marker"  # > 1 MiB
    multi_chunk.write_bytes(payload)

    def forbid_read_bytes(self):
        raise AssertionError("streaming path must not call Path.read_bytes()")

    monkeypatch.setattr(Path, "read_bytes", forbid_read_bytes)
    fp = _fingerprint_file(multi_chunk, artifact_id="chunk_0")
    assert fp["bytes"] == len(payload)
    assert fp["sha256"] == hashlib.sha256(payload).hexdigest()

    # 2. Large text (> MAX_FULL_TEXT_INSPECT_BYTES) samples bounded UTF-8 head+tail without Path.read_text() / full json.loads().
    mind, plans, run, root, config = _setup_run(env, tmp_path)
    large_json = root / "dataset.json"
    # Include multi-byte UTF-8 characters so boundary slicing is exercised cleanly.
    head_part = '{"title":"星光合成器","records":[' + ("\"测试条目\"," * 600)
    tail_part = '"尾声完成"]}'
    raw_bytes = (head_part + tail_part).encode("utf-8")
    with large_json.open("wb") as handle:
        handle.write(raw_bytes)
    fp_large = _fingerprint_file(large_json, artifact_id="large_json_0")

    def forbid_read_text(self, *args, **kwargs):
        raise AssertionError("large text artifact must not call Path.read_text()")

    monkeypatch.setattr(creation_mod, "MAX_FULL_TEXT_INSPECT_BYTES", 2048)
    monkeypatch.setattr(Path, "read_text", forbid_read_text)

    seen_art = {}

    class LargeTextReviewer:
        def structured(self, name, schema, system, context, **kwargs):
            seen_art.update(context["verified_artifacts"][0])
            return schema.model_validate({
                "complete": True,
                "reason": "Sampled large dataset verified",
                "artifact_ids": [context["verified_artifacts"][0]["artifact_id"]],
            }), {"provider": "synthetic", "reasoning": "high"}

    settled = accept_result(mind, config, _make_request(run, root, [fp_large]), LargeTextReviewer())
    assert settled["state"] == "completed"
    assert seen_art["inspection"]["content_verified"] is True
    assert seen_art["inspection"]["excerpt_complete"] is False
    assert seen_art["inspection"]["large_file_sampled"] is True
    assert "星光合成器" in seen_art["inspection"]["excerpt"]
    assert "尾声完成" in seen_art["inspection"]["excerpt"]

    # 3. Non-UTF-8 garbage inside a large text file is still rejected as creation-artifact-invalid.
    decide(env, create(env, key="bad-large-utf8", goal="Invalid binary pretending to be text"))
    run_bad = plans.claim("create", "worker")["run"]
    bad_txt = root / "corrupt.txt"
    with bad_txt.open("wb") as handle:
        handle.write(b"\xff\xfe\xfd" * 1000)
    fp_bad = _fingerprint_file(bad_txt, artifact_id="bad_utf8_0")
    with pytest.raises(Conflict) as exc:
        accept_result(mind, config, _make_request(run_bad, root, [fp_bad]), LargeTextReviewer())
    assert exc.value.code == "creation-artifact-invalid"


def test_streaming_raster_image_verification_avoids_full_file_reads(tmp_path, monkeypatch):
    import struct
    import zlib
    import kin_mind.creation as creation_mod

    def make_png(w: int, h: int) -> bytes:
        def chunk(tag: bytes, data: bytes) -> bytes:
            return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)
        ihdr = struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)
        raw = b"".join(b"\x00" + b"\x00\x00\x00" * w for _ in range(h))
        return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b"")

    def make_gif(w: int, h: int) -> bytes:
        return b"GIF89a" + struct.pack("<HH", w, h) + b"\x00\x00\x00\x00\x3b"

    def make_jpeg(w: int, h: int) -> bytes:
        sof = struct.pack(">BHHB", 8, h, w, 1)
        return b"\xff\xd8\xff\xe0\x00\x10" + (b"\x00" * 14) + b"\xff\xc0" + struct.pack(">H", len(sof) + 2) + sof + b"\xff\xd9"

    def make_webp_vp8x(w: int, h: int) -> bytes:
        body = b"WEBP" + b"VP8X" + struct.pack("<I", 10) + b"\x00\x00\x00\x00" + (w - 1).to_bytes(3, "little") + (h - 1).to_bytes(3, "little")
        return b"RIFF" + struct.pack("<I", len(body)) + body

    samples = [
        ("a.png", ".png", make_png(64, 48), (64, 48)),
        ("b.gif", ".gif", make_gif(20, 10), (20, 10)),
        ("c.jpg", ".jpg", make_jpeg(32, 24), (32, 24)),
        ("d.webp", ".webp", make_webp_vp8x(120, 90), (120, 90)),
    ]
    for name, _, data, _ in samples:
        (tmp_path / name).write_bytes(data)

    def forbid_read_bytes(self):
        raise AssertionError("raster verifier must not call Path.read_bytes()")

    monkeypatch.setattr(Path, "read_bytes", forbid_read_bytes)
    for name, suffix, _, dims in samples:
        assert _verify_raster_image_stdlib(tmp_path / name, suffix) == dims

    # Force > MAX_STDLIB_IMAGE_BYTES threshold so _verify_raster_image routes through streaming stdlib parser.
    monkeypatch.setattr(creation_mod, "MAX_STDLIB_IMAGE_BYTES", 1)
    assert _verify_raster_image(tmp_path / "a.png", ".png") == (64, 48)
