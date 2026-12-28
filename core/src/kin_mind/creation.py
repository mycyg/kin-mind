"""Host verification of isolated creator output before plan completion."""
import hashlib
import json
import re
import struct
from xml.etree.ElementTree import ParseError as ET_ERRORS
from pathlib import Path

from pydantic import AliasChoices, Field

from eventmem.core.db import Conflict
from eventmem.core.models import Model


MAX_CREATOR_ARTIFACTS = 48
MAX_REVIEW_ARTIFACT_IDS = 64
MAX_EXCERPT_CHARS = 24000
REVIEW_TOTAL_EXCERPT_BUDGET = 120000
COMPLETION_REVIEW_TIMEOUT_SECONDS = 180
MAX_FULL_TEXT_INSPECT_BYTES = 16 * 1024 * 1024
MAX_STDLIB_IMAGE_BYTES = 32 * 1024 * 1024
_HASH_CHUNK_BYTES = 1024 * 1024


class CompletionReview(Model):
    complete: bool
    reason: str = Field(min_length=1)
    # `remaining` stays a current-step gap for older reviewers.
    remaining: list[str] = Field(default_factory=list)
    step_remaining: list[str] = Field(default_factory=list)
    downstream: list[str] = Field(default_factory=list)
    advisory: list[str] = Field(default_factory=list)
    artifact_ids: list[str] = Field(
        default_factory=list,
        max_length=MAX_REVIEW_ARTIFACT_IDS,
        validation_alias=AliasChoices("artifact_ids", "artifact_hashes"),
    )


COMPLETION_REVIEW_RETRIES = 2

TEXT_ARTIFACT_SUFFIXES = frozenset({
    ".txt", ".md", ".json", ".csv", ".svg", ".html", ".htm", ".py", ".js",
    ".ts", ".tsx", ".jsx", ".css", ".scss", ".less", ".yaml", ".yml", ".toml",
    ".xml", ".sql", ".sh", ".mjs", ".cjs", ".tsv", ".jsonl",
    ".glsl", ".wgsl", ".vert", ".frag", ".obj", ".mtl", ".geojson",
    ".vue", ".svelte", ".lua", ".ini", ".cfg",
})
IMAGE_ARTIFACT_SUFFIXES = frozenset({".png", ".jpg", ".jpeg", ".webp", ".gif"})
_IMAGE_EXPECTED_FORMATS = {
    ".png": {"PNG"},
    ".jpg": {"JPEG", "MPO"},
    ".jpeg": {"JPEG", "MPO"},
    ".webp": {"WEBP"},
    ".gif": {"GIF"},
}
_JPEG_SOF_MARKERS = frozenset({
    0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7,
    0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF,
})


def _fingerprint_file(path, *, artifact_id=None):
    """Stream-hash an artifact file in 1 MiB chunks so multi-GB assets never load into RAM."""
    from .memory import observe_file
    result = observe_file(path, artifact_id=artifact_id)
    digest = hashlib.sha256()
    total = 0
    with Path(result["path"]).open("rb") as handle:
        while True:
            chunk = handle.read(_HASH_CHUNK_BYTES)
            if not chunk:
                break
            digest.update(chunk)
            total += len(chunk)
    return {**result, "bytes": total, "sha256": digest.hexdigest()}


def _decode_utf8_head(raw: bytes) -> str:
    for trim in range(4):
        candidate = raw[:-trim] if trim else raw
        try:
            return candidate.decode("utf-8", errors="strict")
        except UnicodeDecodeError as err:
            if err.start < len(raw) - 3:
                raise
    raise ValueError("invalid-utf8-head")


def _decode_utf8_tail(raw: bytes) -> str:
    skip = 0
    while skip < 3 and skip < len(raw) and (raw[skip] & 0xC0) == 0x80:
        skip += 1
    return raw[skip:].decode("utf-8", errors="strict")


def _read_bounded_text_excerpt(path: Path, file_bytes: int, limit: int = MAX_EXCERPT_CHARS) -> str:
    """Safely sample head+tail UTF-8 bytes from a large text artifact (>16 MiB) in bounded RAM."""
    head_chars = (limit * 2) // 3
    tail_chars = max(256, limit - head_chars - 64)
    head_read = min(file_bytes, head_chars * 4)
    tail_read = min(max(0, file_bytes - head_read), tail_chars * 4)
    with path.open("rb") as handle:
        head_raw = handle.read(head_read)
        if tail_read > 0:
            handle.seek(file_bytes - tail_read)
            tail_raw = handle.read(tail_read)
        else:
            tail_raw = b""
    head_text = _decode_utf8_head(head_raw)[:head_chars]
    tail_text = _decode_utf8_tail(tail_raw)[-tail_chars:] if tail_raw else ""
    omitted_bytes = max(0, file_bytes - len(head_text.encode("utf-8")) - len(tail_text.encode("utf-8")))
    marker = f"\n... [omitted ~{omitted_bytes} bytes] ...\n"
    room_tail = max(0, limit - len(head_text) - len(marker))
    if tail_text and room_tail >= 64:
        return head_text + marker + tail_text[-room_tail:]
    return (head_text + marker)[:limit]


