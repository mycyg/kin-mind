"""Real SQLite stores, synthetic sources and an injected clock."""

import json
from datetime import timedelta

import pytest
from test_desire_retention import config, make, queued, rows, state_of
from test_kin_mind import event

from eventmem.core.db import Conflict, dumps
from eventmem.core.engine import root_id
from eventmem.core.models import SourceInput
from kin_mind import (
    attempts,
    desire_archive,
    dreams,
    energy,
    history,
    lifecycle_schema,
    recall_admission,
    sealed,
)
from kin_mind.day_timeline import build_day_timeline
from kin_mind.exploration import Explorations
from kin_mind.graph import EventGraph
from kin_mind.host import dispatch
from kin_mind.memory import MemoryContinuity
from kin_mind.owner_state import handle_owner_state

pytest_plugins = ("test_kin_mind",)


def receive(mind, key, text, namespace="kin-owner-input", **meta):
    return mind.engine.receive(SourceInput(namespace=namespace, key=key, scope=mind.scope, occurred_at=mind.clock(),
                                           text=text, metadata=meta))["id"]


def timeline(mind, now, **options):
    return build_day_timeline(mind.engine.db, mind.scope.key(), now.date().isoformat(), now=now, **options)


def test_incremental_day_and_private_affect(setup, monkeypatch):
    mind, source, clock = setup
    MemoryContinuity(mind).configure({"history_patches": True})
    mind.ensure_affect_layers(agent_version="synthetic-v1")
    energy.configure(mind, {"enabled": True, "timezone": "UTC", "initial": 80, "night_penalty": 0,
                            "recovery_per_hour": 0, "awake_fatigue_per_hour": 0})
    start = (clock[0] + timedelta(days=1)).replace(hour=0, minute=0, second=0, microsecond=0)
    clock[0] = start + timedelta(minutes=15)
    mind.record(event(mind, source, "bright", {"joy": 99}))
    with mind.engine.db.connect(write=True) as conn:
        energy.record(conn, mind, "work", "task")
        conn.execute("INSERT INTO mind_drive_events VALUES(?,?,?,?,?)",
                     (mind.scope.key(), "private-marker", "intimacy-satisfied", mind.clock(), '{"secret":"hidden"}'))
    clock[0] += timedelta(minutes=30)
    dark = event(mind, source, "dark", {"joy": 10})
    mind.record(dark)
    clock[0] += timedelta(minutes=30)
    mind.record(event(mind, source, "private", {"flirtation": 100}))
    with mind.engine.db.connect() as conn:
        assert sum(history.is_patch(json.loads(r[0])) for r in conn.execute(
            "SELECT data FROM mind_events WHERE kind='affect'")) >= 2
    original = history.materialize
    calls = []

    def counted(*args, **kwargs):
        calls.append(args[2])
        return original(*args, **kwargs)

    monkeypatch.setattr(history, "materialize", counted)
    day = timeline(mind, clock[0], bucket_minutes=30)
    assert len(calls) == 1
    assert day["tz"] == "UTC" and day["is_today"] and day["as_of"] == mind.clock()
    snapshots = day["snapshots"]
    assert [s["local_hour"] for s in snapshots] == [0, .25, .5, .75, 1]
    assert snapshots[1]["kind"] == "transition" and snapshots[1]["valence"] > 0 > snapshots[3]["valence"]
    assert snapshots[1]["feeling"] != snapshots[3]["feeling"]
    assert snapshots[1]["lingering"] and snapshots[1]["undertone"]
    assert snapshots[0]["energy"] == 80 and snapshots[2]["energy"] == 74
    assert all(-1 <= s["valence"] <= 1 and 0 <= s["arousal"] <= 1 and s["vitals"]["heart_rate"] > 0
               for s in snapshots)
    assert all(word not in dumps(day) for word in ("private-marker", "intimacy", "hidden", "暧昧", "心动"))
    private = timeline(mind, clock[0], include_private=True)
    assert private["snapshots"][-1]["local_hour"] == 1.25
    assert "心动" in private["snapshots"][-1]["lingering"]
    with mind.engine.db.connect(write=True) as conn:
        conn.execute("INSERT INTO tombstones VALUES(?,?)", (dark.evidence_ids[0], mind.clock()))
    scrubbed = timeline(mind, clock[0])
    assert .75 not in [s["local_hour"] for s in scrubbed["snapshots"]]
    assert scrubbed["snapshots"][-1]["valence"] >= 0


