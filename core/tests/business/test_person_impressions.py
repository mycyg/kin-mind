"""Tests for Core person_impressions: 4 buckets, <=800 budget, absolute dated_cue,
recent expiry, recall_hint, strict evidence validation, owner_edited protection,
erasure reach, standing context & multi-person caps, cooldown/immediate scheduling,
host actions, and appraisal static KV-cache prefix."""
from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone

import pytest

from eventmem.core import Engine
from eventmem.core.db import Missing, dumps
from eventmem.core.models import RecordInput, Scope, SourceInput
from eventmem.core.retrieval import tokens

from kin_mind import corrections, erasure, person_impressions
from kin_mind.appraisal import DeepSeek, _appraisal_context
from kin_mind.companion_view import CompanionView, companion_scope
from kin_mind.companions import person_a, person_b
from kin_mind.context import Contexts
from kin_mind.host import RESIDENT_ACTIONS, dispatch
from kin_mind.memory import MemoryContinuity
from kin_mind.person_impressions import (
    CHAR_BUDGET,
    INPUT_TOKEN_CAP,
    MULTI_PERSON_TOTAL_BUDGET,
    REFRESH_COOLDOWN_SECONDS,
    SECONDARY_CHAR_BUDGET,
    ImpressionUpsert,
    PersonImpressionUpdate,
    delete_item,
    due,
    edit_item,
    list_impressions,
    mark_dirty,
    render_person,
    run,
    standing_item,
)
from kin_mind.state import Mind

from test_erasure import settle, texts_everywhere

PERSON_C = "person:person_c"
PERSON_D = "person:person_d"


class FakeProvider:
    """Deterministic fake provider recording structured requests and returning scripted updates."""

    def __init__(self, responder):
        self.responder = responder
        self.calls: list[dict] = []
        self.background = False
        self.timeout = 120

    def structured(self, name, schema, system, context, *, max_tokens=8192, **kwargs):
        self.calls.append({"name": name, "system": system, "context": context, "max_tokens": max_tokens})
        raw = self.responder(context, len(self.calls))
        parsed = raw if isinstance(raw, schema) else schema.model_validate(raw)
        receipt = {
            "provider": "fake",
            "model": "synthetic-task",
            "reasoning": "low",
            "request_id": f"req-{len(self.calls)}",
            "usage": {"input_tokens": 120, "output_tokens": 60},
            "usage_status": "reported",
            "verified_at": "2026-09-20T05:00:00+00:00",
            "elapsed_ms": 15,
        }
        return parsed, receipt


@pytest.fixture
def world(tmp_path):
    clock = [datetime(2026, 9, 20, 4, 0, tzinfo=timezone.utc)]
    engine = Engine(tmp_path / "db")
    mind = Mind(
        engine,
        Scope(persona="synthetic-impressions"),
        clock=lambda: clock[0].isoformat(timespec="microseconds"),
    )
    memory = MemoryContinuity(mind)

    def add_source(key: str, text: str, *, speaker: str = person_a, recipient: str | None = None,
                   namespace: str = "kin-owner-input", authority: str = "explicit", role: str = "user"):
        meta = {
            "host_event": "message" if role == "user" else "assistant-result",
            "role": role,
            "speaker_person_id": speaker,
            **({"recipient_person_id": recipient} if recipient else {}),
        }
        return engine.receive(
            SourceInput(
                namespace=namespace,
                key=key,
                scope=mind.scope,
                session="sess-1",
                text=text,
                authority=authority,
                occurred_at=mind.clock(),
                extract=False,
                metadata=meta,
            )
        )["id"]

    def add_turn(key: str, text: str, *, speaker: str = person_a, recipient: str | None = None):
        sid = add_source(key, text, speaker=speaker, recipient=recipient)
        memory.ingest({
            "id": key,
            "kind": "owner-message",
            "at": mind.clock(),
            "source_id": sid,
            "text": text,
            "session": "sess-1",
            "channel": "synthetic",
            "speaker_person_id": speaker,
            **({"recipient_person_id": recipient} if recipient else {}),
            **({"actor": speaker} if speaker != person_a else {}),
        })
        return sid

    def add_record(kind: str, title: str, content: str, *, source_ids: list[str],
                   speaker: str = person_a, importance: float = 0.8):
        return engine.add_record(
            RecordInput(
                kind=kind,
                title=title,
                content=content,
                scope=mind.scope,
                source_ids=source_ids,
                valid_from=mind.clock(),
                importance=importance,
                attributes={"role": "user", "speaker_person_id": speaker},
            ),
            command_id=f"cmd-rec-{kind}-{len(source_ids)}-{title}-{clock[0].timestamp()}",
        )["id"]

    init_sid = add_source("init-1", "初始化来源", namespace="synthetic")
    mind.initialize(agent_version="test-v1", evidence_ids=[init_sid])
    memory.configure({"records": True, "semantic": True, "context": True, "operational_lanes": True, "graph": True})
    Contexts(mind)

    cfg = {
        "root": str(engine.db.root),
        "scope": mind.scope.model_dump(),
        "agent_version": "test-v1",
        "session_id": "sess-1",
    }
    return {
        "mind": mind,
        "engine": engine,
        "memory": memory,
        "clock": clock,
        "config": cfg,
        "add_source": add_source,
        "add_turn": add_turn,
        "add_record": add_record,
    }


