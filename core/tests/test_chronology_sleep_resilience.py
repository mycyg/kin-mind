"""Invariants of the chronology, embedding-resilience and memory-sleep modules (synthetic data only)."""

from __future__ import annotations

import json
import math
import sqlite3
from datetime import datetime, timedelta

import pytest

from kin_mind import chronology, embed_resilience, memory_sleep

NOW = "2026-03-10T12:00:00+00:00"
TEXT = "I'll send the report by Friday. The dentist visit is on March 12. 我昨天交了房租。"


def dict_rows(cursor, row):
    return {column[0]: value for column, value in zip(cursor.description, row, strict=True)}


@pytest.fixture(params=[None, sqlite3.Row, dict_rows], ids=["tuple", "Row", "dict"])
def conn(request):
    """Every test runs under each row factory a host connection may carry."""
    connection = sqlite3.connect(":memory:")
    connection.row_factory = request.param
    chronology.ensure_temporal_schema(connection)
    embed_resilience.ensure_embed_resilience_schema(connection)
    memory_sleep.ensure_sleep_schema(connection)
    yield connection
    connection.close()


def select(conn, sql, params=()):
    cursor = conn.cursor()
    cursor.row_factory = None
    return cursor.execute(sql, params).fetchall()


def count(conn, table):
    return select(conn, f"SELECT COUNT(*) FROM {table}")[0][0]


def columns(conn, table):
    return [name for (name,) in select(conn, "SELECT name FROM pragma_table_info(?)", (table,))]


@pytest.mark.parametrize(("ensure", "expected"), [
    (chronology.ensure_temporal_schema, {
        "mind_temporal_facts": ["id", "source_id", "sent_at", "sent_tz", "title", "quote", "state",
                                "event_date", "due_date", "completed_date", "created_at"]}),
    (embed_resilience.ensure_embed_resilience_schema, {
        "mind_extraction_state": ["turn_id", "status", "error", "updated_at"],
        "mind_vector_items": ["item_id", "content", "embedding_json", "dim", "updated_at"]}),
    (memory_sleep.ensure_sleep_schema, {
        "mind_sleep_archive": ["archive_id", "original_id", "content", "source_ids_json", "reason",
                               "merged_into", "archived_at", "expires_at", "restored_at"],
        "mind_sleep_runs": ["run_id", "mode", "examined", "archived", "synthesized",
                            "started_at", "finished_at"]}),
])
def test_schemas_match_the_contract_and_can_be_ensured_twice(ensure, expected):
    fresh = sqlite3.connect(":memory:")
    ensure(fresh)
    ensure(fresh)
    assert {table: columns(fresh, table) for table in expected} == expected
    assert not fresh.in_transaction


# --- Chronology ---------------------------------------------------------------------------------


def fact(**changes):
    return {"title": "Send the report", "quote": "I'll send the report by Friday", "state": "planned",
            "due_date": "2026-03-13", **changes}


def upsert(conn, *facts, source_id="turn-1", **changes):
    return chronology.upsert_temporal_facts(conn, **{
        "source_id": source_id, "sent_at": "2026-03-10T09:00:00+08:00", "sent_tz": "Asia/Shanghai",
        "original_text": TEXT, "facts": list(facts), **changes})


def test_temporal_date_and_source_columns_are_indexed(conn):
    indexed = {name for (name,) in select(
        conn, "SELECT c.name FROM pragma_index_list('mind_temporal_facts') i JOIN pragma_index_info(i.name) c")}
    assert {"source_id", "event_date", "due_date", "completed_date"} <= indexed


def test_valid_fact_keeps_its_dates_apart():
    clean = chronology.validate_temporal_fact(fact(event_date="2026-03-12", confidence=0.4), TEXT)
    assert clean == {"title": "Send the report", "quote": "I'll send the report by Friday", "state": "planned",
                     "event_date": "2026-03-12", "due_date": "2026-03-13", "completed_date": None}


@pytest.mark.parametrize("state", ["planned", "in-progress", "unconfirmed"])
@pytest.mark.parametrize("completed", ["2026-03-09", ""])
def test_only_a_completed_fact_may_carry_a_completion_date(state, completed):
    with pytest.raises(ValueError, match="promise/plan cannot carry completed_date"):
        chronology.validate_temporal_fact(fact(state=state, completed_date=completed), TEXT)


def test_completed_fact_may_carry_or_omit_its_date():
    done = fact(state="completed", completed_date="2026-03-09")
    assert chronology.validate_temporal_fact(done, TEXT)["completed_date"] == "2026-03-09"
    assert chronology.validate_temporal_fact(fact(state="completed"), TEXT)["completed_date"] is None


@pytest.mark.parametrize("quote", [
    "I'll send the report by Monday",  # invented
    "i'll send the report by friday",  # not verbatim
    "", "   ", None, 7,  # "" is a substring of everything, and quotes nothing
])
def test_quote_must_be_verbatim(quote):
    with pytest.raises(ValueError, match="quote"):
        chronology.validate_temporal_fact(fact(quote=quote), TEXT)


@pytest.mark.parametrize("field", ["event_date", "due_date", "completed_date"])
@pytest.mark.parametrize("value", [
    "2026-02-30", "2025-02-29", "2026-13-01", "2026-3-1", "20260301", "2026-W10-1", "2026/03/01",
    "2026-03-01T00:00:00", "2026-03-01\n", " 2026-03-01", "２０２６-03-01", "tomorrow", "", 20260301,
])
def test_dates_must_be_real_and_strictly_formatted(field, value):
    with pytest.raises(ValueError, match=field):
        chronology.validate_temporal_fact(fact(state="completed", **{field: value}), TEXT)


def test_leap_day_is_a_real_date():
    assert chronology.validate_temporal_fact(fact(due_date="2028-02-29"), TEXT)["due_date"] == "2028-02-29"


@pytest.mark.parametrize("changes", [{"state": "done"}, {"state": None}, {"state": ["planned"]}, {"title": " "}])
def test_unknown_state_and_blank_title_are_rejected(changes):
    with pytest.raises(ValueError, match="state|title"):
        chronology.validate_temporal_fact(fact(**changes), TEXT)