def test_sealed_sources_reviews_and_sent(setup, monkeypatch):
    mind, source, clock = setup
    clock[0] = (clock[0] + timedelta(days=1)).replace(hour=13, minute=5)
    today, scope = clock[0].date().isoformat(), mind.scope.key()
    receive(mind, "diary", "header\nblue cloud", "kin-reflection", host_event="diary")
    receive(mind, "dream", dreams.DREAM_PREFIX + "paper moon", "kin-dream")
    receive(mind, "letter", "open letter", "kin-owner-letter")
    lost = source("lost")
    receive(mind, "derived", "missing words", "kin-reflection", evidence_ids=[lost])
    deleted = receive(mind, "deleted", "removed", "kin-reflection")
    Explorations(mind)
    with mind.engine.db.connect(write=True) as conn:
        conn.executescript(attempts.LEDGER_SCHEMA)
        sealed._ensure(conn)
        conn.execute("INSERT INTO tombstones VALUES(?,?)", (lost, mind.clock()))
        conn.execute("UPDATE sources SET deleted=1 WHERE id=?", (deleted,))
        conn.execute("INSERT INTO mind_sealed_entries VALUES(?,?,?,?,?,?,?,?,?,?)",
                     ("seal_x", scope, "letter", "sealed", today, mind.clock(), None, "src_closed", "[]",
                      dumps({"packed": sealed._pack({"text": "locked secret"})})))
        conn.execute("INSERT INTO mind_contacts VALUES(?,?,?,?)", ("contact_x", scope, "accepted",
                     dumps({"updated_at": mind.clock(), "message_id": "external-routing", "text_excerpt": "chat"})))
        conn.execute("INSERT INTO mind_explorations VALUES(?,?,?,?,?)", ("exp_x", scope, "complete", mind.clock(), "{}"))
        for outcome in ("committed", "reused", "revalidated", "failed"):
            conn.execute("INSERT INTO mind_appraisal_attempts VALUES(?,?,?,?,?,?,?,?,?,?,?)",
                         (outcome, scope, "appraisal_" + outcome, 1, "trial", "action", "idle", outcome,
                          mind.clock(), mind.clock(), "{}"))
    monkeypatch.setattr(sealed, "_unpack", lambda *_: pytest.fail("sealed body opened"))
    result = timeline(mind, clock[0], timezone="UTC")
    items = {m["kind"]: m for m in result["moments"]}
    assert set(items) == {"darkroom", "diary", "dream", "letter", "review", "sent", "outing"}
    assert len(result["moments"]) == 9
    assert items["darkroom"]["title"] == sealed.PLACEHOLDER["letter"].format(today)
    assert items["darkroom"]["preview"] is None and items["darkroom"]["source_id"] is None
    assert items["dream"]["preview"] == "paper moon" and items["diary"]["preview"] == "blue cloud"
    assert not any(s in dumps(result) for s in ("locked secret", "removed", "external-routing", "missing words", "src_closed"))


def test_host_dates_and_day_bounds(setup):
    mind, _, clock = setup
    tomorrow = (clock[0] + timedelta(days=1)).date().isoformat()
    result = dispatch(config(mind), "day-timeline", {"date": tomorrow, "timezone": "UTC"})
    assert result["snapshots"] == result["moments"] == [] and not result["is_today"]
    later = clock[0] + timedelta(days=3)
    past = build_day_timeline(mind.engine.db, mind.scope.key(), tomorrow, timezone="UTC", now=later)
    assert [s["local_hour"] for s in past["snapshots"]] == list(range(24))
    for patch in ({"date": "2026-02-30"}, {"date": "20261230"}, {"timezone": "../bad"}, {"bucket_minutes": 45}):
        with pytest.raises(ValueError):
            dispatch(config(mind), "day-timeline", {"date": tomorrow, **patch})


