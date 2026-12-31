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
from kin_mind.appraisal import APPRAISAL_MODEL, Appraisals, DeepSeek, _appraisal_context
from kin_mind.companion_view import CompanionView, companion_scope
from kin_mind.companions import person_a, person_b
from kin_mind.context import Contexts
from kin_mind.host import RESIDENT_ACTIONS, dispatch
from kin_mind.memory import MemoryContinuity
from kin_mind.person_impressions import (
    CATCHUP_COOLDOWN_SECONDS,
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
    assert {i["id"] for i in listed_after["people"][0]["items"]} == {i["id"] for i in items if i["bucket"] != "recent"}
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
    assert updated["basis"] == "explicit" and "pending_suggestion" not in updated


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
    assert res["batches_run"] == 1 and res["remaining_dirty"]
    assert res["details"][0]["reason"] == "evidence-erased-during-run"
    listed = list_impressions(mind, people=[{"id": person_a, "name": "小光"}])
    assert listed["people"][0]["items"] == []


# --- 4. Standing context, feature flag toggle, and multi-person budget switching ---

def test_standing_context_feature_flag_and_multi_person_caps(world):
    mind, engine, memory, clock = world["mind"], world["engine"], world["memory"], world["clock"]

    # Seed 2 people (<= 3): both included, active recipient first
    edit_item(mind, person_id=person_a, bucket="fact", text="Synthetic owner fact")
    clock[0] += timedelta(minutes=2)
    edit_item(mind, person_id=person_b, bucket="fact", text="Synthetic recipient fact")

    # Active recipient = person_b -> person_b comes first, both present
    with companion_scope(CompanionView(engine, mind.scope, person_b, "conv-b")):
        built = Contexts(mind).build("打个招呼", session="s-multi-1", known_people=[person_a, person_b])
    rendered = built["rendered_text"]
    assert rendered.index("Synthetic recipient fact") < rendered.index("Synthetic owner fact")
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
        built2 = Contexts(mind).build("接着聊", session="s-multi-1", known_people=[person_a, person_b])
    assert built2["index"]
    assert all(i["id"] != "person-impressions" for i in built2["index"])

    # Disable feature flag -> standing_item returns None and Contexts.build omits it
    memory.configure({"person_impressions": False})
    with engine.db.connect() as conn:
        assert standing_item(mind, conn, active_recipient=person_a) is None
    built_off = Contexts(mind).build("关掉后", session="s-off")
    assert built_off["index"]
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
    assert len(captured_tokens) >= 2
    assert all(t <= INPUT_TOKEN_CAP for t in captured_tokens)
    assert res["has_more"] is False
    assert res["batches_run"] == res["accepted_upserts"] == len(captured_tokens)
    assert not res["remaining_dirty"]

    # Mark dirty with NO new dialogue/records since last_source_at -> 0 LLM calls!
    with mind.engine.db.connect(write=True) as conn:
        mark_dirty(conn, mind.scope.key(), person_a, immediate=True, now=0)
    res2 = run(mind, provider)
    assert res2["model_calls"] == 0
    assert res2["skipped"] == [person_a]
    assert len(provider.calls) == len(captured_tokens)


# --- 7. Appraisal static KV-cache prefix block vs compact projections ---

def test_appraisal_static_prefix_includes_impressions_only_on_full_action(world, monkeypatch):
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

    # Inspect the actual serialized request produced by the queue worker.
    import httpx

    requests = []

    def respond(request):
        requests.append(json.loads(request.content)["messages"][0]["content"])
        return httpx.Response(200, json={
            "model": APPRAISAL_MODEL, "id": f"reply-{len(requests)}", "stop_reason": "tool_use",
            "content": [{"type": "tool_use", "name": "submit_appraisal",
                         "input": {"reason": "synthetic review", "values": {"curiosity": 60}}}],
        })

    monkeypatch.setenv("SYNTHETIC_TEST_KEY", "fixture")
    reviewer = DeepSeek("https://api.deepseek.com", APPRAISAL_MODEL, "SYNTHETIC_TEST_KEY",
                        transport=httpx.MockTransport(respond))
    jobs = Appraisals(mind)
    for stimulus in (None, "delivery"):
        source = sid if not stimulus else world["add_source"]("followup", "synthetic receipt")
        job = jobs.enqueue([source], "test-v1", stimulus=stimulus)
        result = jobs.run_one(reviewer, job_id=job["id"])
        assert result["state"] == "complete", result
    full, compact = requests
    assert full[0]["cache_control"] == {"type": "ephemeral"}
    assert json.loads(full[0]["text"])["person_impressions"]["people"] == pi["people"]
    assert "person_impressions" not in full[1]["text"]
    assert "person_impressions" not in dumps(compact)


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



def _meta(mind, pid=person_a):
    with mind.engine.db.connect() as conn:
        return conn.execute("SELECT * FROM mind_person_impressions WHERE scope=? AND person_id=?",
                            (mind.scope.key(), pid)).fetchone()


def _last_run(mind):
    with mind.engine.db.connect() as conn:
        return json.loads(conn.execute(
            "SELECT data FROM mind_person_impression_runs WHERE scope=? ORDER BY rowid DESC LIMIT 1",
            (mind.scope.key(),),
        ).fetchone()[0])


def _backlog(world, monkeypatch):
    monkeypatch.setattr(person_impressions, "INPUT_TOKEN_CAP", 1200)
    sid = world["add_source"]("bulk", "synthetic observations")
    return {world["add_record"]("fact", f"sample {i}", "detail " * 60, source_ids=[sid]) for i in range(18)}


def test_background_catches_up_in_30_seconds_then_returns_to_six_hours(world, monkeypatch):
    mind, clock = world["mind"], world["clock"]
    records = _backlog(world, monkeypatch)
    provider = FakeProvider(lambda *_: {"no_change": True})
    result = run(mind, provider, person_id=person_a)
    assert result["has_more"] and result["remaining_dirty"]
    assert CATCHUP_COOLDOWN_SECONDS == 30 and REFRESH_COOLDOWN_SECONDS == 21600
    with mind.engine.db.connect(write=True) as conn:
        mark_dirty(conn, mind.scope.key(), person_a, immediate=True)
    check = run(mind, provider)
    assert check["model_calls"] == 0 and check["has_more"]
    for _ in range(len(records)):
        assert _meta(mind)["next_at"] == clock[0].timestamp() + 30
        clock[0] += timedelta(seconds=29)
        assert due(mind) == 0
        clock[0] += timedelta(seconds=1)
        assert due(mind) == 1
        result = run(mind, provider)
        assert result["batches_run"] == 1 and result["ok"]
        if not result["has_more"]:
            break
    assert not result["remaining_dirty"] and not _meta(mind)["dirty"]
    assert _meta(mind)["next_at"] == clock[0].timestamp() + 21600
    assert records == {r["record_id"] for call in provider.calls for r in call["context"]["memory_records"]
                       if r["kind"] == "fact"}


def test_new_dialogue_during_catchup_cannot_delay_the_next_page(world, monkeypatch):
    mind, clock = world["mind"], world["clock"]
    _backlog(world, monkeypatch)
    assert run(mind, FakeProvider(lambda *_: {"no_change": True}), person_id=person_a)["has_more"]
    clock[0] += timedelta(seconds=30)

    def received_during_call(*_):
        with mind.engine.db.connect(write=True) as conn:
            mark_dirty(conn, mind.scope.key(), person_a, now=clock[0].timestamp())
        return {"no_change": True}

    result = run(mind, FakeProvider(received_during_call))
    assert result["ok"] and result["model_calls"] == 1 and result["has_more"]
    assert _meta(mind)["next_at"] == clock[0].timestamp() + 30


@pytest.mark.parametrize("fail", [False, True])
def test_manual_catchup_reports_counts_limit_and_second_batch_failure(world, monkeypatch, fail):
    mind = world["mind"]
    records = _backlog(world, monkeypatch)
    original = edit_item(mind, person_id=person_a, bucket="fact", text="initial")["item"]
    world["clock"][0] += timedelta(minutes=1)

    def respond(ctx, number):
        if number == 2 and fail:
            raise RuntimeError("deepseek-timeout")
        rid = ctx["memory_records"][0]["record_id"]
        if number == 1:
            return {"upserts": [
                {"bucket": "fact", "text": "new fact", "topic_key": "first", "evidence_ids": [rid]},
                {"id": original["id"], "bucket": "fact", "text": "alternative", "evidence_ids": [rid]},
            ]}
        first = next(item for item in ctx["current_items"] if item.get("topic_key") == "first")
        return {"retire_ids": [first["id"]]}

    result = run(mind, FakeProvider(respond), person_id=person_a, force=True, max_batches=2)
    [detail] = result["details"]
    for summary in (result, detail):
        assert summary["batches_run"] == summary["model_calls"] == 2
        assert summary["accepted_upserts"] == summary["suggestions_added"] == 1
        assert summary["retired"] == (0 if fail else 1)
        assert summary["has_more"] and summary["remaining_dirty"]
    assert detail["rejected_upserts"] == [
        {"bucket": "fact", "reason": "owner-edited-suggested", "item_id": original["id"]}
    ]
    assert detail["expired_retired"] == 0 and detail["person_id"] == person_a
    if fail:
        assert result["state"] == detail["outcome"] == "failed" and not result["ok"]
        assert result["failed"] == [person_a] and not result["refreshed"]
        assert result["error"] == detail["error"] == "deepseek-timeout"
    else:
        assert result["ok"] and result["refreshed"] == [person_a] and detail["outcome"] == "refreshed"
    assert _meta(mind)["dirty"]
    rest = FakeProvider(lambda *_: {"no_change": True})
    drained = run(mind, rest, person_id=person_a, force=True, max_batches=len(records))
    assert drained["ok"] and not drained["has_more"] and not drained["remaining_dirty"]
    assert 0 < drained["batches_run"] == len(rest.calls) < len(records)
    assert all(c["context"]["mode"] == "incremental" for c in rest.calls)


def test_default_force_limit_is_per_person_and_reports_partial_failure(world, monkeypatch):
    mind = world["mind"]
    monkeypatch.setattr(person_impressions, "INPUT_TOKEN_CAP", 900)
    sid = world["add_source"]("sample", "owner material")
    for i in range(48):
        world["add_record"]("fact", f"queued {i}", "detail " * 60, source_ids=[sid])
    world["add_turn"]("contact", "contact material", speaker=person_b)

    def respond(ctx, _number):
        if ctx["person_id"] == person_b:
            raise RuntimeError("deepseek-network-error")
        return {"no_change": True}

    result = run(mind, FakeProvider(respond), people=[person_a, person_b], force=True, max_batches=0)
    first, second = result["details"]
    assert first["batches_run"] == first["model_calls"] == 8
    assert first["has_more"] and first["remaining_dirty"] and first["outcome"] == "skipped"
    assert second["batches_run"] == 1 and second["outcome"] == "failed"
    assert result["batches_run"] == result["model_calls"] == 9
    assert result["failed"] == [person_b] and not result["ok"]
    assert result["error"] == second["error"] == "deepseek-network-error"
    assert result["has_more"] and result["remaining_dirty"]


def test_manual_catchup_crosses_filtered_pages_without_reseeding(world):
    mind = world["mind"]
    provider = FakeProvider(lambda *_: {"no_change": True})
    world["add_turn"]("first", "initial")
    assert run(mind, provider, person_id=person_a)["model_calls"] == 1
    provider.calls.clear()
    # A page of other speakers advances the cursor without a model call.
    for index in range(120):
        world["add_turn"](f"other-{index}", "unrelated", speaker=person_b)
    wanted = world["add_turn"]("wanted", "owner delta")
    for index in range(120, 241):
        world["add_turn"](f"other-{index}", "unrelated", speaker=person_b)
    result = run(mind, provider, person_id=person_a, force=True)
    assert result["batches_run"] >= 3 and not result["remaining_dirty"]
    assert all(call["context"]["mode"] == "incremental" for call in provider.calls)
    assert [t["source_id"] for call in provider.calls for t in call["context"].get("dialogue_turns", [])] == [wanted]


def test_empty_and_stalled_refreshes_report_progress_without_spinning(world, monkeypatch):
    mind = world["mind"]
    for state in ("idle", "disabled"):
        world["memory"].configure({"person_impressions": state == "idle"})
        result = run(mind)
        assert result["state"] == state and result["details"] == []
        assert not result["has_more"] and not result["remaining_dirty"]
        assert all(result[key] == 0 for key in ("batches_run", "model_calls", "accepted_upserts", "retired", "suggestions_added"))
    world["memory"].configure({"person_impressions": True})
    world["add_turn"]("too-large", "sample " * 50)
    monkeypatch.setattr(person_impressions, "INPUT_TOKEN_CAP", 1)
    result = run(mind, FakeProvider(lambda *_: {"no_change": True}), person_id=person_a, force=True)
    assert result["batches_run"] == 1 and result["model_calls"] == 0
    assert result["has_more"] and result["remaining_dirty"]
    assert result["details"][0]["reason"] == "no-delta"
    assert _meta(mind)["next_at"] == world["clock"][0].timestamp() + 30


def test_distinctive_fact_terms_ignore_dates_stopwords_and_aliases():
    terms = person_impressions._extract_fact_anchors_from_text(
        "家里养了两只小猫（琥珀团、青藤球）和「Lumo」，《星环图》。名字是银铃的宠物。"
        "养了一只云弧、三只霜栎。2026-05-21 生活 朋友 现在 一起 咖啡 the and 蓝桨",
        exclude_terms={"蓝桨"},
    )
    assert {"琥珀团", "青藤球", "Lumo", "星环图", "银铃", "云弧", "霜栎"} <= set(terms)
    assert not set(terms).intersection("家里 养了 两只 小猫 生活 朋友 现在 一起 咖啡 宠物 the and 蓝桨 2026 05 21".split())
    assert "琥珀" not in terms and "藤球" not in terms
    names = person_impressions._extract_fact_anchors_from_text(
        "We have two cats (Pip, Copperfield) and a child named Sunny. "
        "The family lives in New York and works on Project Zephyr. 猫叫糯米团，住在青枫湾。",
        exclude_terms={"Ann"},
    )
    assert set(names) == {"Pip", "Copperfield", "Sunny", "New York", "Zephyr", "糯米团", "青枫湾"}
    assert not person_impressions._matches_anchor("pipeline in York, 糯米", names)
    assert person_impressions._matches_anchor("看看PIP的新玩具", names)


@pytest.mark.parametrize("companion", [False, True])
def test_shared_entity_routes_attributed_family_and_group_evidence(world, companion):
    from kin_mind.companion_host import dispatch_companion

    mind, cfg = world["mind"], world["config"]
    world["memory"].configure({"known_people_names": {person_a: "蓝桨"},
                               "known_people_aliases": {person_a: ["墨帆"], person_b: ["橙伞"]}})
    edit_item(mind, person_id=person_b, bucket="fact", text="和蓝桨（墨帆）一起养了两只小猫（琥珀团、青藤球）")

    def ingest(key, speaker, text, group=False):
        request = {"id": key, "at": mind.clock(), "text": text, "speaker_person_id": speaker, "channel": "synthetic"}
        if group:
            request.update(conversation_kind="group", recipient_person_id="group:synthetic")
        if companion:
            request.update(received_at=mind.clock(), identity={
                "speaker_person_id": speaker, "conversation_key": "synthetic-" + speaker,
                "chat_type": "group" if group else "p2p",
                "source_message_id": key, "route": {"chat_id": "sample", "person_id": request.get("recipient_person_id", speaker)},
            })
            return dispatch_companion(mind.engine, cfg, "companion-ingest", request)["source_id"]
        return dispatch(cfg, "ingest", request)["source_id"]

    alias = ingest("alias", person_a, "蓝桨和墨帆最近工作很忙")
    assert not _meta(mind, person_b)["dirty"]
    other = ingest("other", PERSON_C, "琥珀团在散步")
    other_record = world["add_record"]("fact", "第三方材料", "琥珀团", source_ids=[other], speaker=PERSON_C)
    group = ingest("group", person_a, "琥珀团", group=True)
    assert _meta(mind, person_b)["dirty"]
    owner = ingest("owner", person_a, "琥珀团换了新玩具")
    assert _meta(mind, person_b)["dirty"]
    owner_record = world["add_record"]("fact", "琥珀团", "新玩具", source_ids=[owner])
    provider = FakeProvider(lambda *_: {"no_change": True})
    result = run(mind, provider, person_id=person_b)
    assert result["ok"] and result["model_calls"] == 1
    ctx = provider.calls[0]["context"]
    assert {turn["source_id"]: turn["speaker"] for turn in ctx["dialogue_turns"]} == {
        owner: person_a, other: PERSON_C, group: person_a,
    }
    records = {r["record_id"]: r["speaker"] for r in ctx["memory_records"]}
    assert records[owner_record] == person_a and records[other_record] == PERSON_C
    assert alias not in dumps(ctx)
    ingest("named", PERSON_C, "橙伞在散步")
    assert _meta(mind, person_b)["dirty"]


def _card(mind, pid=person_a):
    return list_impressions(mind, people=[pid])["people"][0]


@pytest.mark.parametrize("offset", [-1, 0, 1])
@pytest.mark.parametrize("generated", [True, False])
def test_generated_memory_uses_explicit_owner_source_time_not_extraction_time(world, offset, generated):
    mind, engine, clock = world["mind"], world["engine"], world["clock"]
    before = edit_item(mind, person_id=person_a, bucket="fact", text="initial", topic_key="sample")["item"]
    clock[0] += timedelta(seconds=offset)
    sid = world["add_source"]("origin", "changed")
    clock[0] += timedelta(hours=1)
    # Preserve the stored observed flag, which RecordInput normally normalizes to inferred.
    observation = RecordInput(scope=mind.scope, kind="observation", content="extracted", valid_from=mind.clock(),
                              source_ids=[sid], generated=generated, attributes={"role": "user"}).model_copy(
                                  update={"confirmation": "observed" if generated else "explicit"})
    rid = engine.add_record(observation, command_id="extract")["id"]
    provider = FakeProvider(lambda *_: {"upserts": [{
        "topic_key": "sample", "bucket": "preference", "text": "updated", "basis": "observed", "evidence_ids": [rid],
    }]})
    result = run(mind, provider, person_id=person_a)
    assert result["ok"]
    [item] = _card(mind)["items"]
    assert item["id"] == before["id"]
    if offset > 0:
        assert item["text"] == "updated" and item["basis"] == "explicit" and item["bucket"] == "preference"
        assert item["revision"] == before["revision"] + 1 and item["updated_at"] == mind.clock()
        assert "pending_suggestion" not in item and result["accepted_upserts"] == 1
        assert result["updated_owner_edited"] == result["details"][0]["updated_owner_edited"]
        assert result["updated_owner_edited"] == _last_run(mind)["updated_owner_edited"] == [{
            "id": item["id"], "previous_text": "initial", "text": "updated", "evidence_ids": [rid],
        }]
        with engine.db.connect() as conn:
            data = json.loads(conn.execute("SELECT data FROM mind_person_impression_items WHERE id=?", (item["id"],)).fetchone()[0])
            assert not data["pinned"] and data["evidence_ids"] == [rid]
    else:
        assert result["suggestions_added"] == 1 and result["accepted_upserts"] == 0
        assert item.pop("pending_suggestion")["evidence_ids"] == [rid]
        assert item == before and not _last_run(mind)["updated_owner_edited"]


@pytest.mark.parametrize("bucket", ["dated_cue", "recent"])
def test_accept_inferred_update_preserves_manual_ownership_and_dates(world, bucket):
    mind = world["mind"]
    world["clock"][0] = datetime.now(timezone.utc) - timedelta(hours=1)
    original = edit_item(mind, person_id=person_a, bucket="fact", text="original")["item"]
    world["clock"][0] += timedelta(minutes=5)
    sid = world["add_turn"]("explicit", "synthetic update")
    as_of = world["clock"][0].date().isoformat()
    provider = FakeProvider(lambda *_: {"upserts": [{
        "id": original["id"], "bucket": bucket, "text": "revised", "basis": "inferred", "evidence_ids": [sid],
        "as_of": as_of, "recall_hint": "example",
    }], "retire_ids": [original["id"]]})
    result = run(mind, provider, person_id=person_a)
    assert result["suggestions_added"] == 1 and not result["retired"]
    card = _card(mind)
    [kept] = card["items"]
    suggestion = kept.pop("pending_suggestion")
    assert kept == original
    assert suggestion["action"] == "update" and suggestion["reason"] == "inferred-conflict"
    assert suggestion["suggested_bucket"] == bucket and suggestion["suggested_text"] == "revised"
    assert suggestion["suggested_as_of"] == as_of and suggestion["created_at"] == mind.clock()
    assert suggestion["evidence_ids"] == [sid] and "revised" not in card["rendered"]
    accepted = dispatch(world["config"], "person-impressions-edit", {
        "action": "accept_suggestion", "personId": person_a, "itemId": kept["id"],
    })
    assert accepted["ok"] and accepted["action"] == "update"
    assert accepted["person"]["revision"] == card["revision"] + 1
    item = accepted["item"]
    assert item["text"] == "revised" and item["basis"] == "owner_edited" and item["recall_hint"] == "example"
    assert item["bucket"] == bucket and item["as_of"] == as_of
    assert item["expires_at"] == ((world["clock"][0].date() + timedelta(days=14)).isoformat() if bucket == "recent" else None)
    assert item["revision"] == kept["revision"] + 1 and "pending_suggestion" not in item
    with mind.engine.db.connect() as conn:
        data = json.loads(conn.execute("SELECT data FROM mind_person_impression_items WHERE id=?", (kept["id"],)).fetchone()[0])
        assert data["pinned"] and data["evidence_ids"] == [] and "pending_suggestion" not in data


@pytest.mark.parametrize("resolution", ["accept_suggestion", "dismiss_suggestion", "upsert"])
def test_indirect_update_and_retirement_require_owner_decision(world, resolution):
    from eventmem.core.db import Conflict

    mind, cfg = world["mind"], world["config"]
    before = edit_item(mind, person_id=person_b, bucket="fact", text="original")["item"]
    iid = before["id"]
    world["clock"][0] += timedelta(minutes=1)
    sid = world["add_turn"]("contact", "contact statement", speaker=person_b)
    update = {"id": iid, "bucket": "fact", "text": "changed", "basis": "explicit", "evidence_ids": [sid]}
    retire = resolution == "accept_suggestion"
    provider = FakeProvider(lambda *_: {"upserts": [] if retire else [update], "retire_ids": [iid]})
    result = run(mind, provider, person_id=person_b)
    assert result["suggestions_added"] == 1 and result["accepted_upserts"] == result["retired"] == 0
    card = _card(mind, person_b)
    [item] = card["items"]
    suggestion = item.pop("pending_suggestion")
    assert item == before and sid in suggestion["evidence_ids"]
    assert suggestion["reason"] == ("owner-edited-retire-suggested" if retire else "owner-edited-conflict")
    assert suggestion["action"] == ("retire" if retire else "update")
    world["clock"][0] += timedelta(minutes=1)
    repeated = run(mind, provider, person_id=person_b, force=True)
    assert repeated["model_calls"] == 1 and repeated["suggestions_added"] == repeated["details"][0]["suggestions_added"] == 0
    again = _card(mind, person_b)
    assert again["revision"] == card["revision"] and again["items"][0]["pending_suggestion"] == suggestion
    with pytest.raises(Conflict):
        person_impressions.accept_suggestion(mind, person_id=person_a, item_id=iid)
    with pytest.raises(Missing):
        person_impressions.dismiss_suggestion(mind, person_id=person_b, item_id="imp_missing")
    request = {"person_id": person_b, "id": iid, "action": resolution}
    if resolution == "upsert":
        request.update(bucket="fact", text="manual revision")
    resolved = dispatch(cfg, "person-impressions-edit", request)
    assert resolved["ok"] and resolved["person"]["revision"] == card["revision"] + 1
    if retire:
        assert resolved["action"] == "retire" and resolved["retired_id"] == iid
        assert resolved["item"] is None and resolved["person"]["items"] == []
    else:
        assert "pending_suggestion" not in resolved["item"]
        if resolution == "dismiss_suggestion":
            assert resolved["action"] == "dismiss" and resolved["item"]["text"] == before["text"]
        else:
            assert resolved["item"]["text"] == "manual revision"
    with mind.engine.db.connect() as conn:
        row = conn.execute("SELECT * FROM mind_person_impression_items WHERE id=?", (iid,)).fetchone()
        assert row["status"] == ("retired" if retire else "active")
        assert row["revision"] == before["revision"] + 1 and row["updated_at"] != before["updated_at"]
        assert "pending_suggestion" not in json.loads(row["data"])
    with pytest.raises(ValueError, match="Impression item has no pending suggestion"):
        person_impressions.accept_suggestion(mind, person_id=person_b, item_id=iid)


def test_explicit_owner_retirement_records_previous_text_and_clears_suggestion(world):
    mind = world["mind"]
    iid = edit_item(mind, person_id=person_a, bucket="fact", text="original")["item"]["id"]
    world["clock"][0] += timedelta(minutes=1)
    assistant = world["add_source"]("assistant", "observation", role="assistant")
    provider = FakeProvider(lambda *_: {"retire_ids": [iid]})
    assert run(mind, provider, person_id=person_a)["suggestions_added"] == 1
    assert assistant in _card(mind)["items"][0]["pending_suggestion"]["evidence_ids"]
    world["clock"][0] += timedelta(minutes=1)
    world["add_turn"]("unrelated", "different topic")
    assert run(mind, provider, person_id=person_a)["retired"] == 0
    assert _card(mind)["items"][0]["pending_suggestion"]["reason"] == "owner-edited-retire-suggested"
    world["clock"][0] += timedelta(minutes=1)
    sid = world["add_turn"]("retire", "retire the entry")
    provider = FakeProvider(lambda *_: {"retire_ids": [iid], "retire_evidence": {iid: [sid]}})
    result = run(mind, provider, person_id=person_a)
    assert result["retired"] == 1 and _card(mind)["items"] == []
    [entry] = _last_run(mind)["retired_owner_edited"]
    assert result["retired_owner_edited"] == result["details"][0]["retired_owner_edited"] == [entry]
    assert entry["id"] == iid and entry["previous_text"] == "original" and sid in entry["evidence_ids"]
    with mind.engine.db.connect() as conn:
        row = conn.execute("SELECT * FROM mind_person_impression_items WHERE id=?", (iid,)).fetchone()
        assert row["status"] == "retired" and "pending_suggestion" not in json.loads(row["data"])


@pytest.mark.parametrize("record_only", [False, True])
def test_erasing_pending_evidence_keeps_manual_item_and_removes_every_copy(world, record_only):
    mind, engine = world["mind"], world["engine"]
    marker = "qzvsyntheticdelta"
    original = edit_item(mind, person_id=person_a, bucket="fact", text="original")["item"]
    sid = world["add_turn"]("temporary", marker)
    evidence = engine.source(sid)["record_ids"][0] if record_only else sid
    provider = FakeProvider(lambda *_: {"upserts": [{
        "id": original["id"], "bucket": "preference", "text": marker, "recall_hint": marker,
        "basis": "inferred", "evidence_ids": [evidence],
    }]})
    assert run(mind, provider, person_id=person_a)["suggestions_added"] == 1
    with engine.db.connect() as conn:
        records, sources = ([evidence], []) if record_only else ([], [sid])
        assert erasure.erase(conn, records, sources, mind.clock(), write=False)["mind_person_impression_items"] == 1
    card = _card(mind)
    assert card["items"][0]["pending_suggestion"]["suggested_text"] == marker
    assert ("mind_person_impression_items", "data") in texts_everywhere(engine, marker)
    engine.delete(sid)
    settle(engine)
    assert texts_everywhere(engine, marker) == set()
    after = _card(mind)
    assert after["items"] == [{**original, "revision": original["revision"] + 1}]
    assert after["revision"] > card["revision"] and after["dirty"]


def test_retired_item_with_an_old_suggestion_cannot_be_reactivated(world):
    mind = world["mind"]
    iid = edit_item(mind, person_id=person_a, bucket="fact", text="original")["item"]["id"]
    sid = world["add_turn"]("example", "indirect evidence")
    provider = FakeProvider(lambda *_: {"upserts": [{
        "id": iid, "bucket": "fact", "text": "replacement", "basis": "inferred", "evidence_ids": [sid],
    }]})
    assert run(mind, provider, person_id=person_a)["suggestions_added"] == 1
    with mind.engine.db.connect(write=True) as conn:
        conn.execute("UPDATE mind_person_impression_items SET status='retired' WHERE id=?", (iid,))
    for action in ("accept_suggestion", "dismiss_suggestion"):
        with pytest.raises(ValueError, match="no pending suggestion"):
            dispatch(world["config"], "person-impressions-edit", {"action": action, "person_id": person_a, "id": iid})
    assert not _card(mind)["items"]


def test_rejected_batch_retries_same_evidence_then_advances(world):
    mind = world["mind"]
    sid = world["add_turn"]("sample", "synthetic sample")
    provider = FakeProvider(lambda *_: {"upserts": [
        {"bucket": "fact", "text": "unsupported", "evidence_ids": ["src_missing"]},
    ]})
    for dirty in (True, True, False):
        result = run(mind, provider, person_id=person_a, force=True)
        assert result["state"] == "partial" and result["remaining_dirty"] is dirty
        assert result["rejected_upserts"][0]["reason"] == "invalid-evidence"
        assert sid in dumps(provider.calls[-1]["context"])
    assert run(mind, provider)["model_calls"] == 0


def test_deadline_dirty_only_and_recover_interrupted_run(world, monkeypatch):
    mind = world["mind"]
    world["add_turn"]("budget", "synthetic")
    now = [100.]
    monkeypatch.setattr(person_impressions.time, "monotonic", lambda: now[0])

    def respond(*_):
        assert 0 < provider.timeout < 40
        now[0] += 15
        return {"no_change": True}

    provider = FakeProvider(respond)
    result = run(mind, provider, people=[person_a, person_b], force=True, budget_ms=40000)
    assert result["state"] == "partial" and result["processed_batches"] == result["remaining_people"] == 1
    assert provider.timeout == 120
    assert run(mind, provider, force=True, dirty_only=True)["skipped"] == [person_b]
    with mind.engine.db.connect(write=True) as conn:
        conn.execute("INSERT INTO mind_person_impression_runs VALUES(?,?,?,?,?,?)",
                     (mind.scope.key(), "stale", person_b, "running", "2020-01-01T00:00:00Z", "{}"))
    assert run(mind, provider, force=True, dirty_only=True)["skipped"] == [person_b]
    with mind.engine.db.connect() as conn:
        assert conn.execute("SELECT state FROM mind_person_impression_runs WHERE id='stale'").fetchone()[0] == "failed"


def test_family_anchor_does_not_transfer_the_speakers_preference(world):
    mind = world["mind"]
    edit_item(mind, person_id=person_b, bucket="fact", text="一起养了小猫（青藤球）")
    sid = world["add_turn"]("shared", "青藤球在玩。我喜欢红茶。", speaker=PERSON_C, recipient="group:sample")
    provider = FakeProvider(lambda *_: {"upserts": [
        {"bucket": "preference", "text": "喜欢红茶", "evidence_ids": [sid]},
        {"bucket": "recent", "text": "青藤球在玩", "evidence_ids": [sid]},
    ]})
    result = run(mind, provider, person_id=person_b)
    assert result["accepted_upserts"] == 1
    assert result["rejected_upserts"][0]["reason"] == "unrelated-shared-fact"
    assert "红茶" not in dumps(_card(mind, person_b))


def test_shared_evidence_can_only_retire_the_related_manual_fact(world):
    mind = world["mind"]
    ids = [edit_item(mind, person_id=person_b, bucket="fact", text=text)["item"]["id"]
           for text in ("参与项目（青藤球）", "住在（枫叶湾）")]
    world["clock"][0] += timedelta(minutes=1)
    sid = world["add_turn"]("finished", "青藤球已经结束了")
    provider = FakeProvider(lambda *_: {"retire_ids": ids, "retire_evidence": {i: [sid] for i in ids}})
    result = run(mind, provider, person_id=person_b)
    assert [r["id"] for r in result["retired_owner_edited"]] == ids[:1]
    assert [r["id"] for r in _card(mind, person_b)["items"]] == ids[1:]


def test_non_personal_observation_noise_is_skipped_and_crossed_in_one_pass(world):
    mind, engine, clock = world["mind"], world["engine"], world["clock"]
    # Bootstrap first so incremental pagination is active.
    seed_sid = world["add_turn"]("seed-turn", "平时喜欢喝乌龙茶")
    assert run(mind, FakeProvider(lambda *_: {"no_change": True}), person_id=person_a)["model_calls"] == 1
    clock[0] += timedelta(minutes=1)

    # Insert > 1 full 80-row SQLite page of non-personal noise records:
    # external web observations, raw wechat-observation dumps, internal runtime artifacts, archive echoes.
    web_sid = world["add_source"]("web-noise", "外部网页正文示例", speaker="agent:kin",
                                  namespace="kin-web-observation", authority="document", role="assistant")
    wx_sid = world["add_source"]("wx-noise", '[{"conv_id":"wx_sample","msg":"sample"}]', speaker="agent:kin",
                                 namespace="kin-wechat-observation", authority="operation", role="assistant")
    rt_sid = engine.receive(
        SourceInput(
            namespace="kin-runtime",
            key="rt-noise",
            scope=mind.scope,
            session="sess-1",
            text="内部产物回执示例",
            authority="operation",
            occurred_at=mind.clock(),
            extract=False,
            metadata={"host_event": "artifact-created", "internal": True, "role": "assistant", "speaker_person_id": "agent:kin"},
        )
    )["id"]
    noise_ids: set[str] = set()
    for i in range(90):
        clock[0] += timedelta(seconds=1)
        noise_ids.add(engine.add_record(
            RecordInput(
                kind="observation",
                title=f"web-{i}",
                content=f"无关网页摘录内容编号 {i}",
                scope=mind.scope,
                source_ids=[web_sid],
                valid_from=mind.clock(),
                attributes={"origin_kind": "external_material", "host_event": "web-observation", "speaker_person_id": "agent:kin"},
            ),
            command_id=f"cmd-web-noise-{i}",
        )["id"])
    clock[0] += timedelta(seconds=1)
    noise_ids.add(engine.add_record(
        RecordInput(
            kind="observation", title="wx-dump", content='[{"conv_id":"wx_sample"}]',
            scope=mind.scope, source_ids=[wx_sid], valid_from=mind.clock(),
            attributes={"origin_kind": "observation", "host_event": "wechat-observation", "speaker_person_id": "agent:kin"},
        ),
        command_id="cmd-wx-noise",
    )["id"])
    clock[0] += timedelta(seconds=1)
    noise_ids.add(engine.add_record(
        RecordInput(
            kind="observation", title="artifact", content="已生成内部文件示例",
            scope=mind.scope, source_ids=[rt_sid], valid_from=mind.clock(),
            attributes={"host_event": "artifact-created", "internal": True, "speaker_person_id": "agent:kin", "recipient_person_id": person_a},
        ),
        command_id="cmd-rt-noise",
    )["id"])

    # Followed by a real diary reflection (preserved) and a real owner fact record (preserved).
    clock[0] += timedelta(seconds=1)
    diary_sid = world["add_source"]("diary-1", "今天聊起周末去徒步", speaker="agent:kin",
                                    namespace="kin-reflection", authority="operation", role="assistant")
    diary_rid = engine.add_record(
        RecordInput(
            kind="episode", title="diary", content="记下周末准备去郊区徒步",
            scope=mind.scope, source_ids=[diary_sid], valid_from=mind.clock(),
            attributes={"origin_kind": "kin_thought", "host_event": "diary", "internal": True},
        ),
        command_id="cmd-diary-keep",
    )["id"]
    clock[0] += timedelta(seconds=1)
    owner_sid = world["add_source"]("owner-fact", "最近改喝热美式了", speaker=person_a)
    owner_rid = world["add_record"]("fact", "coffee", "最近改喝热美式了", source_ids=[owner_sid], speaker=person_a)

    seen_records: list[str] = []

    def capture(ctx, _call_no):
        seen_records.extend(r["record_id"] for r in ctx.get("memory_records", []))
        return {"upserts": [{"bucket": "preference", "text": "最近改喝热美式", "evidence_ids": [owner_rid]}]}

    provider = FakeProvider(capture)
    result = run(mind, provider, person_id=person_a, force=True)
    assert result["ok"] and result["model_calls"] == 1 and not result["has_more"]
    assert owner_rid in seen_records
    assert diary_rid in seen_records
    assert not (noise_ids & set(seen_records))
    assert seed_sid not in seen_records
    assert any("热美式" in item["text"] for item in _card(mind, person_a)["items"])
