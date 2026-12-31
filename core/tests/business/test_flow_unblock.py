"""Regression tests for business-flow unblocking fixes (P0-02, P1-05, P1-06, P1-08, P1-09, P2-15, P2-17)."""
from __future__ import annotations

import hashlib
import json
import sqlite3
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

from eventmem.core.db import dumps
from eventmem.core.engine import Engine
from eventmem.core.models import Scope, SourceInput
from kin_mind import companions, dsh_executor, host, initiative, person_impressions, recipient
from kin_mind.appraisal import Appraisals
from kin_mind.memory import MemoryContinuity
from kin_mind.plans import AutonomousPlans
from kin_mind.state import DesireChange, Mind
from kin_mind.wechat_archive import service as wx_service
from kin_mind.wechat_archive.adapters import Wx4DirAdapter, WxrSqliteAdapter
from kin_mind.wechat_archive.models import WeChatConversation, WeChatMessage
from kin_mind.wechat_archive.store import WeChatArchiveStore

SCOPE = Scope(project="kin-flow-unblock")
OWNER_A = companions.person_a
CO_OWNER_B = "person:person_b"
FRIEND_D = "person:friend_d"
GROUP_W = "group:weekend"


def _init_mind(tmp_path: Path, now_dt: datetime | None = None):
    engine = Engine(tmp_path / "db")
    clock_val = [now_dt or datetime.now(timezone.utc)]
    mind = Mind(engine, SCOPE, clock=lambda: clock_val[0].isoformat())
    init_sid = engine.receive(SourceInput(
        namespace="synthetic",
        key="init",
        scope=SCOPE,
        text="Synthetic initialization",
        authority="explicit",
        occurred_at=mind.clock(),
        extract=False,
        metadata={"host_event": "message", "role": "user"},
    ))["id"]
    mind.initialize(agent_version="v1", evidence_ids=[init_sid])
    mem = MemoryContinuity(mind)
    cfg = {
        "root": str(tmp_path / "db"),
        "scope": SCOPE.model_dump(),
        "agent_version": "v1",
        "exploration_backend": "dsh",
    }
    return engine, mind, mem, cfg, clock_val


def _seed_completed_creation(mind: Mind, owner_id: str, plan_id: str, title: str, art_path: str, src_id: str):
    run_id = f"plan_run_{plan_id}"
    step_id = f"step_{plan_id}"
    plan_data = {
        "id": plan_id,
        "recipient_person_id": owner_id,
        "goal": title,
        "status": "completed",
        "revision": 2,
        "next_review": mind.clock(),
        "evidence": [{"source_id": src_id}],
        "steps": [{"id": step_id, "actor": "create", "goal": title, "state": "completed", "run_id": run_id}],
    }
    run_data = {
        "id": run_id,
        "plan_id": plan_id,
        "step_id": step_id,
        "recipient_person_id": owner_id,
        "actor": "create",
        "state": "completed",
        "started_at": mind.clock(),
        "finished_at": mind.clock(),
        "source_ids": [src_id],
        "runtime_source_ids": [src_id],
        "result": {
            "verified": True,
            "summary": f"完成了 {title}",
            "artifacts": [
                {"relative": Path(art_path).name, "path": art_path, "bytes": 128, "source_ids": [src_id]},
            ],
        },
    }
    with mind.engine.db.connect(write=True) as conn:
        conn.execute(
            "INSERT INTO mind_plans(id, scope, status, revision, next_review, updated_at, data) VALUES(?,?,?,?,?,?,?)",
            (plan_id, SCOPE.key(), "completed", 2, mind.clock(), mind.clock(), dumps(plan_data)),
        )
        conn.execute(
            "INSERT INTO mind_plan_runs(id, scope, plan_id, step_id, actor, state, lease_until, owner, fence, data)"
            " VALUES(?,?,?,?,?,?,?,?,?,?)",
            (run_id, SCOPE.key(), plan_id, step_id, "create", "completed", 0, "kin-creator", 1, dumps(run_data)),
        )
    return run_id