@pytest.mark.parametrize(("token", "expected"), [
    ("today", "2026-03-10"), ("tomorrow", "2026-03-11"), ("yesterday", "2026-03-09"),
    ("今天", "2026-03-10"), ("明天", "2026-03-11"), ("后天", "2026-03-12"), ("昨天", "2026-03-09"),
    (" Tomorrow ", "2026-03-11"), ("next week", None), ("", None),
])
def test_relative_tokens(token, expected):
    assert chronology.resolve_relative_date(token, "2026-03-10T09:00:00+08:00", "Asia/Shanghai") == expected


@pytest.mark.parametrize(("sent_tz", "expected"), [
    ("Asia/Shanghai", "2026-03-11"), ("+08:00", "2026-03-11"), ("-05:00", "2026-03-10"),
    ("America/New_York", "2026-03-10"), ("+05:30", "2026-03-11"), ("Z", "2026-03-10"), ("UTC", "2026-03-10"),
])
def test_today_is_the_senders_today(sent_tz, expected):
    assert chronology.resolve_relative_date("today", "2026-03-10T20:00:00Z", sent_tz) == expected


@pytest.mark.parametrize("sent_tz", [
    None, "", "unknown", "Mars/Olympus", "+8", "+0800", "+24:00", "+08:60", "+08:00 ", "UTC+8", "/etc/localtime",
    "../UTC", "America", "localtime", "posixrules", "Factory", "-00:00", 8,
])
def test_an_unknown_zone_resolves_to_nothing(sent_tz):
    assert chronology.resolve_relative_date("today", "2026-03-10T20:00:00Z", sent_tz) is None


def test_resolution_never_reads_the_system_clock(monkeypatch):
    class NoClock(datetime):
        @classmethod
        def now(cls, tz=None):
            raise AssertionError("system clock consulted")
        today = utcnow = now

    monkeypatch.setattr(chronology, "datetime", NoClock)
    assert chronology.resolve_relative_date("明天", "2001-12-31T23:00:00", "Asia/Shanghai") == "2002-01-01"
    assert chronology.resolve_relative_date("today", "2001-12-31T23:00:00", None) is None


def test_relative_date_edges():
    resolve = chronology.resolve_relative_date
    # No offset: wall-clock time where the sender was.
    assert resolve("today", "2026-03-10T23:30:00", "Asia/Shanghai") == "2026-03-10"
    # 2026-03-08 has 23 hours in New York and 2026-11-01 has 25; both are one calendar day.
    assert resolve("tomorrow", "2026-03-07T23:30:00-05:00", "America/New_York") == "2026-03-08"
    assert resolve("tomorrow", "2026-11-01T00:30:00-04:00", "America/New_York") == "2026-11-02"
    assert resolve("today", "not a timestamp", "UTC") is None
    assert resolve("tomorrow", "9999-12-31T12:00:00", "UTC") is None


def test_upsert_stores_all_four_times_and_corrects_in_place(conn):
    [first] = upsert(conn, fact())
    assert (first["source_id"], first["sent_at"], first["sent_tz"], first["due_date"]) == (
        "turn-1", "2026-03-10T09:00:00+08:00", "Asia/Shanghai", "2026-03-13")
    assert first["event_date"] is None and first["completed_date"] is None
    [second] = upsert(conn, fact(state="completed", completed_date="2026-03-12"))
    assert second == {**first, "state": "completed", "completed_date": "2026-03-12"}
    assert chronology.query_temporal_facts(conn) == [second]


def test_upsert_is_all_or_nothing(conn):
    with pytest.raises(ValueError, match="quote"):
        upsert(conn, fact(), fact(title="Invented", quote="never said this"))
    assert count(conn, "mind_temporal_facts") == 0


def test_one_quote_can_carry_several_dated_facts(conn):
    dates = fact(due_date="2026-03-13"), fact(due_date="2026-03-20")
    assert [row["due_date"] for row in upsert(conn, *dates, dates[0])] == ["2026-03-13", "2026-03-20"]
    upsert(conn, *dates)
    assert count(conn, "mind_temporal_facts") == 2


def test_replaying_part_of_a_quote_keeps_the_other_date(conn):
    first, second = fact(), fact(due_date="2026-03-20")
    a, b = upsert(conn, first, second)
    assert upsert(conn, second) == [b]
    assert chronology.query_temporal_facts(conn) == [a, b]
    assert upsert(conn, second, first) == [b, a]
    [done] = upsert(conn, {**second, "state": "completed", "completed_date": "2026-03-19"})
    assert done["id"] == b["id"]
    assert chronology.query_temporal_facts(conn) == [a, done]


def test_query_orders_early_completion_before_a_later_deadline(conn):
    upsert(conn, fact(title="due"), fact(title="done", state="completed",
                                       completed_date="2026-03-09", due_date="2026-03-20"))
    assert [row["title"] for row in chronology.query_temporal_facts(conn)] == ["done", "due"]


def test_supplied_ids_cannot_take_over_another_fact(conn):
    [stored] = upsert(conn, fact(id="1"))
    assert stored["id"] == "1"
    with pytest.raises(ValueError, match="another source"):
        upsert(conn, fact(title="New"), fact(id="1"), source_id="turn-2")
    with pytest.raises(ValueError, match="share the id"):
        upsert(conn, fact(id="2"), fact(id="2", due_date=None))
    assert chronology.query_temporal_facts(conn) == [stored]


@pytest.mark.parametrize("changes", [
    {"source_id": ""}, {"sent_at": "yesterday"}, {"sent_at": None}, {"sent_tz": None}])
def test_upsert_rejects_a_message_without_identity_or_time(conn, changes):
    with pytest.raises(ValueError, match=next(iter(changes))):
        upsert(conn, fact(), **changes)


