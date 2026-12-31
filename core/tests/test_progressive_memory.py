import json

from eventmem.core import Engine
from eventmem.core.db import dumps
from eventmem.core.models import RecordInput, Scope, SourceInput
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
    last = host.dispatch({"root": str(tmp_path)}, "memory-sleep-preview", dict(offset=1, limit=1))
    assert last["offset"] == last["limit"] == 1 and not last["has_more"]
    assert last["archive_proposed"][0]["original_id"] != entry["original_id"]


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
        for key, kind in (("a", "event"), ("b", "event"), ("share_test", "event"), ("z", "event"),
                          ("runtime_abc:artifact", "artifact"), ("work_def", "work")):
            graph._put(conn, dict(id=key, kind=kind, title="rain", text="rain", evidence=[],
                                  **({"operation": "delivery"} if key == "z" else {})))
    assert [n["id"] for n in graph.read(hops=0, limit=10, exclude_runtime_events=True)["nodes"]] == ["b", "a"]
    for query in ("", "rain"):
        args = dict(query=query, kind="event", hops=0, limit=1, exclude_runtime_events=True)
        first = graph.read(**args)
        assert first["cursor"] == 1 and first["nodes"][0]["id"] == "b"
        assert graph.read(cursor=1, **args)["nodes"][0]["id"] == "a"


def test_semantic_pages_after_runtime_burst(tmp_path):
    engine = Engine(tmp_path)
    graph = MemoryContinuity(Mind(engine, Scope())).graph
    sid = engine.receive(SourceInput(namespace="synthetic", key="sky", text="rain", extract=False))["id"]
    with engine.db.connect(write=True) as conn:
        proof = graph.proof(conn, [sid])
        for i in range(46):
            graph._put(conn, dict(id=f"graph_rain_{i:02}", kind="event", occurred_at="2025-01-01T00:00:00Z",
                                  title="rain", text=f"rain {i}", evidence=proof, source_ids=[sid]))
        at = "2026-01-01T00:00:00Z"
        conn.executemany("INSERT INTO mind_graph_nodes VALUES(?,?,?,?,?,?,?,?)", (
            (str(i), Scope().key(), "event", 1, at, at, "active",
             dumps(dict(id=str(i), kind="event", occurred_at=at, operation="delivery", state="active",
                        title="delivery", text="", revision=1, evidence=[]))) for i in range(12001)))
    for offset, count, cursor in [(0, 20, 20), (20, 20, 40), (40, 6, None)]:
        page = graph.read(kind="event", limit=20, cursor=offset, exclude_runtime_events=True)
        assert page["cursor"] == cursor
        assert [n["id"] for n in page["nodes"]] == [f"graph_rain_{45-i:02}" for i in range(offset, offset + count)]
        assert all(not n["needs_review"] for n in page["nodes"])


def test_repair_preserves_titles_and_revisions(tmp_path):
    engine = Engine(tmp_path)
    title = '雨后 "Rain"'
    rid = engine.add_record(RecordInput(kind="fact", content="rain", title=title), "rain")["id"]
    with engine.db.connect(write=True) as conn:
        for fid, name, members in [("f", "Topic", [rid]), ("g", "Valid", [rid]), ("h", "", None)]:
            raw = json.dumps(dict(title=name, members=members, id=fid))
            conn.execute("INSERT INTO families VALUES(?,?,'family','candidate',2,?)", (fid, Scope().key(), raw))
            conn.execute("INSERT INTO family_revisions VALUES(?,2,?)", (fid, raw))
        conn.execute("INSERT INTO families VALUES('empty',?,'family','candidate',1,'')", (Scope().key(),))
        conn.execute("INSERT INTO family_revisions VALUES('f',1,?)", (dumps({"title": "Earlier"}),))
    assert host.dispatch({"root": str(tmp_path)}, "repair-topic-titles", {}) == dict(scanned=2, updated=1, unresolvable=1)
    with engine.db.connect() as conn:
        expected = dumps(dict(id="f", title=title, members=[rid]))
        assert conn.execute("SELECT data FROM families WHERE id='f'").fetchone()[0] == expected
        assert conn.execute("SELECT data FROM family_revisions WHERE id='f' ORDER BY revision DESC").fetchone()[0] == expected
        assert dict(conn.execute("SELECT id,json_extract(data,'$.title') FROM family_revisions WHERE revision=1 OR id='g'")) == {"f": "Earlier", "g": "Valid"}
    assert not resolve_family_title({1: None, 2: {"attributes": [], "content": "Topic."}}, [1, 2])


def test_maintenance_wakes_installed_organizer(tmp_path, monkeypatch):
    import sys
    from types import ModuleType
    from eventmem.core.jobs import Worker

    engine = Engine(tmp_path)
    monkeypatch.setitem(sys.modules, "igraph", ModuleType("igraph"))
    with engine.db.connect(write=True) as conn:
        conn.executemany("INSERT INTO jobs(id,kind,unique_key,payload,state,available,error,created_at,updated_at) "
                         "VALUES(?, 'organize', ?, '{}','waiting_config',0,?,'','')",
                         [(e, e, e) for e in ("ModuleNotFoundError", "ImportError", "NotConfigured")])
    Worker(engine).schedule_maintenance()
    with engine.db.connect() as conn:
        rows = {i: (state, error, available > 0) for i, state, error, available in
                conn.execute("SELECT id,state,error,available FROM jobs WHERE kind='organize'")}
    assert rows["ModuleNotFoundError"] == rows["ImportError"] == ("pending", None, True)
    assert rows["NotConfigured"] == ("waiting_config", "NotConfigured", False)