def _verify_raster_image_stdlib(path: Path, suffix: str) -> tuple[int, int]:
    size = path.stat().st_size
    with path.open("rb") as handle:
        if suffix == ".png":
            if size < 33 or handle.read(8) != b"\x89PNG\r\n\x1a\n":
                raise ValueError("invalid-png")
            pos, width, height, saw_iend = 8, 0, 0, False
            while pos + 12 <= size:
                hdr = handle.read(8)
                if len(hdr) < 8:
                    raise ValueError("truncated-png")
                chunk_len, chunk_type = struct.unpack(">I4s", hdr)
                chunk_end = pos + 12 + chunk_len
                if chunk_end > size:
                    raise ValueError("truncated-png")
                if pos == 8:
                    if chunk_type != b"IHDR" or chunk_len != 13:
                        raise ValueError("invalid-png-ihdr")
                    ihdr = handle.read(8)
                    if len(ihdr) < 8:
                        raise ValueError("invalid-png-ihdr")
                    width, height = struct.unpack(">II", ihdr)
                if chunk_type == b"IEND":
                    saw_iend = True
                    break
                pos = chunk_end
                handle.seek(pos)
            if not saw_iend or width <= 0 or height <= 0:
                raise ValueError("invalid-png")
            return width, height
        if suffix == ".gif":
            if size < 14:
                raise ValueError("invalid-gif")
            header = handle.read(14)
            if len(header) < 14 or header[:6] not in (b"GIF87a", b"GIF89a"):
                raise ValueError("invalid-gif")
            width, height = struct.unpack("<HH", header[6:10])
            if width <= 0 or height <= 0:
                raise ValueError("invalid-gif")
            tail_start = max(13, size - 4096)
            handle.seek(tail_start)
            if 0x3B not in handle.read(size - tail_start):
                raise ValueError("invalid-gif")
            return width, height
        if suffix in (".jpg", ".jpeg"):
            if size < 4 or handle.read(2) != b"\xff\xd8":
                raise ValueError("invalid-jpeg")
            pos = 2
            while pos < size:
                b = handle.read(1)
                if not b or b[0] != 0xFF:
                    raise ValueError("invalid-jpeg-marker")
                pos += 1
                while pos < size:
                    b = handle.read(1)
                    if not b:
                        pos = size
                        break
                    pos += 1
                    if b[0] != 0xFF:
                        break
                else:
                    break
                if not b or b[0] == 0xFF:
                    break
                marker = b[0]
                if marker in (0xD8, 0x01) or 0xD0 <= marker <= 0xD7:
                    continue
                if marker in (0xD9, 0xDA):
                    break
                if pos + 2 > size:
                    raise ValueError("truncated-jpeg")
                seg_hdr = handle.read(2)
                if len(seg_hdr) < 2:
                    raise ValueError("truncated-jpeg")
                seg_len = struct.unpack(">H", seg_hdr)[0]
                if seg_len < 2 or pos + seg_len > size:
                    raise ValueError("truncated-jpeg")
                if marker in _JPEG_SOF_MARKERS:
                    if seg_len < 7:
                        raise ValueError("invalid-jpeg-sof")
                    sof = handle.read(5)
                    if len(sof) < 5:
                        raise ValueError("invalid-jpeg-sof")
                    height, width = struct.unpack(">HH", sof[1:5])
                    if width <= 0 or height <= 0:
                        raise ValueError("invalid-jpeg-dimensions")
                    return width, height
                pos += seg_len
                handle.seek(pos)
            raise ValueError("missing-jpeg-sof")
        if suffix == ".webp":
            if size < 25:
                raise ValueError("invalid-webp")
            data = handle.read(30)
            if len(data) < 25 or data[:4] != b"RIFF" or data[8:12] != b"WEBP":
                raise ValueError("invalid-webp")
            riff_size = struct.unpack("<I", data[4:8])[0]
            if riff_size < 4 or 8 + riff_size > size:
                raise ValueError("truncated-webp")
            fourcc = data[12:16]
            if fourcc == b"VP8 ":
                if len(data) < 30 or (data[20] & 1) != 0 or data[23:26] != b"\x9d\x01\x2a":
                    raise ValueError("invalid-webp-vp8")
                width = struct.unpack("<H", data[26:28])[0] & 0x3FFF
                height = struct.unpack("<H", data[28:30])[0] & 0x3FFF
            elif fourcc == b"VP8L":
                if len(data) < 25 or data[20] != 0x2F:
                    raise ValueError("invalid-webp-vp8l")
                bits = struct.unpack("<I", data[21:25])[0]
                width = (bits & 0x3FFF) + 1
                height = ((bits >> 14) & 0x3FFF) + 1
            elif fourcc == b"VP8X":
                if len(data) < 30:
                    raise ValueError("invalid-webp-vp8x")
                width = int.from_bytes(data[24:27], "little") + 1
                height = int.from_bytes(data[27:30], "little") + 1
            else:
                raise ValueError("invalid-webp-chunk")
            if width <= 0 or height <= 0:
                raise ValueError("invalid-webp-dimensions")
            return width, height
    raise ValueError("unsupported-image")