def test_query_filters(conn):
    upsert(conn,
           fact(title="due", due_date="2026-03-13"),
           fact(title="event", due_date=None, event_date="2026-03-12"),
           fact(title="done", state="completed", due_date=None, completed_date="2026-03-09"),
           fact(title="undated", due_date=None, state="unconfirmed"))
    # Neither of its dates is inside a range that lies between them.
    upsert(conn, fact(title="spans", event_date="2026-03-01", due_date="2026-03-31"), source_id="turn-2")

    def titles(**filters):
        return [row["title"] for row in chronology.query_temporal_facts(conn, **filters)]

    assert titles() == ["spans", "done", "event", "due", "undated"]
    assert titles(date_from="2026-03-12", date_to="2026-03-13") == ["event", "due"]
    assert titles(date_from="2026-03-10", date_to="2026-03-10") == []  # the day it was sent
    assert titles(date_from="2026-03-13") == ["spans", "due"]
    assert titles(date_to="2026-03-09") == ["spans", "done"]
    assert titles(states=["completed", "unconfirmed"]) == ["done", "undated"]
    assert titles(states=[]) == []
    assert titles(source_id="turn-2") == ["spans"]
    assert titles(source_id="turn-1", states=["planned"], date_to="2026-03-12") == ["event"]
    for bad in ({"date_from": "2026-3-1"}, {"date_to": "today"}, {"states": ["done"]}, {"states": "completed"}):
        with pytest.raises(ValueError):
            titles(**bad)


@pytest.mark.parametrize("schema", ["records(id TEXT PRIMARY KEY, data TEXT)", "Records(ID TEXT PRIMARY KEY, data TEXT)"])
def test_deleting_a_source_record_purges_its_facts(conn, schema):
    conn.execute(f"CREATE TABLE {schema}")
    chronology.ensure_temporal_schema(conn)  # `records` appeared after the first call
    chronology.ensure_temporal_schema(conn)
    conn.executemany("INSERT INTO records VALUES(?, '{}')", [("turn-1",), ("turn-10",)])
    upsert(conn, fact(), fact(title="Second"))
    upsert(conn, fact(), source_id="turn-10")
    conn.execute("DELETE FROM records WHERE id='turn-1'")
    assert [row["source_id"] for row in chronology.query_temporal_facts(conn)] == ["turn-10"]


def test_no_trigger_without_a_records_table_that_has_ids(conn):
    conn.execute("CREATE TABLE records(name TEXT)")
    chronology.ensure_temporal_schema(conn)
    assert select(conn, "SELECT name FROM sqlite_master WHERE type='trigger'") == []


def test_erase_temporal_facts(conn):
    for source_id in ("turn-1", "turn-10", "turn-2"):
        upsert(conn, fact(), fact(title="Second"), source_id=source_id)
    assert chronology.erase_temporal_facts(conn, (s for s in ("turn-1", "turn-2", "missing"))) == 4
    assert {row["source_id"] for row in chronology.query_temporal_facts(conn)} == {"turn-10"}
    assert chronology.erase_temporal_facts(conn, []) == 0


# --- Embedding resilience -----------------------------------------------------------------------


def store(conn, **contents):
    for item_id, content in contents.items():
        embed_resilience.store_text_item(conn, item_id, content)


def vectors(conn):
    return {item_id: raw and json.loads(raw) for item_id, raw in select(
        conn, "SELECT item_id,embedding_json FROM mind_vector_items ORDER BY item_id")}


def found(conn, query, **options):
    return [hit["item_id"] for hit in embed_resilience.lexical_fallback_search(conn, query, **options)]


def test_text_without_a_model_is_stored_and_found(conn):
    store(conn, trip="我们下周去东京看樱花", food="ラーメンを食べたい", work="Deploy the Memory service on Friday")
    assert vectors(conn) == {"trip": None, "food": None, "work": None}
    assert found(conn, "什么时候去东京？") == ["trip"]
    assert found(conn, "ラーメン") == ["food"]
    assert found(conn, "memory SERVICE status") == ["work"]
    assert found(conn, "ｍｅｍｏｒｙ") == ["work"]  # full-width input
    assert found(conn, "樱") == ["trip"]  # one character has no bigram
    assert found(conn, "unrelated 天气") == []
    [hit] = embed_resilience.lexical_fallback_search(conn, "樱花")
    assert set(hit) == {"item_id", "content", "score", "mode"}
    assert hit["mode"] == "lexical_fallback" and hit["content"] == "我们下周去东京看樱花" and hit["score"] > 0


def test_tokens():
    tokens = embed_resilience.cjk_and_word_tokens
    assert tokens("Hello, a GPT-4 World 42") == {"hello", "gpt", "world", "42"}
    assert tokens("我喜欢tea，真的") == {"我喜", "喜欢", "tea", "真的"}  # no bigram across a break
    assert tokens("東京タワー・佐々木") == {"東京", "京タ", "タワ", "ワー", "佐々", "々木"}
    assert tokens("茶 a !") == set()


def test_search_ranks_by_overlap_then_boosts_the_whole_phrase(conn):
    store(conn, scattered="tea and also green things", phrase="things: green tea also", partial="tea",
          b_tie="green", a_tie="green")
    # The last three match one token of two equally well, so their ids decide.
    assert found(conn, "green tea") == ["phrase", "scattered", "a_tie", "b_tie", "partial"]
    assert found(conn, "green tea", limit=2) == ["phrase", "scattered"]
    scores = [hit["score"] for hit in embed_resilience.lexical_fallback_search(conn, "green tea")]
    assert scores == sorted(scores, reverse=True)


@pytest.mark.parametrize(("query", "limit"), [("", 10), ("  ", 10), ("tea", 0), ("tea", -1)])
def test_search_with_nothing_to_look_for(conn, query, limit):
    store(conn, a="tea")
    assert found(conn, query, limit=limit) == []


@pytest.mark.parametrize("unusable", [None, [], [math.nan, 1.0], [math.inf], ["x"], [None]])
def test_an_unusable_vector_never_costs_the_text(conn, unusable):
    embed_resilience.store_text_item(conn, "a", "tea", unusable)
    assert select(conn, "SELECT content,embedding_json,dim FROM mind_vector_items") == [("tea", None, None)]


def test_restoring_text_keeps_a_current_vector_and_drops_a_stale_one(conn):
    embed_resilience.store_text_item(conn, "a", "tea", [1, 0.5])
    assert select(conn, "SELECT embedding_json,dim FROM mind_vector_items") == [("[1.0, 0.5]", 2)]
    embed_resilience.store_text_item(conn, "a", "tea")
    assert vectors(conn) == {"a": [1.0, 0.5]}
    embed_resilience.store_text_item(conn, "a", "coffee")
    assert select(conn, "SELECT content,embedding_json,dim FROM mind_vector_items") == [("coffee", None, None)]