def phone(age=10, unlocks=40):
    return {"telemetry_age_sec": age, "status": {"device": {"screen_on": False, "dnd_active": False}},
            "usage": {"unlock_count_today": unlocks, "total_screen_time_min": 130, "late_night_minutes": 45,
                      "recent_2h": [{"minutes": 98}], "top_apps_today": [{"category": "dev", "minutes": 50}]}}


@pytest.mark.parametrize("device", [None, phone(None), phone(43201)])
def test_owner_empty_with_missing_or_stale_phone(setup, device):
    mind, _, _ = setup
    result = dispatch(config(mind), "owner-state", {"phone": device})
    assert result["status"] == "insufficient" and result["reasoning"] is None
    assert not result["telemetryFresh"] and result["telemetryAgeSec"] == (device or {}).get("telemetry_age_sec")
    assert set(result["axes"]) == {"energy", "company", "load"}
    assert all(r["value"] is None and r["band"] is None and r["confidence"] == "none"
               for r in result["axes"].values())


def test_owner_baseline_phone_work_and_messages(setup):
    mind, _, clock = setup
    clock[0] = clock[0].replace(hour=4, minute=0)
    for day in range(16):
        result = handle_owner_state(mind, {"phone": phone(unlocks=300 if day == 15 else 40)})
        assert result["baselineDays"] == min(day, 14)
        assert result["baselineReady"] == (day >= 3)
        if day < 3:
            assert set(result["axes"]) == {"energy", "company", "load"}
            assert all(r["confidence"] != "high" for r in result["axes"].values())
        clock[0] += timedelta(days=1)
    for i in range(3):
        receive(mind, str(i), "synthetic dialogue", speaker_person_id="person:person_a" if i < 2 else "person:other",
                channel="app" if not i else "wechat")
    request = {"phone": phone(unlocks=80), "calendar_load": {"pending_items": 2, "active_work": 1}}
    result = handle_owner_state(mind, request)
    assert result == handle_owner_state(mind, request)
    assert result["status"] == "ready" and result["telemetryFresh"]
    assert result["axes"]["energy"]["value"] == 58
    assert result["axes"]["load"]["value"] == 79 and result["axes"]["load"]["baselineDelta"] == 39
    assert "2 条消息" in result["reasoning"] and "\n" not in result["reasoning"]
    with mind.engine.db.connect() as conn:
        data = [r[0] for r in conn.execute("SELECT data FROM mind_owner_state_daily ORDER BY day")]
        assert len(data) == 15 and json.loads(data[-1])["owner_msgs"] == 2
        assert "synthetic dialogue" not in str(data)
    denied = phone()
    denied["usage"]["usage_permission_granted"] = False
    assert handle_owner_state(mind, {"phone": denied})["axes"]["load"]["value"] is None
    assert handle_owner_state(mind)["status"] == "partial"
    clock[0] += timedelta(hours=25)
    assert handle_owner_state(mind)["status"] == "insufficient"


def test_watch_and_calendar_work_independently(setup):
    mind, _, _ = setup
    result = handle_owner_state(mind, {"phone": {"live_hr": {"bpm": 78, "age_sec": 120}},
                                       "calendar_load": {"active_work": 2}})
    assert result["status"] == "partial" and result["axes"]["company"]["value"] is None
    assert result["axes"]["energy"]["value"] == 75 and result["axes"]["load"]["value"] == 42
    expired = handle_owner_state(mind, {"phone": {"live_hr": {"bpm": 78, "age_sec": 21600}}})
    assert expired["status"] == "insufficient"


def test_owner_pause_across_local_midnight(setup):
    mind, _, clock = setup
    clock[0] = clock[0].replace(hour=15, minute=59)
    request = {"phone": phone(), "calendar_load": {"pending_items": 4}}
    paused = handle_owner_state(mind, {**request, "action": "opt-out-today", "enabled": True})
    assert paused == handle_owner_state(mind, request)
    assert paused["doNotReadToday"] and paused["status"] == "opted-out" and paused["reasoning"] is None
    assert set(paused["axes"]) == {"energy", "company", "load"}
    assert all(axis["value"] is None for axis in paused["axes"].values())
    with mind.engine.db.connect() as conn:
        assert not conn.execute("SELECT 1 FROM mind_owner_state_daily").fetchone()
    clock[0] += timedelta(minutes=2)
    resumed = handle_owner_state(mind, request)
    assert resumed["date"] != paused["date"] and resumed["status"] == "ready" and not resumed["doNotReadToday"]