def _verify_raster_image(path: Path, suffix: str) -> tuple[int, int]:
    # Guard huge raster assets (>32 MiB) against wholesale RAM decompression.
    if path.stat().st_size > MAX_STDLIB_IMAGE_BYTES:
        return _verify_raster_image_stdlib(path, suffix)
    try:
        from PIL import Image
    except ImportError:
        return _verify_raster_image_stdlib(path, suffix)
    with Image.open(path) as img:
        if img.format not in _IMAGE_EXPECTED_FORMATS[suffix]:
            raise ValueError("image-format-mismatch")
        width, height = img.size
        img.verify()
    if not isinstance(width, int) or not isinstance(height, int) or width <= 0 or height <= 0:
        raise ValueError("invalid-image-dimensions")
    return width, height


def _excerpt_text(text: str, limit: int = MAX_EXCERPT_CHARS) -> tuple[str, bool]:
    """Return full text up to `limit`, or a head+tail excerpt so large interactive files
    expose both entry markup/styles and trailing script/logic to completion review."""
    if len(text) <= limit:
        return text, True
    if limit < 200:
        return text[:limit], False
    head = (limit * 2) // 3
    marker_probe = f"\n... [omitted {len(text)} chars] ...\n"
    tail = max(0, limit - head - len(marker_probe))
    omitted = len(text) - head - tail
    if omitted <= 0 or tail < 64:
        return text[:limit], False
    marker = f"\n... [omitted {omitted} chars] ...\n"
    return text[:head] + marker + text[-tail:], False