# --- 1. 4 buckets, renderer, <=800 char budget, priority, dated_cue, recent expiry, recall_hint ---

def test_render_person_four_buckets_priority_and_strict_budget():
    items = [
        {
            "id": "imp_pref", "person_id": person_a, "bucket": "preference",
            "text": "喝咖啡偏爱不加糖的冰美式", "as_of": None, "expires_at": None,
            "recall_hint": "咖啡口味", "basis": "explicit", "status": "active",
            "updated_at": "2026-09-18T00:00:00+00:00",
        },
        {
            "id": "imp_fact", "person_id": person_a, "bucket": "fact",
            "text": "家里养了两只橘猫，平时周末常去公园散步", "as_of": None, "expires_at": None,
            "recall_hint": "宠物日常", "basis": "explicit", "status": "active",
            "updated_at": "2026-09-17T00:00:00+00:00",
        },
        {
            "id": "imp_date", "person_id": person_a, "bucket": "dated_cue",
            "text": "纪念日", "as_of": "2026-10-15", "expires_at": None,
            "recall_hint": None, "basis": "explicit", "status": "active",
            "updated_at": "2026-09-16T00:00:00+00:00",
        },
        {
            "id": "imp_recent_live", "person_id": person_a, "bucket": "recent",
            "text": "这阵子在忙新项目收尾", "as_of": "2026-09-19", "expires_at": "2026-10-03",
            "recall_hint": "项目进度", "basis": "observed", "status": "active",
            "updated_at": "2026-09-19T00:00:00+00:00",
        },
        {
            "id": "imp_recent_expired", "person_id": person_a, "bucket": "recent",
            "text": "上个月去海边短途旅行", "as_of": "2026-08-20", "expires_at": "2026-09-03",
            "recall_hint": "海边旅行", "basis": "observed", "status": "active",
            "updated_at": "2026-08-20T00:00:00+00:00",
        },
        {
            "id": "imp_owner", "person_id": person_a, "bucket": "preference",
            "text": "晚上十点后尽量不聊工作", "as_of": None, "expires_at": None,
            "recall_hint": None, "basis": "owner_edited", "status": "active",
            "updated_at": "2026-09-10T00:00:00+00:00",
        },
    ]

    rendered = render_person(items, "小光", budget=CHAR_BUDGET, today="2026-09-20")
    assert len(rendered) <= CHAR_BUDGET
    assert "冰美式" in rendered and "（可查：咖啡口味）" in rendered
    assert "两只橘猫" in rendered and "（可查：宠物日常）" in rendered
    assert "2026-10-15 纪念日" in rendered
    assert "新项目收尾（2026-09-19）（可查：项目进度）" in rendered
    assert "晚上十点后尽量不聊工作" in rendered
    assert "海边短途旅行" not in rendered  # expired recent entry is hidden

    # Heavy load exceeding 800 chars MUST stay <= 800 and preserve priority order:
    # owner_edited > dated_cue > fact > preference > newest recent
    many = [
        {"id": "imp_o", "person_id": person_a, "bucket": "preference", "text": "手改优先保留项",
         "as_of": None, "expires_at": None, "recall_hint": None, "basis": "owner_edited",
         "status": "active", "updated_at": "2026-09-01T00:00:00+00:00"},
        {"id": "imp_d", "person_id": person_a, "bucket": "dated_cue", "text": "重要节点记录",
         "as_of": "2026-11-01", "expires_at": None, "recall_hint": None, "basis": "explicit",
         "status": "active", "updated_at": "2026-09-02T00:00:00+00:00"},
        *[
            {"id": f"imp_f{i}", "person_id": person_a, "bucket": "fact",
             "text": f"稳定生活事实编号{i}，" + "日常细节说明" * 12,
             "as_of": None, "expires_at": None, "recall_hint": f"线索{i}", "basis": "explicit",
             "status": "active", "updated_at": f"2026-09-{10 + (i % 9):02d}T00:00:00+00:00"}
            for i in range(15)
        ],
        {"id": "imp_r_old", "person_id": person_a, "bucket": "recent", "text": "较早的临时近况" * 8,
         "as_of": "2026-09-15", "expires_at": "2026-09-29", "recall_hint": None, "basis": "observed",
         "status": "active", "updated_at": "2026-09-15T00:00:00+00:00"},
    ]
    capped = render_person(many, "小光", budget=CHAR_BUDGET, today="2026-09-20")
    assert len(capped) <= CHAR_BUDGET
    assert "手改优先保留项" in capped
    assert "2026-11-01 重要节点记录" in capped
    assert "较早的临时近况" not in capped

    # Tight budget (e.g., 40 chars) still strictly obeys <= budget
    tiny = render_person(many, "小光", budget=40, today="2026-09-20")
    assert 0 < len(tiny) <= 40


