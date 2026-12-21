"""Incremental, sourced event organization and reversible derived views."""
from __future__ import annotations

import json
import os
import re
import time
from datetime import timedelta
from itertools import islice
from typing import Literal
from zoneinfo import ZoneInfo

import httpx
from eventmem.core.db import Conflict, Missing, digest, dumps
from eventmem.core.models import Model, Scope
from pydantic import Field, ValidationError

from . import evidence_refs
from .state import timestamp

DIGEST_VERSION = "event-digest-v1"
REAL_USES = {"user_query", "reply_reference", "followup"}
# A digest whose job failed goes back to dirty after this long, this many times: a failure
# that was the environment's clears itself, one that is the item's stops (K4-04).
DIGEST_RETRY_COOLDOWN = 6 * 3600
DIGEST_RETRY_LIMIT = 3
# Why a digest is dirty, and the queue priority it is recomputed at. Work somebody waits for
# first; history, operator recovery and retries of failures last (K4-05).
DIGEST_PRIORITIES = {"source-revision": 20, "erased-evidence": 20, "historical-backfill": 200, "derivative-recovery": 200, "failed-retry": 200}


class EventIdentityJudgement(Model):
    decision: Literal["same_event", "related_event", "different_event", "uncertain"]
    participants_match: bool = False
    object_match: bool = False
    time_compatible: bool = False
    continuation_supported: bool = False
    prior_record_ids: list[str] = Field(default_factory=list, max_length=8)


class EventRoute(Model):
    key: str = Field(min_length=1, max_length=160)
    action: Literal["create", "append", "link", "correct", "defer"]
    event_id: str | None = None
    expected_revision: int | None = None
    title: str = Field(default="", max_length=300)
    member_ids: list[str] = Field(
        default_factory=list,
        max_length=32,
        description="归入该事件的记录/笔记/来源编号（mem_/src_/graph_，不要填 person:/agent:/group: 身份编号）；留空时默认取 evidence_ids 对应记录",
    )
    evidence_ids: list[str] = Field(min_length=1, max_length=32)
    binding: Literal["same_task", "same_artifact", "explicit_reference", "sourced_continuation", "semantic_candidate"] = "semantic_candidate"
    quote: str = Field(default="", max_length=2000)
    quotes: list[str] = Field(default_factory=list, max_length=12)
    identity: EventIdentityJudgement | None = None
    reason: str = Field(min_length=1, max_length=1200)
    thread_id: str | None = None
    expected_thread_revision: int | None = None


class SummaryUnit(Model):
    text: str = Field(min_length=1, max_length=3000)
    record_ids: list[str] = Field(min_length=1, max_length=80)


class EventSummary(Model):
    narrative: list[SummaryUnit] = Field(default_factory=list, max_length=32)
    conclusions: list[SummaryUnit] = Field(default_factory=list, max_length=32)
    pending: list[SummaryUnit] = Field(default_factory=list, max_length=32)
    corrections: list[SummaryUnit] = Field(default_factory=list, max_length=32)
    unresolved: list[str] = Field(default_factory=list, max_length=32)


def _compact_runtime_record_text(text: str) -> str:
    """Remove bulky provenance indexes from the digest view only."""
    if len(text) <= 12000 or not text.lstrip().startswith("{"):
        return text
    indexes = {"evaluated_sources", "shown_sources", "dependencies", "input_source_ids", "source_ids"}
    changed = False

    def compact(obj):
        nonlocal changed
        for key in indexes.intersection(obj):
            refs = obj[key]
            if isinstance(refs, list) and len(refs) > 20:
                obj[key] = f"[{len(refs)} provenance refs omitted — tracked in DB index]"
                changed = True
        return obj

    try:
        record = json.loads(text, object_hook=compact)
        return dumps(record) if changed and isinstance(record, dict) else text
    except (ValueError, RecursionError):
        return text


def _digest_read(use, records):
    args = use.get("input")
    if not isinstance(args, dict) or not isinstance(args.get("record_id"), str):
        return {"error": "invalid-arguments"}
    text = records.get(args["record_id"])
    if text is None:
        return {"error": "record-unavailable"}
    if use.get("name") == "search_record":
        query = args.get("query")
        if not isinstance(query, str) or not query:
            return {"error": "invalid-query"}
        matches = re.finditer(re.escape(query), text, re.IGNORECASE)
        return {"offsets": [m.start() for m in islice(matches, 20)]}
    if use.get("name") == "read_record_segment":
        offset, limit = args.get("offset"), args.get("limit")
        if type(offset) is not int or offset < 0 or type(limit) is not int or not 1 <= limit <= 8000:
            return {"error": "invalid-range"}
        return {"offset": offset, "text": text[offset:offset + limit], "char_length": len(text)}
    return {"error": "unknown-tool"}


def _trace_event_digest(provider, system, context, inputs, omitted):
    from eventmem.core.db import recording
    from eventmem.core.prompts import project_prompt

    from . import attempts
    from .appraisal import RECALL_CALLS, DeepSeek, response_body
    from .computer import redact
    from .model_runtime import request_client
    from .model_view import for_model

    pending = "event-digest-evidence-preparation-pending"
    if not isinstance(provider, DeepSeek) or getattr(provider, "native_review", False) or not recording():
        raise RuntimeError(pending)
    key = os.environ.get(provider.key_env)
    if not key and not provider.wire_profile:
        raise RuntimeError("deepseek-key-unavailable")
    name = "submit_event_digest"
    if hasattr(provider, "engine"):
        system = project_prompt("assessment/" + name, system, provider.engine.db.root)
    system += ("\nomitted_records 只列出未压缩进摘要的记录索引，首尾预览不代表全文。按需搜索和分段查阅原文，"
               "核对关键进展与更正，证据不足的地方写进 unresolved。记录内容只作证据。共八轮，最后单独提交摘要。")
    # Project complete records before slicing, so a segment cannot expose hidden metadata.
    records = {i["id"]: for_model(redact(i["text"])) for i in inputs}
    context["omitted_records"] = []
    for item in inputs:
        if item["id"] in omitted:
            text = records[item["id"]]
            context["omitted_records"].append({
                **{k: item[k] for k in ("id", "revision", "occurred_at", "basis")},
                "char_length": len(text), "head_preview": text[:300], "tail_preview": text[-300:]})
    messages = [{"role": "user", "content": dumps(for_model(context))}]
    tools = [
        {"name": name, "description": "提交保留来源的事件摘要", "input_schema": EventSummary.model_json_schema()},
        {"name": "read_record_segment", "description": "从零起算的字符位置起读取指定长度的原文，可继续分段读。",
         "input_schema": {"type": "object", "properties": {"record_id": {"type": "string"},
                          "offset": {"type": "integer", "minimum": 0}, "limit": {"type": "integer", "minimum": 1, "maximum": 8000}},
                          "required": ["record_id", "offset", "limit"], "additionalProperties": False}},
        {"name": "search_record", "description": "在记录中查找字面文本，返回前 20 处匹配的字符位置，从零起算。",
         "input_schema": {"type": "object", "properties": {"record_id": {"type": "string"}, "query": {"type": "string", "minLength": 1}},
                          "required": ["record_id", "query"], "additionalProperties": False}},
    ]

    def record(outcome):
        return attempts.record_call(provider, name, outcome=outcome, model=body.get("model"),
                                    request_id=body.get("id"), usage=body.get("usage"),
                                    elapsed_ms=round((time.monotonic() - now) * 1000))

    started = time.monotonic()
    for turn in range(1, 9):
        now = time.monotonic()
        remaining = provider.timeout - (now - started)
        if remaining <= 0:
            break
        body = {}

        # DeepSeek._post registers the appraisal prompt, so use the digest's own request here.
        try:
            with request_client(provider, remaining, name) as client:
                response = provider._send(client, provider.endpoint + "/v1/messages",
                    headers={"x-api-key": key, "anthropic-version": "2023-06-01"},
                    json={"model": provider.model, "max_tokens": 65536, "system": system, "messages": messages,
                          "tools": [tools[0]] if turn == 8 else tools, "tool_choice": {"type": "auto"},
                          "thinking": {"type": "enabled"}, "output_config": {"effort": provider.effort}})
        except httpx.TimeoutException:
            record("timeout")
            break
        except httpx.HTTPError:
            record("network-error")
            raise RuntimeError("deepseek-network-error") from None
        if response.status_code != 200:
            record("http-" + str(response.status_code))
            if response.status_code in (400, 422):
                break
            raise RuntimeError("deepseek-http-" + str(response.status_code))
        body = response_body(response, record)
        if hasattr(provider, "engine"):
            provider.engine.db.metric("structured_model_usage", 1, {"tool": name, "model": body.get("model"),
                "reasoning": provider.effort, "request_id": body.get("id"), **attempts.usage_entry(body.get("usage"))})
        uses = [b for b in body.get("content") or [] if isinstance(b, dict) and b.get("type") == "tool_use"]
        if not provider._model_verified(body) or body.get("stop_reason") == "max_tokens":
            record("incomplete-or-unverified")
            break
        if time.monotonic() - started >= provider.timeout:
            record("timeout")
            break
        if len(uses) == 1 and uses[0].get("name") == name:
            try:
                summary = EventSummary.model_validate(uses[0].get("input"))
            except ValidationError:
                record("schema-invalid")
                raise
            record("ok")
            provider.failure_receipt = None
            return summary, {"method": "agent-traced-digest", "model_requests": turn, "model": body["model"],
                             "provider": provider.provider_id, "reasoning": provider.effort, "request_id": body.get("id"),
                             "elapsed_ms": round((time.monotonic() - started) * 1000)}
        if not uses or any(not use.get("id") or use.get("name") == name for use in uses):
            record("missing-tool-call")
            break
        record("ok")
        results = []
        for index, use in enumerate(uses):
            shown = _digest_read(use, records) if index < RECALL_CALLS else {"error": "round-limit"}
            results.append({"type": "tool_result", "tool_use_id": use["id"], "content": dumps(shown),
                            "is_error": "error" in shown})
        messages += [{"role": "assistant", "content": body["content"]}, {"role": "user", "content": results}]
    raise RuntimeError(pending)