def test_owner_corrections_expire_or_clear(setup):
    mind, _, clock = setup
    for axis, band, expected in (("energy", "low", 25), ("company", "steady", 60), ("load", "high", 85)):
        state = handle_owner_state(mind, {"action": "correct", "axis": axis, "band": band, "note": "synthetic"})
        assert state["axes"][axis]["value"] == expected and state["axes"][axis]["overriddenByOwner"]
    cleared = handle_owner_state(mind, {"action": "clear-correction", "axis": "load"})
    assert cleared["axes"]["load"]["value"] is None and cleared["axes"]["energy"]["value"] == 25
    assert cleared["axes"]["load"]["overriddenUntil"] is None
    assert cleared["axes"]["energy"]["overriddenUntil"] == (clock[0] + timedelta(hours=6)).isoformat()
    clock[0] += timedelta(hours=6)
    assert handle_owner_state(mind)["status"] == "insufficient"

    def call(body):
        return dispatch(config(mind), "owner-state", body)

    assert call({"action": "correct", "axis": "load", "band": "high"})["axes"]["load"]["value"] == 85
    assert call({"action": "clear-correction"})["status"] == "insufficient"


def test_provenance_batch_and_deletion(setup):
    mind, source, _ = setup
    graph = EventGraph(mind)
    scope = mind.scope.key()
    sid = receive(mind, "external-key", "fragment " * 90, speaker_person_id="person:person_a", channel="app",
                  platform_message_id="routing-secret", host_event="message", role="user")
    rid = root_id(sid)
    removed, lost = source("deleted"), source("lost")
    gid = graph.identifier("event", "example")
    with mind.engine.db.connect(write=True) as conn:
        lifecycle_schema.initialize(conn)
        conn.executescript(recall_admission.SCHEMA)
        graph._put(conn, {"id": gid, "kind": "event", "source_ids": [sid], "record_ids": [rid],
                          "title": "Synthetic event", "text": "graph words", "occurred_at": mind.clock(),
                          "platform_message_id": "other-route", "basis": "inferred"})
        conn.execute("INSERT INTO mind_recall_quiet VALUES(?,?,?)", (scope, rid, "{}"))
        conn.execute("INSERT INTO mind_memory_temperature VALUES(?,?,?,?,?,?)", (scope, rid, "hot", 1, mind.clock(), "{}"))
        conn.execute("UPDATE sources SET deleted=1 WHERE id=?", (removed,))
        conn.execute("INSERT INTO tombstones VALUES(?,?)", (lost, mind.clock()))
    missing = [removed, root_id(removed), lost, root_id(lost), "graph_missing"]
    ids = [rid, gid, sid, *missing]
    result = dispatch(config(mind), "provenance-resolve", {"ids": ids})
    assert result["redacted_ids"] == missing
    record, node, src = result["items"]
    assert [i["id"] for i in result["items"]] == [rid, gid, sid]
    assert record["record_id"] == src["record_id"] == rid and src["source_id"] == sid
    assert record["quiet"] and src["memorable"] and src["channel"] == "app"
    assert src["speaker_person_id"] == "person:person_a" and len(src["text"]) == 320
    assert node["text"] == "graph words" and node["kind"] == "event"
    assert not any(word in dumps(result) for word in ("external-key", "routing-secret", "other-route", "metadata", "platform"))
    with mind.engine.db.connect(write=True) as conn:
        conn.execute("INSERT INTO tombstones VALUES(?,?)", (rid, mind.clock()))
    assert dispatch(config(mind), "provenance-resolve", {"ids": ids}) == {"items": [], "redacted_ids": ids}
    batch = dispatch(config(mind), "provenance-resolve", {"ids": [f"mem_{n}" for n in range(40)]})
    assert len(batch["redacted_ids"]) == 32