def test_only_an_extracted_turn_is_not_retried(conn):
    retry, record = embed_resilience.should_retry_extraction, embed_resilience.record_extraction_status
    assert retry(conn, "t")
    record(conn, "t", "deferred_no_model")
    assert retry(conn, "t")
    record(conn, "t", "failed", "timeout")
    assert retry(conn, "t")
    assert select(conn, "SELECT status,error FROM mind_extraction_state") == [("failed", "timeout")]
    record(conn, "t", "extracted")
    assert not retry(conn, "t")
    assert select(conn, "SELECT status,error FROM mind_extraction_state") == [("extracted", None)]
    assert retry(conn, "other")
    with pytest.raises(ValueError, match="status"):
        record(conn, "t", "skipped")
    assert not retry(conn, "t")


def test_backfill_fills_every_vector_across_batches(conn):
    store(conn, **{f"i{n}": f"text {n}" for n in range(7)})
    embed_resilience.store_text_item(conn, "ready", "has one", [9.0])
    seen = []
    result = embed_resilience.backfill_missing_vectors(
        conn, lambda text: seen.append(text) or [float(len(text)), 1.0], batch_size=3)
    assert result == {"backfilled": 7, "remaining": 0, "failed": 0}
    assert seen == [f"text {n}" for n in range(7)]
    assert vectors(conn) == {**{f"i{n}": [6.0, 1.0] for n in range(7)}, "ready": [9.0]}
    assert {dim for (dim,) in select(conn, "SELECT dim FROM mind_vector_items WHERE item_id<>'ready'")} == {2}


def test_backfill_survives_transient_failures(conn):
    store(conn, **{f"i{n}": f"text {n}" for n in range(6)})
    answers = iter([TimeoutError("busy"), [1.0], None, [], [1.0], [math.nan]])

    def flaky(text):
        answer = next(answers)
        if isinstance(answer, Exception):
            raise answer
        return answer

    result = embed_resilience.backfill_missing_vectors(conn, flaky, batch_size=2)
    assert result == {"backfilled": 2, "remaining": 4, "failed": 4}
    assert [item for item, vector in vectors(conn).items() if vector] == ["i1", "i4"]
    assert embed_resilience.backfill_missing_vectors(conn, lambda text: [1.0]) == {
        "backfilled": 4, "remaining": 0, "failed": 0}


def test_backfill_stops_when_the_embedder_is_down_and_keeps_what_it_has(conn):
    store(conn, **{f"i{n}": f"text {n}" for n in range(10)})
    calls = []

    def dies_after_one(text):
        calls.append(text)
        if len(calls) > 1:
            raise ConnectionError("down")
        return [1.0]

    # The failures span two batches.
    result = embed_resilience.backfill_missing_vectors(conn, dies_after_one, batch_size=3, max_consecutive_failures=3)
    assert result == {"backfilled": 1, "remaining": 9, "failed": 3}
    assert len(calls) == 4
    assert vectors(conn)["i0"] == [1.0]


def test_backfill_never_puts_an_old_vector_on_new_text(conn):
    store(conn, a="old text")

    def edits_meanwhile(text):
        embed_resilience.store_text_item(conn, "a", "new text")
        return [1.0]

    assert embed_resilience.backfill_missing_vectors(conn, edits_meanwhile) == {
        "backfilled": 0, "remaining": 1, "failed": 0}
    assert vectors(conn) == {"a": None}


@pytest.mark.parametrize("options", [{"batch_size": 0}, {"max_consecutive_failures": 0}])
def test_backfill_rejects_limits_that_cannot_work(conn, options):
    with pytest.raises(ValueError):
        embed_resilience.backfill_missing_vectors(conn, lambda text: [1.0], **options)


def test_embedder_status_tells_the_user_what_is_degraded(conn):
    status = embed_resilience.embedder_status
    assert status(conn, embedder_available=True) == {
        "mode": "hybrid", "missing_vectors": 0, "degraded": False, "notice": None}
    store(conn, a="tea", b="coffee")
    down = status(conn, embedder_available=False, last_error="HTTP 503\n  upstream " + "x" * 5000)
    assert (down["mode"], down["missing_vectors"], down["degraded"]) == ("lexical_fallback", 2, True)
    assert "keywords only" in down["notice"] and "HTTP 503 upstream" in down["notice"]
    assert len(down["notice"]) < 500 and "\n" not in down["notice"]
    catching_up = status(conn, embedder_available=True)
    assert (catching_up["mode"], catching_up["degraded"]) == ("hybrid", True)
    assert "2 saved memories" in catching_up["notice"]


def test_erase_vector_items(conn):
    store(conn, a="tea", ab="tea", b="tea")
    assert embed_resilience.erase_vector_items(conn, iter(["a", "b", "missing"])) == 2
    assert found(conn, "tea") == ["ab"]
    assert embed_resilience.erase_vector_items(conn, []) == 0


# --- Memory sleep -------------------------------------------------------------------------------


def item(item_id, content=None, **changes):
    return {"id": item_id, "content": content or f"memory {item_id}", "source_ids": [f"src-{item_id}"],
            "sent_at": None, "importance": 0.5, "access_count": 0, "durability": "permanent",
            "expires_at": None, "embedding": None, **changes}


def at(cosine):
    """A unit vector whose cosine with `at(1.0)` is `cosine`."""
    return [cosine, math.sqrt(1 - cosine * cosine)]


def preview(conn, *items, **options):
    return memory_sleep.preview_sleep_cycle(conn, items, **{"now_iso": NOW, **options})


def run(conn, *items, **options):
    return memory_sleep.run_sleep_cycle(conn, items, **{"now_iso": NOW, **options})


def moves(plan):
    return {entry["original_id"]: (entry["reason"], entry["merged_into"]) for entry in plan["archive_proposed"]}