def test_p1_05_and_p1_06_creations_provenance_all_recipients_and_exact_shared_path(tmp_path: Path):
    engine, mind, mem, cfg, _ = _init_mind(tmp_path)
    AutonomousPlans(mind)  # ensure plan tables exist
    mem.configure({"known_people_names": {OWNER_A: "林星", CO_OWNER_B: "周扬"}, "owner_ids": [OWNER_A, CO_OWNER_B], "records": True})

    src_a = engine.receive(SourceInput(
        namespace="chat", key="c-a", scope=SCOPE, text="做一张海浪明信片",
        authority="explicit", occurred_at=mind.clock(), extract=False,
    ))["id"]
    src_b = engine.receive(SourceInput(
        namespace="chat", key="c-b", scope=SCOPE, text="给周扬做一张雨夜卡片",
        authority="explicit", occurred_at=mind.clock(), extract=False,
    ))["id"]

    art_a_path = tmp_path / "creations" / "p_a" / "s_1" / "preview.png"
    art_b_path = tmp_path / "creations" / "p_b" / "s_1" / "preview.png"
    art_a_path.parent.mkdir(parents=True, exist_ok=True)
    art_b_path.parent.mkdir(parents=True, exist_ok=True)
    art_a_path.write_bytes(b"\x89PNG\r\n\x1a\n\x00\x00\x00\x01")
    art_b_path.write_bytes(b"\x89PNG\r\n\x1a\n\x00\x00\x00\x02")
    art_a = str(art_a_path.resolve())
    art_b = str(art_b_path.resolve())
    _seed_completed_creation(mind, OWNER_A, "plan_a", "海浪明信片", art_a, src_a)
    _seed_completed_creation(mind, CO_OWNER_B, "plan_b", "雨夜卡片", art_b, src_b)

    # P1-05: creations(include_provenance=True) returns creations across all recipients (including co-owner).
    resp = host.dispatch(cfg, "creations", {"include_provenance": True, "limit": 10})
    titles = {item["title"] for item in resp["creations"]}
    assert {"海浪明信片", "雨夜卡片"} <= titles

    # P1-06: recording a share of p_a/s_1/preview.png does NOT mark p_b/s_1/preview.png as shared!
    host.dispatch(cfg, "runtime-event", {
        "id": "delivery-a-1",
        "kind": "delivery",
        "origin": "contact",
        "state": "accepted",
        "at": mind.clock(),
        "recipient_person_id": OWNER_A,
        "conversation_key": "app",
        "channel": "app",
        "delivery_id": "del-a-1",
        "message_id": "msg-a-1",
        "artifact": {"path": art_a},
        "text": "给你看海浪明信片",
        "input_source_ids": [src_a],
    })
    with engine.db.connect() as conn:
        items = initiative.recent_creations(conn, mind, mind.clock())
    by_title = {item["title"]: item for item in items}
    assert OWNER_A in by_title["海浪明信片"]["shared_with"]
    assert by_title["雨夜卡片"]["shared_with"] == []


