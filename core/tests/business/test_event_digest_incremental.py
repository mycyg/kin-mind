"""Growing events reuse source compression without reusing stale conclusions."""
import json

import httpx
import pytest
import test_event_graph
from eventmem.core.models import RevisionInput
from eventmem.core.retrieval import tokens
from kin_mind.appraisal import DeepSeek
from kin_mind.context import Compression, Contexts
from kin_mind.lifecycle import EventLifecycle, EventSummary, mark_dirty

system = test_event_graph.system


def test_digest_compresses_old_material_once_and_rechecks_corrected_or_deleted_sources(system):
    mind, memory, source, _ = system
    memory.configure({"event_lifecycle": True})
    long_text = "Fictional lighthouse observations: the beam is blue and the inspection remains pending.\n" * 5000
    assert tokens(long_text) > 64000
    old = source("long-observation", long_text)
    old_record = mind.engine.source(old)["record_ids"][0]
    sources = [old]
    calls = []

    class Provider:
        timeout = 300

        def structured(self, tool, schema, system, payload, **kwargs):
            calls.append((tool, payload))
            if tool == "submit_compression":
                return Compression(entries=[{"item_ids": payload["allowed_item_ids"], "summary": "Fictional observations retained; inspection status awaits the later evidence."}], omitted_ids=[]), {"model": "synthetic", "requests": 1}
            assert tool == "submit_event_digest"
            ids = payload.get("allowed_record_ids") or [r["id"] for r in payload["records"]]
            return EventSummary(narrative=[{"text": "A sourced fictional event with current evidence.", "record_ids": ids}]), {"model": "synthetic"}

    life = EventLifecycle(mind)

    def update_members():
        with mind.engine.db.connect(write=True) as conn:
            memory.graph._put(conn, {"id": "growing-fictional-event", "kind": "thread", "title": "Fictional lighthouse", "text": "",
                "source_ids": sources[:], "evidence": memory.graph.proof(conn, sources), "basis": "documented"})
            mark_dirty(conn, mind.scope.key(), ["growing-fictional-event"], mind.clock())

    def refresh():
        calls.clear()
        apply = life.prepare_digest("growing-fictional-event", provider=Provider())
        with mind.engine.db.connect(write=True) as conn:
            apply(conn)
        return life.read("growing-fictional-event")["data"]

    update_members()
    first = refresh()
    first_calls = sum(t == "submit_compression" for t, _ in calls)
    assert first_calls > 1 and not first["preparation"]["cache_hit"]
    assert any("source_at" in json.dumps(p) for t, p in calls if t == "submit_compression")
    sources.append(source("new-result", "Later evidence: the fictional inspection succeeded; this supersedes the pending state."))
    new_record = mind.engine.source(sources[-1])["record_ids"][0]
    update_members()
    second = refresh()
    assert second["preparation"]["cache_hit"] and second["preparation"]["model_requests"] == 0
    assert [t for t, _ in calls] == ["submit_event_digest"]
    assert new_record in calls[0][1]["allowed_record_ids"] and "inspection succeeded" in calls[0][1]["sourced_context"]
    assert len(second["source_versions"]) == 2, "the final conclusion is regenerated from old and new evidence"

    mind.engine.revise(old_record, RevisionInput(expected_revision=1, command_id="correct-lighthouse", action="correct", content=long_text.replace("blue", "green"), reason="Corrected observation"))
    update_members()
    corrected = refresh()
    assert not corrected["preparation"]["cache_hit"]
    assert any(t == "submit_compression" and "green" in json.dumps(p) for t, p in calls)
    assert corrected["source_versions"][old_record] == 2

    mind.engine.delete(old)
    with mind.engine.db.connect() as conn:
        node = memory.graph.get(conn, "growing-fictional-event")
        assert node["source_ids"] == [sources[1]]
        assert {ref["record_id"] for ref in node["evidence"]} == {new_record}
        digest = conn.execute("SELECT state,data FROM mind_event_digests WHERE event_id=?",
                              ("growing-fictional-event",)).fetchone()
        assert digest["state"] == "dirty" and old_record not in digest["data"]
    after_delete = refresh()
    assert after_delete["source_versions"] == {new_record: 1}
    [payload] = [p for tool, p in calls if tool == "submit_event_digest"]
    assert [r["id"] for r in payload["records"]] == [new_record]
    assert all(old_record not in json.dumps(p) for _, p in calls)


def _event(system, *sources):
    mind, memory, _, _ = system
    memory.configure({"event_lifecycle": True})
    with mind.engine.db.connect(write=True) as conn:
        memory.graph._put(conn, {"id": "synthetic-observations", "kind": "thread", "title": "Fictional survey",
            "text": "", "source_ids": list(sources), "evidence": memory.graph.proof(conn, sources), "basis": "documented"})
        mark_dirty(conn, mind.scope.key(), ["synthetic-observations"], mind.clock())
    return EventLifecycle(mind)