# --- 2. Strict validation: evidence_ids, dated_cue, recent expiry, owner_edited protection ---

def test_synthesis_rejects_hallucinated_deleted_evidence_and_relative_dates(world):
    mind, engine, clock = world["mind"], world["engine"], world["clock"]
    clock[0] += timedelta(minutes=5)
    live_sid = world["add_turn"]("t1", "我平时爱喝乌龙茶，10月12日是我生日，这周在筹备搬家")
    clock[0] += timedelta(minutes=1)
    deleted_sid = world["add_source"]("t-del", "将被删除的临时消息")
    engine.delete(deleted_sid)

    fake_sid = "src_" + "f" * 32

    def responder(ctx, _call_no):
        return {
            "upserts": [
                # Valid fact + recall_hint
                {
                    "bucket": "preference",
                    "text": "平时喜欢喝乌龙茶",
                    "recall_hint": "茶饮喜好",
                    "topic_key": "drink_pref",
                    "basis": "explicit",
                    "evidence_ids": [live_sid],
                },
                # Valid dated_cue with absolute YYYY-MM-DD
                {
                    "bucket": "dated_cue",
                    "text": "生日",
                    "as_of": "2026-10-12",
                    "topic_key": "birthday",
                    "basis": "explicit",
                    "evidence_ids": [live_sid],
                },
                # Valid recent (gets default 14-day expires_at)
                {
                    "bucket": "recent",
                    "text": "这周在筹备搬家",
                    "as_of": "2026-09-20",
                    "topic_key": "moving",
                    "basis": "observed",
                    "evidence_ids": [live_sid],
                },
                # INVALID: hallucinated evidence_id
                {
                    "bucket": "fact",
                    "text": "编造出来的兴趣",
                    "basis": "inferred",
                    "evidence_ids": [fake_sid],
                },
                # INVALID: deleted evidence_id
                {
                    "bucket": "fact",
                    "text": "引用已删来源的事实",
                    "basis": "explicit",
                    "evidence_ids": [deleted_sid],
                },
                # INVALID: dated_cue missing absolute date
                {
                    "bucket": "dated_cue",
                    "text": "无日期节点",
                    "basis": "explicit",
                    "evidence_ids": [live_sid],
                },
                # INVALID: dated_cue with relative time wording
                {
                    "bucket": "dated_cue",
                    "text": "过几天要体检",
                    "as_of": "2026-09-25",
                    "basis": "explicit",
                    "evidence_ids": [live_sid],
                },
            ],
            "retire_ids": [],
            "no_change": False,
        }

    provider = FakeProvider(responder)
    res = run(mind, provider, person_id=person_a, force=True)
    assert res["state"] == "complete"
    assert res["refreshed"] == [person_a]
    assert res["model_calls"] == 1

    listed = list_impressions(mind, people=[{"id": person_a, "name": "小光"}])
    items = listed["people"][0]["items"]
    texts = [i["text"] for i in items]
    assert "平时喜欢喝乌龙茶" in texts
    assert "生日" in texts
    assert "这周在筹备搬家" in texts
    assert not any("编造" in t or "已删" in t or "无日期" in t or "过几天" in t for t in texts)

    recent_item = next(i for i in items if i["bucket"] == "recent")
    assert recent_item["as_of"] == "2026-09-20"
    assert recent_item["expires_at"] == "2026-10-04"
    pref_item = next(i for i in items if i["bucket"] == "preference")
    assert pref_item["recall_hint"] == "茶饮喜好"

    # Advance clock past recent expiry -> hidden immediately on list/render, retired in DB on next run
    clock[0] = datetime(2026, 10, 10, 4, 0, tzinfo=timezone.utc)
    listed_after = list_impressions(mind, people=[{"id": person_a, "name": "小光"}])
    assert all(i["bucket"] != "recent" for i in listed_after["people"][0]["items"])
    assert "搬家" not in listed_after["people"][0]["rendered"]

    # Next non-forced run retires expired recent row with 0 LLM calls when no new turns exist
    with engine.db.connect(write=True) as conn:
        mark_dirty(conn, mind.scope.key(), person_a, immediate=True, now=0)
    res2 = run(mind, provider)
    assert res2["model_calls"] == 0
    with engine.db.connect() as conn:
        st = conn.execute(
            "SELECT status FROM mind_person_impression_items WHERE scope=? AND id=?",
            (mind.scope.key(), recent_item["id"]),
        ).fetchone()[0]
    assert st == "retired"