def test_p0_02_review_minute_syncs_bound_group_plan_wishes(tmp_path: Path):
    engine, mind, mem, cfg, _ = _init_mind(tmp_path)
    mem.configure({
        "known_people_names": {OWNER_A: "林星", GROUP_W: "周末小群"},
        "owner_ids": [OWNER_A],
        "records": True,
        "semantic_actions": True,
        "autonomous_plans": True,
        "creative_execution": True,
    })
    src = engine.receive(SourceInput(
        namespace="chat", key="grp-1", scope=SCOPE, text="周末小群聊到去郊游",
        authority="explicit", occurred_at=mind.clock(), extract=False,
        metadata={"host_event": "message", "role": "user", "recipient_person_id": GROUP_W},
    ))["id"]
    plans = AutonomousPlans(mind)
    with recipient.target_scope(mind, GROUP_W):
        plan = plans.manage({
            "command_id": "create:grp-remind",
            "action": "create",
            "key": "grp-remind",
            "goal": "在周末小群提醒大家带水",
            "motivation": "群里聊到了周末郊游",
            "reason": "群聊约定",
            "evidence_ids": [src],
            "steps": [{
                "id": "step_group_contact",
                "actor": "contact",
                "goal": "群里提醒带水",
                "completion": "发一条提醒",
            }],
        })
        with engine.db.connect(write=True) as conn:
            refs = mind._evidence(conn, [src])
            plans.decide(
                conn,
                {
                    "plan_id": plan["id"],
                    "step_id": "step_group_contact",
                    "expected_revision": plan["revision"],
                    "action": "execute",
                    "reason": "到了提醒的时候",
                    "evidence_ids": [src],
                },
                "decide:grp-remind",
                {"provider": "deepseek", "reasoning": "high", "agent_version": "v1"},
                refs,
            )

    # Trigger unified review minute via review-due (tick=True) with GROUP_W in unified_targets!
    res = host.dispatch(cfg, "review-due", {
        "tick": True,
        "unified_targets": {
            OWNER_A: {"name": "林星", "route": {"person_id": OWNER_A, "channel": "app", "conversation_key": "app"}},
            GROUP_W: {"name": "周末小群", "route": {"person_id": GROUP_W, "channel": "feishu", "conversation_key": "feishu:grp"}},
        },
    })
    assert res is not None
    with recipient.target_scope(mind, GROUP_W):
        state = mind.read()
    desires = state.get("desires") or []
    if isinstance(desires, dict):
        desires = list(desires.values())
    group_wishes = [
        d for d in desires
        if d.get("recipient_person_id") == GROUP_W and d.get("kind") == "contact"
    ]
    assert len(group_wishes) >= 1


def test_p1_08_play_mode_accepts_creations_file_reads_for_citations(tmp_path: Path):
    toy_file = tmp_path / "creations" / "p_demo" / "s_1" / "tide-toy.html"
    toy_file.parent.mkdir(parents=True)
    toy_file.write_text("<!doctype html><html><body>Tide clicker</body></html>", encoding="utf-8")
    locator = f"file://{toy_file}"
    exp_dir = tmp_path / "exp_play_1"

    def fake_exchange(req, on_started=None):
        if on_started:
            on_started()
        ctx = req["context"]
        dsh_executor._file_receipt(
            {"call": "play_read_1", "path": str(toy_file), "text": "Tide clicker", "at": "2026-12-15T10:00:00+00:00"},
            ctx,
        )
        return {
            "state": "complete",
            "result": {
                "summary": "打开自己做的潮汐小玩具玩了一会儿，按键节奏很顺手。",
                "findings": ["潮汐小玩具的界面和交互都能正常打开。"],
                "sources": [{"url": locator, "title": "tide-toy.html"}],
                "open_questions": [],
                "suggested_share": "刚又打开我之前做的潮汐小玩具玩了一会儿。",
                "perspective": "mixed",
                "topic_tags": ["play"],
            },
            "receipt": {"native_session_id": "s-play", "native_turn_id": "t-play", "model": dsh_executor.MODEL},
        }

    report = dsh_executor.run_exploration(
        {"topic": "试玩自己做的潮汐小玩具", "mode": "play"},
        exp_dir,
        exchange=fake_exchange,
    )
    assert report["state"] == "complete", report
    assert report["capabilities"]["computer"] is False
    assert len(report.get("computer_observations") or []) == 1
    assert report["result"]["sources"][0]["url"] == str(toy_file)
    assert report["result"]["sources"][0]["receipt"]["adapter"] == "kin-computer-reader-v1"