def test_artifact_digest_compacts_only_large_provenance_arrays(system, monkeypatch):
    mind, _, source, _ = system
    refs = [f"synthetic-reference-{i:040d}" for i in range(2500)]
    fields = {"kind": "artifact-created", "actor": "synthetic-agent", "artifact_id": "survey",
              "path": "survey.txt", "bytes": 812, "summary": "Survey completed.", "title": "Survey",
              "text": "The water was clear.", "observations": list(range(40)), "source_ids": refs[:20]}
    original = json.dumps({**fields, "evaluated_sources": refs, "steps": [{"dependencies": refs}]})
    assert len(original) > 100_000 and tokens(original) > 64000
    sid = source("artifact", original)
    rid = mind.engine.source(sid)["record_ids"][0]
    life = _event(system, sid)
    calls = []

    class Provider:
        def structured(self, name, schema, system, payload, **kwargs):
            calls.append(name)
            record, = payload["records"]
            shown = json.loads(record["text"])
            assert "2500" in shown.pop("evaluated_sources")
            assert "2500" in shown.pop("steps")[0]["dependencies"]
            assert shown == fields and len(record["text"]) < 3000
            return schema(narrative=[{"text": shown["summary"], "record_ids": [record["id"]]}]), {}

    monkeypatch.setattr(DeepSeek, "from_engine", lambda engine, role: Provider())
    monkeypatch.setattr(Contexts, "pack_incremental", lambda *a, **kw: pytest.fail("unexpected compression"))
    apply = life.prepare_digest("synthetic-observations")
    with mind.engine.db.connect(write=True) as conn:
        apply(conn)
    assert calls == ["submit_event_digest"]
    assert life.read("synthetic-observations")["data"]["narrative"][0]["record_ids"] == [rid]
    assert mind.engine.get(rid)["content"] == original


def test_digest_traces_middle_of_omitted_prose_after_compression_timeout(system, monkeypatch):
    mind, _, source, _ = system
    padding = "The fictional survey continued along the shoreline.\n" * 4500
    detail = "Correction: the beacon flashed violet."
    prose = padding + detail + "\n" + padding
    assert tokens(prose) > 64000
    sid = source("survey-log", prose)
    rid = mind.engine.source(sid)["record_ids"][0]
    outside = mind.engine.source(source("unrelated", "Unrelated observation."))["record_ids"][0]
    life = _event(system, sid, source("brief", "The survey log contains a correction."))
    calls = []

    def respond(request):
        payload = json.loads(request.content)
        tools = {tool["name"] for tool in payload["tools"]}
        if tools == {"submit_compression"}:
            calls.append("compression")
            raise httpx.ReadTimeout("synthetic timeout")
        assert tools == {"submit_event_digest", "read_record_segment", "search_record"}
        messages = payload["messages"]
        if len(messages) == 1:
            context = json.loads(messages[0]["content"])
            index, = context["omitted_records"]
            assert index["id"] == rid and index["revision"] == 1 and index["occurred_at"]
            assert index["char_length"] == len(prose) and detail not in messages[0]["content"]
            assert prose.startswith(index["head_preview"]) and prose.endswith(index["tail_preview"])
            assert "survey log contains a correction" in context["sourced_context"]
            name = "search_record"
            args = [{"record_id": target, "query": "Correction:"} for target in (rid, outside)]
        else:
            results = messages[-1]["content"]
            assert results[1]["is_error"] and json.loads(results[1]["content"]) == {"error": "record-unavailable"}
            found = json.loads(results[0]["content"])
            if len(messages) == 3:
                offset, = found["offsets"]
                assert offset == len(padding)
                name = "read_record_segment"
                args = [{"record_id": target, "offset": offset, "limit": 100} for target in (rid, outside)]
            else:
                assert found["text"].startswith(detail)
                name = "submit_event_digest"
                args = [{"corrections": [{"text": found["text"].splitlines()[0], "record_ids": [rid]}]}]
        calls.append(name)
        return httpx.Response(200, json={"model": payload["model"], "content": [
            {"type": "tool_use", "id": f"call-{len(calls)}-{i}", "name": name, "input": arg}
            for i, arg in enumerate(args)]})

    monkeypatch.setenv("SYNTHETIC_MODEL_KEY", "synthetic")
    provider = DeepSeek("https://api.deepseek.com", "synthetic", key_env="SYNTHETIC_MODEL_KEY",
                        transport=httpx.MockTransport(respond))
    provider.engine = mind.engine
    apply = life.prepare_digest("synthetic-observations", provider=provider)
    with mind.engine.db.connect(write=True) as conn:
        apply(conn)
    assert calls == ["compression", "search_record", "read_record_segment", "submit_event_digest"]
    data = life.read("synthetic-observations")["data"]
    assert data["model_receipt"]["method"] == "agent-traced-digest"
    assert data["corrections"] == [{"text": detail, "record_ids": [rid], "basis": mind.engine.get(rid)["confirmation"]}]


def test_omitted_digest_stays_pending_without_trace_support_or_submission(system, monkeypatch):
    mind, _, source, _ = system
    sid = source("long-log", "Survey in progress.\n" * 20000)
    rid = mind.engine.source(sid)["record_ids"][0]
    life = _event(system, sid)
    monkeypatch.setattr(Contexts, "pack_incremental", lambda *a, **kw: {"text": "", "omitted_ids": [rid]})
    calls = []

    def keep_reading(request):
        calls.append(request.extensions["timeout"]["read"])
        return httpx.Response(200, json={"model": "synthetic", "content": [
            {"type": "tool_use", "name": "search_record", "id": f"read-{len(calls)}",
             "input": {"record_id": rid, "query": "inspection"}}]})

    class SingleTool:
        def structured(self, *args, **kwargs):
            pytest.fail("incomplete evidence sent to a single-tool provider")

    monkeypatch.setenv("SYNTHETIC_MODEL_KEY", "synthetic")
    provider = DeepSeek("https://api.deepseek.com", "synthetic", key_env="SYNTHETIC_MODEL_KEY",
                        transport=httpx.MockTransport(keep_reading))
    for candidate in (SingleTool(), provider):
        with pytest.raises(RuntimeError, match="^event-digest-evidence-preparation-pending$"):
            life.prepare_digest("synthetic-observations", provider=candidate)
        assert life.read("synthetic-observations")["pending"]
    assert len(calls) == 8 and 0 < calls[-1] < calls[0] <= provider.timeout
