"""Tests for verified shareable URL extraction from exploration reports."""
from __future__ import annotations

import io
import json

import pytest

from eventmem.core import Engine
from eventmem.core.db import dumps
from eventmem.core.models import Scope, SourceInput
from kin_mind import host
from kin_mind.activities import clean_shareable_url
from kin_mind.erasure import ERASED
from kin_mind.model_view import for_model, leaks
from kin_mind.state import Mind


@pytest.fixture
def env(tmp_path):
    mind = Mind(
        Engine(tmp_path / "db"),
        Scope(persona="synthetic-exploration-links"),
        clock=lambda: "2026-10-15T12:00:00+00:00",
    )

    def add_source(
        key,
        text,
        *,
        namespace="kin-exploration",
        at="2026-10-15T10:00:00+00:00",
        version="1",
        derived_from=None,
        metadata=None,
    ):
        return mind.engine.receive(
            SourceInput(
                namespace=namespace,
                key=key,
                version=version,
                text=text,
                scope=mind.scope,
                occurred_at=at,
                extract=False,
                authority="explicit" if namespace == "synthetic-owner" else "model",
                kind="observation",
                metadata=metadata or {},
            ),
            derived_from=derived_from,
        )["id"]

    seed = add_source("init", "synthetic setup", namespace="synthetic-owner")
    mind.initialize(agent_version="synthetic-links-v1", evidence_ids=[seed])
    cfg = {
        "root": str(mind.engine.db.root),
        "scope": mind.scope.model_dump(),
        "agent_version": "synthetic-links-v1",
        "session_id": "synthetic-session",
    }
    return mind, cfg, add_source


def _report_json(sources, *, summary="合成探索摘要", topic_tags=None, state="complete"):
    return dumps({
        "state": state,
        "partial": False,
        "result": {
            "summary": summary,
            "topic_tags": topic_tags or [],
            "findings": ["合成发现"],
            "sources": sources,
            "open_questions": [],
        },
    })


@pytest.mark.parametrize("raw,expected", [
    ("https://example.invalid/post", "https://example.invalid/post"),
    ("http://example.invalid/article?id=42#sec", "http://example.invalid/article?id=42#sec"),
    ("  HTTPS://Example.Invalid:443/Path/Case  ", "https://example.invalid/Path/Case"),
    ("http://Example.Invalid:80/read", "http://example.invalid/read"),
    ("https://example.invalid:8443/custom", "https://example.invalid:8443/custom"),
    ("https://example.invalid/wiki/Item_(demo)", "https://example.invalid/wiki/Item_(demo)"),
    ("https://example.invalid/wiki/Item_(demo)).", "https://example.invalid/wiki/Item_(demo)"),
    ("https://example.invalid/post。", "https://example.invalid/post"),
    ("https://example.invalid/articles/json-guide", "https://example.invalid/articles/json-guide"),
    ("https://example.invalid/posts/guide.html", "https://example.invalid/posts/guide.html"),
    ("https://example.invalid/wiki/JSON", "https://example.invalid/wiki/JSON"),
    ("https://example.invalid/a?pct=100%25", "https://example.invalid/a?pct=100%25"),
    ("https://r.jina.ai/https://example.invalid/post", "https://example.invalid/post"),
    ("http://r.jina.ai/http://example.invalid/post?x=1&y=2#top", "http://example.invalid/post?x=1&y=2#top"),
    ("https://R.JINA.AI/https://Example.Invalid/Article。", "https://example.invalid/Article"),
    ("https://r.jina.ai/https://r.jina.ai/https://example.invalid/nested", "https://example.invalid/nested"),
    ("https://r.jina.ai/https%3A%2F%2Fexample.invalid%2Fencoded%3Fa%3D1", "https://example.invalid/encoded?a=1"),
    ("https://r.jina.ai/https://example.invalid/wiki/%25E4%25B8%25AD%25E6%2596%2587", "https://example.invalid/wiki/%E4%B8%AD%E6%96%87"),
    (
        "https://www.youtube.com/oembed?url=https%3A%2F%2Fwww.youtube.com%2Fwatch%3Fv%3Ddemo123&format=json",
        "https://www.youtube.com/watch?v=demo123",
    ),
    (
        "http://youtube.com/oembed?url=https%3A%2F%2Fyoutu.be%2Fdemo456",
        "https://youtu.be/demo456",
    ),
    (
        "https://r.jina.ai/https://www.youtube.com/oembed?url=https%3A%2F%2Fwww.youtube.com%2Fwatch%3Fv%3Ddemo789&format=json",
        "https://www.youtube.com/watch?v=demo789",
    ),
])
def test_clean_shareable_url_accepts_and_unwraps_valid_public_urls(raw, expected):
    assert clean_shareable_url(raw) == expected