def test_p1_09_recover_preserves_review_manifest_when_lease_expires_without_workers_stopped(tmp_path: Path):
    engine, mind, mem, _, _ = _init_mind(tmp_path)
    mem.configure({"records": True, "semantic_actions": True, "autonomous_plans": True, "creative_execution": True})
    plans = AutonomousPlans(mind)
    src = engine.receive(SourceInput(
        namespace="chat", key="cr-1", scope=SCOPE, text="做一个离线星图卡片",
        authority="explicit", occurred_at=mind.clock(), extract=False,
    ))["id"]
    plan = plans.manage({
        "command_id": "create:star-card",
        "action": "create",
        "key": "star-card",
        "goal": "做一个离线星图卡片",
        "motivation": "想做个好看的星图小卡片",
        "reason": "手工想法",
        "evidence_ids": [src],
        "steps": [{
            "id": "step_card",
            "actor": "create",
            "goal": "生成星图卡片",
            "completion": "有可预览产物",
        }],
    })
    with engine.db.connect(write=True) as conn:
        refs = mind._evidence(conn, [src])
        plans.decide(
            conn,
            {
                "plan_id": plan["id"],
                "step_id": "step_card",
                "expected_revision": plan["revision"],
                "action": "execute",
                "reason": "准备动手",
                "evidence_ids": [src],
            },
            "decide:star-card",
            {"provider": "deepseek", "reasoning": "high", "agent_version": "v1"},
            refs,
        )
    claimed = plans.claim("create", "kin-creator-old")
    assert claimed["state"] == "claimed"
    run = claimed["run"]

    art_dir = tmp_path / "art"
    art_dir.mkdir()
    art_file = art_dir / "card.html"
    art_bytes = b"<html>star map</html>"
    art_file.write_bytes(art_bytes)
    intent = {
        "run_id": run["id"],
        "plan_id": plan["id"],
        "step_id": "step_card",
        "owner": "kin-creator-old",
        "fence": run["fence"],
        "artifacts": [{
            "artifact_id": "art_card_1",
            "path": str(art_file),
            "relative": "card.html",
            "bytes": len(art_bytes),
            "sha256": hashlib.sha256(art_bytes).hexdigest(),
            "source_ids": [src],
            "per_artifact_provenance": True,
            "sensitive": False,
        }],
        "runtime_source_ids": [src],
    }

    # 1. Startup recovery while lease is still unexpired -> still_leased.
    startup = plans.recover(workers_stopped=True, pending_review_runs=[intent])
    assert any(item["id"] == run["id"] for item in startup["still_leased"])
    assert startup["resumable_reviews"] == []

    # 2. Lease expires later; Host recoverReviews() calls recover(workers_stopped=False, pending_review_runs=[intent]).
    with engine.db.connect(write=True) as conn:
        conn.execute("UPDATE mind_plan_runs SET lease_until=0 WHERE id=?", (run["id"],))
    later = plans.recover(workers_stopped=False, pending_review_runs=[intent])
    assert later["recovered"] == [run["id"]]
    assert later["still_leased"] == []
    assert len(later["resumable_reviews"]) == 1
    assert later["resumable_reviews"][0]["run_id"] == run["id"]
    assert later["resumable_reviews"][0]["fence"] == run["fence"] + 1