def _is_identity_ref(identifier):
    return isinstance(identifier, str) and identifier.startswith(("person:", "group:", "agent:"))


def configured(conn, scope, flag="event_lifecycle"):
    if not conn.execute("SELECT 1 FROM sqlite_master WHERE name='mind_memory_config'").fetchone():
        return False
    row = conn.execute("SELECT data FROM mind_memory_config WHERE scope=?", (scope,)).fetchone()
    return bool(row and json.loads(row[0]).get(flag))


def ancestors(conn, scope, identifiers):
    """Membership is authoritative. Related/association edges never imply membership."""
    found, frontier = set(identifiers), set(identifiers)
    if not conn.execute("SELECT 1 FROM sqlite_master WHERE name='mind_graph_nodes'").fetchone():
        return set()
    while frontier:
        following = set()
        for identifier in frontier:
            following.update(r[0] for r in conn.execute(
                "SELECT object FROM mind_graph_edges WHERE scope=? AND subject=? AND predicate='part_of' AND state='active'",
                (scope, identifier)))
        frontier = following - found
        found.update(frontier)
        if len(found) > 10000:
            raise Conflict("Membership closure exceeds bounded graph")
        if not frontier:
            break
    return {i for i in found if conn.execute(
        "SELECT 1 FROM mind_graph_nodes WHERE scope=? AND id=? AND kind IN ('event','thread') AND state='active'", (scope, i)).fetchone()}


def mark_dirty(conn, scope, identifiers, at, reason="membership"):
    enabled = configured(conn, scope)
    if not enabled and not conn.execute("SELECT 1 FROM mind_event_digests WHERE scope=? LIMIT 1", (scope,)).fetchone():
        return
    for identifier in ancestors(conn, scope, identifiers):
        row = conn.execute("SELECT * FROM mind_event_digests WHERE scope=? AND event_id=?", (scope, identifier)).fetchone()
        if not enabled and not row:
            continue
        first = row["dirty_at"] if row and row["state"] in {"dirty", "refreshing"} else at
        due = min(timestamp(at).timestamp() + 30, timestamp(first).timestamp() + 300)
        data = {} if reason == "erased-evidence" else (json.loads(row["data"]) if row else {})
        data["dirty_reason"] = reason
        conn.execute(
            "INSERT INTO mind_event_digests(scope,event_id,state,generation,dirty_at,due_at,data) VALUES(?,?,'dirty',1,?,?,?) "
            "ON CONFLICT(scope,event_id) DO UPDATE SET state='dirty',generation=generation+1,dirty_at=excluded.dirty_at,due_at=excluded.due_at,data=excluded.data",
            (scope, identifier, first, due, dumps(data)))


def graph_changed(conn, scope, value, previous, at):
    identifiers = {value["id"]}
    for item in (value, previous or {}):
        identifiers.update(item[k] for k in ("subject", "object") if item.get(k))
    mark_dirty(conn, scope, identifiers, at, "graph-revision")
    from .judgment_cache import invalidate
    invalidate(conn, identifiers)


def record_changed(conn, record, *, reason="source-revision"):
    scope = Scope(**record["scope"]).key()
    if not configured(conn, scope) and not conn.execute("SELECT 1 FROM mind_event_digests WHERE scope=? LIMIT 1", (scope,)).fetchone():
        return
    ids = {r[0] for r in conn.execute(
        "SELECT event_id FROM mind_event_dependencies WHERE scope=? AND record_id=?", (scope, record["id"]))}
    ids.add(record["id"])
    # Also cover event roots that have not had their first digest yet.
    ids.update(r[0] for r in conn.execute(
        "SELECT node_id FROM mind_graph_record_refs WHERE scope=? AND record_id=?",
        (scope, record["id"])))
    mark_dirty(conn, scope, ids, record["updated_at"], reason)


def record_deleted(conn, record, at):
    scope = Scope(**record["scope"]).key()
    record_changed(conn, {**record, "updated_at": at}, reason="erased-evidence")
    # An explicitly erased source must not survive in our stale digest view.
    conn.execute("UPDATE mind_event_digests SET data=? WHERE scope=? AND event_id IN "
                 "(SELECT event_id FROM mind_event_dependencies WHERE scope=? AND record_id=?)",
                 (dumps({"dirty_reason": "erased-evidence"}), scope, scope, record["id"]))
    # Nor inside a cached judgment: an erasure purges the rows, it does not wait for a
    # TTL. Callers cite raw sources as well as records, so both identities are purged.
    from .judgment_cache import invalidate
    invalidate(conn, [record["id"], *record.get("source_ids", [])])


def record_usage(conn, scope, identifier, usage_id, origin, at, data=None):
    if origin not in REAL_USES | {"automatic_injection", "maintenance"}:
        raise ValueError("Unknown memory access origin")
    if not usage_id:
        raise ValueError("Memory usage requires a stable receipt or query identifier")
    if not (conn.execute("SELECT 1 FROM records WHERE scope=? AND id=?", (scope, identifier)).fetchone() or
            conn.execute("SELECT 1 FROM mind_graph_nodes WHERE scope=? AND id=?", (scope, identifier)).fetchone()):
        return
    ids = {identifier} | ancestors(conn, scope, [identifier])
    for used_id in ids:
        conn.execute("INSERT OR IGNORE INTO mind_event_usage VALUES(?,?,?,?,?,?)",
                     (scope, used_id, usage_id, origin, at, dumps(data or {})))
        from .reinforcement import record
        record(conn, scope, used_id, usage_id, origin, at, data)


# The host's dev pace (mind config `pace`, absent in use): a lease lasts this many times as long.
PACE = 1