def test_dirty_family_titles(tmp_path):
    from eventmem.core.organize import repair_placeholder_family_titles
    engine = Engine(tmp_path)
    rid = engine.add_record(RecordInput(kind="fact", title="雨后散步", content="rain"), "rain")["id"]
    bad = ["[图片] /tmp/mock", "甲：[语音]", "附录 C:\\mock\\x", '{"text":null}', "A"*6000, "abc123"*40, "/synthetic/docs/file", "~/archive/test", "./assets/file", "docs/file.txt"]
    with engine.db.connect(write=True) as conn:
        for i, title in enumerate(bad):
            record = dict(title=title, content=title, attributes=dict(topic=title))
            assert not resolve_family_title({1: record}, [1])
            raw = dumps(dict(title=title, members=[rid]))
            conn.execute("INSERT INTO families VALUES(?,?,'family','candidate',1,?)", (str(i), Scope().key(), raw))
    assert repair_placeholder_family_titles(engine, Scope())["updated"] == len(bad)
    with engine.db.connect() as conn:
        assert {json.loads(r[0])["title"] for r in conn.execute("SELECT data FROM families")} == {"雨后散步"}


def test_sleep_encoded_duplicates_keep_original(tmp_path):
    engine = Engine(tmp_path)
    for i in range(2):
        engine.add_record(RecordInput(kind="fact", content="A"*6000), str(i))
    plan = host.dispatch({"root": str(tmp_path)}, "memory-sleep-preview", {})
    entry, = plan["archive_proposed"]
    assert entry["content"] == "无效图片/编码缓存"
    with engine.db.connect() as conn:
        assert engine._get(conn, entry["original_id"])["content"] == "A"*6000

    config = {"root": str(tmp_path)}
    host.dispatch(config, "memory-sleep-run", {})
    row, = host.dispatch(config, "memory-sleep-archive", {})["items"]
    assert row["restorable"] and row["source_ids"] == entry["source_ids"] and row["original_id"] == entry["original_id"]
    restored = host.dispatch(config, "memory-sleep-restore", {"archive_id": row["archive_id"]})["restored"]
    assert restored["id"] == entry["original_id"] and restored["content"] == "A"*6000


def test_sleep_preview_keeps_prose_before_clipping(tmp_path):
    engine = Engine(tmp_path)
    for i, text in enumerate(["哈"*25, "会议资料 " + "a"*130, "Ab12+/"*20]):
        for j in range(2):
            engine.add_record(RecordInput(kind="fact", content=text), f"{i}-{j}")
    plan = host.dispatch({"root": str(tmp_path)}, "memory-sleep-preview", {"max_content_chars": 80})
    assert {r["content"] for r in plan["archive_proposed"]} == {"哈"*25, "会议资料 " + "a"*74 + "…", "无效图片/编码缓存"}


def test_graph_evidence_time_and_legacy_read(tmp_path):
    from kin_mind.graph import GraphAssessment, GraphNode
    engine = Engine(tmp_path)
    graph = MemoryContinuity(Mind(engine, Scope())).graph
    old = "2024-01-01T00:00:00Z"
    sid = engine.receive(SourceInput(namespace="synthetic", key="old", text="rain", occurred_at=old))["id"]
    with engine.db.connect(write=True) as conn:
        refs = graph.proof(conn, [sid])
        proposal = GraphAssessment(nodes=[GraphNode(key="rain", kind="finding", title="rain",
                                                    basis="documented", evidence_ids=[refs[0]["record_id"]])])
        graph.apply(conn, proposal, refs, "evaluation", {})
        graph._put(conn, dict(id="legacy", kind="finding", title="sky", evidence=refs, source_ids=[sid],
                              occurred_at="2025-01-01T00:00:00Z", occurred_at_basis="unspecified"))
    legacy, new = graph.read(kind="finding", exclude_runtime_events=True, hops=0)["nodes"]
    assert legacy["source_occurred_at"].startswith("2024-01-01")
    assert new["occurred_at_basis"] == "source" and new["occurred_at"] == legacy["source_occurred_at"]
    with engine.db.connect() as conn:
        assert "source_occurred_at" not in graph.get(conn, "legacy")