@pytest.mark.parametrize("raw", [
    None,
    "",
    "   ",
    "memory://src_0123456789abcdef0123456789abcdef",
    "wechat://event/wxev_demo",
    "computer://current-context",
    "computer://app/synthetic",
    "file:///etc/hosts",
    "/var/tmp/synthetic.md",
    "javascript:alert(1)",
    "data:text/html,hello",
    "ftp://example.invalid/file",
    "https://user:pass@example.invalid/secret",
    "https://user@example.invalid/secret",
    "https://@example.invalid/secret",
    "http://localhost/admin",
    "http://localhost:8080/api",
    "http://sub.localhost/test",
    "http://printer.local/status",
    "http://service.internal/metrics",
    "http://intranet/docs",
    "http://127.0.0.1/status",
    "http://10.0.0.1/internal",
    "http://172.16.0.5/internal",
    "http://192.168.1.10/internal",
    "http://169.254.169.254/latest/meta-data",
    "http://0.0.0.0/",
    "http://100.64.0.1/",
    "http://[::1]/",
    "http://[::]/",
    "http://[fc00::1]/",
    "http://[fe80::1]/",
    "http://[::ffff:127.0.0.1]/",
    "http://[::ffff:10.0.0.2]/",
    "http://0177.0.0.1/",
    "http://2130706433/",
    "https://example.invalid/assets/app.js",
    "https://example.invalid/assets/app.js?v=2",
    "https://example.invalid/assets/mod.mjs",
    "https://example.invalid/assets/mod.cjs",
    "https://example.invalid/assets/style.css",
    "https://example.invalid/api/data.json",
    "https://example.invalid/api/data.JSON?limit=5",
    "https://example.invalid/assets/app.js.map",
    "https://example.invalid/feed.xml",
    "https://example.invalid/api/file.%6a%73",
    "https://example.invalid/oembed?url=https://example.invalid/post",
    "https://www.youtube.com/oembed?format=json",
    "https://www.youtube.com/oembed?url=http%3A%2F%2F127.0.0.1%2Fwatch",
    "https://www.youtube.com/oembed?url=file%3A%2F%2F%2Fetc%2Fhosts",
    "https://r.jina.ai/",
    "https://r.jina.ai/docs",
    "https://r.jina.ai/http://127.0.0.1/secret",
    "https://r.jina.ai/https://user:pass@example.invalid/secret",
    "https://r.jina.ai/https://example.invalid/bundle.js",
    f"https://example.invalid/{ERASED}/post",
    "https://example.invalid/%5B%E5%B7%B2%E5%88%A0%E9%99%A4%5D/post",
    "https://example.invalid/has space",
    "https://example.invalid/has\nnewline",
    "https://example.invalid:0/badport",
    "https://example.invalid:99999/badport",
])
def test_clean_shareable_url_rejects_unsafe_internal_and_asset_urls(raw):
    assert clean_shareable_url(raw) is None


def test_action_registration_and_empty_requests(env):
    _, cfg, _ = env
    assert "exploration-links" in host.RESIDENT_ACTIONS
    assert "exploration-links" in host.RECIPIENT_ACTIONS
    assert host.dispatch(cfg, "exploration-links", {}) == {"links": [], "source_ids": []}
    assert host.dispatch(cfg, "exploration-links", {"exploration_ids": ["explore_missing"], "source_ids": ["src_missing"]}) == {
        "links": [],
        "source_ids": [],
    }