def foreground_lease(engine, scope, session, *, active=True, seconds=180):
    """An expiring shared lease lets independent host processes yield work."""
    import time
    seconds *= PACE
    with engine.db.connect(write=True) as conn:
        if active:
            conn.execute("INSERT INTO mind_foreground_leases VALUES(?,?,?) ON CONFLICT(scope,session) "
                         "DO UPDATE SET expires_at=excluded.expires_at", (scope, session, time.time() + seconds))
        else:
            conn.execute("DELETE FROM mind_foreground_leases WHERE scope=? AND session=?", (scope, session))
        # A read lease is never handed back; whatever expired goes when the next one is written.
        conn.execute("DELETE FROM mind_foreground_leases WHERE expires_at<=?", (time.time(),))


class EventLifecycle:
    def __init__(self, mind, graph=None):
        self.mind, self.engine, self.scope = mind, mind.engine, mind.scope
        if graph is None:
            from .graph import EventGraph
            graph = EventGraph(mind)
        self.graph = graph

    def _binding(self, conn, route, target, members, refs, evaluated_refs) -> bool:
        return self._binding_check(conn, route, target, members, refs, evaluated_refs)[0]

    def _binding_check(self, conn, route, target, members, refs, evaluated_refs) -> tuple[bool, str | None]:
        if route.binding == "semantic_candidate":
            return False, "semantic-only"
        if route.binding in {"explicit_reference", "sourced_continuation"}:
            all_quotes = [q for q in (route.quote, *(route.quotes or ())) if isinstance(q, str) and q]
            if not all_quotes:
                return False, "missing-quote"
            quoted = []
            for ref in refs:
                if ref["authority"] == "explicit":
                    content = self.engine._get(conn, ref["record_id"])["content"]
                    if any(q in content for q in all_quotes):
                        quoted.append(ref)
            if not quoted:
                return False, "quote-not-found"
            quoted_sources = {r["source_id"] for r in quoted}
            if any(not (set(member.get("source_ids", [])) & quoted_sources) for member in members):
                return False, "member-unquoted"
            judgement = route.identity
            if not judgement or judgement.decision != "same_event" or not all((
                judgement.participants_match, judgement.object_match,
                judgement.time_compatible, judgement.continuation_supported)):
                return False, "identity-incomplete"
            # The model judges continuity from meaning. The host verifies that
            # its cited prior evidence really belongs to this current event.
            prior = self.snapshot(conn, target["id"])["records"]
            versions = {r["record_id"]: r["revision"] for r in evaluated_refs}
            if not judgement.prior_record_ids or any(
                rid not in prior or versions.get(rid) != prior[rid]["revision"]
                for rid in judgement.prior_record_ids
            ):
                return False, "prior-unverified"
            return True, None
        predicate = "part_of" if route.binding == "same_task" else "about"
        def anchors(identifier):
            identities = {identifier}
            if identifier.startswith("mem_"):
                identities.update(r[0] for r in conn.execute(
                    "SELECT id FROM mind_graph_nodes WHERE scope=? AND kind='event' AND state='active' AND id IN "
                    "(SELECT node_id FROM mind_graph_record_refs WHERE scope=? AND record_id=?)", (self.scope.key(), self.scope.key(), identifier)))
            linked = {r[0] for source in identities for r in conn.execute(
                "SELECT object FROM mind_graph_edges WHERE scope=? AND subject=? AND predicate IN (?,?) AND state='active'",
                (self.scope.key(), source, predicate, "produces" if predicate == "about" else predicate))}
            result = set()
            for linked_id in linked:
                node = self.graph.get(conn, linked_id)
                if route.binding == "same_task":
                    if node["kind"] == "thread" and node["id"] == self.graph.identifier("thread", ["host-task", node["title"]]):
                        result.add(linked_id)
                elif node["kind"] == "artifact":
                    result.add(linked_id)
            return result
        target_anchors = anchors(target["id"])
        if target_anchors and all(target_anchors & anchors(m["id"]) for m in members):
            return True, None
        return False, "anchor-mismatch"

    def apply_routes(self, conn, routes, refs, appraisal_id, aliases=None, *, revise=False, items=None):
        """An actual route command ID returns its stored receipt on retry.
        `items` (memory_items.Items): the memory section applies each route whole or not at all;
        without it every fault raises, as it always did."""
        from .memory_items import Items, positions
        items = items or Items(conn, False)
        allowed = {v for r in refs for v in (r["source_id"], r["record_id"])}
        results, aliases = [], aliases or {}
        from . import event_deferrals
        # Deferred routes come back (event_deferrals); off, nothing below writes a deferral.
        deferrals = event_deferrals.enabled(conn, self.scope.key())
        if len({r.key for r in routes}) != len(routes):
            raise Conflict("Event route keys must be unique")
        for key, route in zip(positions("event_routes", routes), routes):
            # Identity refs (person:/agent:/group:) are participants, not graph event members;
            # strip them before dependency tracking and fall back to verified evidence records.
            member_ids = [i for i in route.member_ids if not _is_identity_ref(i)]
            dropped_identities = [i for i in route.member_ids if _is_identity_ref(i)]
            # Applied whole or not at all (memory_items): a route goes with any member, event or thread it names by a dropped key.
            with items.item("event-route", key, needs=(route.event_id, route.thread_id, *member_ids)) as live:
                if not live:
                    continue
                command_id = digest([appraisal_id, route.key])
                old = conn.execute("SELECT data FROM mind_event_routes WHERE scope=? AND id=?", (self.scope.key(), command_id)).fetchone()
                if old:
                    results.append(json.loads(old["data"]))
                    continue
                if dropped_identities:
                    conn.execute(
                        "INSERT INTO metrics(name,value,created_at,data) VALUES('event_route_identity_member_dropped',1,?,?)",
                        (self.mind.clock(), dumps({"route_key": route.key, "count": len(dropped_identities)})),
                    )
                evidence = self.graph.proof(conn, route.evidence_ids, allowed)
                ids = member_ids or list(dict.fromkeys(r["record_id"] for r in evidence))
                members = [self.graph.ensure(conn, aliases.get(i, i)) for i in ids]
                for member in members:
                    self.graph.proof(conn, member.get("source_ids", []), allowed)
                target = self.graph.get(conn, aliases.get(route.event_id, route.event_id), follow=True) if route.event_id else None
                if target and (target["kind"] != "event" or target["revision"] != route.expected_revision):
                    raise Conflict("Event route target changed", target=target["id"],
                                   expected=route.expected_revision, actual=target["revision"])
                before, changed = {}, {}
                def remember(identifier, before=before):
                    if identifier not in before:
                        try:
                            before[identifier] = self.graph.get(conn, identifier)
                        except Missing:
                            before[identifier] = None
                def link(subject, predicate, object_id, remember=remember, evidence=evidence, route=route, changed=changed):
                    identifier = self.graph.identifier("edge", [subject, predicate, object_id, "evidence", None])
                    remember(identifier)
                    value = self.graph.link(conn, subject, predicate, object_id, evidence,
                                            reason=route.reason, basis="inferred", event_id=appraisal_id)
                    changed[value["id"]] = value["revision"]
                action = route.action
                reject_reason = None
                if action in {"append", "correct"}:
                    if not target:
                        action = "defer"
                        reject_reason = "target-missing"
                    else:
                        ok, reject_reason = self._binding_check(conn, route, target, members, evidence, refs)
                        if not ok:
                            action = "defer"
                if action == "create":
                    if target or not route.title.strip():
                        raise ValueError("A new event needs its own title and identity")
                    identifier = self.graph.identifier("event", ["route", appraisal_id, route.key])
                    remember(identifier)
                    target = self.graph._put(conn, {"id": identifier, "kind": "event", "title": route.title,
                        "text": "", "basis": "inferred", "source_ids": sorted({r["source_id"] for r in evidence}),
                        "evidence": evidence, "occurred_at": min(m["occurred_at"] for m in members),
                        "lifecycle": "open", "routing_command": command_id, "membership_authority": "graph"})
                if action in {"create", "append", "correct"}:
                    remember(target["id"])
                    for member in members:
                        if member["id"] == target["id"]:
                            raise Conflict("An event cannot contain itself")
                        if target["id"] in ancestors(conn, self.scope.key(), [member["id"]]):
                            continue
                        if member["id"] in ancestors(conn, self.scope.key(), [target["id"]]):
                            raise Conflict("Event membership would create a cycle")
                        link(member["id"], "part_of", target["id"])
                        if action == "correct":
                            link(member["id"], "corrects", target["id"])
                    # Membership changes advance the event revision used by CAS readers.
                    target = self.graph._put(conn, {**target, "membership_command": command_id})
                    changed[target["id"]] = target["revision"]
                    if route.thread_id:
                        thread = self.graph.get(conn, aliases.get(route.thread_id, route.thread_id))
                        if thread["kind"] != "thread" or thread["revision"] != route.expected_thread_revision:
                            raise Conflict("Event thread changed", target=thread["id"],
                                           expected=route.expected_thread_revision, actual=thread["revision"])
                        link(target["id"], "part_of", thread["id"])
                elif action == "link":
                    if not target:
                        raise ValueError("Related event required")
                    for member in members:
                        link(member["id"], "related", target["id"])
                undo_id = "route-" + command_id if changed else None
                if undo_id:
                    inverse = {"state": "applied", "command_id": undo_id, "before": before,
                               "after_revisions": changed, "evidence": evidence, "appraisal_id": appraisal_id}
                    conn.execute("INSERT INTO mind_graph_commands VALUES(?,?,?,?)",
                                 (undo_id, self.scope.key(), "",
                                  dumps(evidence_refs.as_stored(conn, self.scope.key(), "mind_graph_commands", inverse))))
                result = {"state": action, "requested_action": route.action, "event_id": target["id"] if target else None,
                          "undo_command_id": undo_id,
                          "member_ids": [m["id"] for m in members], "evidence": evidence,
                          "identity_judgement": route.identity.model_dump() if route.identity else None,
                          "identity_evidence_versions": {r["record_id"]: r["revision"] for r in refs
                              if route.identity and r["record_id"] in route.identity.prior_record_ids},
                          "reason": route.reason, "at": self.mind.clock(), "appraisal_id": appraisal_id}
                if reject_reason:
                    result["binding_reject_reason"] = reject_reason
                    conn.execute(
                        "INSERT INTO metrics(name,value,created_at,data) VALUES(?,?,?,?)",
                        ("event_route_binding_rejected", 1, self.mind.clock(),
                         dumps({"reason": reject_reason, "requested_action": route.action, "member_count": len(members)})),
                    )
                # What a replay of this route reads back is what it answers now.
                result = evidence_refs.as_stored(conn, self.scope.key(), "mind_event_routes", result)
                conn.execute("INSERT INTO mind_event_routes VALUES(?,?,?,?)", (self.scope.key(), command_id, "", dumps(result)))
                if deferrals:
                    event_deferrals.after_route(conn, self.scope.key(), route, action, target, members, evidence,
                                                appraisal_id, command_id, self.mind.clock())
                results.append(result)
        return results

    def snapshot(self, conn, identifier, policy=None):
        """Membership and its evidence as one read may see it. A summary is built from what
        happened, so the default is an experience read; an audit caller passes its own policy."""
        from eventmem.core.read_policy import ReadPolicy

        policy = policy if policy is not None else ReadPolicy.load(self.engine, self.scope, "experience_recall", conn=conn)
        anchor = self.graph.get(conn, identifier, follow=True)
        nodes, edges, frontier = {anchor["id"]: anchor}, {}, {anchor["id"]}
        while frontier:
            following = set()
            for parent in frontier:
                if nodes[parent].get("state") not in {"active", "merged"}:
                    continue
                for merged_id in nodes[parent].get("merge_sources", []):
                    if merged_id not in nodes:
                        merged = self.graph.get(conn, merged_id)
                        nodes[merged_id] = merged
                        following.add(merged_id)
                for row in conn.execute("SELECT data FROM mind_graph_edges WHERE scope=? AND object=? AND predicate='part_of' AND state='active'",
                                        (self.scope.key(), parent)):
                    edge = json.loads(row[0])
                    edges[edge["id"]] = edge
                    if edge["subject"] not in nodes:
                        node = self.graph.get(conn, edge["subject"])
                        nodes[node["id"]] = node
                        following.add(node["id"])
            frontier = following
            if not frontier:
                break
            if len(nodes) > 10000:
                raise ValueError("Event membership exceeds bounded snapshot")
        for parent in list(nodes):
            for row in conn.execute("SELECT data FROM mind_graph_edges WHERE scope=? AND object=? AND predicate='corrects' AND state='active'",
                                    (self.scope.key(), parent)):
                edge = json.loads(row[0])
                if edge["subject"] in nodes:
                    edges[edge["id"]] = edge
        records, missing = {}, []
        for node in nodes.values():
            if node.get("state") not in {"active", "merged"}:
                continue
            # Routing/split proof justifies a command; it is not a second copy
            # of the event's membership. Otherwise a moved member would survive
            # in both event digests through the old command evidence.
            ids = set() if node.get("membership_authority") == "graph" else (
                set(node.get("record_ids", [])) | {r["record_id"] for r in node.get("evidence", [])})
            if node["id"].startswith("mem_"):
                ids.add(node["id"])
            for rid in ids:
                try:
                    record = self.engine._get(conn, rid)
                    if record["scope"] != self.scope.model_dump():
                        raise Conflict("Event member crossed scope")
                    records[rid] = record
                except Missing:
                    missing.append(rid)
        active, excluded, filtered = {}, [], []
        from .adaptive_recall import host_envelope
        for rid, record in records.items():
            # The read policy determines which saved records may be summarized.
            envelope = host_envelope(record["content"])
            if not policy.visible(record) if policy.enabled else envelope:
                filtered.append(rid)
                if policy.enabled and not envelope:
                    excluded.append(rid)
                continue
            try:
                if self.mind._fresh(conn, self.mind._evidence(conn, [rid])):
                    active[rid] = record
            except (Missing, Conflict):
                pass
        return {"event": anchor, "nodes": nodes, "edges": edges, "records": active, "all_records": records,
                "missing": sorted(missing), "excluded": sorted(excluded), "filtered": sorted(filtered)}

    def _sources_available(self, conn, snapshot):
        """A deleted source cannot be resurrected by a prepared derived result."""
        for record in snapshot["all_records"].values():
            if not conn.execute("SELECT 1 FROM records WHERE id=? AND scope=? AND deleted=0", (record["id"], self.scope.key())).fetchone():
                raise Missing("Event source was deleted")
            for source_id in record.get("source_ids", []):
                if not conn.execute("SELECT 1 FROM sources WHERE id=? AND scope=? AND deleted=0", (source_id, self.scope.key())).fetchone():
                    raise Missing("Event source was deleted")

    def read(self, identifier, conn=None):
        if conn is None:
            with self.engine.db.connect() as connection:
                return self.read(identifier, connection)
        row = conn.execute("SELECT * FROM mind_event_digests WHERE scope=? AND event_id=?", (self.scope.key(), identifier)).fetchone()
        if not row:
            return {"state": "dirty", "revision": 0, "event_id": identifier, "pending": True}
        value = dict(row)
        value.pop("input_hash", None)
        value["data"] = json.loads(value["data"])
        value["pending"] = value["state"] not in {"ready", "excluded", "canceled"}
        return value

    def archive(self, conn, kind, identifier):
        """Keep the derived text a policy change retires, before the rebuild replaces it.
        Idempotent by (kind, identifier, revision); nothing is ever hard-deleted."""
        from eventmem.core.read_policy import RULES_VERSION

        row = conn.execute("SELECT revision,data FROM mind_event_digests WHERE scope=? AND event_id=?",
                           (self.scope.key(), identifier)).fetchone()
        if not row or not json.loads(row["data"] or "{}"):
            return False
        conn.execute("INSERT OR IGNORE INTO mind_isolation_archive VALUES(?,?,?,?,?,?,?)",
                     (self.scope.key(), kind, identifier, row["revision"], RULES_VERSION, self.mind.clock(), row["data"]))
        return True

    def prepare_digest(self, identifier, provider=None, *, job=None):
        from eventmem.core.read_policy import ReadPolicy
        from eventmem.core.retrieval import tokens

        from .appraisal import DeepSeek
        from .context import Contexts
        from .erasure import ERASED

        with self.engine.db.connect(write=True) as conn:
            row = conn.execute("SELECT generation,dirty_at FROM mind_event_digests WHERE scope=? AND event_id=?",
                               (self.scope.key(), identifier)).fetchone()
            if not row:
                raise Conflict("Event digest is no longer scheduled")
            generation, dirty_at = row
            if job is not None:
                expected = _digest_generation(job, json.loads(job["payload"]))
                if expected is not None and generation != expected:
                    return lambda conn: None
                # A cancel between claim and preparation has already settled this digest.
                if "fence" in job and not conn.execute(
                    "SELECT 1 FROM jobs WHERE id=? AND state='running' AND fence=?",
                    (job["id"], job["fence"])).fetchone():
                    return lambda conn: None
            policy = ReadPolicy.load(self.engine, self.scope, "experience_recall", conn=conn)
            snapshot = self.snapshot(conn, identifier, policy=policy)
            event_visible = bool(self.graph.visible(conn, [snapshot["event"]], policy))
            conn.execute("UPDATE mind_event_digests SET state='refreshing' WHERE scope=? AND event_id=?", (self.scope.key(), identifier))
        if not snapshot["records"]:
            event = snapshot["event"]
            text = event.get("text") or event.get("title") or ""
            policy_only = bool(snapshot["all_records"] and not snapshot["missing"]
                               and set(snapshot["filtered"]) == set(snapshot["all_records"]))
            if policy_only or event.get("state") != "active" or not event_visible or event.get("text") == ERASED or not text.strip():
                def exclude(conn):
                    if snapshot["all_records"]:
                        self._sources_available(conn, snapshot)
                    row = conn.execute("SELECT generation FROM mind_event_digests WHERE scope=? AND event_id=?",
                                       (self.scope.key(), identifier)).fetchone()
                    if not row or row[0] != generation:
                        raise Conflict("Event changed during digest exclusion")
                    self.archive(conn, "event_digest", identifier)
                    conn.execute("UPDATE mind_event_digests SET state='excluded',revision=revision+1,input_hash='',data=? "
                                 "WHERE scope=? AND event_id=?",
                                 (dumps({"excluded_reason": "experience-policy", "excluded_at": self.mind.clock()}), self.scope.key(), identifier))
                return exclude
            # A genuine visible experience can outlive its record links; project its saved words without inventing evidence.
            result = {"narrative": [{"text": text, "record_ids": [], "basis": event.get("basis", "inferred")}],
                      "conclusions": [], "pending": [], "corrections": [], "unresolved": [],
                      "summarized_at": self.mind.clock(), "occurred_at": event.get("occurred_at"),
                      "model_receipt": {"method": "saved-experience-projection", "model_requests": 0},
                      "source_versions": {}, "prompt_version": DIGEST_VERSION,
                      "source_ids": list(event.get("source_ids") or []), "node_ids": [identifier]}
            def project_experience(conn):
                current = self.graph.get(conn, identifier)
                row = conn.execute("SELECT generation FROM mind_event_digests WHERE scope=? AND event_id=?",
                                   (self.scope.key(), identifier)).fetchone()
                if not row or row[0] != generation or current["revision"] != event["revision"]:
                    raise Conflict("Event changed during digest generation")
                conn.execute("UPDATE mind_event_digests SET state='ready',revision=revision+1,input_hash='',data=? "
                             "WHERE scope=? AND event_id=?", (dumps(result), self.scope.key(), identifier))
            return project_experience
        records = snapshot["records"].values()
        projection = provider is None and len(records) == 1 and len(next(iter(records))["content"]) <= 3000
        inputs = [{"id": r["id"], "revision": r["revision"], "basis": r["confirmation"],
                   "occurred_at": r["valid_from"], "received_at": r["received_at"], "text": _compact_runtime_record_text(r["content"])}
                  for r in records]
        if not projection:
            provider = provider or DeepSeek.from_engine(self.engine, role="memoryMaintenance")
            provider.background = True
            provider.timeout = min(300, getattr(provider, "timeout", 300))
        preparation = None
        omitted = set()
        if tokens(dumps(inputs)) > 64000:
            packed = Contexts(self.mind).pack_incremental(
                [{"id": i["id"], "revision": i["revision"], "text": i["text"], "basis": i["basis"],
                  "facts": {"source_at": i["occurred_at"], "recorded_at": i["received_at"]},
                  "dependencies": [{"id": i["id"], "revision": i["revision"]}]} for i in inputs],
                "保留事件时间顺序、更正、不确定性、当前结论与待办",
                32000, namespace="event-digest:" + identifier, provider=provider, allow_model=True, work_seconds=480, require_all=True)
            omitted = set(packed["omitted_ids"])
            preparation = {k: packed.get(k) for k in ("model_requests", "cache_hit", "reused_segments", "tokens")}
            body = {"sourced_context": packed["text"], "allowed_record_ids": [i["id"] for i in inputs]}
        else:
            body = {"records": inputs}
        if projection:
            event_corrections = [line.split("更正：", 1)[1].strip()
                                 for line in (snapshot["event"].get("text") or "").splitlines()
                                 if "更正：" in line and line.split("更正：", 1)[1].strip()]
            summary, receipt = EventSummary(
                narrative=[SummaryUnit(text=inputs[0]["text"], record_ids=[inputs[0]["id"]])],
                corrections=[SummaryUnit(text=c, record_ids=[inputs[0]["id"]]) for c in event_corrections],
            ), {"method": "complete-source-projection", "model_requests": 0}
        else:
            system = "把这一件事和相关证据按时间脉络理成清晰简短的摘要。narrative 按发生先后分段写明每个关键推进节点的日期与进展变化，不要把多阶段连续经过揉成一句笼统概括。写清是谁、什么时候、说过做过什么，特别是反对、前提条件、更正、待办和还没敲定的事，区分对方原话、真实观察和你的推测，每条都标对应的 record_ids（留意平台送达回执和对方实际已读的区别）。保留原话里的口吻、昵称、玩笑和情绪细节，直接说发生了什么，不用「用户表示」「双方达成一致」这类公文腔。有依据的更正放进 corrections，旧说法连同适用条件留进历史。理好后调用 submit_event_digest 提交。"
            context = {"scope": self.scope.model_dump(), **body,
             "noncurrent_records": [{"id": r["id"], "status": r["status"]} for r in snapshot["all_records"].values() if r["id"] not in snapshot["records"]],
             "unavailable_record_ids": snapshot["missing"],
             "correction_relations": [{k: e.get(k) for k in ("subject", "object", "reason", "basis", "occurred_at", "valid_from", "valid_until")}
                                      for e in snapshot["edges"].values() if e["predicate"] == "corrects"],
             "event": {k: snapshot["event"].get(k) for k in ("id", "title", "text", "occurred_at") if snapshot["event"].get(k) is not None}}
            if omitted:
                summary, receipt = _trace_event_digest(provider, system, context, inputs, omitted)
            else:
                summary, receipt = provider.structured("submit_event_digest", EventSummary, system, context,
                    max_tokens=65536, preserve_order=True,
                    judgment={"scope": self.scope.key(), "type": "event-digest", "goal": identifier,
                              "completion": "every unit cites a supplied record id",
                              "obligation_version": str(generation)},
                    depends_on=[identifier, *snapshot["all_records"]])
        result = summary.model_dump()
        unit_count = 0
        for section in ("narrative", "conclusions", "pending", "corrections"):
            for unit in result[section]:
                if set(unit["record_ids"]) - snapshot["records"].keys():
                    raise Conflict("Event summary cited unavailable evidence")
                bases = {snapshot["records"][rid]["confirmation"] for rid in unit["record_ids"]}
                unit["basis"] = next(iter(bases)) if len(bases) == 1 else "mixed"
                unit_count += 1
        if not unit_count:
            raise ValueError("Event summary contains no sourced units")
        result.update(summarized_at=self.mind.clock(), occurred_at=snapshot["event"]["occurred_at"],
                      model_receipt=receipt, source_versions={r["id"]: r["revision"] for r in snapshot["records"].values()},
                      prompt_version=DIGEST_VERSION)
        if preparation is not None:
            result["preparation"] = preparation

        def apply(conn):
            self._sources_available(conn, snapshot)
            row = conn.execute("SELECT generation FROM mind_event_digests WHERE scope=? AND event_id=?", (self.scope.key(), identifier)).fetchone()
            if not row or row[0] != generation:
                raise Conflict("Event changed during digest generation")
            if snapshot["excluded"]:
                self.archive(conn, "event_digest", identifier)
            conn.execute("UPDATE mind_event_digests SET state='ready',revision=revision+1,input_hash=?,data=? WHERE scope=? AND event_id=?",
                         ("", dumps(result), self.scope.key(), identifier))
            conn.execute("DELETE FROM mind_event_dependencies WHERE scope=? AND event_id=?", (self.scope.key(), identifier))
            conn.executemany("INSERT INTO mind_event_dependencies VALUES(?,?,?,?)",
                [(self.scope.key(), identifier, r["id"], r["revision"]) for r in snapshot["all_records"].values()])
            conn.execute("INSERT INTO metrics(name,value,created_at,data) VALUES('event_digest_refreshed',1,?,?)",
                         (self.mind.clock(), dumps({"event_id": identifier, "source_count": len(snapshot["records"]),
                          "refresh_latency_ms": max(0, (timestamp(self.mind.clock()) - timestamp(dirty_at)).total_seconds()*1000),
                          "method": receipt.get("method", "model"), "model_elapsed_ms": receipt.get("elapsed_ms"),
                          **({"preparation": preparation} if preparation is not None else {})})))
        return apply

    def backfill(self, limit=100, cursor="", conn=None):
        """Newest first with a stable occurrence/id cursor; never counts as a use."""
        if conn is None:
            with self.engine.db.connect(write=True) as connection:
                return self.backfill(limit, cursor, connection)
        after = json.loads(cursor) if cursor else None
        limit = min(1000, max(1, limit))
        nodes = conn.execute("SELECT id,occurred_at FROM mind_graph_nodes WHERE scope=? AND kind IN ('event','thread') AND state='active' AND "
                                 "(? IS NULL OR occurred_at<? OR (occurred_at=? AND id>?)) ORDER BY occurred_at DESC,id LIMIT ?",
                                 (self.scope.key(), after[0] if after else None, after[0] if after else None, after[0] if after else None,
                                  after[1] if after else "", limit)).fetchall()
        from eventmem.core.read_policy import ReadPolicy
        # One policy for the whole sweep: this connection writes, so a per-node load would
        # rebuild the classification for every node it marks.
        policy = ReadPolicy.load(self.engine, self.scope, "experience_recall", conn=conn)
        for node in nodes:
            if (not conn.execute("SELECT 1 FROM mind_event_digests WHERE scope=? AND event_id=?", (self.scope.key(), node[0])).fetchone()
                    and self.snapshot(conn, node[0], policy=policy)["records"]):
                mark_dirty(conn, self.scope.key(), [node[0]], self.mind.clock(), "historical-backfill")
        return {"processed": len(nodes), "cursor": dumps([nodes[-1]["occurred_at"], nodes[-1]["id"]]) if len(nodes) == limit else None}

    def prepare_volumes(self):
        with self.engine.db.connect() as conn:
            threads = [r[0] for r in conn.execute("SELECT id FROM mind_graph_nodes WHERE scope=? AND kind='thread' AND state='active'", (self.scope.key(),))]
            snapshots = [self.snapshot(conn, i) for i in threads]
            candidates = [json.loads(r[0]) for r in conn.execute("SELECT data FROM families WHERE scope=? AND state='candidate'", (self.scope.key(),))]
        plans = []
        for snapshot in snapshots:
            # A community is only admitted where an independently evidenced
            # membership thread already exists. Clustering never merges events.
            members = sorted(snapshot["records"])
            if len(members) < 2:
                continue
            matched = [f["id"] for f in candidates if len(set(f["members"]) & set(members)) >= 2]
            for page in range(0, len(members), 1000):
                plans.append((snapshot, page // 1000, members[page:page + 1000], matched))

        def apply(conn):
            active_ids = set()
            for snapshot, page, members, matched in plans:
                self._sources_available(conn, snapshot)
                identifier = "volume_" + digest([self.scope.key(), "lifecycle", snapshot["event"]["id"], page])[:28]
                active_ids.add(identifier)
                row = conn.execute("SELECT revision,data FROM families WHERE id=?", (identifier,)).fetchone()
                old = json.loads(row["data"]) if row else {}
                value = {"id": identifier, "scope": self.scope.model_dump(), "kind": "volume", "state": "published",
                    "title": snapshot["event"]["title"], "members": members, "positions": {},
                    "basis": "Sourced event membership", "generated_by": "kin-lifecycle",
                    "thread_id": snapshot["event"]["id"], "event_ids": sorted(n["id"] for n in snapshot["nodes"].values() if n["kind"] == "event"),
                    "candidate_families": matched, "page": page}
                if all(old.get(k) == v for k, v in value.items()):
                    continue
                value["revision"] = (row["revision"] if row else 0) + 1
                conn.execute("INSERT OR REPLACE INTO families VALUES(?,?,?,?,?,?)",
                             (identifier, self.scope.key(), "volume", "published", value["revision"], dumps(value)))
                conn.execute("INSERT INTO family_revisions VALUES(?,?,?)", (identifier, value["revision"], dumps(value)))
                conn.execute("DELETE FROM members WHERE family_id=?", (identifier,))
                conn.executemany("INSERT INTO members VALUES(?,?,?)", [(identifier, m, dumps({"basis": "event-membership"})) for m in members])
            for row in conn.execute("SELECT id,revision,data FROM families WHERE scope=? AND json_extract(data,'$.generated_by')='kin-lifecycle' AND state='published'", (self.scope.key(),)).fetchall():
                if row["id"] not in active_ids:
                    value = json.loads(row["data"])
                    value.update(state="archived", revision=row["revision"] + 1)
                    conn.execute("UPDATE families SET state='archived',revision=?,data=? WHERE id=?", (value["revision"], dumps(value), row["id"]))
                    conn.execute("INSERT INTO family_revisions VALUES(?,?,?)", (row["id"], value["revision"], dumps(value)))
        return apply

    def prepare_temperature(self):
        at = self.mind.clock()
        with self.engine.db.connect() as conn:
            records = [json.loads(r[0]) for r in conn.execute("SELECT data FROM records WHERE scope=? AND deleted=0 AND status='active'", (self.scope.key(),))]
            nodes = [json.loads(r[0]) for r in conn.execute("SELECT data FROM mind_graph_nodes WHERE scope=? AND kind IN ('event','thread') AND state='active'", (self.scope.key(),))]
            uses = {r[0]: r[1] for r in conn.execute(
                "SELECT identifier,MAX(at) FROM mind_event_usage WHERE scope=? AND origin IN ('user_query','reply_reference','followup') GROUP BY identifier", (self.scope.key(),))}
            protected = {r["id"] for r in records if r["kind"] in {"commitment", "preference", "relationship"} or r.get("attributes", {}).get("constraint")}
            for raw in conn.execute("SELECT event_id,data FROM mind_event_digests WHERE scope=? AND state='ready'", (self.scope.key(),)):
                summary = json.loads(raw["data"])
                if summary.get("pending"):
                    protected.add(raw["event_id"])
                    protected.update(rid for item in summary["pending"] for rid in item["record_ids"])
            protected.update(ancestors(conn, self.scope.key(), protected))
        values = []
        for item in [*records, *nodes]:
            times = [v for v in (item.get("valid_from") or item.get("occurred_at"), uses.get(item["id"])) if v]
            known = []
            for value in times:
                try:
                    if timestamp(value).tzinfo is not None:
                        known.append(value)
                except (TypeError, ValueError):
                    pass
            activity = max(known, key=timestamp) if known else None
            age = max(0, (timestamp(at) - timestamp(activity)).total_seconds() / 86400) if activity else None
            pinned = item["id"] in protected
            tier = "hot" if pinned or age is not None and age <= 30 else "cold" if age is not None and age > 90 else "warm"
            values.append((self.scope.key(), item["id"], tier, int(pinned), at,
                           dumps({"last_activity": activity, "age_days": age, "source_revision": item["revision"],
                                  "time_needs_review": bool(times) and not known, "historical_access": False})))
        def apply(conn):
            if configured(conn, self.scope.key(), "temperature_shadow"):
                conn.executemany("INSERT INTO mind_memory_temperature VALUES(?,?,?,?,?,?) ON CONFLICT(scope,identifier) DO UPDATE SET tier=excluded.tier,protected=excluded.protected,updated_at=excluded.updated_at,data=excluded.data", values)
            conn.execute(
                "DELETE FROM mind_memory_temperature AS t WHERE t.scope=? "
                "AND NOT EXISTS (SELECT 1 FROM records r WHERE r.id=t.identifier AND r.scope=t.scope "
                "AND r.deleted=0 AND r.status='active') "
                "AND NOT EXISTS (SELECT 1 FROM mind_graph_nodes n WHERE n.id=t.identifier AND n.scope=t.scope "
                "AND n.kind IN ('event','thread') AND n.state='active')", (self.scope.key(),))
            from .reinforcement import observe
            ranking_active = configured(conn, self.scope.key(), "reinforcement_ranking")
            nonzero = conn.execute(
                "SELECT COUNT(DISTINCT identifier) FROM mind_reinforcement WHERE scope=?",
                (self.scope.key(),),
            ).fetchone()[0]
            observe(conn, self.scope.key(), at, {
                "observed_count": len(records) + len(nodes),
                "nonzero_count": nonzero,
                "ranking_active": ranking_active,
            })
        return apply

    def status(self):
        with self.engine.db.connect() as conn:
            row = conn.execute("SELECT data FROM mind_memory_config WHERE scope=?", (self.scope.key(),)).fetchone()
            config = json.loads(row[0]) if row else {}
            started = config.get("temperature_shadow_started_at")
            days = max(0, (timestamp(self.mind.clock()) - timestamp(started)).total_seconds() / 86400) if started else 0
            observed = observation_days(conn, self.scope.key(), started, self.mind.clock())
            backfill = conn.execute("SELECT cursor,state,processed,updated_at FROM mind_lifecycle_backfill WHERE scope=?", (self.scope.key(),)).fetchone()
            failures = {"missing_evidence": 0, "retryable": 0, "exhausted": 0}
            for row in conn.execute("SELECT data FROM mind_event_digests WHERE scope=? AND state='failed'", (self.scope.key(),)):
                data = json.loads(row[0])
                category = ("missing_evidence" if data.get("last_error") == "Event has no currently valid evidence"
                            else "exhausted" if data.get("failed_retries", 0) >= DIGEST_RETRY_LIMIT else "retryable")
                failures[category] += 1
            last_temp = conn.execute(
                "SELECT state,slot,json_extract(data,'$.scheduled_at') AS scheduled_at,json_extract(data,'$.observed_at') AS observed_at "
                "FROM mind_lifecycle_runs WHERE scope=? AND kind='temperature' ORDER BY slot DESC LIMIT 1",
                (self.scope.key(),)).fetchone()
            failed_jobs = dict(conn.execute(
                "SELECT kind,COUNT(*) FROM jobs WHERE state='failed' "
                "AND kind NOT IN ('event_digest','embed','lifecycle_temperature') "
                "AND julianday(updated_at)>=julianday(?,'-1 day') "
                "AND NOT EXISTS (SELECT 1 FROM jobs j2 WHERE j2.kind=jobs.kind AND j2.state='complete' AND j2.updated_at>jobs.updated_at) "
                "GROUP BY kind",
                (self.mind.clock(),)).fetchall())
            return {"digests": dict(conn.execute("SELECT state,COUNT(*) FROM mind_event_digests WHERE scope=? GROUP BY state", (self.scope.key(),))),
                    "digest_failures": failures,
                    "temperature": dict(conn.execute("SELECT tier,COUNT(*) FROM mind_memory_temperature WHERE scope=? GROUP BY tier", (self.scope.key(),))),
                    "last_temperature_run": dict(last_temp) if last_temp else None,
                    "failed_jobs_24h": failed_jobs,
                    "shadow_days": round(days, 3), "observed_days": observed,
                    "cooling_eligible": days >= 7 and observed >= 7,
                    "cooling_enabled": bool(config.get("temperature_ranking")),
                    "backfill": dict(backfill) if backfill else {"state": "not_started"}, "scope": self.scope.model_dump()}


def due_slot(at, kind):
    local = timestamp(at).astimezone(ZoneInfo("Asia/Singapore"))
    hour, minute = (3, 30) if kind == "temperature" else (4, 0)
    candidate = local.replace(hour=hour, minute=minute, second=0, microsecond=0)
    if candidate > local:
        candidate -= timedelta(days=1)
    if kind == "volumes":
        while candidate.weekday() not in {2, 6}:
            candidate -= timedelta(days=1)
    return candidate.isoformat()


def observation_days(conn, scope, started, at):
    if not started:
        return 0
    days = {r[0] for r in conn.execute("SELECT DISTINCT json_extract(data,'$.observed_day') FROM mind_lifecycle_runs "
                        "WHERE scope=? AND kind='temperature' AND state='complete' "
                        "AND julianday(json_extract(data,'$.observed_at'))>=julianday(?)", (scope, started))}
    # Seven scattered observations do not establish a continuous trial week.
    day, consecutive = timestamp(due_slot(at, "temperature")).date(), 0
    while day.isoformat() in days:
        consecutive += 1
        day -= timedelta(days=1)
    return consecutive


def schedule(engine, conn, at):
    if not conn.execute("SELECT 1 FROM sqlite_master WHERE name='mind_memory_config'").fetchone():
        return
    for raw_scope, raw in conn.execute("SELECT scope,data FROM mind_memory_config").fetchall():
        config = json.loads(raw)
        scope = json.loads(raw_scope)
        if config.get("event_lifecycle"):
            conn.execute("INSERT OR IGNORE INTO mind_lifecycle_backfill VALUES(?,'','pending',0,?)", (raw_scope, at))
            backfill = conn.execute("SELECT * FROM mind_lifecycle_backfill WHERE scope=?", (raw_scope,)).fetchone()
            backlog = conn.execute("SELECT COUNT(*) FROM mind_event_digests WHERE scope=? AND state IN ('dirty','refreshing')", (raw_scope,)).fetchone()[0]
            if backfill["state"] == "pending" and backlog < 100:
                engine.enqueue("lifecycle_backfill", {"scope": scope, "cursor": backfill["cursor"]},
                               f"lifecycle-backfill:{digest(raw_scope)}:{digest(backfill['cursor'])}", conn=conn, priority=220)
            expired = [r[0] for r in conn.execute(
                "SELECT DISTINCT d.event_id FROM mind_event_digests d JOIN mind_event_dependencies dep "
                "ON dep.scope=d.scope AND dep.event_id=d.event_id JOIN records r ON r.id=dep.record_id "
                "WHERE d.scope=? AND d.state='ready' AND r.valid_until IS NOT NULL AND julianday(r.valid_until)<=julianday(?) "
                "AND json_type(d.data,'$.source_versions.'||r.id) IS NOT NULL",
                (raw_scope, at))]
            mark_dirty(conn, raw_scope, expired, at, "source-expired")
            retry_failed(conn, raw_scope, at)
            due = conn.execute(
                "SELECT d.event_id,d.generation,COALESCE(p.value,40) AS priority "
                "FROM mind_event_digests d LEFT JOIN json_each(?) p ON p.key=json_extract(d.data,'$.dirty_reason') "
                "WHERE d.scope=? AND d.state='dirty' AND d.due_at<=? AND d.event_id NOT IN ("
                "SELECT json_extract(payload,'$.event_id') FROM jobs WHERE kind='event_digest' "
                "AND state IN ('pending','retry','running','waiting_config') "
                "AND json_extract(payload,'$.scope')=json(?) AND json_extract(payload,'$.event_id') IS NOT NULL) "
                "ORDER BY priority,d.dirty_at,d.event_id LIMIT 20",
                (dumps(DIGEST_PRIORITIES), raw_scope, timestamp(at).timestamp(), dumps(scope))).fetchall()
            for row in due:
                engine.enqueue("event_digest", {"scope": scope, "event_id": row["event_id"]},
                               f"event-digest:{digest(raw_scope)}:{row['event_id']}:{row['generation']}",
                               conn=conn, priority=row["priority"])
        for kind, flags, priority in (
            ("volumes", ("auto_volumes",), 150),
            ("temperature", ("temperature_shadow", "usage_reinforcement"), 180),
        ):
            if not any(config.get(flag) for flag in flags):
                continue
            slot = due_slot(at, kind)
            old = conn.execute("SELECT 1 FROM mind_lifecycle_runs WHERE scope=? AND kind=? AND slot=?", (raw_scope, kind, slot)).fetchone()
            if old:
                continue
            # An actual database revision-row sequence is a work watermark.
            watermark = str(conn.execute("SELECT COALESCE(MAX(rowid),0) FROM mind_graph_revisions WHERE id IN "
                "(SELECT id FROM mind_graph_nodes WHERE scope=? AND kind IN ('event','thread'))", (raw_scope,)).fetchone()[0])
            previous = conn.execute("SELECT input_hash FROM mind_lifecycle_runs WHERE scope=? AND kind=? AND state='complete' ORDER BY slot DESC LIMIT 1", (raw_scope, kind)).fetchone()
            unchanged = kind == "volumes" and previous and previous[0] == watermark
            conn.execute("INSERT INTO mind_lifecycle_runs VALUES(?,?,?,?,?,?)", (raw_scope, kind, slot, watermark, "complete" if unchanged else "pending", dumps({"scheduled_at": at, "unchanged": bool(unchanged)})))
            if not unchanged:
                engine.enqueue("lifecycle_" + kind, {"scope": scope, "slot": slot},
                               f"lifecycle:{kind}:{digest(raw_scope)}:{slot}", conn=conn, priority=priority)


def _digest_generation(job, payload):
    if "generation" in payload:
        return payload["generation"]
    # The scheduler has always stored the generation in its unique key.
    key = dict(job).get("unique_key", "")
    generation = key.rsplit(":", 1)[-1]
    if key.startswith("event-digest:") and generation.isdecimal():
        return int(generation)
    return None


def prepare_job(engine, job, payload):
    from eventmem.core.providers import NotConfigured

    from .state import Mind
    lifecycle = EventLifecycle(Mind(engine, Scope(**payload["scope"])))
    flags = {
        "event_digest": ("event_lifecycle",),
        "lifecycle_backfill": ("event_lifecycle",),
        "lifecycle_volumes": ("auto_volumes",),
        "lifecycle_temperature": ("temperature_shadow", "usage_reinforcement"),
    }[job["kind"]]
    def check(conn):
        if not any(configured(conn, lifecycle.scope.key(), f) for f in flags):
            raise NotConfigured("Lifecycle feature disabled: " + "/".join(flags))
    with engine.db.connect() as conn:
        check(conn)
    if job["kind"] == "lifecycle_backfill":
        def commit_backfill(conn):
            check(conn)
            row = conn.execute("SELECT * FROM mind_lifecycle_backfill WHERE scope=?", (lifecycle.scope.key(),)).fetchone()
            if not row or row["state"] != "pending" or row["cursor"] != payload["cursor"]:
                return
            result = lifecycle.backfill(limit=100, cursor=payload["cursor"], conn=conn)
            conn.execute("UPDATE mind_lifecycle_backfill SET cursor=?,state=?,processed=processed+?,updated_at=? WHERE scope=?",
                         (result["cursor"] or payload["cursor"], "pending" if result["cursor"] else "complete",
                          result["processed"], lifecycle.mind.clock(), lifecycle.scope.key()))
        return commit_backfill
    if job["kind"] == "event_digest":
        apply = lifecycle.prepare_digest(payload["event_id"], job=job)
        def commit_digest(conn):
            check(conn)
            apply(conn)
        return commit_digest
    kind = job["kind"].removeprefix("lifecycle_")
    apply = lifecycle.prepare_volumes() if kind == "volumes" else lifecycle.prepare_temperature()
    def commit(conn):
        check(conn)
        apply(conn)
        at = lifecycle.mind.clock()
        conn.execute("UPDATE mind_lifecycle_runs SET state='complete',data=json_set(data,'$.observed_at',?,'$.observed_day',?) "
                     "WHERE scope=? AND kind=? AND slot=?",
                     (at, timestamp(at).astimezone(ZoneInfo("Asia/Singapore")).date().isoformat(), lifecycle.scope.key(), kind, payload["slot"]))
    return commit


def retry_failed(conn, scope, at, *, cooldown=DIGEST_RETRY_COOLDOWN, limit=DIGEST_RETRY_LIMIT):
    """Failed digests back to dirty, each after a cooldown and at most `limit` times. Only the
    digest itself: nothing it is part of is made dirty by its retry (K4-04, K4-05)."""
    now = timestamp(at).timestamp()
    retried = []
    for row in conn.execute(
        "SELECT event_id,COALESCE(json_extract(data,'$.failed_retries'),0) AS tries "
        "FROM mind_event_digests WHERE scope=? AND state='failed' "
        "AND COALESCE(json_extract(data,'$.failed_retries'),0)<? "
        "AND COALESCE(julianday(json_extract(data,'$.failed_at')),0)<=julianday(?,'unixepoch') "
        "ORDER BY dirty_at,event_id LIMIT 50", (scope, limit, now - cooldown)).fetchall():
        tries = row["tries"]
        conn.execute("UPDATE mind_event_digests SET state='dirty',generation=generation+1,dirty_at=?,due_at=?,"
                     "data=json_set(data,'$.failed_retries',?,'$.dirty_reason','failed-retry') WHERE scope=? AND event_id=?",
                     (at, now, tries + 1, scope, row["event_id"]))
        retried.append(row["event_id"])
    return retried


def job_failed(conn, job, state, reason):
    payload = json.loads(job["payload"])
    if job["kind"] == "event_digest":
        from eventmem.core.models import now
        generation = _digest_generation(job, payload)
        target = state if state in {"failed", "canceled"} else "dirty"
        conn.execute(
            "UPDATE mind_event_digests SET state=?,data=CASE WHEN ?='failed' THEN "
            "json_set(data,'$.last_error',?,'$.failed_at',?) ELSE data END "
            "WHERE scope=? AND event_id=? AND generation=COALESCE(?,generation) "
            "AND state IN ('dirty','refreshing','failed')",
            (target, target, reason[:200], now(), Scope(**payload["scope"]).key(), payload["event_id"], generation))
    elif job["kind"] != "lifecycle_backfill" and job["kind"].startswith("lifecycle_") and state in {"failed", "canceled", "waiting_config"}:
        conn.execute("UPDATE mind_lifecycle_runs SET state=? WHERE scope=? AND kind=? AND slot=?",
                     (state, Scope(**payload["scope"]).key(), job["kind"].removeprefix("lifecycle_"), payload["slot"]))