def test_p2_15_wechat_archive_owner_name_and_owner_sender_search(tmp_path: Path):
    engine, mind, mem, _, _ = _init_mind(tmp_path)
    mem.configure({"known_people_names": {OWNER_A: "林星"}, "owner_ids": [OWNER_A]})

    # 1. Wx4DirAdapter propagates adapter.owner_name into _MessageTable.message().
    wx_dir = tmp_path / "wx4"
    (wx_dir / "session").mkdir(parents=True)
    (wx_dir / "message").mkdir(parents=True)
    peer_wxid = "wxid_synth_peer"
    digest = hashlib.md5(peer_wxid.encode(), usedforsecurity=False).hexdigest()
    with sqlite3.connect(wx_dir / "session" / "session.db") as db:
        db.execute("CREATE TABLE SessionTable(username TEXT, last_timestamp INT)")
        db.execute("INSERT INTO SessionTable VALUES(?, ?)", (peer_wxid, 1765700000))
    with sqlite3.connect(wx_dir / "message" / "message_0.db") as db:
        db.execute(f"CREATE TABLE Msg_{digest}(local_id INT, create_time INT, local_type INT, is_send INT, message_content TEXT)")
        db.execute(f"INSERT INTO Msg_{digest} VALUES(1, 1765700000, 1, 1, '周末一起去爬山')")
        db.execute(f"INSERT INTO Msg_{digest} VALUES(2, 1765700010, 1, 0, '好呀没问题')")

    adapter = Wx4DirAdapter(wx_dir)
    adapter.owner_name = "林星"
    msgs, _ = adapter.fetch_incremental(peer_wxid, {})
    assert len(msgs) == 2
    assert msgs[0].is_owner is True
    assert msgs[0].sender_name == "林星"

    # 2. WxrSqliteAdapter (_ExportReader) also propagates adapter.owner_name.
    export_db = tmp_path / "export.db"
    with sqlite3.connect(export_db) as db:
        db.execute("CREATE TABLE messages(id INT, talker TEXT, create_time INT, type INT, is_self INT, content TEXT)")
        db.execute("INSERT INTO messages VALUES(1, ?, 1765700000, 1, 1, '导出里的自发消息')", (peer_wxid,))
    exp_adapter = WxrSqliteAdapter(export_db)
    exp_adapter.owner_name = "林星"
    exp_msgs, _ = exp_adapter.fetch_incremental(peer_wxid, {})
    assert len(exp_msgs) == 1
    assert exp_msgs[0].sender_name == "林星"

    # 3. Historical self-messages indexed under old name ("用户") still match sender="林星".
    data_dir = tmp_path / "wx_store"
    store = WeChatArchiveStore(data_dir)
    store.ensure_event_schema()
    conv, = store.register_conversations([{"platform_key": peer_wxid, "display_name": "苏禾", "kind": "p2p"}])
    store.set_tier(conv.internal_id, "query")
    store.upsert_messages(conv.internal_id, [
        WeChatMessage(
            conv_id=conv.internal_id,
            msg_id="m_old_self",
            shard="0",
            local_id=1,
            create_time=1765700000,
            occurred_at="2025-12-14T08:00:00+00:00",
            sender_name="用户",
            is_owner=True,
            kind="text",
            text="周末计划已经整理好了",
        ),
        WeChatMessage(
            conv_id=conv.internal_id,
            msg_id="m_peer",
            shard="0",
            local_id=2,
            create_time=1765700020,
            occurred_at="2025-12-14T08:00:20+00:00",
            sender_name="苏禾",
            is_owner=False,
            kind="text",
            text="周末计划我也看过了",
        ),
    ])
    res = wx_service.query(
        data_dir,
        {"op": "search", "query": "周末计划", "sender": "林星"},
        engine=engine,
    )
    assert [m["text"] for m in res["hits"]] == ["周末计划已经整理好了"]