def test_owner_edited_items_protected_from_background_overwrite_and_retire(world):
    mind, engine, clock = world["mind"], world["engine"], world["clock"]
    clock[0] += timedelta(minutes=5)
    old_sid = world["add_turn"]("t-old", "我以前喜欢吃甜口早餐")

    # Owner explicitly edits/adds a preference AFTER old_sid
    clock[0] += timedelta(minutes=5)
    edited = edit_item(
        mind,
        person_id=person_a,
        bucket="preference",
        text="早餐现在偏爱清淡咸口",
        topic_key="breakfast",
        recall_hint="饮食偏好",
    )
    owner_item_id = edited["item"]["id"]
    assert edited["item"]["basis"] == "owner_edited"

    # Background synthesis sees old_sid (older than owner_edited) and tries to overwrite & retire it
    provider = FakeProvider(lambda _ctx, _n: {
        "upserts": [
            {
                "id": owner_item_id,
                "bucket": "preference",
                "text": "试图用旧对话覆写手改条目",
                "topic_key": "breakfast",
                "basis": "explicit",
                "evidence_ids": [old_sid],
            },
        ],
        "retire_ids": [owner_item_id],
        "no_change": False,
    })
    run(mind, provider, person_id=person_a, force=True)

    card = list_impressions(mind, people=[{"id": person_a, "name": "小光"}])["people"][0]
    kept = next(i for i in card["items"] if i["id"] == owner_item_id)
    assert kept["text"] == "早餐现在偏爱清淡咸口"
    assert kept["basis"] == "owner_edited"

    # Now a STRICTLY NEWER explicit user turn contradicts it -> update citing newer turn is allowed
    clock[0] += timedelta(hours=1)
    newer_sid = world["add_turn"]("t-new", "其实最近又改回喝燕麦粥当早餐了")
    provider2 = FakeProvider(lambda _ctx, _n: {
        "upserts": [
            {
                "id": owner_item_id,
                "bucket": "preference",
                "text": "最近早餐改成喝燕麦粥",
                "topic_key": "breakfast",
                "basis": "explicit",
                "evidence_ids": [newer_sid],
            },
        ],
        "retire_ids": [],
        "no_change": False,
    })
    run(mind, provider2, person_id=person_a, force=True)
    card2 = list_impressions(mind, people=[{"id": person_a, "name": "小光"}])["people"][0]
    updated = next(i for i in card2["items"] if i["id"] == owner_item_id)
    assert updated["text"] == "最近早餐改成喝燕麦粥"


# --- 3. Full erasure.py reach (items, dirty bump, runs, context receipts & zero leaked words) ---

def test_erasure_reaches_items_runs_and_context_receipts(world):
    mind, engine, clock = world["mind"], world["engine"], world["clock"]
    SECRET = "qxsecretword991"
    KEEP = "keepstableword772"

    clock[0] += timedelta(minutes=5)
    secret_sid = world["add_turn"]("t-secret", f"关于 {SECRET} 的一条私密旧事")
    secret_rec = world["add_record"]("fact", f"记录 {SECRET}", f"详细说明 {SECRET}", source_ids=[secret_sid])
    clock[0] += timedelta(minutes=1)
    keep_sid = world["add_turn"]("t-keep", f"平时喜欢 {KEEP} 的稳定习惯")

    # Add an owner-edited item that does not cite secret_sid
    owner_kept = edit_item(mind, person_id=person_a, bucket="preference", text="手改保留内容")["item"]["id"]

    provider = FakeProvider(lambda _ctx, _n: {
        "upserts": [
            {
                "bucket": "fact",
                "text": f"记住 {SECRET}",
                "recall_hint": f"查找 {SECRET}",
                "topic_key": f"topic_{SECRET}",
                "basis": "explicit",
                "evidence_ids": [secret_rec],
            },
            {
                "bucket": "preference",
                "text": f"喜欢 {KEEP}",
                "recall_hint": f"线索 {KEEP}",
                "basis": "explicit",
                "evidence_ids": [keep_sid],
            },
        ],
        "retire_ids": [],
        "no_change": False,
    })
    run(mind, provider, person_id=person_a, force=True)

    # Also build a standing context & session window receipt carrying person-impressions
    ctx_out = Contexts(mind).build("聊聊近况", session="erase-sess", event_id="ev-1")
    imp_idx = next(i for i in ctx_out["index"] if i["id"] == "person-impressions")
    assert secret_sid in imp_idx["source_ids"]
    assert secret_rec in imp_idx["record_ids"]
    assert SECRET in ctx_out["rendered_text"]

    # Insert an unnamed legacy run row carrying SECRET prose to verify UNNAMED scrub too
    with engine.db.connect(write=True) as conn:
        conn.execute(
            "INSERT INTO mind_person_impression_runs VALUES(?,?,?,?,?,?)",
            (
                mind.scope.key(),
                "imprun_legacy",
                person_a,
                "complete",
                mind.clock(),
                dumps({"note": f"legacy {SECRET}", "rendered": f"old {SECRET}"}),
            ),
        )
        # Also verify a named run row carrying prose gets scrubbed by PROCESS_TABLES / evaluated_ids
        conn.execute(
            "INSERT INTO mind_person_impression_runs VALUES(?,?,?,?,?,?)",
            (
                mind.scope.key(),
                "imprun_named",
                person_a,
                "complete",
                mind.clock(),
                dumps({
                    "evaluated_ids": [secret_sid],
                    "rendered": f"named {SECRET}",
                    "recall_hint": f"hint {SECRET}",
                }),
            ),
        )
        rev_before = conn.execute(
            "SELECT revision FROM mind_person_impressions WHERE scope=? AND person_id=?",
            (mind.scope.key(), person_a),
        ).fetchone()[0]

    # Dry-run erase check: must report counts without mutating
    with engine.db.connect() as conn:
        dry = erasure.erase(conn, [secret_rec], [secret_sid], mind.clock(), write=False)
    assert dry.get("mind_person_impression_items") == 1

    # Real delete of secret_sid (cascades to secret_rec and calls erasure.erase)
    engine.delete(secret_sid)
    settle(engine)

    # 1) SECRET must not survive ANYWHERE in SQLite (items, runs, windows, caches, etc.)
    assert texts_everywhere(engine, SECRET) == set()

    # 2) Unrelated items & owner_edited item stay intact
    listed = list_impressions(mind, people=[{"id": person_a, "name": "小光"}])
    items = listed["people"][0]["items"]
    assert any(KEEP in i["text"] for i in items)
    assert any(i["id"] == owner_kept for i in items)
    assert not any(SECRET in i["text"] for i in items)

    # 3) Affected person's revision bumped and marked immediately dirty (dirty=1, next_at=0)
    with engine.db.connect() as conn:
        meta = conn.execute(
            "SELECT revision, dirty, next_at FROM mind_person_impressions WHERE scope=? AND person_id=?",
            (mind.scope.key(), person_a),
        ).fetchone()
    assert meta["revision"] > rev_before
    assert meta["dirty"] == 1
    assert meta["next_at"] == 0.0

    # 4) Idempotency: re-running erase reports 0 changes for mind_person_impression_items
    with engine.db.connect(write=True) as conn:
        again = erasure.erase(conn, [secret_rec], [secret_sid], mind.clock(), again=True)
    assert again.get("mind_person_impression_items", 0) == 0