def test_manual_archive_mixed_targets_with_flag_off(setup):
    mind, source, _ = setup
    free, locked, other = [make(mind, source, key) for key in ("free", "locked", "other")]
    Explorations(mind)
    scope = mind.scope.key()
    with mind.engine.db.connect(write=True) as conn:
        ref = dumps({"desire_id": locked})
        conn.execute("INSERT INTO mind_plans VALUES(?,?,?,?,?,?,?)", ("plan", scope, 1, "active", None, mind.clock(), ref))
        conn.execute("INSERT INTO mind_contacts VALUES(?,?,?,?)", ("contact", scope, "pending", ref))
        conn.execute("INSERT INTO mind_explorations VALUES(?,?,?,?,?)", ("exp", scope, "running", mind.clock(), ref))
    with pytest.raises(Conflict):
        desire_archive.archive(mind, apply=True)
    targets = [free, locked, "unknown"]
    preview = desire_archive.archive(mind, desire_ids=targets)
    assert preview["would_archive"] == [free] and preview["moved"] == [] and not rows(mind)
    result = dispatch(config(mind), "desire-archive", {"apply": True, "desire_ids": targets})
    assert result["holding"] == {locked: ["contact-open", "exploration-running", "plan-active"]}
    assert result["moved"] == [free] and result["moved_count"] == result["archived_total"] == 1
    assert set(state_of(mind)["desires"]) == {other, locked} and set(rows(mind)) == {free}
    assert result["memory_queued"] == 1 and ("desire", free) in queued(mind)
    repeat = desire_archive.archive(mind, apply=True, desire_ids=targets)
    assert repeat["holding"] == result["holding"] and repeat["moved"] == []
    assert repeat["revision"] == result["revision"]


def test_host_never_exposes_private_affect_to_other_conversations(setup):
    mind, source, clock = setup
    mind.record(event(mind, source, "private-choice", {"flirtation": 100}))
    args = {"date": clock[0].date().isoformat(), "timezone": "UTC", "include_private": True}

    def transitions(**fields):
        result = dispatch(config(mind), "day-timeline", {**args, **fields})
        return [s for s in result["snapshots"] if s["kind"] == "transition"]

    assert transitions(recipient_person_id="person:person_a", owner_private=True, conversation_kind="private")
    assert not transitions(owner_private=True, conversation_kind="private")
    assert not transitions(recipient_person_id="person:person_a", owner_private=True, conversation_kind="group")
    assert not transitions(recipient_person_id="person:other", owner_private=True)
    assert not transitions(recipient_person_id="person:person_a", conversation_kind="group")


def test_provenance_scrubs_embedded_routing_and_hides_serialized_payloads(setup):
    mind, _, _ = setup
    token = "wx" + "id_synthetic"
    message = receive(mind, "test-only", f"sent by {token}", channel="synthetic-route")
    payload = receive(mind, "payload", dumps({"raw": "transport", "metadata": {"id": "route"}}))
    items = dispatch(config(mind), "provenance-resolve", {"ids": [message, payload]})["items"]
    assert items[0]["text"].startswith("sent by ") and items[0]["channel"] is None
    assert token not in dumps(items) and items[1]["text"] == ""


def test_manual_archive_rolls_back_if_queue_fails(setup, monkeypatch):
    mind, source, _ = setup
    wish = make(mind, source, "rollback")
    revision = state_of(mind)["revision"]

    def fail(*args):
        raise RuntimeError("queue failed")

    monkeypatch.setattr(desire_archive.archive_memory, "enqueue", fail)
    with pytest.raises(RuntimeError, match="queue failed"):
        desire_archive.archive(mind, apply=True, desire_ids=[wish])
    assert state_of(mind)["revision"] == revision and wish in state_of(mind)["desires"]
    assert not rows(mind) and not queued(mind)


def test_diary_total_survives_pagination(setup):
    mind, _, _ = setup
    for i in range(3):
        receive(mind, f"entry-{i}", f"entry {i}", namespace="kin-reflection")
    first = dispatch(config(mind), "diary", {"limit": 2})
    last = dispatch(config(mind), "diary", {"limit": 2, "cursor": first["cursor"]})
    assert first["total"] == last["total"] == 3
    assert len(first["entries"]) == 2 and len(last["entries"]) == 1 and last["cursor"] is None