def test_p2_17_person_impressions_starvation_runs_under_enrichment_backlog(tmp_path: Path, monkeypatch):
    now = datetime.now(timezone.utc)
    engine, mind, mem, cfg, _ = _init_mind(tmp_path, now_dt=now)
    mem.configure({"known_people_names": {OWNER_A: "Owner", FRIEND_D: "Friend"}, "operational_lanes": True,
                   "records": True, "person_impressions": True})
    turn = mem.ingest({"id": "friend-preference", "kind": "owner-message", "at": mind.clock(),
                       "text": "I prefer green tea", "speaker_person_id": FRIEND_D,
                       "recipient_person_id": FRIEND_D, "actor": FRIEND_D})

    # Seed a dirty person impression that has waited > STARVED_SECONDS (2 hours ago).
    stale_next_at = now.timestamp() - (person_impressions.STARVED_SECONDS + 600)
    with engine.db.connect(write=True) as conn:
        person_impressions._ensure(conn)
        person_impressions.mark_dirty(conn, SCOPE.key(), FRIEND_D, immediate=True, now=stale_next_at)
        conn.execute(
            "UPDATE mind_person_impressions SET next_at=? WHERE scope=? AND person_id=?",
            (stale_next_at, SCOPE.key(), FRIEND_D),
        )
        # A second, newly eligible card must wait for the next background batch.
        person_impressions.mark_dirty(conn, SCOPE.key(), OWNER_A, now=now.timestamp())
        conn.execute("UPDATE mind_person_impressions SET next_at=? WHERE scope=? AND person_id=?",
                     (now.timestamp(), SCOPE.key(), OWNER_A))

    assert person_impressions.due(mind) == 2
    assert person_impressions.due(mind, waited=person_impressions.STARVED_SECONDS) == 1

    # Queue a runnable enrichment job so jobs.runnable("enrichment") is truthy!
    src = engine.receive(SourceInput(
        namespace="chat", key="enr-1", scope=SCOPE, text="需要后台归档的一段长消息",
        authority="explicit", occurred_at=mind.clock(), extract=False,
    ))["id"]
    jobs = Appraisals(mind)
    jobs.enqueue([src], "v1", stimulus="memory-enrichment")
    assert jobs.runnable("enrichment")

    calls = []

    class Model:
        def structured(self, name, schema, system, context, **kwargs):
            calls.append((name, context))
            return schema.model_validate({"upserts": [{"bucket": "preference", "text": "Prefers green tea",
                                                       "basis": "explicit", "evidence_ids": [turn["source_id"]]}],
                                          "retire_ids": [], "no_change": False}), {"model": "synthetic"}

    monkeypatch.setattr("kin_mind.appraisal.DeepSeek.from_engine", lambda engine: Model())
    out = host.dispatch(cfg, "review-enrichment", {})
    assert out["refreshed"] == [FRIEND_D] and out["accepted_upserts"] == 1, out
    assert out["batches_run"] == 1 and person_impressions.due(mind) == 1
    [(tool, material)] = calls
    assert tool == person_impressions.TOOL and turn["source_id"] in dumps(material)
    with engine.db.connect() as conn:
        row = conn.execute("SELECT dirty,revision FROM mind_person_impressions WHERE scope=? AND person_id=?",
                           (SCOPE.key(), FRIEND_D)).fetchone()
        assert not row["dirty"] and row["revision"] > 0
        [item] = conn.execute("SELECT text FROM mind_person_impression_items WHERE scope=? AND person_id=? "
                              "AND status='active'", (SCOPE.key(), FRIEND_D)).fetchall()
        assert item["text"] == "Prefers green tea"
    assert jobs.runnable("enrichment")


def test_r2_p0_02_settle_contact_writes_recipient_on_delivery_action_event(tmp_path: Path):
    engine, mind, mem, _, _ = _init_mind(tmp_path)
    mem.configure({
        "known_people_names": {OWNER_A: "林星", GROUP_W: "周末小群"},
        "owner_ids": [OWNER_A],
        "records": True,
    })
    src = engine.receive(SourceInput(
        namespace="chat", key="grp-act-1", scope=SCOPE, text="周末小群聊郊游",
        authority="explicit", occurred_at=mind.clock(), extract=False,
        metadata={"host_event": "message", "role": "user", "recipient_person_id": GROUP_W},
    ))["id"]
    exp_at = (datetime.now(timezone.utc) + timedelta(days=1)).isoformat()
    with recipient.target_scope(mind, GROUP_W):
        mind.manage_desire(DesireChange(
            command_id="wish:grp-1",
            agent_version="v1",
            expected_revision=mind.read()["revision"],
            action="create",
            kind="contact",
            topic="群里提醒带水",
            content="提醒大家明天带水",
            completion="在群里发一条提醒",
            expires_at=exp_at,
            strength=80,
            reason="群里约定",
            evidence_ids=[src],
        ))
        attempt = mind.claim_contact(owner_epoch="ep1")
        mind.settle_contact(
            attempt_id=attempt["id"],
            state="pending",
            desire_ids=[attempt["desire_id"]],
            text="大家记得带水呀",
            outbound={"id": attempt["id"], "text": "大家记得带水呀", "bubbles": ["大家记得带水呀"]},
        )
        mind.settle_contact(
            attempt_id=attempt["id"],
            state="accepted",
            message_id="msg-grp-1",
            message_ids=["msg-grp-1"],
        )
    with engine.db.connect() as conn:
        rows = conn.execute("SELECT data FROM mind_action_events WHERE scope=? AND kind='delivery'", (SCOPE.key(),)).fetchall()
    assert len(rows) == 1
    payload = json.loads(rows[0][0])
    assert payload["recipient_person_id"] == GROUP_W