def test_lookup_by_exploration_id_and_source_id_without_leaking_receipt_or_metadata(env):
    mind, cfg, add_source = env
    non_explore_sid = add_source("owner-msg", "聊起折纸", namespace="synthetic-owner")
    sid_one = add_source(
        "explore_one",
        _report_json(
            [
                {
                    "url": "https://r.jina.ai/https://example.invalid/origami-guide",
                    "title": "  折纸教程\n合集  ",
                    "receipt": {"receipt_format": "kin-source-receipt-v2", "evidence_id": "web_" + "a" * 32, "version": "v1"},
                },
                {"url": "memory://" + non_explore_sid, "title": "内部记忆"},
                {"url": "wechat://event/wxev_1", "title": "微信事件"},
                {"url": "https://example.invalid/api/state.json", "title": "JSON 接口"},
                {"url": "https://example.invalid/erased-title", "title": f"条目 {ERASED}"},
            ],
            topic_tags=["折纸", "手作"],
        ),
        at="2026-10-15T09:00:00+00:00",
        metadata={"sources": [{"url": "https://example.invalid/metadata-only-trap", "title": "绝不读取元数据"}]},
    )
    sid_two = add_source(
        "explore_two",
        _report_json(
            [
                {
                    "url": "https://www.youtube.com/oembed?url=https%3A%2F%2Fwww.youtube.com%2Fwatch%3Fv%3Ddemo123&format=json",
                    "title": "纸鹤演示视频",
                    "receipt": {"receipt_format": "kin-source-receipt-v1", "evidence_id": "web_" + "b" * 32},
                },
            ],
            topic_tags=["视频"],
        ),
        at="2026-10-15T10:30:00+00:00",
    )
    # Record mind_explorations for explore_one with a selected_brief.
    with mind.engine.db.connect(write=True) as conn:
        conn.execute("CREATE TABLE IF NOT EXISTS mind_explorations(id TEXT PRIMARY KEY,scope TEXT,state TEXT,created_at TEXT,data TEXT)")
        conn.execute(
            "INSERT INTO mind_explorations VALUES(?,?,?,?,?)",
            ("explore_one", mind.scope.key(), "complete", "2026-10-15T09:00:00+00:00", dumps({
                "source_id": sid_one,
                "selected_brief": "找好看的纸鹤折法",
            })),
        )

    # Lookup explore_one by exploration_id and explore_two solely by source_id (covering wishes with exploration_id=None).
    res = host.dispatch(cfg, "exploration-links", {
        "exploration_ids": ["explore_one"],
        "source_ids": [non_explore_sid, sid_two],
    })
    assert res["source_ids"] == [sid_one, sid_two]
    assert res["links"] == [
        {
            "url": "https://example.invalid/origami-guide",
            "title": "折纸教程 合集",
            "exploration_id": "explore_one",
            "source_id": sid_one,
            "occurred_at": "2026-10-15T09:00:00.000000+00:00",
            "topic": "找好看的纸鹤折法",
        },
        {
            "url": "https://www.youtube.com/watch?v=demo123",
            "title": "纸鹤演示视频",
            "exploration_id": "explore_two",
            "source_id": sid_two,
            "occurred_at": "2026-10-15T10:30:00.000000+00:00",
            "topic": "视频",
        },
    ]
    assert "metadata-only-trap" not in dumps(res)
    assert "receipt" not in dumps(res)
    assert leaks(res) == []
    assert for_model(res) == res