def test_broken_organizer_stays_asleep(tmp_path, monkeypatch):
    import importlib.util
    import sys
    from eventmem.core.jobs import Worker

    engine = Engine(tmp_path)
    with engine.db.connect(write=True) as conn:
        conn.execute("INSERT INTO jobs(id,kind,unique_key,payload,state,available,error,created_at,updated_at) "
                     "VALUES('job','organize','job','{}','waiting_config',0,'ImportError','','')")
    monkeypatch.delitem(sys.modules, "igraph", raising=False)
    (tmp_path / "igraph.py").write_text("raise ImportError('extension unavailable')")
    monkeypatch.syspath_prepend(str(tmp_path))
    assert importlib.util.find_spec("igraph") is not None
    for _ in range(2):
        Worker(engine).schedule_maintenance()
        with engine.db.connect() as conn:
            assert tuple(conn.execute("SELECT state, error FROM jobs WHERE id='job'").fetchone()) == ("waiting_config", "ImportError")


def test_family_title_prose_survives_repair(tmp_path):
    from eventmem.core.organize import repair_placeholder_family_titles
    engine = Engine(tmp_path)
    rid = engine.add_record(RecordInput(kind="fact", title="替代标题", content="rain"), "rain")["id"]
    titles = ["关于 /tmp/ 文件夹的讨论", "输入/输出的区别", "JSON 示例 " + '{"text":null}', "哈" * 25]
    with engine.db.connect(write=True) as conn:
        for i, title in enumerate(titles):
            assert resolve_family_title({1: {"title": title}}, [1]) == title
            conn.execute("INSERT INTO families VALUES(?,?,'family','candidate',1,?)",
                         (str(i), Scope().key(), dumps(dict(title=title, members=[rid]))))
    assert repair_placeholder_family_titles(engine, Scope())["updated"] == 0


def test_graph_source_time_batch_and_bad_dates(tmp_path, monkeypatch):
    from contextlib import contextmanager
    from kin_mind.graph import GraphAssessment, GraphNode
    engine = Engine(tmp_path)
    graph = MemoryContinuity(Mind(engine, Scope())).graph
    ids = [engine.receive(SourceInput(namespace="synthetic", key=str(i), text="rain",
                                     occurred_at=f"2024-01-0{i}T00:00:00Z"))["id"] for i in (1, 2)]
    connect = engine.db.connect
    reads = []

    @contextmanager
    def traced(*args, **kwargs):
        with connect(*args, **kwargs) as conn:
            conn.set_trace_callback(lambda sql: reads.append(sql) if "occurred_at" in sql and "FROM sources" in sql else None)
            yield conn

    monkeypatch.setattr(engine.db, "connect", traced)
    with engine.db.connect(write=True) as conn:
        refs = graph.proof(conn, ids)
        nodes = [GraphNode(key=str(i), kind="finding", title="rain", basis="documented", evidence_ids=ids)
                 for i in range(3)]
        reads.clear()
        graph.apply(conn, GraphAssessment(nodes=nodes), refs, "evaluation", {})
        assert len(reads) <= 1
        for i, sources in enumerate([ids, ids[:1], []]):
            graph._put(conn, dict(id=f"legacy{i}", kind="finding", title="sky", evidence=refs, source_ids=sources,
                                  occurred_at_basis="unspecified"))
    reads.clear()
    rows = {r["id"]: r for r in graph.read(hops=0)["nodes"]}
    assert len(reads) == 1
    assert rows["legacy0"]["source_occurred_at"].startswith("2024-01-02")
    assert rows["legacy1"]["source_occurred_at"].startswith("2024-01-01")
    assert "source_occurred_at" not in rows["legacy2"]
    with engine.db.connect(write=True) as conn:
        conn.execute("UPDATE sources SET occurred_at='broken',received_at='2024-02-02T01:00:00Z' WHERE id=?", (ids[0],))
        conn.execute("UPDATE sources SET occurred_at='2024-02-30',received_at='2024-01-01' WHERE id=?", (ids[1],))
    rows = {r["id"]: r for r in graph.read(hops=0)["nodes"]}
    assert rows["legacy0"]["source_occurred_at"] == "2024-02-02T01:00:00Z"
    assert rows["legacy0"]["needs_review"]


def test_explicit_recall_can_show_quiet_marks_without_hiding_search_hits(tmp_path):
    from kin_mind.recall_admission import QuietMarks
    engine = Engine(tmp_path)
    scope = Scope()
    mind = Mind(engine, scope)
    sid = engine.receive(SourceInput(namespace="synthetic", key="start", text="synthetic start"))["id"]
    mind.initialize(agent_version="fixture", evidence_ids=[sid])
    MemoryContinuity(mind).configure({"context": True, "records": True, "recall_quiet_marks": True})
    plant = engine.receive(SourceInput(namespace="synthetic", key="plant", text="synthetic greenhouse", extract=False))["id"]
    rid = engine.source(plant)["record_ids"][0]
    marks = QuietMarks(mind)
    config = dict(root=str(tmp_path), scope=scope.model_dump(), agent_version="fixture", session_id="fixture")
    for quiet in (True, False):
        marks.change(dict(command_id=str(quiet), item_id=rid, quiet=quiet), actor="console")
        page = host.dispatch(config, "memory-context", dict(query="greenhouse", purpose="read", mode="deep", budget=4000,
                                                           allow_model=False, include_quiet_ids=True))
        assert rid in {json.loads(line)["id"] for line in page["text"].splitlines() if line.startswith("{")}
        assert page["quiet_ids"] == ([rid] if quiet else [])