def test_r2_07_unrunnable_computer_exploration_does_not_starve_knowledge(tmp_path: Path):
    from kin_mind.actions import ActionEvents

    engine, mind, mem, _, _ = _init_mind(tmp_path)
    mem.configure({"records": True, "semantic_actions": True})
    src1 = engine.receive(SourceInput(
        namespace="chat", key="exp-c", scope=SCOPE, text="看看桌面项目进展",
        authority="explicit", occurred_at=mind.clock(), extract=False,
    ))["id"]
    src2 = engine.receive(SourceInput(
        namespace="chat", key="exp-k", scope=SCOPE, text="查查咖啡手冲比例",
        authority="explicit", occurred_at=mind.clock(), extract=False,
    ))["id"]
    exp_at = (datetime.now(timezone.utc) + timedelta(days=1)).isoformat()
    mind.manage_desire(DesireChange(
        command_id="exp:comp",
        agent_version="v1",
        expected_revision=mind.read()["revision"],
        action="create",
        kind="explore",
        exploration_target="computer",
        topic="看桌面项目",
        content="翻翻本地工作区",
        completion="了解最近工作目录内容",
        expires_at=exp_at,
        strength=90,
        reason="好奇进展",
        evidence_ids=[src1],
    ))
    # When only computer exists and computer_available=False -> waiting/computer-exploration-disabled.
    only_comp = ActionEvents(mind).exploration_candidate(computer_available=False)
    assert only_comp == {"state": "waiting", "reason": "computer-exploration-disabled"}

    # Add a lower-strength knowledge desire -> must be selected when computer_available=False!
    mind.manage_desire(DesireChange(
        command_id="exp:know",
        agent_version="v1",
        expected_revision=mind.read()["revision"],
        action="create",
        kind="explore",
        exploration_target="knowledge",
        topic="手冲咖啡比例",
        content="查查手冲粉水比",
        completion="整理出常用粉水比",
        expires_at=exp_at,
        strength=50,
        reason="想了解",
        evidence_ids=[src2],
    ))
    picked = ActionEvents(mind).exploration_candidate(computer_available=False)
    assert picked["state"] == "ready"
    assert picked["desire"]["exploration_target"] == "knowledge"


def test_r2_08_wechat_sync_isolates_single_broken_conversation(tmp_path: Path, monkeypatch):
    engine, mind, mem, _, _ = _init_mind(tmp_path)
    data_dir = tmp_path / "wx_iso"
    store = WeChatArchiveStore(data_dir)
    store.ensure_event_schema()
    c_bad, c_good = store.register_conversations([
        {"platform_key": "wxid_bad", "display_name": "异常会话", "kind": "p2p"},
        {"platform_key": "wxid_good", "display_name": "健康会话", "kind": "p2p"},
    ])
    store.set_tier(c_bad.internal_id, "memory")
    store.set_tier(c_good.internal_id, "memory")

    class FakeAdapter:
        owner_name = "林星"
        def fetch_incremental(self, platform_key, cursor, *, since_ts=None, limit=500):
            if platform_key == "wxid_bad":
                raise ValueError("Missing message timestamp column")
            return ([
                WeChatMessage(
                    conv_id=c_good.internal_id,
                    msg_id="m_good_1",
                    shard="0",
                    local_id=1,
                    create_time=1765700000,
                    occurred_at="2025-12-14T08:00:00+00:00",
                    sender_name="苏禾",
                    is_owner=False,
                    kind="text",
                    text="健康会话的消息正常同步了",
                )
            ], {"0": {"local_id": 1, "server_id": "m_good_1", "create_time": 1765700000}})

    eventized_called = []
    monkeypatch.setattr(wx_service, "_adapter", lambda *a, **kw: FakeAdapter())
    monkeypatch.setattr(wx_service, "_eventize_archive", lambda *a, **kw: (eventized_called.append(True), {"events_updated": 0, "warnings": []})[1])

    report = wx_service.sync(data_dir, {"enabled": True, "adapter": "wx4_dir", "db_dir": str(tmp_path)}, engine=engine)
    assert report["messages_added"] == 1
    assert report["episodes_updated"] >= 1
    assert eventized_called == [True]
    assert any("异常会话" in w for w in report["warnings"])