def test_concurrent_erasure_during_llm_call_withholds_commit(world):
    mind, engine, clock = world["mind"], world["engine"], world["clock"]
    clock[0] += timedelta(minutes=5)
    sid = world["add_turn"]("t-race", "会被并发删除的话")

    def race_responder(_ctx, _n):
        # Simulate user deleting the source while the LLM call is in flight
        engine.delete(sid)
        return {
            "upserts": [{
                "bucket": "fact",
                "text": "并发删除的内容",
                "basis": "explicit",
                "evidence_ids": [sid],
            }],
            "retire_ids": [],
            "no_change": False,
        }

    res = run(mind, FakeProvider(race_responder), person_id=person_a, force=True)
    assert res["skipped"] == [person_a]
    listed = list_impressions(mind, people=[{"id": person_a, "name": "小光"}])
    assert listed["people"][0]["items"] == []


# --- 4. Standing context, feature flag toggle, and multi-person budget switching ---

def test_standing_context_feature_flag_and_multi_person_caps(world):
    mind, engine, memory, clock = world["mind"], world["engine"], world["memory"], world["clock"]

    # Seed 2 people (<= 3): both included, active recipient first
    edit_item(mind, person_id=person_a, bucket="fact", text="小光的常驻印象信息")
    clock[0] += timedelta(minutes=2)
    edit_item(mind, person_id=person_b, bucket="fact", text="小美的常驻印象信息")

    # Active recipient = person_b -> person_b comes first, both present
    with companion_scope(CompanionView(engine, mind.scope, person_b, "conv-b")):
        built = Contexts(mind).build("打个招呼", session="s-multi-1")
    imp_index = [i for i in built["index"] if i["id"] == "person-impressions"]
    assert len(imp_index) == 1
    with engine.db.connect() as conn:
        raw_item = standing_item(mind, conn, active_recipient=person_b, known_people=[person_a, person_b])
    parsed = json.loads(raw_item["text"])
    assert parsed["version"] == 1
    assert [p["person_id"] for p in parsed["people"]] == [person_b, person_a]
    assert all(p["budget"] == CHAR_BUDGET for p in parsed["people"])

    # Deduplication on Turn 2 in same session when revision unchanged
    with companion_scope(CompanionView(engine, mind.scope, person_b, "conv-b")):
        built2 = Contexts(mind).build("接着聊", session="s-multi-1")
    assert all(i["id"] != "person-impressions" for i in built2["index"])

    # Disable feature flag -> standing_item returns None and Contexts.build omits it
    memory.configure({"person_impressions": False})
    with engine.db.connect() as conn:
        assert standing_item(mind, conn, active_recipient=person_a) is None
    built_off = Contexts(mind).build("关掉后", session="s-off")
    assert all(i["id"] != "person-impressions" for i in built_off["index"])
    memory.configure({"person_impressions": True})

    # Seed > 3 people (4 people total) with long impressions to test cap switching
    long_fact = "这是一段用于测试多联系人预算分配的较长生活印象内容，" * 15
    for pid, offset_min in [(person_a, 1), (person_b, 2), (PERSON_C, 3), (PERSON_D, 4)]:
        clock[0] += timedelta(minutes=offset_min)
        edit_item(mind, person_id=pid, bucket="fact", text=f"{pid}：" + long_fact[:250])
        edit_item(mind, person_id=pid, bucket="preference", text=f"{pid}偏好：" + long_fact[:250])
        with engine.db.connect(write=True) as conn:
            conn.execute(
                "UPDATE mind_person_impressions SET refreshed_at=? WHERE scope=? AND person_id=?",
                (mind.clock(), mind.scope.key(), pid),
            )

    with engine.db.connect() as conn:
        item_4 = standing_item(
            mind,
            conn,
            active_recipient=person_a,
            known_people=[person_a, person_b, PERSON_C, PERSON_D],
        )
    data_4 = json.loads(item_4["text"])
    # Active recipient full (<=800) + 2 most recently refreshed others (PERSON_D, PERSON_C) capped at <=350 each
    assert len(data_4["people"]) == 3
    assert data_4["people"][0]["person_id"] == person_a
    assert data_4["people"][0]["budget"] == CHAR_BUDGET
    assert data_4["people"][0]["char_count"] <= CHAR_BUDGET
    assert [p["person_id"] for p in data_4["people"][1:]] == [PERSON_D, PERSON_C]
    for sec in data_4["people"][1:]:
        assert sec["budget"] == SECONDARY_CHAR_BUDGET
        assert sec["char_count"] <= SECONDARY_CHAR_BUDGET
    assert sum(p["char_count"] for p in data_4["people"]) <= MULTI_PERSON_TOTAL_BUDGET