def _review_artifacts_view(artifacts: list[dict], *, total_budget: int = REVIEW_TOTAL_EXCERPT_BUDGET) -> list[dict]:
    """Strip provenance arrays for completion review and bound combined excerpt size for
    large multi-file creations without mutating stored artifact inspection records."""
    stripped = [
        {k: v for k, v in art.items() if k not in {"source_ids", "evaluated_sources"}}
        for art in artifacts
    ]
    text_indices = [
        idx for idx, art in enumerate(stripped)
        if isinstance((art.get("inspection") or {}).get("excerpt"), str)
    ]
    total_chars = sum(len(stripped[idx]["inspection"]["excerpt"]) for idx in text_indices)
    if total_chars <= total_budget or not text_indices:
        return stripped
    per_file = max(2000, total_budget // len(text_indices))
    for idx in text_indices:
        insp = stripped[idx]["inspection"]
        excerpt = insp["excerpt"]
        if len(excerpt) > per_file:
            trimmed, _ = _excerpt_text(excerpt, limit=per_file)
            stripped[idx] = {
                **stripped[idx],
                "inspection": {**insp, "excerpt": trimmed, "excerpt_complete": False, "review_excerpt_trimmed": True},
            }
    return stripped


def _is_transient_review_error(error: Exception) -> bool:
    if isinstance(error, (TimeoutError, ConnectionError, OSError)):
        return True
    name = type(error).__name__.lower()
    if any(tok in name for tok in ("timeout", "connect", "network", "transport", "protocol", "readerror", "remoteprotocol", "httpstatus")):
        return True
    status = getattr(getattr(error, "response", None), "status_code", None)
    if isinstance(status, int) and status in {408, 429, 500, 502, 503, 504}:
        return True
    return False


def check_sources(conn, scope, run, result, *, plan=None):
    """Rebuild actual input closures, including reads made after the claim."""
    from .decision_context import SourceGraph
    from .erasure import seen

    graph = SourceGraph(conn, scope)
    refs = [run["decision"]["evidence"], run.get("shown", []), result.get("evaluated_sources", [])]
    if plan:
        refs.append(plan["evidence"])
    ids = graph.named(refs)
    ids.update(run.get("source_ids", []))
    ids.update(run.get("runtime_source_ids", []))
    ids.update(result.get("source_ids", []))
    ids.update(result.get("runtime_source_ids", []))
    ids.update(result.get("evidence_ids", []))
    independent = {}
    for index, art in enumerate(result.get("artifacts", [])):
        own = art.get("source_ids", [])
        if not isinstance(own, list) or not all(isinstance(i, str) and i.startswith("src_") for i in own):
            raise Conflict("Invalid artifact dependencies", code="creation-anomalous-dependency")
        ids.update(own)
        if art.get("per_artifact_provenance") is True and "source_ids" in art:
            independent[index] = graph.resolve(own)
    if not all(isinstance(i, str) and i for i in ids):
        raise Conflict("Invalid creation dependencies", code="creation-anomalous-dependency")
    sources = graph.resolve(ids)
    if (sources is None or None in independent.values()
            or seen(conn, ids, run.get("tombstone_mark")) != ids):
        raise Conflict("Creation dependencies unavailable", code="creation-anomalous-dependency")
    return sorted(sources), independent


def _identity():
    from . import recipient
    from .companion_view import ACTIVE_VIEW
    return {"actor": "agent:kin", "speaker_person_id": "agent:kin", "recipient_person_id": recipient.current(),
            "conversation_key": ACTIVE_VIEW.get().conversation if ACTIVE_VIEW.get() else None}


def backfill(mind, run_id):
    """Both normal settlement and crash recovery use the committed, erasable row."""
    from . import recipient
    from .actions import ActionEvents
    from .memory import MemoryContinuity
    from .plans import AutonomousPlans
    from .play import after_activity
    from .reinforcement import record

    plans, memory = AutonomousPlans(mind), MemoryContinuity(mind)
    scope = mind.scope.key()
    event_id = memory._id("runtime", run_id + ":result")

    def read(conn):
        row = conn.execute("SELECT data FROM mind_plan_runs WHERE scope=? AND " + recipient.predicate() +
                           " AND id=?", (scope, run_id)).fetchone()
        return json.loads(row[0])

    def event(conn):
        return conn.execute("SELECT json_extract(data,'$.source_id') FROM mind_runtime_events WHERE scope=? AND id=?",
                            (scope, event_id)).fetchone()

    with mind.engine.db.connect() as conn:
        run = read(conn)
        result = run["result"]
        existing = event(conn)
        if existing and run.get("post_settle_effects_applied") is not False:
            return run
        try:
            inputs, _ = check_sources(conn, scope, run, result)
        except Conflict:
            # A deleted result must never be recreated from a retry payload.
            return run
    verified = run["state"] == "completed" and result.get("verified") is True
    if not existing:
        summary_text = result.get("summary") or ""
        if verified:
            all_visible = [
                art for art in (result.get("artifacts") or [])
                if isinstance(art, dict) and art.get("path")
                and not art.get("sensitive")
                and ".kin-sensitive" not in Path(str(art["path"])).parts
                and not (art.get("inspection") or {}).get("render_verified")
            ]
            visible_artifacts = all_visible[:8]
            if visible_artifacts:
                listed = "；".join(
                    f"{Path(str(art['path'])).name}（{art['path']}）" for art in visible_artifacts
                )
                if len(all_visible) > len(visible_artifacts):
                    listed += f"（等共 {len(all_visible)} 个文件）"
                summary_text = (summary_text + "\n手作产物：" + listed).strip()
        memory.ingest({**_identity(), "conversation_key": result.get("conversation_key"),
            "id": run_id + ":result", "kind": "task-result", "at": result.get("produced_at") or run["started_at"],
            "task_id": run_id, "text": summary_text or None, "verified": verified,
            "plan_id": run["plan_id"], "step_id": run["step_id"],
            "completion_review": result.get("completion_review"), "review_receipt": result.get("review_receipt"),
            "native_receipt": result.get("native_receipt"), "input_source_ids": inputs,
            "shown_sources": result.get("evaluated_sources") or run.get("shown", [])})
    if run.get("post_settle_effects_applied") is not False:
        return run
    with mind.engine.db.connect(write=True) as conn:
        latest_run = read(conn)
        if latest_run.get("post_settle_effects_applied") is not False:
            return latest_run
        try:
            check_sources(conn, scope, latest_run, latest_run["result"])
        except Conflict:
            return latest_run
        outcome = event(conn)
        source_id = outcome[0] if outcome else latest_run["result"].get("source_id")
        if not source_id:
            return latest_run
        plan = plans.get(conn, latest_run["plan_id"])
        if latest_run["state"] == "completed":
            for ref in latest_run["decision"]["evidence"]:
                if ref.get("record_id"):
                    record(conn, scope, ref["record_id"], run_id, "verified_task", mind.clock(),
                           {"verified": True, "result_id": run_id, "plan_id": plan["id"]})
        ActionEvents(mind).emit(conn, "creation-result", run_id,
            {"evidence_ids": [source_id],
             "agent_version": latest_run["result"].get("agent_version") or plan["agent_version"], "plan_id": plan["id"], "run_id": run_id})
        if latest_run["state"] == "completed":
            after_activity(conn, mind, plan["goal"])
        latest_run["post_settle_effects_applied"] = True
        conn.execute("UPDATE mind_plan_runs SET data=? WHERE id=? AND scope=?",
                     (plans._row(conn, "mind_plan_runs", latest_run), run_id, scope))
        return latest_run


def _execution_valid(receipt, route):
    executor = receipt.get("executor", "dsh-helper")
    if executor not in ("kin-swarm", "dsh-helper") or type(receipt.get("exit_code")) is not int or receipt["exit_code"] != 0:
        return False
    model = receipt.get("model")
    configured = receipt.get("configured_route", model if executor == "dsh-helper" else None)
    if configured != route or not isinstance(model, str) or not model.strip():
        return False
    if not isinstance(receipt.get("thread_id"), str) or not receipt["thread_id"].strip():
        return False
    if executor == "kin-swarm":
        if receipt["thread_id"].startswith("ephemeral_creation:") and receipt["thread_id"] != "ephemeral_creation:" + str(receipt.get("run_id")):
            return False
        specialists, gates = receipt.get("specialists_used"), receipt.get("gate_receipts")
        if not isinstance(specialists, list) or not isinstance(gates, list):
            return False
        if not all(isinstance(x, (str, dict)) for x in specialists) or not all(isinstance(x, dict) for x in gates):
            return False
        swarm = receipt.get("swarm")
        if swarm is not None:
            if (not isinstance(swarm, dict) or set(swarm) - {"specialists", "gates"}
                    or not isinstance(swarm.get("specialists", []), list)
                    or not isinstance(swarm.get("gates", []), list)
                    or not all(isinstance(x, (str, dict)) for x in swarm.get("specialists", []))
                    or not all(isinstance(x, dict) for x in swarm.get("gates", []))):
                return False
        # The host reports identifiers, counters and verdicts, never specialist prose.
        def structured(value):
            if isinstance(value, dict):
                return all(structured(k) and structured(v) for k, v in value.items())
            if isinstance(value, list):
                return all(structured(v) for v in value)
            return (value is None or isinstance(value, (bool, int, float))
                    or isinstance(value, str) and re.fullmatch(r"[a-zA-Z0-9_./@:#+-]+", value))
        if not structured([specialists, gates, swarm]):
            return False
    return True


def accept_result(mind, config, request, provider=None):
    from .appraisal import DeepSeek
    from .erasure import tombstoned_since
    from .memory import MemoryContinuity
    from .model_lanes import ModelAdmissionWait
    from . import recipient
    from .plans import AutonomousPlans, EXECUTOR_CODE
    plans, memory = AutonomousPlans(mind), MemoryContinuity(mind)
    run_id, owner, fence, result = (request[k] for k in ("run_id", "owner", "fence", "result"))
    resume_review = bool(request.get("resume_review"))
    if request.get("runtime_source_ids"):
        result = {**result, "runtime_source_ids": list(dict.fromkeys(
            [*result.get("runtime_source_ids", []), *request["runtime_source_ids"]]))}
    with mind.engine.db.connect() as conn:
        row = conn.execute("SELECT data,state FROM mind_plan_runs WHERE scope=? AND "+recipient.predicate()+" AND id=?", (mind.scope.key(), run_id)).fetchone()
        if not row:
            raise Conflict("Unknown creator run", code="creation-run-unknown")
        run = json.loads(row[0])
        if row["state"] == "completed":
            return backfill(mind, run_id)
        if row["state"] != "running":
            saved = {a["artifact_id"]: a for a in run.get("result", {}).get("artifacts", [])}
            if any(a.get("artifact_id") in saved and any(a.get(k) != saved[a["artifact_id"]].get(k) for k in ("sha256", "bytes")) for a in result.get("artifacts", [])):
                raise Conflict("Creation retry changed its output", code="creation-output-changed")
            if row["state"] == "failed" and run.get("post_settle_effects_applied") is False:
                return backfill(mind, run_id)
            if resume_review and row["state"] == "interrupted" and (run.get("result") or {}).get("resume_action") == "review-existing-artifacts":
                original = run["result"]
                if original.get("runtime_source_ids") and not set(original["runtime_source_ids"]) <= set(result.get("runtime_source_ids", [])):
                    raise Conflict("Review inputs changed", code="creation-dependencies-changed")
                expected = [a["artifact_id"] for a in original["artifacts"]
                            if not (a.get("inspection") or {}).get("render_verified")]
                if [a.get("artifact_id") for a in result.get("artifacts", [])] != expected:
                    raise Conflict("Review manifest changed", code="creation-output-changed")
                for art in result.get("artifacts", []):
                    prior = saved.get(art.get("artifact_id"))
                    if (prior.get("per_artifact_provenance") is True) != (art.get("per_artifact_provenance") is True):
                        raise Conflict("Review provenance changed", code="creation-dependencies-changed")
                _, restored = check_sources(conn, mind.scope.key(), run, result)
                _, saved_inputs = check_sources(conn, mind.scope.key(), run, {**original, "artifacts": [saved[k] for k in expected]})
                if restored != saved_inputs:
                    raise Conflict("Review provenance changed", code="creation-dependencies-changed")
                run, plan, step = plans.reopen_for_review(run_id, owner, fence)
            else:
                return run
        else:
            plan = plans.get(conn, run["plan_id"])
            step = next(s for s in plan["steps"] if s["id"] == run["step_id"])
    renewal = plans.renew(run_id, owner, fence)
    reviewable = result.get("state") == "produced" and renewal["state"] == "renewed"
    with mind.engine.db.connect() as conn:
        try:
            inputs, independent = check_sources(conn, mind.scope.key(), run, result, plan=plan)
        except Conflict:
            if reviewable:
                raise
            inputs, independent = [], {}
    shown = [*run.get("shown", []), *({"source_id": sid} for sid in inputs)]
    base = {"run_id": run_id, "agent_version": config.get("agent_version"), "native_receipt": result.get("receipt"),
            "checkpoint": result.get("checkpoint") or result.get("receipt", {}).get("workspace"),
            "source_ids": inputs, "runtime_source_ids": result.get("runtime_source_ids", []),
            "evidence_ids": sorted(set(inputs) | {r["record_id"] for r in run["decision"]["evidence"] if r.get("record_id")}),
            "evaluated_sources": shown, "produced_at": result.get("produced_at") or run["started_at"],
            "conversation_key": _identity()["conversation_key"]}
    if not reviewable:
        # Preserve the executor's static failure code, not raw provider text. A successful
        # tool receipt or incomplete read provenance alone says nothing about final output.
        for key in ("reason", "failure_code"):
            value = result.get(key)
            if isinstance(value, str) and EXECUTOR_CODE.fullmatch(value):
                base[key] = value
        interrupted = result.get("state") == "interrupted" or renewal["state"] != "renewed"
        settled = plans.settle(run_id, owner, fence, state="interrupted" if interrupted else "failed", result=base)
        return settled if interrupted else backfill(mind, run_id)
    receipt = result.get("receipt", {})
    if config.get("companion", {}).get("shared_session"):
        native = receipt.get("native_receipt") or {}
        valid_execution = ((receipt.get("executor"), native.get("channel")) in {("native-main-session", "legacy"), ("native-isolated-session", "fork")} and bool(native.get("native_turn_id"))
            and receipt.get("native_turn_id") == native.get("native_turn_id")
            and native.get("native_session_id") == request.get("native_review_session_id")
            and receipt.get("thread_id") == (native.get("fork_thread_id") if native.get("channel") == "fork" else request.get("native_review_session_id"))
            and receipt.get("model") == (request.get("native_review_profile") or {}).get("model"))
    else:
        valid_execution = _execution_valid(receipt, config.get("creation_model", "gpt-6-sol"))
    if not valid_execution or receipt.get("run_id") != run_id or not receipt.get("thread_id"):
        raise Conflict("Native creation receipt is incomplete", code="creation-receipt-incomplete")
    root = Path(config["creation_directory"]).resolve(strict=True)
    workspace = Path(receipt["workspace"]).resolve(strict=True)
    if not workspace.is_relative_to(root):
        raise Conflict("Creation workspace is outside its isolated root", code="creation-workspace-outside")
    artifacts = []
    for index, artifact in enumerate(result.get("artifacts", [])):
        path = Path(artifact["path"]).resolve(strict=True)
        if not path.is_relative_to(workspace):
            raise Conflict("Artifact is outside its creation workspace", code="creation-artifact-outside")
        actual = _fingerprint_file(path, artifact_id=artifact.get("artifact_id") or f"{run_id}:artifact:{index}")
        with mind.engine.db.connect() as conn:
            prior = conn.execute("SELECT data FROM mind_runtime_events WHERE scope=? AND id=?", (mind.scope.key(), memory._id("runtime", run_id + ":artifact:" + str(index)))).fetchone()
        if prior and any(json.loads(prior[0])["artifact"].get(k) != actual[k] for k in ("sha256", "bytes")):
            raise Conflict("Creation retry changed its observed output", code="creation-output-changed")
        if any(actual[k] != artifact.get(k) for k in ("sha256", "bytes")):
            raise Conflict("Creation output differs from its receipt", code="creation-output-changed")
        if not actual["bytes"]:
            raise Conflict("Creation output is empty", code="creation-artifact-invalid")
        suffix = path.suffix.lower()
        inspection = {"format": suffix, "content_verified": False}
        if suffix in TEXT_ARTIFACT_SUFFIXES:
            # An unreadable artifact is a reason Kin is told, not an unexplained stop (K2-02).
            try:
                if actual["bytes"] > MAX_FULL_TEXT_INSPECT_BYTES:
                    excerpt = _read_bounded_text_excerpt(path, actual["bytes"], MAX_EXCERPT_CHARS)
                    inspection.update(
                        excerpt=excerpt,
                        excerpt_complete=False,
                        large_file_sampled=True,
                    )
                else:
                    text = path.read_text(encoding="utf-8")
                    if suffix == ".json":
                        json.loads(text)
                    elif suffix == ".jsonl":
                        for line in text.splitlines():
                            if line.strip():
                                json.loads(line)
                    elif suffix == ".svg":
                        import xml.etree.ElementTree as ET
                        if not ET.fromstring(text).tag.endswith("svg"):
                            raise ValueError("not-svg")
                    excerpt, excerpt_complete = _excerpt_text(text, MAX_EXCERPT_CHARS)
                    inspection.update(
                        excerpt=excerpt,
                        excerpt_complete=excerpt_complete,
                        chars=len(text),
                        lines=text.count("\n") + 1,
                    )
            except (ValueError, ET_ERRORS) as error:
                raise Conflict("Invalid artifact content", code="creation-artifact-invalid") from error
            inspection["content_verified"] = True
        elif suffix in IMAGE_ARTIFACT_SUFFIXES:
            try:
                width, height = _verify_raster_image(path, suffix)
            except Exception as error:  # noqa: BLE001 - Pillow or stdlib header parser validation
                raise Conflict("Invalid artifact content", code="creation-artifact-invalid") from error
            inspection.update(width=width, height=height, image_verified=True, content_verified=True)
        own = sorted(independent[index]) if index in independent else inputs
        actual.update(source_ids=own, evaluated_sources=[{"source_id": sid} for sid in own]
                      if index in independent else shown)
        if index in independent:
            actual["per_artifact_provenance"] = True
        if artifact.get("sensitive") is True or ".kin-sensitive" in path.parts:
            actual["sensitive"] = True
        artifacts.append({**actual, "inspection": inspection})
    # Only the trusted executor adapter supplies these receipts; creator JSON
    # cannot populate them. Verify source and rendered bytes again at the host.
    for rendered in result.get("host_verification", []):
        source = next((a for a in artifacts if a["artifact_id"] == rendered.get("source_artifact_id")), None)
        if not source:
            raise Conflict("Renderer cites an unknown source version", code="creation-render-unknown-source")
        if rendered.get("state") != "verified":
            source["inspection"]["rendering"] = rendered
            continue
        if rendered.get("method") != "host-static-browser-v1" or rendered.get("capabilities") != {"scripts": False, "network": False, "external_files": False}:
            raise Conflict("Unknown rendering capability", code="creation-render-capability")
        checks = rendered.get("checks", [])
        if len(checks) != 2:
            raise Conflict("Rendering receipt is incomplete", code="creation-render-incomplete")
        for check in checks:
            image = check["image"]
            path = Path(image["path"]).resolve(strict=True)
            if not path.is_relative_to(workspace / ".host-verification"):
                raise Conflict("Rendered image is outside the verification workspace", code="creation-render-outside")
            actual = _fingerprint_file(path, artifact_id=image.get("artifact_id") or source["artifact_id"] + ":render:" + str(len(artifacts)))
            with path.open("rb") as handle:
                header = handle.read(24)
            if any(actual[k] != image.get(k) for k in ("sha256", "bytes")) or header[:8] != b"\x89PNG\r\n\x1a\n":
                raise Conflict("Rendered image does not match its receipt", code="creation-render-mismatch")
            import struct
            width, height = struct.unpack(">II", header[16:24])
            if not 0 < width <= 4096 or not 0 < height <= 8000:
                raise Conflict("Rendered image dimensions exceed verification budget", code="creation-render-too-large")
            actual.update({k: source[k] for k in ("source_ids", "evaluated_sources", "per_artifact_provenance", "sensitive") if k in source})
            artifacts.append({**actual, "inspection": {"format": ".png", "content_verified": False,
                "render_verified": True, "source_artifact_id": source["artifact_id"], "width": width, "height": height,
                "visual_quality": "not-independently-assessed"}})
        source["inspection"]["rendering"] = rendered
    # The creator's own bound is MAX_CREATOR_ARTIFACTS files; host renders come on top (K2-02).
    if not artifacts or len([a for a in artifacts if not a["inspection"].get("render_verified")]) > MAX_CREATOR_ARTIFACTS:
        raise Conflict("Creation must produce bounded, nonempty artifacts", code="creation-artifacts-out-of-bounds")
    provider = provider or DeepSeek.from_engine(mind.engine)
    provider.timeout = COMPLETION_REVIEW_TIMEOUT_SECONDS
    provider.background = True
    # Renew the host lease during semantic completion review; a source/owner
    # change prevents commit below even when a late model returns complete.
    import threading
    done = threading.Event()
    invalid = []
    run_person = recipient.current()
    def renew():
        with recipient.target_scope(mind, run_person):
            while not done.wait(20):
                try:
                    if plans.renew(run_id, owner, fence)["state"] != "renewed":
                        invalid.append(True)
                except Conflict:
                    invalid.append(True)
    worker = threading.Thread(target=renew, daemon=True)
    worker.start()
    review_prompt = (
        "请对照原生执行结果和宿主核验过的产物，看看这一步的目标和完成条件算不算达成了。对照原始材料做核验，别单看命令退出或生成了文件就直接判通过。"
        "如果是轻巧日常创作（随笔、小诗、涂鸦、灵感卡片、轻松小玩笑）或工作协助产出（审阅批注、竞品/文献简报、修订草案、数据核对表、实用脚本），只要工作区里真实写出了非空且扎实符合本步心意的产物就痛快通过，别拿死板工程标准吹毛求疵。"
        "如果本步是分阶段手作/断点续做中的一个里程碑（例如先搭核心骨架、验证基础机制或留好 WORKBENCH.md 续做手记，把后续审美打磨、音效或扩展功能留待下次兴致来了再续），只按本步自己的目标和完成条件判通过，不要强求一步把整件大作品全做完；后续阶段要补的打磨与功能放进 downstream 或 advisory，别塞进 step_remaining 卡住本步。"
        "如果是完整交付或复杂交互/视觉工程步骤（如多文件交互网页应用、带真实玩法机制/关卡/音效/物理与视觉交互打磨的小游戏、互动可视化与模拟、生成艺术/音乐工具或实用 CLI/数据工具），请核对核心功能、视觉与交互完整度、模块联动和创作者提供的自测核验依据是否真实落地，不要把空壳占位、半截 TODO 或明显未接通的半成品误判通过；若多文件项目或大文件触发了摘录截断（excerpt_complete=false），请结合宿主核验的文件清单、字符/行数规模、头尾摘录和创作者的自测回执综合判断，不要仅因摘录被截断而拒绝。"
        "对于图像产物（如 .png/.jpg/.webp/.gif），宿主已核验文件完整性与像素尺寸（width×height，image_verified=true、content_verified=true）；当前纯文本复核通道无法附带原始像素，请结合宿主核验的尺寸/哈希与创作者的看图核验摘要判断，不要仅因未附原图像素而拒绝。"
        "只评估当前这一步：本步还没补齐的地方填 step_remaining（remaining 作兼容别名），后续对外交付和对方反馈留到 downstream，可有可无的优化放进 advisory；执行器自己填的 remaining 要按实际判断，别机械卡死结清。"
        "普通交付已经有条件授权，按目前的行动决定、联系偏好、用户优先和平台回执走就行，不用多问一遍确认。要求做渲染检查的必须真实通过，靠重跑计划凑的不算；引用清单里的 artifact_ids，证据不够就把 complete 设为 false。涉及用户参与的地方要看真实用户来源，这里只作复核不直接发消息。"
    )
    review_payload = {
        "goal": plan["goal"],
        "step": {k: v for k, v in step.items() if k not in {"receipts", "decision"}},
        "authorization": "普通交付已有条件授权，按当前行动决定、联系偏好、用户优先和平台回执执行，不必额外再逐项讨确认。",
        "result": result,
        "verified_artifacts": _review_artifacts_view(artifacts),
    }
    decision = review_receipt = None
    last_error = None
    try:
        for attempt in range(1, COMPLETION_REVIEW_RETRIES + 1):
            try:
                decision, review_receipt = provider.structured(
                    "review_creation_completion", CompletionReview, review_prompt, review_payload, max_tokens=16384
                )
                last_error = None
                break
            except ModelAdmissionWait:
                # No free model slot for the review: the run stays open and the host asks again with the
                # same verified result, instead of the whole creation running again (K2-02).
                return {"state": "waiting", "reason": "completion-review-slot-busy", "run_id": run_id}
            except Exception as error:
                last_error = error
                if attempt >= COMPLETION_REVIEW_RETRIES or invalid or not _is_transient_review_error(error):
                    break
                # Keep the run lease alive before retrying transient completion-review failures.
                try:
                    if plans.renew(run_id, owner, fence)["state"] != "renewed":
                        invalid.append(True)
                        break
                except Conflict:
                    invalid.append(True)
                    break
        if last_error is not None:
            # Keep the actual files and outcome when the optional reviewer fails.
            # A later DS review can resume this workspace; no delivery is granted.
            return plans.settle(run_id, owner, fence, state="interrupted", result={**base,
                "verified": False, "artifacts": artifacts, "summary": result.get("summary"),
                "phase": "needs_verification", "resume_action": "review-existing-artifacts",
                "verification_gaps": ["completion-review-unavailable"],
                "waiting_reason": "completion-review-" + type(last_error).__name__,
                # `failure_receipt` exists and is None whenever the last call succeeded, so the
                # default of getattr() never applied: the unknown usage was lost, not defaulted.
                "review_receipt": getattr(provider, "failure_receipt", None) or {"usage": None, "usage_status": "unknown"}})
    finally:
        done.set()
        worker.join(timeout=2)
    for artifact in artifacts:
        fresh = _fingerprint_file(artifact["path"], artifact_id=artifact["artifact_id"])
        if any(fresh[k] != artifact[k] for k in ("sha256", "bytes")):
            raise Conflict("Creation output changed during review", code="creation-output-changed")

    def inputs_lost():
        if not base["runtime_source_ids"]:
            return False
        with mind.engine.db.connect() as conn:
            return bool(tombstoned_since(conn, base["runtime_source_ids"], run.get("tombstone_mark")))

    current = plans.renew(run_id, owner, fence)
    lost = inputs_lost() or bool(invalid) or current["state"] != "renewed"
    gaps = list(dict.fromkeys([*decision.step_remaining, *decision.remaining]))
    complete = decision.complete and not gaps and bool(decision.artifact_ids) and not lost
    if set(decision.artifact_ids) - {a["artifact_id"] for a in artifacts}:
        raise Conflict("Completion review cites unknown artifacts", code="creation-review-unknown-artifact")
    produced_at = result.get("produced_at") or run["started_at"]
    # One work per plan step, whichever run made its bytes (K2-20).
    work_id = memory._id("work", ["plan-step", plan["id"], step["id"]])
    for index, artifact in enumerate(artifacts):
        # Even an invalidated review can retain a withheld file fact. A stopped or
        # expired executor cannot publish any new artifact.
        gate = plans.renew(run_id, owner, fence)
        if gate["state"] != "renewed":
            with mind.engine.db.connect() as conn:
                withheld = tombstoned_since(conn, base["evidence_ids"], run.get("tombstone_mark"))
            if not withheld:
                return plans.settle(run_id, owner, fence, state="interrupted",
                                    result={**base, "verified": False, "reason": gate["reason"]})
            complete, lost = False, True
        placed = memory.ingest({**_identity(), "id": run_id + ":artifact:" + str(index),
            "kind": "artifact-created", "at": produced_at, "task_id": run_id, "work_id": work_id,
            "artifact": artifact, "text": "artifact-created" if artifact.get("per_artifact_provenance") else result["summary"],
            "input_source_ids": artifact["source_ids"], "shown_sources": artifact["evaluated_sources"]})
        if inputs_lost():
            complete, lost = False, True
        if not placed.get("source_id"):
            return plans.settle(run_id, owner, fence, state="interrupted", result={**base, "verified": False,
                "artifacts": artifacts, "completion_review": decision.model_dump(), "review_receipt": review_receipt,
                "phase": "needs_verification", "resume_action": "review-existing-artifacts",
                "waiting_reason": "result-memory-disabled", "verification_gaps": ["result-memory-disabled"]})
        artifact["artifact_source_id"] = placed["source_id"]
    settled = plans.settle(run_id, owner, fence, state="completed" if complete else "interrupted" if lost else "failed",
        result={**base, "verified": complete, "source_id": artifacts[0]["artifact_source_id"], "artifacts": artifacts,
                "completion_review": decision.model_dump(), "review_receipt": review_receipt,
                "summary": result.get("summary"),
                "phase": "completed" if complete else "interrupted" if lost else "needs_verification",
                "reason": None if complete else "lease-lost-during-review" if lost else "completion-review-incomplete",
                "verification_gaps": [] if complete or gaps else ["completion-not-established"],
                "review_gaps": gaps,
                "resume_action": None if complete else "inspect-checkpoint-and-run-missing-checks"})
    if settled["state"] in {"completed", "failed"}:
        return backfill(mind, run_id)
    return settled
