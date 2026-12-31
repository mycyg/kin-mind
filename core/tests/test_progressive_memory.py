import json

from eventmem.core import Engine
from eventmem.core.models import RecordInput, Scope
from eventmem.core.organize import resolve_family_title
from kin_mind import host
from kin_mind.memory import MemoryContinuity
from kin_mind.state import Mind


def test_preview_page(tmp_path):
    engine = Engine(tmp_path)
    for i, event in enumerate(["message", "diary", "archive-memory", "tool", "internal-review"]):
        engine.add_record(RecordInput(kind="fact", content="synthetic rain " * 50,
                                      attributes={"host_event": event}), str(i))
    for i, content in enumerate(["Fetched https://example.invalid/ External web content follows",
                                 "## Memory Writing Agent: synthetic", "内部探索选题事件，不是对话"]):
        engine.add_record(RecordInput(kind="fact", content=content), f"noise{i}")
    plan = host.dispatch({"root": str(tmp_path)}, "memory-sleep-preview",
                         dict(limit=1, max_content_chars=80, include_kept_ids=False))
    assert plan["examined"] == 3 and plan["kept_count"] == 1 and not plan["kept_ids"]
    assert plan["archive_total"] == 2 and plan["has_more"]
    entry, = plan["archive_proposed"]
    assert entry["truncated"] and len(entry["content"]) <= 80


def test_title_priority():
    records = {
        1: {"kind": "observation", "title": "Observation"},
        2: {"kind": "episode", "title": "Episode"},
        3: {"content": "file.py"},
    }
    assert resolve_family_title(records, records) == "Episode"
    for rid, topic in enumerate(["Morning", "Evening", "Evening"], 1):
        records[rid]["attributes"] = {"topic": topic}
    assert resolve_family_title(records, records) == "Evening"
    assert not resolve_family_title({1: {"content": "{}"}, 2: {"content": "file.py"}}, [1, 2])


def test_title_repair(tmp_path):
    engine = Engine(tmp_path)
    assert resolve_family_title({1: {"content": "file.py"}, 2: {"content": "Rain. Wind"}}, [1, 2]) == "Rain"
    ids = [engine.add_record(RecordInput(kind="fact", title=t, content="synthetic " + t), t)["id"]
           for t in ("Message", "Rain")]
    raw = json.dumps({"title": "Topic", "members": ids})
    with engine.db.connect(write=True) as conn:
        conn.execute("INSERT INTO families VALUES('f',?,'family','candidate',1,?)", (Scope().key(), raw))
        conn.execute("INSERT INTO family_revisions VALUES('f',1,?)", (raw,))
    for expected in (1, 0):
        assert host.dispatch({"root": str(tmp_path)}, "repair-topic-titles", {})["updated"] == expected
    with engine.db.connect() as conn:
        assert json.loads(conn.execute("SELECT data FROM family_revisions").fetchone()[0])["title"] == "Rain"


def test_event_pages(tmp_path):
    engine = Engine(tmp_path)
    graph = MemoryContinuity(Mind(engine, Scope())).graph
    with engine.db.connect(write=True) as conn:
        for key in ("a", "b", "share_test", "z"):
            graph._put(conn, dict(id=key, kind="event", title="rain", text="rain", evidence=[],
                                  **({"operation": "delivery"} if key == "z" else {})))
    for query in ("", "rain"):
        args = dict(query=query, kind="event", hops=0, limit=1, exclude_runtime_events=True)
        first = graph.read(**args)
        assert first["cursor"] == 1 and first["nodes"][0]["id"] == "b"
        assert graph.read(cursor=1, **args)["nodes"][0]["id"] == "a"