def test_expired_temporary_items_are_archived(conn):
    plan = preview(
        conn,
        item("past", durability="temporary", expires_at="2026-03-09T00:00:00Z"),
        item("exactly-now", durability="temporary", expires_at=NOW),
        # 19:59 in Shanghai is 11:59 UTC: already past, though the text sorts after `now_iso`.
        item("past-elsewhere", durability="temporary", expires_at="2026-03-10T19:59:00+08:00"),
        # 08:00 in New York is 12:00 UTC or later: not yet, though the text sorts before it.
        item("future-elsewhere", durability="temporary", expires_at="2026-03-10T08:01:00-04:00"),
        item("future", durability="temporary", expires_at="2026-03-11T00:00:00Z"),
        item("open-ended", durability="temporary"),
        item("unreadable", durability="temporary", expires_at="soon"),
        item("permanent", expires_at="2026-03-01T00:00:00Z"),
    )
    assert moves(plan) == dict.fromkeys(["past", "exactly-now", "past-elsewhere"], ("expired", None))
    assert plan["kept_ids"] == ["future-elsewhere", "future", "open-ended", "unreadable", "permanent"]
    assert plan["examined"] == 8


def test_exact_duplicates_keep_the_highest_ranked(conn):
    plan = preview(
        conn,
        item("low", "Likes  green TEA ", importance=0.1, access_count=99),
        item("read-less", "likes green tea", importance=0.9, access_count=1),
        item("id-a", "likes green tea", importance=0.9, access_count=5),
        item("id-b", "likes green tea\n", importance=0.9, access_count=5),
        item("other", "likes black tea"),
    )
    assert plan["kept_ids"] == ["id-b", "other"]
    assert moves(plan) == dict.fromkeys(["low", "read-less", "id-a"], ("exact_duplicate", "id-b"))


def test_same_words_on_different_days_are_different_memories(conn):
    same = {"content": "Went for a run", "embedding": [1.0, 0.0]}
    plan = preview(
        conn,
        item("mon", sent_at="2026-03-02T08:00:00+08:00", **same),
        item("mon-again", sent_at="2026-03-02T21:00:00+08:00", **same),
        item("tue", sent_at="2026-03-03T08:00:00+08:00", **same),
        item("undated", **same),
        item("unreadable", sent_at="last spring", **same),
    )
    assert moves(plan) == {"mon": ("exact_duplicate", "mon-again")}
    assert plan["kept_ids"] == ["mon-again", "tue", "undated", "unreadable"]


def test_near_duplicates_merge_into_the_best_survivor(conn):
    plan = preview(
        conn,
        item("weak", embedding=at(0.97), importance=0.2),
        item("best", embedding=[3.0, 0.0], importance=0.9),  # length does not matter
        item("boundary", embedding=at(0.95)),
        item("below", embedding=at(0.9499)),
        item("other-dimension", embedding=[1.0, 0.0, 0.0]),
        item("zero", embedding=[0.0, 0.0]),
        item("no-vector"),
        item("another-day", embedding=[1.0, 0.0], sent_at="2026-03-02T08:00:00Z"),
    )
    assert moves(plan) == dict.fromkeys(["weak", "boundary"], ("near_duplicate", "best"))
    assert plan["kept_ids"] == ["best", "below", "other-dimension", "zero", "no-vector", "another-day"]


def test_near_duplicates_do_not_chain(conn):
    def turned(degrees):
        return [math.cos(math.radians(degrees)), math.sin(math.radians(degrees))]

    # Neighbours are 15 degrees apart (cosine 0.966), the ends 30 (cosine 0.866).
    plan = preview(conn, item("a", embedding=turned(0), importance=0.9), item("b", embedding=turned(15)),
                   item("c", embedding=turned(30), importance=0.1))
    assert moves(plan) == {"b": ("near_duplicate", "a")}


def test_merged_into_always_names_a_kept_memory(conn):
    plan = preview(
        conn,
        item("copy", "Likes tea", importance=0.1),
        item("middle", "likes tea", importance=0.5, embedding=at(0.99)),
        item("top", "Really likes tea", importance=0.9, embedding=at(1.0)),
    )
    assert moves(plan) == {"copy": ("exact_duplicate", "top"), "middle": ("near_duplicate", "top")}


@pytest.mark.parametrize("vectors", [{}, {"embedding": [1.0, 0.0]}], ids=["exact", "near"])
def test_unexpired_items_are_ranked_by_importance_regardless_of_lifetime(conn, vectors):
    text = (lambda n: f"wording {n}") if vectors else (lambda n: "same wording")
    soon = {"durability": "temporary", "expires_at": "2026-03-11T00:00:00Z", **vectors}
    later = {"durability": "temporary", "expires_at": "2026-04-11T00:00:00Z", **vectors}
    plan = preview(
        conn,
        item("soon", text(1), importance=0.9, **soon),
        item("later", text(2), importance=0.5, **later),
        item("permanent", text(3), importance=0.1, **vectors),
        item("soon-too", text(4), importance=0.0, **soon),
    )
    assert plan["kept_ids"] == ["soon"]
    reason = "near_duplicate" if vectors else "exact_duplicate"
    assert moves(plan) == dict.fromkeys(["later", "permanent", "soon-too"], (reason, "soon"))
    # An expired item is gone before duplicates are looked for, so it cannot be a survivor.
    plan = preview(conn, item("soon", text(1), importance=0.9, **soon), item("permanent", text(2), **vectors),
                   now_iso="2026-03-12T00:00:00Z")
    assert moves(plan) == {"soon": ("expired", None)}


def test_synthesis_keeps_every_source_and_archives_nothing(conn):
    asked = []

    def synthesize(cluster):
        asked.append([(member["id"], member["sent_at"]) for member in cluster])
        return {"content": "Drinks tea every morning", "durability": "permanent",
                "source_ids": ["invented"], "member_ids": ["invented"]}

    items = [
        item("a", embedding=at(1.0), importance=0.9, source_ids=["s1", "s2"], sent_at="2026-03-01T08:00:00Z"),
        item("b", embedding=at(0.80), importance=0.8, source_ids=["s2", "s3"], sent_at="2026-03-02T08:00:00Z"),
        item("c", embedding=at(0.75), importance=0.7, source_ids=["s4"], sent_at="2026-03-03T08:00:00Z"),
        item("unrelated", embedding=at(0.10)),
        item("no-vector"),
    ]
    result = run(conn, *items, synthesize_fn=synthesize)
    assert result["synthesis_proposed"] == [{
        "content": "Drinks tea every morning", "durability": "permanent",
        "source_ids": ["s1", "s2", "s3", "s4"], "member_ids": ["a", "b", "c"]}]
    assert asked == [[("a", "2026-03-01T08:00:00Z"), ("b", "2026-03-02T08:00:00Z"), ("c", "2026-03-03T08:00:00Z")]]
    assert result["kept_ids"] == [entry["id"] for entry in items]
    assert (result["archived"], result["synthesized"]) == (0, 1)
    assert count(conn, "mind_sleep_archive") == 0
    assert preview(conn, *items)["synthesis_proposed"] == []