# --- 5. Event-driven cooldown, 0 idle waste, correction immediate trigger, and host actions ---

def test_host_actions_cooldown_enrichment_and_correction_immediate(world, monkeypatch):
    mind, engine, clock, cfg = world["mind"], world["engine"], world["clock"], world["config"]
    # Align synthetic clock with host's real wall clock (matching host.dispatch's Mind clock).
    clock[0] = datetime.now(timezone.utc)

    assert "person-impressions-list" in RESIDENT_ACTIONS
    assert "person-impressions-edit" in RESIDENT_ACTIONS
    assert "person-impressions-refresh" not in RESIDENT_ACTIONS

    # Idle store -> review-due enrichment is False (0 idle waste)
    assert due(mind) == 0
    assert dispatch(cfg, "review-due", {"tick": False})["enrichment"] is False

    # Host ingest marks speaker dirty -> due immediately on first bootstrap
    ingested = dispatch(cfg, "ingest", {
        "id": "msg-1",
        "text": "我喜欢周末去爬山，每周日早上出发",
        "at": mind.clock(),
        "channel": "synthetic",
        "speaker_person_id": person_a,
    })
    sid1 = ingested["source_id"]
    assert due(mind) == 1
    assert dispatch(cfg, "review-due", {"tick": False})["enrichment"] is True

    # Run review-enrichment with fake DeepSeek provider
    def pick_eid(ctx):
        if ctx.get("dialogue_turns"):
            return ctx["dialogue_turns"][-1]["source_id"]
        if ctx.get("corrections"):
            c = ctx["corrections"][0]
            return c.get("record_id") or c["source_ids"][0]
        return ctx["memory_records"][0]["record_id"]

    fake = FakeProvider(lambda ctx, _n: {
        "upserts": [{
            "bucket": "preference",
            "text": "喜欢周末去爬山",
            "recall_hint": "周末活动",
            "topic_key": "weekend_hike",
            "basis": "explicit",
            "evidence_ids": [pick_eid(ctx)],
        }],
        "retire_ids": [],
        "no_change": False,
    })
    monkeypatch.setattr(DeepSeek, "from_engine", classmethod(lambda cls, eng, **kw: fake))
    ran = dispatch(cfg, "review-enrichment", {})
    assert ran["state"] == "complete"
    assert ran["refreshed"] == [person_a]
    assert len(fake.calls) == 1
    assert dispatch(cfg, "review-due", {"tick": False})["enrichment"] is False

    # New message within 6h cooldown marks dirty but does NOT trigger review-due yet
    now_iso = datetime.now(timezone.utc).isoformat(timespec="microseconds")
    dispatch(cfg, "ingest", {
        "id": "msg-2",
        "text": "今天天气不错",
        "at": now_iso,
        "channel": "synthetic",
        "speaker_person_id": person_a,
    })
    assert dispatch(cfg, "review-due", {"tick": False})["enrichment"] is False
    clock[0] = datetime.now(timezone.utc) + timedelta(hours=1)
    assert due(mind) == 0

    # Advancing > 6h makes cooldown elapse -> due == 1
    clock[0] += timedelta(seconds=REFRESH_COOLDOWN_SECONDS)
    assert due(mind) == 1

    # Running with no_change clears dirty and advances cooldown
    fake_noop = FakeProvider(lambda _ctx, _n: {"upserts": [], "retire_ids": [], "no_change": True})
    run(mind, fake_noop)
    assert due(mind) == 0

    # Calling correct_memory marks affected person IMMEDIATELY dirty (bypasses 6h cooldown!)
    clock[0] += timedelta(minutes=10)
    rec_id = world["add_record"]("fact", "居住城市", "以前住在南方", source_ids=[sid1])
    corr_sid = world["add_source"]("corr-1", "我其实早就搬去北方了")
    corrections.correct(mind, rec_id, "已经搬去北方", corr_sid)
    assert due(mind) == 1
    assert dispatch(cfg, "review-due", {"tick": False})["enrichment"] is True

    # Host CRUD actions contract verification
    edited = dispatch(cfg, "person-impressions-edit", {
        "action": "upsert",
        "personId": person_b,
        "name": "小美",
        "bucket": "fact",
        "text": "在设计工作室工作",
        "recallHint": "工作内容",
    })
    assert edited["ok"] is True
    assert edited["person"]["person_id"] == person_b
    assert edited["person"]["items"][0]["recall_hint"] == "工作内容"
    created_id = edited["item"]["id"]

    listed = dispatch(cfg, "person-impressions-list", {
        "people": [{"id": person_a, "name": "小光"}, {"id": person_b, "name": "小美"}],
    })
    assert listed["enabled"] is True
    assert listed["budget"] == CHAR_BUDGET
    assert [p["person_id"] for p in listed["people"]] == [person_a, person_b]
    assert listed["people"][1]["name"] == "小美"
    assert listed["people"][1]["char_count"] == len(listed["people"][1]["rendered"])
    assert set(listed["people"][1]["items"][0].keys()) == {
        "id", "person_id", "bucket", "text", "as_of", "expires_at",
        "recall_hint", "basis", "status", "revision", "updated_at",
    }

    deleted = dispatch(cfg, "person-impressions-edit", {
        "action": "delete",
        "person_id": person_b,
        "id": created_id,
    })
    assert deleted["ok"] is True
    assert deleted["person"]["items"] == []

    # Manual host refresh action
    refreshed = dispatch(cfg, "person-impressions-refresh", {
        "person_id": person_a,
        "people": [{"id": person_a, "name": "小光"}],
        "force": True,
    })
    assert refreshed["ok"] is True
    assert person_a in refreshed["refreshed"]