def test_dirty_refresh_skips_clean_and_preserves_partial_results(setup, monkeypatch, capsys):
    from kin_mind import person_impressions
    from kin_mind.host import DeepSeek
    mind, _, _ = setup
    monkeypatch.setattr(DeepSeek, "from_engine", lambda *args, **kwargs: object())
    a, b, c, clean = ("person:" + name for name in ("a", "b", "c", "clean"))
    with mind.engine.db.connect(write=True) as conn:
        for pid in (a, clean, b, c):
            person_impressions.mark_dirty(conn, mind.scope.key(), pid)
        conn.execute("UPDATE mind_person_impressions SET dirty=0 WHERE person_id=?", (clean,))
    seen, deadlines = [], set()
    original = person_impressions._run_one_person

    def run_one(mind, provider, pid, name, **kwargs):
        seen.append(pid)
        deadlines.add(kwargs["deadline"])
        if pid == b:
            raise RuntimeError("offline")
        batch = original(mind, provider, pid, name, **kwargs)
        more = kwargs["allow_reseed"] or pid == c
        return {**batch, "outcome": "refreshed", "has_more": more, "remaining_dirty": more}

    monkeypatch.setattr(person_impressions, "_run_one_person", run_one)
    result = dispatch(config(mind), "person-impressions-refresh",
                      {"dirty_only": True, "max_batches": 2, "live_progress": True})
    assert f"impressions-progress {c} 4 2" in capsys.readouterr().err
    assert seen == [a, a, b, c, c] and result["refreshed"] == [a, c]
    assert len(deadlines) == 1 and not result["ok"] and result["remaining_people"] == 2
    assert result["failed"] == [b] and result["details"][1]["error"] == "offline"
    assert result["has_more"] and result["remaining_dirty"] and result["batches_run"] == 4


@pytest.mark.parametrize("tag,label", [("home", "在家"), ("office", "办公室"), ("commute", "通勤"),
                                       ("sleep-prep", "准备休息"), ("busy", "正在忙"), ("available", "有空")])
def test_owner_phone_context_and_health(setup, tag, label):
    mind, _, _ = setup
    sample = {"context_tag": tag, "telemetry_age_sec": 5, "health": {
        "steps": {"count": 4200}, "sleep": {"totalMinutes": 300}, "restingHeartRate": {"bpm": 92},
        "heartRate": {"value": 97}, "oxygenSaturation": 98, "activity": {"activeMinutes": 35}}}
    axes = dispatch(config(mind), "owner-state", {"phone": sample})["axes"]
    assert label in str(axes["load"]["signals"])
    assert axes["energy"]["value"] < 65
    assert "静息心率" in str(axes["energy"]["signals"])
    if tag == "busy":
        assert axes["load"]["value"] > 40 and axes["company"]["value"] < 15
    if tag == "available":
        assert axes["load"]["value"] < 30 and axes["company"]["value"] > 15
    sample["telemetry_age_sec"] = 43201
    assert handle_owner_state(mind, {"phone": sample})["status"] == "insufficient"
    assert handle_owner_state(mind, {"phone": {"health": {"sleep": None}, "context_tag": None}})["status"] == "insufficient"


def test_owner_activity_interval_and_partial_phone(setup):
    mind, _, _ = setup
    activity = {"kind": "walking", "start": "2026-01-01T03:00:00Z", "end": "2026-01-01T03:24:00Z"}
    phone = {"telemetry_age_sec": 4, "health": {"activity": activity}, "context_tag": [],
             "live_hr": [], "usage": {"top_apps_today": [None]}}
    result = handle_owner_state(mind, {"phone": phone})
    assert "24 分钟" in str(result["axes"]["load"]["signals"])
    for end in (None, "unknown", "2026-01-01T03:24:00"):
        activity["end"] = end
        assert "分钟" not in str(handle_owner_state(mind, {"phone": phone})["axes"]["load"]["signals"])