def test_r2_09_routine_calendar_change_preserves_recipient():
    from kin_mind.autonomy_models import CalendarChange, validate_calendar_change

    raw = CalendarChange(
        kind="routine",
        action="add",
        text="每周三提醒周扬拉伸",
        time="19:30",
        weekdays=[3],
        recipient_person_id=CO_OWNER_B,
    )
    norm = validate_calendar_change(raw, now_iso="2026-12-22T10:00:00+08:00", allowed_recipients={OWNER_A, CO_OWNER_B})
    assert norm["kind"] == "routine"
    assert norm["recipient_person_id"] == CO_OWNER_B


def test_r2_p2_17_fresh_dirty_impression_not_immediately_starved_and_r2_12_aliases_cap(tmp_path: Path):
    now = datetime(2026, 12, 15, 12, 0, tzinfo=timezone.utc)
    engine, mind, mem, _, clock = _init_mind(tmp_path, now_dt=now)
    mem.configure({"known_people_names": {OWNER_A: "林星", FRIEND_D: "苏禾"}, "person_impressions": True})

    # Freshly marked dirty impression keeps next_at==0.0 (backward compat) yet has 0s waited (NOT falsely starved!).
    with engine.db.connect(write=True) as conn:
        person_impressions._ensure(conn)
        person_impressions.mark_dirty(conn, SCOPE.key(), FRIEND_D, immediate=False, now=now.timestamp())
        row = conn.execute(
            "SELECT next_at FROM mind_person_impressions WHERE scope=? AND person_id=?",
            (SCOPE.key(), FRIEND_D),
        ).fetchone()
    assert row["next_at"] == 0.0
    assert person_impressions.due(mind, waited=0) == 1
    assert person_impressions.due(mind, waited=person_impressions.STARVED_SECONDS) == 0

    # After truly waiting > 1h, it qualifies as starved.
    clock[0] = now + timedelta(seconds=person_impressions.STARVED_SECONDS + 10)
    assert person_impressions.due(mind, waited=person_impressions.STARVED_SECONDS) == 1
    assert person_impressions.oldest_wait(mind) >= person_impressions.STARVED_SECONDS

    # R2-12: known_people_aliases accepts up to 128 people (aligned with known_people_names).
    many_aliases = {f"person:p{i}": [f"联系人{i}"] for i in range(80)}
    cfg = mem.configure({"known_people_aliases": many_aliases})
    assert len(cfg["known_people_aliases"]) == 80


def test_r3_05_settle_contact_canceled_is_idempotent(tmp_path: Path):
    engine, mind, mem, _, _ = _init_mind(tmp_path)
    mem.configure({"known_people_names": {OWNER_A: "林星"}, "records": True})
    src = engine.receive(SourceInput(
        namespace="chat", key="idem-1", scope=SCOPE, text="明天提醒我看书",
        authority="explicit", occurred_at=mind.clock(), extract=False,
    ))["id"]
    exp_at = (datetime.now(timezone.utc) + timedelta(days=1)).isoformat()
    mind.manage_desire(DesireChange(
        command_id="wish:idem-1",
        agent_version="v1",
        expected_revision=mind.read()["revision"],
        action="create",
        kind="contact",
        topic="提醒看书",
        content="提醒林星看书",
        completion="发一条消息",
        expires_at=exp_at,
        strength=80,
        reason="约定",
        evidence_ids=[src],
    ))
    attempt = mind.claim_contact(owner_epoch="ep-idem")
    first = mind.settle_contact(attempt_id=attempt["id"], state="canceled", aborted_before_send=True, reason="canceled-once")
    second = mind.settle_contact(attempt_id=attempt["id"], state="canceled", aborted_before_send=True, reason="canceled-twice")
    assert first["state"] == "canceled"
    assert second["state"] == "canceled"
    assert second["id"] == attempt["id"]