def test_mind_explorations_pointer_and_erasure_do_not_resurrect_deleted_reports(env):
    mind, cfg, add_source = env
    material = add_source("owner-material", "触发探索的聊天", namespace="synthetic-owner")
    sid_v1 = add_source(
        "explore_rev",
        _report_json([{"url": "https://example.invalid/v1", "title": "旧版链接"}]),
        version="1",
    )
    sid_v2 = add_source(
        "explore_rev",
        _report_json([{"url": "https://example.invalid/v2", "title": "新版链接"}]),
        version="2",
        derived_from=[material],
    )
    with mind.engine.db.connect(write=True) as conn:
        conn.execute("CREATE TABLE IF NOT EXISTS mind_explorations(id TEXT PRIMARY KEY,scope TEXT,state TEXT,created_at TEXT,data TEXT)")
        conn.execute(
            "INSERT INTO mind_explorations VALUES(?,?,?,?,?)",
            ("explore_rev", mind.scope.key(), "complete", "2026-10-15T10:00:00+00:00", dumps({
                "source_id": sid_v2,
                "selected_brief": "追踪新版报告",
            })),
        )

    # Follows mind_explorations.source_id pointer to v2.
    live = host.dispatch(cfg, "exploration-links", {"exploration_ids": ["explore_rev"]})
    assert [item["url"] for item in live["links"]] == ["https://example.invalid/v2"]
    assert live["source_ids"] == [sid_v2]

    # Deleting upstream material deletes derived v2; lookup by explore_rev must NOT fall back to v1.
    mind.engine.delete(material)
    assert host.dispatch(cfg, "exploration-links", {"exploration_ids": ["explore_rev"]}) == {"links": [], "source_ids": []}
    assert host.dispatch(cfg, "exploration-links", {"source_ids": [sid_v2]}) == {"links": [], "source_ids": []}

    # Soft-deleted source (deleted=1) also returns empty.
    with mind.engine.db.connect(write=True) as conn:
        conn.execute("UPDATE sources SET deleted=1 WHERE id=?", (sid_v1,))
    assert host.dispatch(cfg, "exploration-links", {"source_ids": [sid_v1]}) == {"links": [], "source_ids": []}


def test_deduplication_limit_clamping_contributing_source_ids_and_scope_isolation(env):
    mind, cfg, add_source = env
    sid_empty = add_source(
        "explore_internal_only",
        _report_json([{"url": "http://127.0.0.1/local", "title": "内网"}]),
    )
    sid_a = add_source(
        "explore_a",
        _report_json([
            {"url": "https://example.invalid/shared", "title": "第一篇"},
            {"url": "https://r.jina.ai/https://Example.Invalid:443/shared", "title": "重复代理"},
            {"url": "https://example.invalid/second", "title": "第二篇"},
        ]),
    )
    sid_b = add_source(
        "explore_b",
        _report_json([
            {"url": "https://example.invalid/shared", "title": "跨探索重复"},
            {"url": "https://example.invalid/third", "title": "第三篇"},
        ]),
    )

    # Internal-only exploration contributes no links, so it is absent from source_ids.
    full = host.dispatch(cfg, "exploration-links", {
        "exploration_ids": ["explore_internal_only", "explore_a", "explore_b"],
    })
    assert [item["url"] for item in full["links"]] == [
        "https://example.invalid/shared",
        "https://example.invalid/second",
        "https://example.invalid/third",
    ]
    assert full["links"][0]["title"] == "第一篇"
    assert full["source_ids"] == [sid_a, sid_b]
    assert sid_empty not in full["source_ids"]

    # Limit caps links and excludes sources that did not contribute a kept link.
    capped = host.dispatch(cfg, "exploration-links", {
        "exploration_ids": ["explore_a", "explore_b"],
        "limit": 2,
    })
    assert [item["url"] for item in capped["links"]] == [
        "https://example.invalid/shared",
        "https://example.invalid/second",
    ]
    assert capped["source_ids"] == [sid_a]

    # Limit clamps below 1 to 1 and above 50 to 50.
    min_capped = host.dispatch(cfg, "exploration-links", {
        "exploration_ids": ["explore_a"],
        "limit": 0,
    })
    assert len(min_capped["links"]) == 1

    sid_many = add_source(
        "explore_many",
        _report_json([
            {"url": f"https://example.invalid/item-{i}", "title": f"条目 {i}"}
            for i in range(60)
        ]),
    )
    max_capped = host.dispatch(cfg, "exploration-links", {
        "source_ids": [sid_many],
        "limit": 200,
    })
    assert len(max_capped["links"]) == 50
    assert max_capped["source_ids"] == [sid_many]

    # Different scope cannot see these explorations.
    other_cfg = {**cfg, "scope": Scope(persona="other-synthetic-scope").model_dump()}
    assert host.dispatch(other_cfg, "exploration-links", {"exploration_ids": ["explore_a"], "source_ids": [sid_a]}) == {
        "links": [],
        "source_ids": [],
    }