# --- 6. Cold bootstrap token cap (~5k tokens) & 0-call idle skip ---

def test_cold_bootstrap_respects_token_cap_and_delta_skips_when_empty(world):
    mind, clock = world["mind"], world["clock"]
    # Seed lots of high-salience records across preference/fact/commitment/relationship/episode
    for i in range(45):
        clock[0] += timedelta(minutes=1)
        sid = world["add_source"](f"bulk-{i}", f"合成历史记录 {i}：" + "生活片段内容" * 30)
        kind = ("preference", "fact", "commitment", "relationship", "episode")[i % 5]
        world["add_record"](kind, f"标题 {i}", f"正文 {i}：" + "详细记忆描述" * 35, source_ids=[sid], importance=0.9 - i * 0.01)

    captured_tokens = []

    def responder(ctx, _n):
        captured_tokens.append(tokens(dumps(ctx)))
        rec_id = ctx["memory_records"][0]["record_id"]
        return {
            "upserts": [{
                "bucket": "fact",
                "text": "从历史高显著记忆整理出的事实",
                "basis": "observed",
                "evidence_ids": [rec_id],
            }],
            "retire_ids": [],
            "no_change": False,
        }

    provider = FakeProvider(responder)
    res = run(mind, provider, person_id=person_a, force=True)
    assert res["refreshed"] == [person_a]
    assert len(captured_tokens) == 1
    assert captured_tokens[0] <= INPUT_TOKEN_CAP

    # Mark dirty with NO new dialogue/records since last_source_at -> 0 LLM calls!
    with mind.engine.db.connect(write=True) as conn:
        mark_dirty(conn, mind.scope.key(), person_a, immediate=True, now=0)
    res2 = run(mind, provider)
    assert res2["model_calls"] == 0
    assert res2["skipped"] == [person_a]
    assert len(provider.calls) == 1


# --- 7. Appraisal static KV-cache prefix block vs compact projections ---