def test_synthesis_only_sees_what_is_left_after_merging(conn):
    seen = []
    preview(conn, item("a", embedding=at(1.0), importance=0.9), item("near", embedding=at(0.99)),
            item("related", embedding=at(0.8)), synthesize_fn=lambda c: seen.append([m["id"] for m in c]))
    assert seen == [["a", "related"]]


def test_synthesis_batches_are_bounded(conn):
    size = 45
    # Unit vectors that all have cosine 0.8 with one another.
    items = [item(f"m{n:02}", embedding=[math.sqrt(0.8), *(math.sqrt(0.2) * (k == n) for k in range(size))])
             for n in range(size)]

    def sizes(**options):
        batches = []
        preview(conn, *items, synthesize_fn=lambda c: batches.append([m["id"] for m in c]), **options)
        assert len({member for batch in batches for member in batch}) == sum(map(len, batches))
        return [len(batch) for batch in batches]

    assert sizes() == [20, 20, 5]
    assert sizes(llm_batch_size=22) == [22, 22]  # a single leftover has nothing to join


@pytest.mark.parametrize("answer", [None, {}, {"content": "  "}, "text", RuntimeError("model down")])
def test_a_declined_or_failed_synthesis_does_not_stop_the_cycle(conn, answer):
    calls = []

    def synthesize(cluster):
        calls.append([member["id"] for member in cluster])
        if isinstance(answer, Exception):
            raise answer
        return answer

    result = run(conn, item("a", "same", importance=0.9, embedding=at(1.0)), item("b", "same"),
                 item("c", embedding=at(0.8)), synthesize_fn=synthesize)
    assert calls == [["a", "c"]]
    assert result["synthesis_proposed"] == []
    assert result["archived"] == 1


@pytest.mark.parametrize(("durabilities", "expected"), [
    (("temporary", "temporary"), "temporary"), (("temporary", "permanent"), "permanent")])
def test_synthesis_durability_falls_back_to_the_members(conn, durabilities, expected):
    items = [item(str(n), embedding=at(cosine), durability=durability)
             for n, (cosine, durability) in enumerate(zip((1.0, 0.8), durabilities, strict=True))]
    [proposal] = preview(conn, *items, synthesize_fn=lambda c: {"content": "x", "durability": "forever"})[
        "synthesis_proposed"]
    assert proposal["durability"] == expected


def busy_night():
    return [
        item("gone", durability="temporary", expires_at="2026-03-01T00:00:00Z"),
        item("dup", "Likes tea", importance=0.1), item("keep", "likes tea", embedding=at(1.0)),
        item("near", embedding=at(0.97), importance=0.2), item("related", embedding=at(0.8)),
    ]


def test_preview_changes_nothing_and_predicts_the_run(conn):
    run(conn, item("x", "one"), item("y", "one"))
    conn.commit()
    before, writes, items = list(conn.iterdump()), conn.total_changes, busy_night()
    options = {"synthesize_fn": lambda cluster: {"content": "Tea person", "durability": "permanent"}}
    plan = preview(conn, *items, **options)
    assert set(plan) == {"examined", "archive_proposed", "synthesis_proposed", "kept_ids"}
    assert plan["archive_proposed"] and plan["synthesis_proposed"]
    assert list(conn.iterdump()) == before and conn.total_changes == writes and not conn.in_transaction
    assert items == busy_night()

    result = run(conn, *items, **options)
    for entry in result["archive_proposed"]:
        del entry["archive_id"]
    assert {key: result[key] for key in plan} == plan


def test_preview_works_on_a_read_only_database_without_the_schema(tmp_path):
    path = tmp_path / "memory.sqlite3"
    sqlite3.connect(path).close()
    readonly = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
    assert moves(preview(readonly, *busy_night())).keys() == {"gone", "dup", "near"}


def test_run_archives_and_logs(conn):
    result = run(conn, *busy_night())
    rows = select(conn, "SELECT archive_id,original_id,content,source_ids_json,reason,merged_into,archived_at,"
                        "expires_at,restored_at FROM mind_sleep_archive ORDER BY original_id")
    kept_until = "2026-04-09T12:00:00+00:00"  # 30 days
    assert [row[1:] for row in rows] == [
        ("dup", "Likes tea", '["src-dup"]', "exact_duplicate", "keep", NOW, kept_until, None),
        ("gone", "memory gone", '["src-gone"]', "expired", None, NOW, kept_until, None),
        ("near", "memory near", '["src-near"]', "near_duplicate", "keep", NOW, kept_until, None),
    ]
    assert {entry["archive_id"] for entry in result["archive_proposed"]} == {row[0] for row in rows}
    [(run_id, *counts, started, finished)] = select(
        conn, "SELECT run_id,mode,examined,archived,synthesized,started_at,finished_at FROM mind_sleep_runs")
    assert run_id == result["run_id"] and counts == ["run", 5, 3, 0]
    assert started == NOW and timedelta(0) <= datetime.fromisoformat(finished) - datetime.fromisoformat(started)


def test_retention_is_configurable(conn):
    run(conn, item("a", "same"), item("b", "same"), retention_days=7)
    assert select(conn, "SELECT expires_at FROM mind_sleep_archive") == [("2026-03-17T12:00:00+00:00",)]


def test_a_repeated_run_does_not_archive_twice(conn):
    first, second = run(conn, *busy_night()), run(conn, *busy_night())
    assert (first["archived"], second["archived"]) == (3, 0)
    assert first["archive_proposed"] == second["archive_proposed"]
    assert count(conn, "mind_sleep_archive") == 3 and count(conn, "mind_sleep_runs") == 2
    # Once the first copies may be dropped, the items get a full new retention period.
    assert run(conn, *busy_night(), now_iso="2026-04-09T12:00:00Z")["archived"] == 3