def test_interrupted_report_erased_brief_missing_title_and_active_view_visibility(env):
    mind, cfg, add_source = env
    # Interrupted exploration with result=None is skipped cleanly.
    sid_interrupted = add_source(
        "explore_interrupted",
        dumps({"state": "preempted", "partial": True, "result": None}),
    )
    assert host.dispatch(cfg, "exploration-links", {"source_ids": [sid_interrupted]}) == {
        "links": [],
        "source_ids": [],
    }

    # Erased selected_brief must not leak into topic; missing title falls back cleanly.
    sid_clean = add_source(
        "explore_erased_brief",
        _report_json([{"url": "https://example.invalid/no-title"}], topic_tags=["手工"]),
    )
    with mind.engine.db.connect(write=True) as conn:
        conn.execute("CREATE TABLE IF NOT EXISTS mind_explorations(id TEXT PRIMARY KEY,scope TEXT,state TEXT,created_at TEXT,data TEXT)")
        conn.execute(
            "INSERT INTO mind_explorations VALUES(?,?,?,?,?)",
            ("explore_erased_brief", mind.scope.key(), "complete", "2026-10-15T10:00:00+00:00", dumps({
                "source_id": sid_clean,
                "selected_brief": ERASED,
            })),
        )
    res = host.dispatch(cfg, "exploration-links", {"exploration_ids": ["explore_erased_brief"]})
    assert len(res["links"]) == 1
    assert res["links"][0]["topic"] == "手工"
    assert res["links"][0]["title"] == "手工"
    assert ERASED not in dumps(res)

    # Active companion view visibility denial hides the source.
    from kin_mind.activities import exploration_links
    from kin_mind.companion_view import companion_scope

    class _DenyView:
        def visible_id(self, identifier, conn, seen=None):
            return False

    with companion_scope(_DenyView()):
        assert exploration_links(mind, source_ids=[sid_clean]) == {"links": [], "source_ids": []}


def test_recipient_scope_and_resident_serve_pipe(env):
    _, cfg, add_source = env
    sid = add_source(
        "explore_serve",
        _report_json([{"url": "https://example.invalid/serve-item", "title": "常驻进程链接"}]),
    )

    # RECIPIENT_ACTIONS path with recipient_person_id & conversation_key.
    scoped = host.dispatch(cfg, "exploration-links", {
        "exploration_ids": ["explore_serve"],
        "recipient_person_id": "person:person_b",
        "conversation_key": "feishu:synthetic-chat",
    })
    assert scoped["source_ids"] == [sid]
    assert [item["url"] for item in scoped["links"]] == ["https://example.invalid/serve-item"]

    # Resident serve() pipe accepts exploration-links.
    stdin = io.StringIO(json.dumps({
        "id": 7,
        "action": "exploration-links",
        "args": {
            "source_ids": [sid],
            "recipient_person_id": "person:person_b",
            "conversation_key": "feishu:synthetic-chat",
        },
    }) + "\n")
    stdout = io.StringIO()
    host.serve(cfg, stdin=stdin, stdout=stdout)
    frame = json.loads(stdout.getvalue().strip())
    assert frame["id"] == 7 and frame["ok"] is True
    assert frame["result"]["source_ids"] == [sid]
    assert frame["result"]["links"][0]["url"] == "https://example.invalid/serve-item"