def test_appraisal_static_prefix_includes_impressions_only_on_full_action(world):
    mind, clock = world["mind"], world["clock"]
    clock[0] += timedelta(minutes=5)
    sid = world["add_turn"]("t-ap", "平时习惯早睡早起")
    provider = FakeProvider(lambda _ctx, _n: {
        "upserts": [{
            "bucket": "preference",
            "text": "习惯早睡早起",
            "basis": "explicit",
            "evidence_ids": [sid],
        }],
        "retire_ids": [],
        "no_change": False,
    })
    run(mind, provider, person_id=person_a, force=True)

    pi = person_impressions.appraisal_context(mind)
    assert pi is not None
    assert sid in pi["source_ids"]
    assert pi["people"] == [{"person_id": person_a, "rendered": "平时：习惯早睡早起"}]

    base_ctx = {
        "state": {
            "scope": mind.scope.model_dump(),
            "agent_version": "test-v1",
            "revision": 1,
            "as_of": mind.clock(),
            "dimensions": {},
            "desires": [],
            "concerns": [],
        },
        "new_evidence": [{"id": sid, "text": "早安"}],
        "clock": {"current_time": mind.clock()},
        "person_impressions": pi,
    }

    # Full action appraisal keeps compact person_impressions (without raw source_ids) in STATIC prefix block!
    full_proj = _appraisal_context(base_ctx)
    assert full_proj["context_projection"] == "affect-decision-v4"
    assert "person_impressions" in full_proj
    assert "source_ids" not in full_proj["person_impressions"]
    assert "record_ids" not in full_proj["person_impressions"]

    blocks = DeepSeek._appraisal_user_blocks(dumps(full_proj))
    assert isinstance(blocks, list) and len(blocks) == 2
    assert blocks[0]["cache_control"] == {"type": "ephemeral"}
    static_obj = json.loads(blocks[0]["text"])
    volatile_obj = json.loads(blocks[1]["text"])
    assert "person_impressions" in static_obj
    assert "person_impressions" not in volatile_obj

    # Compact projections MUST NOT include person_impressions
    for stim in ("delivery", "held-sections", "wish-review", "expired-wish-review", "memory-enrichment"):
        compact_proj = _appraisal_context({**base_ctx, "stimulus": stim})
        assert "person_impressions" not in compact_proj, stim


# --- 8. Never-evidence guarantee, validation errors, and topic_key in-place merge ---

def test_never_evidence_and_topic_key_merge_and_crud_validation(world):
    mind, engine, clock = world["mind"], world["engine"], world["clock"]
    with engine.db.connect() as conn:
        sources_before = conn.execute("SELECT COUNT(*) FROM sources").fetchone()[0]
        records_before = conn.execute("SELECT COUNT(*) FROM records").fetchone()[0]

    clock[0] += timedelta(minutes=5)
    sid1 = world["add_turn"]("t-b1", "我最近换到城西的新办公室上班了", speaker=person_b, recipient=person_b)
    # Also add a dream source (never_evidence) that MUST NOT be accepted as evidence
    dream_sid = world["add_source"](
        "dream-1",
        "梦到小美养了一只大象",
        speaker="agent:kin",
        namespace="kin-dream",
        authority="model",
        role="assistant",
    )

    provider = FakeProvider(lambda _ctx, _n: {
        "upserts": [
            {
                "bucket": "fact",
                "text": "在城西的新办公室上班",
                "topic_key": "office_loc",
                "basis": "explicit",
                "evidence_ids": [sid1],
            },
            {
                "bucket": "fact",
                "text": "梦里养大象",
                "basis": "inferred",
                "evidence_ids": [dream_sid],
            },
        ],
        "retire_ids": [],
        "no_change": False,
    })
    res = run(mind, provider, person_id=person_b, people=[{"id": person_b, "name": "小美"}], force=True)
    assert res["refreshed"] == [person_b]

    # Verify person_impressions added ZERO rows to sources or records (strictly derived / never_evidence)
    with engine.db.connect() as conn:
        # Only the 2 explicitly added test sources (+ their root records) should exist
        assert conn.execute("SELECT COUNT(*) FROM sources").fetchone()[0] == sources_before + 2
        assert conn.execute("SELECT COUNT(*) FROM records").fetchone()[0] == records_before + 2

    items1 = list_impressions(mind, people=[{"id": person_b, "name": "小美"}])["people"][0]["items"]
    assert len(items1) == 1
    first_id = items1[0]["id"]
    assert items1[0]["text"] == "在城西的新办公室上班"

    # Topic key updates IN PLACE instead of creating duplicate rows
    clock[0] += timedelta(hours=7)
    sid2 = world["add_turn"]("t-b2", "现在办公室搬去城南地铁站旁边了", speaker=person_b, recipient=person_b)
    provider2 = FakeProvider(lambda _ctx, _n: {
        "upserts": [{
            "bucket": "fact",
            "text": "办公室在城南地铁站旁边",
            "topic_key": "office_loc",
            "basis": "explicit",
            "evidence_ids": [sid2],
        }],
        "retire_ids": [],
        "no_change": False,
    })
    run(mind, provider2, person_id=person_b, people=[{"id": person_b, "name": "小美"}], force=True)
    items2 = list_impressions(mind, people=[{"id": person_b, "name": "小美"}])["people"][0]["items"]
    assert len(items2) == 1
    assert items2[0]["id"] == first_id
    assert items2[0]["revision"] == 2
    assert items2[0]["text"] == "办公室在城南地铁站旁边"

    # Validation errors on edit_item / delete_item
    with pytest.raises(ValueError):
        edit_item(mind, person_id="group:family", bucket="fact", text="不允许群组")
    with pytest.raises(ValueError):
        edit_item(mind, person_id=person_a, bucket="unknown", text="无效分栏")
    with pytest.raises(ValueError):
        edit_item(mind, person_id=person_a, bucket="dated_cue", text="错误日期", as_of="2026-02-30")
    with pytest.raises(ValueError):
        edit_item(mind, person_id=person_a, bucket="fact", text="   ")
    with pytest.raises(Missing):
        delete_item(mind, person_id=person_a, item_id="imp_missing")