@pytest.mark.parametrize(("items", "options"), [
    ([item("a"), item("a")], {}), ([{"content": "no id"}], {}), ([item("a", source_ids="turn-1")], {}),
    ([], {"similarity_threshold": 0}), ([], {"llm_batch_size": 1}), ([], {"now_iso": "tonight"}),
    ([], {"retention_days": -1}),
])
def test_bad_input_is_refused_before_anything_is_written(conn, items, options):
    with pytest.raises(ValueError):
        run(conn, *items, **options)
    assert count(conn, "mind_sleep_runs") == 0


def test_restore_returns_the_item_once(conn):
    result = run(conn, item("dup", "Likes tea", importance=0.1, source_ids=["s1", "s2"]), item("keep", "likes tea"),
                 now_iso=None)
    [(archived_at,)] = select(conn, "SELECT started_at FROM mind_sleep_runs")
    [entry] = result["archive_proposed"]
    restored = memory_sleep.restore_archived(conn, entry["archive_id"])
    assert restored.pop("restored_at") is not None
    assert restored == {"archive_id": entry["archive_id"], "id": "dup", "content": "Likes tea",
                        "source_ids": ["s1", "s2"], "reason": "exact_duplicate", "merged_into": "keep",
                        "archived_at": archived_at}
    [(marked,)] = select(conn, "SELECT restored_at FROM mind_sleep_archive")
    assert marked
    assert memory_sleep.restore_archived(conn, entry["archive_id"]) is None
    assert memory_sleep.restore_archived(conn, "missing") is None


def test_expired_archive_cannot_be_restored(conn):
    result = run(conn, item("a", "same"), item("b", "same"), now_iso=None, retention_days=0)
    assert memory_sleep.restore_archived(conn, result["archive_proposed"][0]["archive_id"]) is None
    assert select(conn, "SELECT restored_at FROM mind_sleep_archive") == [(None,)]


def test_new_archive_sources_and_merge_target_survive_repeated_runs(conn):
    def archive(sources, target):
        result = run(conn, item("dup", "same", importance=0.1, source_ids=sources),
                     item(target, "same"), now_iso=None)
        return result["archive_proposed"][0]["archive_id"]

    old = archive(["s1"], "first")
    updated = archive(["s1", "s2"], "first")
    moved = archive(["s1", "s2"], "second")
    assert len({old, updated, moved}) == 3
    restored = memory_sleep.restore_archived(conn, moved)
    assert restored["source_ids"] == ["s1", "s2"] and restored["merged_into"] == "second"
    assert memory_sleep.erase_sleep_records(conn, ["s2"]) == 2
    assert select(conn, "SELECT archive_id FROM mind_sleep_archive") == [(old,)]


def test_erase_purges_every_derived_archive(conn):
    old = {"durability": "temporary", "expires_at": "2026-03-01T00:00:00Z"}
    result = run(
        conn,
        item("shared", source_ids=["turn-1", "turn-2"], **old),
        item("only", source_ids=["turn-1"], **old),
        item("by-id", source_ids=["turn-3"], **old),
        item("lookalike", source_ids=["turn-10"], **old),
        item("no-sources", source_ids=[], **old),
        now_iso=None,
    )
    assert memory_sleep.restore_archived(conn, result["archive_proposed"][0]["archive_id"])
    assert memory_sleep.erase_sleep_records(conn, iter(["turn-1", "by-id"])) == 3
    assert select(conn, "SELECT original_id FROM mind_sleep_archive ORDER BY 1") == [("lookalike",), ("no-sources",)]
    assert memory_sleep.erase_sleep_records(conn, []) == 0


# --- Transactions, across the modules -----------------------------------------------------------


@pytest.mark.parametrize("erase", [
    chronology.erase_temporal_facts, embed_resilience.erase_vector_items, memory_sleep.erase_sleep_records])
def test_erasing_refuses_a_bare_string(conn, erase):
    with pytest.raises(TypeError):
        erase(conn, "turn-1")


def write_everywhere(conn):
    upsert(conn, fact())
    store(conn, a="tea")
    embed_resilience.record_extraction_status(conn, "t", "extracted")
    embed_resilience.backfill_missing_vectors(conn, lambda text: [1.0])
    memory_sleep.run_sleep_cycle(conn, [item("a", "same"), item("b", "same")], now_iso=NOW)


TABLES = ("mind_temporal_facts", "mind_vector_items", "mind_extraction_state", "mind_sleep_archive", "mind_sleep_runs")


@pytest.mark.parametrize("mode", [{}, {"isolation_level": None}, {"autocommit": True}], ids=str)
def test_writes_are_durable_without_a_transaction(tmp_path, mode):
    path = tmp_path / "memory.sqlite3"
    writer = sqlite3.connect(path, **mode)
    for ensure in (chronology.ensure_temporal_schema, embed_resilience.ensure_embed_resilience_schema,
                   memory_sleep.ensure_sleep_schema):
        ensure(writer)
    write_everywhere(writer)
    assert not writer.in_transaction
    writer.close()
    assert [count(sqlite3.connect(path), table) for table in TABLES] == [1] * 5


def test_writes_stay_inside_the_callers_transaction(conn):
    conn.execute("BEGIN")
    write_everywhere(conn)
    upsert(conn, fact(id="1"), source_id="turn-2")
    with pytest.raises(ValueError, match="another source"):  # undoes itself, not the caller's work
        upsert(conn, fact(title="New"), fact(id="1"), source_id="turn-3")
    assert conn.in_transaction
    assert [count(conn, table) for table in TABLES] == [2, 1, 1, 1, 1]
    conn.rollback()
    assert [count(conn, table) for table in TABLES] == [0] * 5


def test_a_failed_run_leaves_no_half_written_archive(conn):
    conn.execute("DROP TABLE mind_sleep_runs")
    with pytest.raises(sqlite3.OperationalError):
        run(conn, *busy_night())
    assert count(conn, "mind_sleep_archive") == 0 and not conn.in_transaction


# --- Core integration ---------------------------------------------------------------------------


