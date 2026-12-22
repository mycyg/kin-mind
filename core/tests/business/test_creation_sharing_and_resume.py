"""Regression tests for creation timeout resume, artifact backfill, recent_creations sharing, and provenance."""
import json
from datetime import timedelta

from kin_mind import host, initiative
from kin_mind.appraisal import CREATION_RESULT_GUIDANCE, DeepSeek
from kin_mind.creation import accept_result
from kin_mind.memory import MemoryContinuity
from kin_mind.state import timestamp

from test_autonomous_plans import create, decide, env  # noqa: F401
from test_creation import Review, ready


def test_rebased_execute_does_not_deadlock_waiting_reason_with_review_due(env):
    mind, plans, _add, clock, sid = env
    plan = create(env)
    now_iso = mind.clock()
    with mind.engine.db.connect(write=True) as conn:
        current = plans.get(conn, plan["id"])
        current["next_review_at"] = now_iso
        current["revision"] += 1
        conn.execute("UPDATE mind_plans SET data=? WHERE id=? AND scope=?",
                     (plans._row(conn, "mind_plans", current), plan["id"], mind.scope.key()))
        step = current["steps"][0]
        decision = {
            "plan_id": plan["id"],
            "step_id": step["id"],
            "expected_revision": current["revision"],
            "action": "execute",
            "evidence_ids": [sid],
            "reason": "resume after timeout",
        }
        updated = plans.decide(
            conn, decision, "cmd-rebased-exec",
            {"provider": "deepseek", "reasoning": "high"}, mind._evidence(conn, [sid]),
            unchanged_view=True, rebased=True,
        )
        assert timestamp(updated["next_review_at"]) > timestamp(now_iso)
        assert plans.waiting_reason(conn, updated, updated["steps"][0]) is None

    claimed = plans.claim("create", "worker")
    assert claimed["state"] == "claimed"
    assert claimed["plan"]["id"] == plan["id"]

    # Contrast: a rebased `wait` decision still honors an immediate due review (<= now).
    plan2 = create(env, goal="Wait plan", key="wait-plan-2")
    with mind.engine.db.connect(write=True) as conn:
        cur2 = plans.get(conn, plan2["id"])
        cur2["next_review_at"] = now_iso
        conn.execute("UPDATE mind_plans SET data=? WHERE id=? AND scope=?",
                     (plans._row(conn, "mind_plans", cur2), plan2["id"], mind.scope.key()))
        step2 = cur2["steps"][0]
        wait_dec = {
            "plan_id": plan2["id"],
            "step_id": step2["id"],
            "expected_revision": cur2["revision"],
            "action": "wait",
            "evidence_ids": [sid],
            "reason": "hold for now",
        }
        updated2 = plans.decide(
            conn, wait_dec, "cmd-rebased-wait",
            {"provider": "deepseek", "reasoning": "high"}, mind._evidence(conn, [sid]),
            unchanged_view=True, rebased=True,
        )
        assert timestamp(updated2["next_review_at"]) <= timestamp(now_iso)


def test_backfill_lists_verified_artifact_paths_and_initiative_tracks_recent_creations_and_sharing(env, tmp_path):
    mind, plans, _add, clock, sid = env
    memory = MemoryContinuity(mind)
    mind, plans, run, result, config = ready(env, tmp_path)
    settled = accept_result(mind, config, {"run_id": run["id"], "owner": "worker", "fence": 1, "result": result}, Review())
    assert settled["state"] == "completed"

    # 1. backfill task-result runtime event includes verified non-sensitive artifact path.
    with mind.engine.db.connect() as conn:
        event_id = memory._id("runtime", run["id"] + ":result")
        row = conn.execute("SELECT data FROM mind_runtime_events WHERE scope=? AND id=?",
                           (mind.scope.key(), event_id)).fetchone()
        assert row is not None
        event = json.loads(row["data"])
        assert "手作产物：" in (event.get("text") or "")
        assert "result.json" in (event.get("text") or "")
        assert str(tmp_path / "creator" / "result.json") in (event.get("text") or "")

    # 2. initiative.facts() surfaces recent_creations with empty shared_with initially.
    facts = initiative.facts(mind)
    recent = facts.get("recent_creations") or []
    assert len(recent) == 1
    assert recent[0]["run_id"] == run["id"]
    assert recent[0]["shared_with"] == []
    assert recent[0]["artifacts"][0]["name"] == "result.json"

    # 3. host `creations` with include_provenance returns abs_path and source_ids, while default keeps legacy shape.
    cfg = {"root": str(mind.engine.db.path.parent), "scope": mind.scope.model_dump(), **config}
    plain = host.dispatch(cfg, "creations", {"limit": 10})
    assert "source_ids" not in plain["creations"][0]
    assert "abs_path" not in plain["creations"][0]["artifacts"][0]
    prov = host.dispatch(cfg, "creations", {"limit": 10, "include_provenance": True})
    assert prov["creations"][0]["artifacts"][0]["abs_path"] == str(tmp_path / "creator" / "result.json")
    assert len(prov["creations"][0]["source_ids"]) > 0

    # 4. Recording an accepted delivery for the artifact marks recipient in shared_with.
    clock[0] += timedelta(minutes=5)
    memory.ingest({
        "id": "deliv-share-1",
        "kind": "delivery",
        "at": mind.clock(),
        "state": "accepted",
        "message_id": "msg-share-1",
        "recipient_person_id": "person:person_a",
        "conversation_key": "app",
        "text": "刚做好了一个小作品 [文件：result.json]",
        "artifact": {"path": str(tmp_path / "creator" / "result.json")},
    })
    facts_after = initiative.facts(mind)
    assert facts_after["recent_creations"][0]["shared_with"] == ["person:person_a"]

    # 5. Tombstoning the creation source removes it from both recent_creations and provenance creations.
    art_source = settled["result"]["artifacts"][0]["artifact_source_id"]
    with mind.engine.db.connect(write=True) as conn:
        cols = [r[1] for r in conn.execute("PRAGMA table_info(tombstones)").fetchall()]
        if "deleted_at" in cols:
            conn.execute("INSERT OR IGNORE INTO tombstones(key, deleted_at) VALUES(?,?)", (art_source, mind.clock()))
        else:
            conn.execute(f"INSERT OR IGNORE INTO tombstones({cols[0]}) VALUES(?)", (art_source,))
    assert "recent_creations" not in initiative.facts(mind)
    assert host.dispatch(cfg, "creations", {"limit": 10, "include_provenance": True})["creations"] == []


def test_creation_result_guidance_lives_in_dynamic_guidance_without_mutating_static_prefix():
    provider = DeepSeek("https://api.deepseek.com", "deepseek-chat")
    policy = {"instructions": "你是 Kin。"}
    ctx_idle = {"stimulus": "idle-review", "operational_only": True}
    ctx_creation = {"stimulus": "creation-result", "operational_only": True}
    static_idle, dyn_idle = provider._system_parts(ctx_idle, policy)
    static_creation, dyn_creation = provider._system_parts(ctx_creation, policy)
    assert static_idle == static_creation
    assert CREATION_RESULT_GUIDANCE.strip() not in dyn_idle
    assert CREATION_RESULT_GUIDANCE.strip() in dyn_creation