@pytest.mark.parametrize("with_mind", [False, True])
def test_erasure_counts_then_purges_matching_copies(tmp_path, with_mind):
    from eventmem.core import Engine
    from eventmem.core.models import Scope
    from kin_mind import erasure
    from kin_mind.state import Mind

    engine = Engine(tmp_path)
    if with_mind:
        Mind(engine, Scope())
    with engine.db.connect(write=True) as conn:
        assert bool(columns(conn, "mind_state")) == with_mind
        chronology.ensure_temporal_schema(conn)
        embed_resilience.ensure_embed_resilience_schema(conn)
        memory_sleep.ensure_sleep_schema(conn)
        upsert(conn, fact())
        upsert(conn, fact(), source_id="turn-10")
        store(conn, a="tea", other="coffee")
        old = {"durability": "temporary", "expires_at": NOW}
        run(conn, item("a", **old), item("derived", source_ids=["turn-1"], **old),
            item("other", source_ids=["turn-10"], **old))

    expected = {"mind_temporal_facts": 1, "mind_vector_items": 1, "mind_sleep_archive": 2}
    with engine.db.connect() as conn:
        before = conn.total_changes
        assert erasure.erase(conn, ["a"], ["turn-1"], NOW, write=False) == expected
        assert conn.total_changes == before
    with engine.db.connect(write=True) as conn:
        assert erasure.erase(conn, ["a"], ["turn-1"], NOW, write=True) == expected
    with engine.db.connect() as conn:
        assert select(conn, "SELECT source_id FROM mind_temporal_facts") == [("turn-10",)]
        assert select(conn, "SELECT item_id FROM mind_vector_items") == [("other",)]
        assert select(conn, "SELECT original_id FROM mind_sleep_archive") == [("other",)]


def test_compact_creates_schemas_only_on_apply(tmp_path):
    from eventmem.core import Engine
    from eventmem.core.models import Scope
    from kin_mind.maintenance import compact_db
    from kin_mind.state import Mind

    mind = Mind(Engine(tmp_path), Scope())
    compact_db(mind, dry_run=True)
    with mind.engine.db.connect() as conn:
        assert not any(columns(conn, table) for table in TABLES)
    for _ in range(2):
        report = compact_db(mind)
        assert report["before"]["rows"] == report["after"]["rows"]
        with mind.engine.db.connect() as conn:
            assert all(columns(conn, table) for table in TABLES)


def test_resident_memory_actions(tmp_path):
    from io import StringIO

    from eventmem.core import Engine
    from eventmem.core.models import RecordInput, Scope
    from kin_mind import host

    scope = Scope(persona="synthetic")
    config = {"root": str(tmp_path), "scope": scope.model_dump()}

    def call(action, **args):
        assert action in host.RESIDENT_ACTIONS
        output = StringIO()
        host.serve(config, StringIO(json.dumps({"id": 1, "action": action, "args": args})), output)
        reply = json.loads(output.getvalue())
        assert reply["ok"], reply
        return reply["result"]

    assert call("memory-sleep-preview")["examined"] == 0
    assert not (tmp_path / "memory.sqlite3").exists()
    engine = Engine(tmp_path)
    for key, target in [("first", scope), ("second", scope), ("elsewhere", Scope())]:
        engine.add_record(RecordInput(scope=target, kind="fact", content="synthetic note", valid_from=NOW), key)
    plan = call("memory-sleep-preview")
    assert plan["examined"] == 2
    assert [entry["reason"] for entry in plan["archive_proposed"]] == ["exact_duplicate"]
    with engine.db.connect() as conn:
        assert not columns(conn, "mind_sleep_archive") and not columns(conn, "mind_sleep_runs")
    result = call("memory-sleep-run")
    assert result["archived"] == 1 and result["kept_ids"] == plan["kept_ids"]
    archive_id = result["archive_proposed"][0]["archive_id"]
    restored = call("memory-sleep-restore", archive_id=archive_id)["restored"]
    assert restored["id"] == plan["archive_proposed"][0]["original_id"]
    assert restored["content"] == "synthetic note"
    assert call("memory-sleep-restore", archive_id=archive_id) == {"restored": None}

    assert call("embed-status")["mode"] == "lexical_fallback"
    facts = call("temporal-facts-upsert", source_id="turn-1", sent_at=NOW, sent_tz="UTC",
                 original_text=TEXT, facts=[fact()])
    assert len(facts) == 1 and facts[0]["quote"] == fact()["quote"]
    assert call("temporal-facts-query", source_id="turn-1", states=["planned"]) == facts
    assert call("temporal-facts-query", date_to="2026-03-12") == []


def test_sleep_uses_current_node_vectors_only(tmp_path):
    from array import array

    from eventmem.core import Engine
    from eventmem.core.models import Scope
    from kin_mind import host, recall_admission
    from kin_mind.memory import MemoryContinuity
    from kin_mind.state import Mind

    engine, scope = Engine(tmp_path), Scope()
    MemoryContinuity(Mind(engine, scope))
    recall_admission.ensure(engine)
    engine.settings("models", {"embedding": {"model": "local", "dimensions": 2}})
    with engine.db.connect(write=True) as conn:
        for identifier, revision in [("first", 1), ("second", 1), ("stale", 2)]:
            node = item(identifier, revision=revision)
            conn.execute("INSERT INTO mind_memory_nodes VALUES(?,?,?,?,?,?)",
                         (identifier, scope.key(), "topic", revision, NOW, json.dumps(node)))
            conn.execute("INSERT INTO mind_recall_vectors VALUES(?,?,?,?,?)",
                         (scope.key(), f"rev:local:2:{identifier}:1", identifier, 0, array("f", [1, 0]).tobytes()))
    report = host.dispatch({"root": str(tmp_path)}, "memory-sleep-preview", {})
    assert report["examined"] == 3 and "stale" in report["kept_ids"]
    assert [entry["reason"] for entry in report["archive_proposed"]] == ["near_duplicate"]


def test_embed_status_uses_local_health_and_survives_missing_dependency(tmp_path, monkeypatch):
    from kin_mind import host, operational_status

    config = {"root": str(tmp_path)}
    monkeypatch.setattr(operational_status, "embedding_service", lambda *_: {"ours": True, "loaded": True})
    assert host.dispatch(config, "embed-status", {})["mode"] == "hybrid"

    def unavailable(*args):
        raise ModuleNotFoundError

    monkeypatch.setattr(operational_status, "embedding_service", unavailable)
    status = host.dispatch(config, "embed-status", {})
    assert status["mode"] == "lexical_fallback" and "ModuleNotFoundError" in status["notice"]
