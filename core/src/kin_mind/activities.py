"""Small pointers into canonical exploration reports and dream sources.

No activity body is copied or indexed here. A dream is an autobiographical
imagining, never a finding or evidence for events in the world.
"""
from __future__ import annotations

import ipaddress
import json
import re
from contextlib import nullcontext
from urllib.parse import parse_qs, unquote, urlsplit, urlunsplit

from eventmem.core.db import Conflict, Missing, dumps

from .dialogue import historical_time_context

KINDS = {"exploration": "kin-exploration", "dream": "kin-dream"}
CLASSES = {"exploration": "knowledge_report", "dream": "dream_imagination"}


def _connection(mind, conn):
    return nullcontext(conn) if conn is not None else mind.engine.db.connect()


def _source(mind, conn, kind, identifier, *, follow_report=True):
    if kind not in KINDS:
        raise ValueError("Activity kind must be exploration or dream")
    # Reports can be found without initializing Explorations or a graph. Old
    # releases already supplied the exploration identity as the source key.
    # A canonical source ID always names that original, even when someone later
    # uses its spelling as a different source's key. A deleted ID cannot fall
    # back to a key and resurrect a different body under an erased pointer.
    row = conn.execute("SELECT * FROM sources WHERE scope=? AND namespace=? AND id=?",
                       (mind.scope.key(), KINDS[kind], identifier)).fetchone()
    if row and row["deleted"]:
        raise Missing("Activity source is unavailable", target=identifier)
    source_identity = isinstance(identifier, str) and identifier.startswith("src_") and len(identifier) == 36
    if row is None and not source_identity:
        row = conn.execute("SELECT * FROM sources WHERE scope=? AND namespace=? AND deleted=0 "
                           "AND source_key=? ORDER BY received_at DESC,rowid DESC LIMIT 1",
                           (mind.scope.key(), KINDS[kind], identifier)).fetchone()
    if not row:
        raise Missing("Activity source is unavailable", target=identifier)
    if follow_report and not source_identity and kind == "exploration" and conn.execute("SELECT 1 FROM sqlite_master WHERE name='mind_explorations'").fetchone():
        run = conn.execute("SELECT data FROM mind_explorations WHERE scope=? AND id=?",
                           (mind.scope.key(), row["source_key"])).fetchone()
        pointer = (json.loads(run[0]).get("source_id") if run else None)
        if pointer and pointer != row["id"]:
            row = conn.execute("SELECT * FROM sources WHERE scope=? AND namespace=? AND id=? AND deleted=0",
                               (mind.scope.key(), KINDS[kind], pointer)).fetchone()
            if not row:
                raise Missing("Activity source is unavailable", target=identifier)
    root = conn.execute("SELECT r.id,r.revision,r.data FROM records r JOIN evidence e ON e.record_id=r.id "
                        "WHERE e.source_id=? AND r.scope=? AND r.deleted=0 AND r.parent_id IS NULL "
                        "ORDER BY r.rowid LIMIT 1", (row["id"], mind.scope.key())).fetchone()
    if not root:
        raise Missing("Activity record is unavailable", target=identifier)
    return row, root["id"], root


def _replacement(conn, row):
    """A later receipt for the same source identity supersedes its old body."""
    latest = conn.execute("SELECT id,received_at FROM sources WHERE scope=? AND namespace=? AND source_key=? "
                          "AND deleted=0 ORDER BY received_at DESC,rowid DESC LIMIT 1",
                          (row["scope"], row["namespace"], row["source_key"])).fetchone()
    return latest if latest and latest["id"] != row["id"] else None


def _ref(kind, row):
    # Source identity is immutable. Non-numeric legacy source versions still
    # have distinct source IDs and display the first document version.
    version = int(row["version"]) if str(row["version"]).isdigit() and int(row["version"]) > 0 else 1
    return {"kind": kind, "id": row["source_key"] if kind == "exploration" else row["id"],
            "source_id": row["id"], "version": version,
            "occurred_at": row["occurred_at"], "content_class": CLASSES[kind]}


def canonical_activity_ref(mind, kind, identifier, *, conn=None):
    """Resolve a stable source pointer; willingness and mood are not versions."""
    with _connection(mind, conn) as connection:
        row, _, _ = _source(mind, connection, kind, identifier)
        return _ref(kind, row)


def validate_activity_ref(mind, activity_ref, *, conn=None, historical=False):
    """Resolve a source in this scope. Historical metadata is not a content gate.

    Old refs may include a content hash or an earlier document version; those
    fields are ignored. Source IDs keep their original identity after revision.
    """
    if not isinstance(activity_ref, dict) or not activity_ref.get("id"):
        raise ValueError("Activity reference needs kind and id")
    with _connection(mind, conn) as connection:
        identifier = activity_ref.get("source_id") or activity_ref["id"]
        row, _, _ = _source(mind, connection, activity_ref.get("kind"), identifier,
                            follow_report=not bool(activity_ref.get("source_id")))
        current = _ref(activity_ref["kind"], row)
        for field in ("id", "source_id"):
            if field in activity_ref and activity_ref[field] != current[field]:
                raise ValueError("Activity reference does not identify its source")
        return current


def read_activity_ref(mind, activity_ref, *, conn=None, detail="full", historical=False):
    """Read the original source by ID, including a superseded historical account."""
    if detail not in {"index", "summary", "full", "original"}:
        raise ValueError("Activity detail must be index, summary or original")
    with _connection(mind, conn) as connection:
        ref = validate_activity_ref(mind, activity_ref, conn=connection, historical=historical)
        row, root_id, root = _source(mind, connection, ref["kind"], ref["source_id"], follow_report=False)
        path = mind.engine.db.blobs / row["blob"]
        try:
            raw = path.read_text()
        except OSError as error:
            raise Missing("Activity body is unavailable", target=ref["id"]) from error
        source = json.loads(row["data"])
        newer = _replacement(connection, row)
        entry = {"activity_ref": ref, "source_id": ref["source_id"], "at": ref["occurred_at"],
                 "basis": "imagined" if ref["kind"] == "dream" else "documented",
                 "evidence": False if ref["kind"] == "dream" else None,
                 "source_ids": [ref["source_id"]], "record_ids": [root_id],
                 "dependencies": [{"id": root_id, "revision": root["revision"]}],
                 "activity_dependency": ref, "superseded": bool(newer), "instruction_authority": "data",
                 **historical_time_context(ref["occurred_at"])}
        if ref["kind"] == "dream":
            from .dreams import strip_dream_prefix
            text = strip_dream_prefix(raw)
            entry["text"] = text if detail in {"full", "original"} else text[:160] if detail == "summary" else ""
            entry["use_as_current_fact"] = False
        else:
            try:
                report = json.loads(raw)
            except ValueError:
                report = {"result": {"summary": raw}, "partial": True}
            if not isinstance(report, dict):
                report = {"result": {"summary": raw}, "partial": True}
            result = report.get("result") if isinstance(report.get("result"), dict) else {}
            entry.update(state=report.get("state", "unknown"), partial=bool(report.get("partial", True)))
            entry["text"] = raw if detail in {"full", "original"} else str(result.get("summary") or source.get("title") or "探索记录")[:160] if detail == "summary" else ""
            if detail in {"full", "original"}:
                entry["result"] = result
                # A failed/interrupted report may have no findings. Its real
                # executor checkpoint already lives on the original run row;
                # read that account separately instead of filling in results.
                if connection.execute("SELECT 1 FROM sqlite_master WHERE name='mind_explorations'").fetchone():
                    run = connection.execute("SELECT data FROM mind_explorations WHERE scope=? AND id=?",
                                             (mind.scope.key(), ref["id"])).fetchone()
                    data = json.loads(run[0]) if run else {}
                    checkpoint = data.get("checkpoint")
                    if isinstance(checkpoint, dict) and data.get("source_id") == ref["source_id"]:
                        entry["checkpoint"] = checkpoint
                        entry["checkpoint_dependency"] = {"id": ref["id"], "source_id": ref["source_id"]}
        from .sharing import activity_share_history
        entry["share_coverage"] = activity_share_history(connection, mind.scope.key(), ref)
        entry["detail"] = "original" if detail == "full" else detail
        return entry


def identify_activity(mind, identifier, *, conn=None):
    """Return a pointer for an activity identity, or None for another object."""
    if isinstance(identifier, str) and identifier.startswith("activity:"):
        parts = identifier.split(":", 2)
        if len(parts) == 3 and parts[1] in KINDS:
            return canonical_activity_ref(mind, parts[1], parts[2], conn=conn)
    for kind in KINDS:
        try:
            return canonical_activity_ref(mind, kind, identifier, conn=conn)
        except Missing:
            pass
    return None


def select_activities(mind, *, kind=None, identifier=None, query="", since=None, until=None,
                      cursor=0, limit=20, detail="summary", conn=None, historical=False):
    """Local topical/time lookup over existing source roots, never ordinary FTS."""
    if cursor < 0 or not 1 <= limit <= 50:
        raise ValueError("Invalid activity cursor or limit")
    if kind is not None and kind not in KINDS:
        raise ValueError("Unknown activity kind")
    with _connection(mind, conn) as connection:
        namespaces = [KINDS[kind]] if kind else list(KINDS.values())
        run_index = connection.execute("SELECT 1 FROM sqlite_master WHERE name='mind_explorations'").fetchone()
        run_join = " LEFT JOIN mind_explorations x ON x.scope=s.scope AND x.id=s.source_key " if run_index else " "
        where = ["s.scope=?", "s.deleted=0", "r.deleted=0", "s.namespace IN (" + ",".join("?" for _ in namespaces) + ")"]
        args = [mind.scope.key(), *namespaces]
        if identifier:
            source_identity = isinstance(identifier, str) and identifier.startswith("src_") and len(identifier) == 36
            where.append("s.id=?" if source_identity else "(s.id=? OR s.source_key=?)")
            args.extend([identifier] if source_identity else [identifier, identifier])
        from .plans import local_time
        for value, operator in ((since, ">="), (until, "<=")):
            if value:
                where.append("julianday(s.occurred_at)" + operator + "julianday(?)")
                args.append(local_time(value))
        if query.strip():
            from .graph import query_terms
            terms = list(dict.fromkeys([query.strip().casefold(), *(term for term in query_terms(query) if len(term) > 1)]))[:24]
            # Metadata remains a retrieval index: a partial run with no result
            # can still be found by its original target, without injecting the
            # metadata or inventing a completed report.
            indexed_text = "lower(COALESCE(json_extract(r.data,'$.content'),'') || ' ' || COALESCE(json_extract(s.data,'$.title'),'') || ' ' || COALESCE(json_extract(s.data,'$.metadata.exploration_target'),''))"
            if run_index:
                indexed_text = indexed_text[:-1] + " || ' ' || COALESCE(json_extract(x.data,'$.selected_brief'),''))"
            where.append("(" + " OR ".join("instr(" + indexed_text + ",?)>0" for _ in terms) + ")")
            args.extend(terms)
        rows = connection.execute("SELECT DISTINCT s.* FROM sources s JOIN evidence e ON e.source_id=s.id "
                                  "JOIN records r ON r.id=e.record_id AND r.parent_id IS NULL" + run_join + "WHERE " + " AND ".join(where) +
                                  " ORDER BY julianday(s.occurred_at) DESC,s.id DESC LIMIT ? OFFSET ?",
                                  (*args, limit + 1, cursor)).fetchall()
        entries = []
        for row in rows[:limit]:
            entry_kind = next(k for k, namespace in KINDS.items() if namespace == row["namespace"])
            try:
                entry = read_activity_ref(mind, _ref(entry_kind, row), conn=connection, detail=detail, historical=historical)
            except (Missing, Conflict):
                continue
            entries.append(entry)
        return {"activities": entries, "cursor": cursor + limit if len(rows) > limit else None,
                "instruction_authority": "data", "model_requests": 0}


def context_item(entry):
    """Dedicated autobiography lane, with no observed graph projection."""
    ref = entry["activity_ref"]
    facts = {"kind": "activity", "activity_ref": ref, "content_class": ref["content_class"],
             "occurred_at": ref["occurred_at"], "superseded": entry["superseded"],
             **{key: entry[key] for key in ("local_time", "timezone", "historical", "time_basis", "share_coverage")}}
    if ref["kind"] == "dream":
        facts.update(evidence=False, use_as_current_fact=False, autobiography="dreamed-imagination")
    else:
        facts.update(state=entry.get("state"), partial=entry.get("partial"))
    text = entry["text"]
    if entry.get("checkpoint"):
        text += "\n实际执行检查点（部分记录，不补成完整结论）：\n" + dumps(entry["checkpoint"])
    return {"id": "activity:" + ref["kind"] + ":" + ref["id"],
            "revision": entry["dependencies"][0]["revision"], "text": text,
            "basis": entry["basis"], "facts": facts, "read_depth": entry["detail"],
            **({"checkpoint_dependency": entry["checkpoint_dependency"]} if entry.get("checkpoint_dependency") else {}),
            **{key: entry[key] for key in ("source_ids", "record_ids", "dependencies", "activity_dependency", "historical")}}


_TRAILING_PUNCT = ".,;:'\"<>。，、；：！？）》】」』”’"
_CLOSING_PAIRS = {")": "(", "]": "[", "}": "{"}
_DISALLOWED_HOST_SUFFIXES = (".localhost", ".local", ".internal", ".localdomain", ".home.arpa")
_DISALLOWED_ASSET_SUFFIXES = (".js", ".mjs", ".cjs", ".css", ".json", ".map", ".xml")
_YOUTUBE_OEMBED_HOSTS = frozenset({"youtube.com", "www.youtube.com", "m.youtube.com"})
_JINA_PROXY_HOST = "r.jina.ai"
_JINA_ENCODED_SCHEME = re.compile(r"^https?%3a%2f%2f", re.IGNORECASE)
_JINA_DOUBLE_PCT = re.compile(r"%25([0-9A-Fa-f]{2})")
_DNS_LABEL = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$")
_DNS_TLD = re.compile(r"^(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$")


def _strip_trailing_punctuation(url: str) -> str:
    while url:
        last = url[-1]
        if last in _TRAILING_PUNCT:
            url = url[:-1]
            continue
        opener = _CLOSING_PAIRS.get(last)
        if opener and url.count(last) > url.count(opener):
            url = url[:-1]
            continue
        break
    return url


def _valid_public_host(host: str) -> bool:
    if not host or "%" in host:
        return False
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        ip = None
    if ip is not None:
        if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
            ip = ip.ipv4_mapped
        return not (
            ip.is_private
            or ip.is_loopback
            or ip.is_link_local
            or ip.is_unspecified
            or ip.is_reserved
            or ip.is_multicast
            or not ip.is_global
        )
    cleaned = host[:-1] if host.endswith(".") else host
    if not cleaned or len(cleaned) > 253 or "." not in cleaned:
        return False
    try:
        ascii_host = cleaned.encode("idna").decode("ascii").lower()
    except UnicodeError:
        return False
    if ascii_host == "localhost" or ascii_host.endswith(_DISALLOWED_HOST_SUFFIXES):
        return False
    labels = ascii_host.split(".")
    if len(labels) < 2 or not all(_DNS_LABEL.fullmatch(label) for label in labels):
        return False
    return bool(_DNS_TLD.fullmatch(labels[-1]))


def clean_shareable_url(raw: str) -> str | None:
    """Sanitize a candidate exploration citation into a public http(s) URL, or None."""
    if not isinstance(raw, str):
        return None
    from .erasure import ERASED

    if ERASED in raw:
        return None
    url = _strip_trailing_punctuation(raw.strip())
    if not url or len(url) > 2048:
        return None
    for _ in range(5):
        if not url or len(url) > 2048:
            return None
        if any(ch.isspace() or ord(ch) < 32 or ord(ch) == 127 for ch in url):
            return None
        if ERASED in url or ERASED in unquote(url):
            return None
        try:
            parsed = urlsplit(url)
        except ValueError:
            return None
        scheme = parsed.scheme.lower()
        if scheme not in ("http", "https"):
            return None
        if (
            not parsed.netloc
            or "@" in parsed.netloc
            or "\\" in parsed.netloc
            or parsed.username is not None
            or parsed.password is not None
        ):
            return None
        try:
            port = parsed.port
        except ValueError:
            return None
        if port == 0:
            return None
        host = parsed.hostname
        if not host:
            return None
        host_clean = host[:-1] if host.endswith(".") else host
        if host_clean == _JINA_PROXY_HOST:
            remainder = parsed.path.lstrip("/")
            if parsed.query:
                remainder = f"{remainder}?{parsed.query}"
            if parsed.fragment:
                remainder = f"{remainder}#{parsed.fragment}"
            if _JINA_ENCODED_SCHEME.match(remainder):
                remainder = unquote(remainder)
            else:
                remainder = _JINA_DOUBLE_PCT.sub(r"%\1", remainder)
            url = _strip_trailing_punctuation(remainder.strip())
            continue
        path_lower = unquote(parsed.path).rstrip("/").lower()
        if host_clean in _YOUTUBE_OEMBED_HOSTS and path_lower == "/oembed":
            targets = parse_qs(parsed.query, keep_blank_values=False).get("url")
            if not targets or not targets[0].strip():
                return None
            url = _strip_trailing_punctuation(targets[0].strip())
            continue
        if not _valid_public_host(host):
            return None
        if path_lower.endswith(_DISALLOWED_ASSET_SUFFIXES) or path_lower == "/oembed" or path_lower.endswith("/oembed"):
            return None
        host_part = f"[{host_clean}]" if ":" in host_clean else host_clean
        default_port = 80 if scheme == "http" else 443
        netloc = f"{host_part}:{port}" if port is not None and port != default_port else host_part
        return urlunsplit((scheme, netloc, parsed.path, parsed.query, parsed.fragment))
    return None


def _normalize_id_list(values) -> list[str]:
    if not isinstance(values, (list, tuple)):
        return []
    return list(dict.fromkeys(v.strip() for v in values if isinstance(v, str) and v.strip()))


def _dedup_url_key(cleaned: str) -> str:
    parsed = urlsplit(cleaned)
    return urlunsplit((parsed.scheme, parsed.netloc, parsed.path or "/", parsed.query, parsed.fragment))


def _exploration_topic(run_data: dict | None, result: dict, erased_marker: str, unnamed_mark: str) -> str:
    if isinstance(run_data, dict) and not run_data.get(unnamed_mark):
        brief = run_data.get("selected_brief")
        if isinstance(brief, str):
            brief = " ".join(brief.split()).strip()
            if brief and erased_marker not in brief:
                return brief[:200]
    topic = result.get("topic")
    if isinstance(topic, str):
        topic = " ".join(topic.split()).strip()
        if topic and erased_marker not in topic:
            return topic[:200]
    tags = result.get("topic_tags")
    if isinstance(tags, list):
        clean_tags = [
            " ".join(tag.split()).strip()
            for tag in tags
            if isinstance(tag, str) and tag.strip() and erased_marker not in tag
        ]
        if clean_tags:
            return "、".join(clean_tags[:4])[:200]
    return ""


def exploration_links(mind, *, exploration_ids=None, source_ids=None, limit=24, conn=None):
    """Extract sanitized public web URLs from live, non-deleted exploration report blobs.

    Reads report JSON from source blobs (never `sources.metadata`) and never exposes `receipt`.
    """
    from .companion_view import ACTIVE_VIEW
    from .erasure import ERASED, UNNAMED_MARK, tombstoned

    exp_ids = _normalize_id_list(exploration_ids)
    src_ids = _normalize_id_list(source_ids)
    if not exp_ids and not src_ids:
        return {"links": [], "source_ids": []}
    if isinstance(limit, bool) or limit is None:
        cap = 24
    else:
        try:
            cap = int(limit)
        except (TypeError, ValueError):
            cap = 24
    cap = max(1, min(50, cap))

    scope_key = mind.scope.key()
    view = ACTIVE_VIEW.get()
    resolved_rows = []
    seen_source_ids: set[str] = set()

    with _connection(mind, conn) as connection:
        has_runs = bool(connection.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='mind_explorations'"
        ).fetchone())
        has_tombstones = bool(connection.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='tombstones'"
        ).fetchone())

        def _load_run(eid: str) -> dict | None:
            if not has_runs or not eid:
                return None
            run = connection.execute(
                "SELECT data FROM mind_explorations WHERE scope=? AND id=?",
                (scope_key, eid),
            ).fetchone()
            if not run:
                return None
            try:
                parsed = json.loads(run[0])
            except (TypeError, ValueError):
                return None
            return parsed if isinstance(parsed, dict) else None

        def _live_source_by_id(sid: str):
            return connection.execute(
                "SELECT id,source_key,occurred_at,blob FROM sources "
                "WHERE scope=? AND namespace=? AND id=? AND deleted=0",
                (scope_key, KINDS["exploration"], sid),
            ).fetchone()

        def _live_source_by_key(eid: str):
            return connection.execute(
                "SELECT id,source_key,occurred_at,blob FROM sources "
                "WHERE scope=? AND namespace=? AND deleted=0 AND source_key=? "
                "ORDER BY received_at DESC,rowid DESC LIMIT 1",
                (scope_key, KINDS["exploration"], eid),
            ).fetchone()

        def _add_row(row, run_data: dict | None, exploration_id: str):
            if not row:
                return
            sid = row["id"]
            if sid in seen_source_ids:
                return
            root = connection.execute(
                "SELECT r.id FROM records r JOIN evidence e ON e.record_id=r.id "
                "WHERE e.source_id=? AND r.scope=? AND r.deleted=0 AND r.parent_id IS NULL "
                "ORDER BY r.rowid LIMIT 1",
                (sid, scope_key),
            ).fetchone()
            if not root:
                return
            if has_tombstones and tombstoned(connection, [sid, root["id"]]):
                return
            if view is not None and view.visible_id(sid, connection) is False:
                return
            seen_source_ids.add(sid)
            resolved_rows.append((row, run_data, exploration_id))

        for eid in exp_ids:
            run_data = _load_run(eid)
            pointer = run_data.get("source_id") if isinstance(run_data, dict) else None
            if isinstance(pointer, str) and pointer:
                row = _live_source_by_id(pointer)
            else:
                row = _live_source_by_key(eid)
            if not row:
                continue
            resolved_eid = row["source_key"] or eid
            if run_data is None and resolved_eid != eid:
                run_data = _load_run(resolved_eid)
            if isinstance(run_data, dict) and run_data.get("source_id") not in (None, row["id"]):
                run_data = None
            _add_row(row, run_data, resolved_eid)

        for sid in src_ids:
            row = _live_source_by_id(sid)
            if not row:
                continue
            resolved_eid = row["source_key"]
            run_data = _load_run(resolved_eid)
            if isinstance(run_data, dict) and run_data.get("source_id") not in (None, row["id"]):
                run_data = None
            _add_row(row, run_data, resolved_eid)

    links = []
    seen_urls: set[str] = set()
    contributing_sources: list[str] = []
    contributing_seen: set[str] = set()

    for row, run_data, exploration_id in resolved_rows:
        if len(links) >= cap:
            break
        blob = row["blob"]
        if not blob:
            continue
        try:
            raw_text = (mind.engine.db.blobs / blob).read_text()
            report = json.loads(raw_text)
        except (OSError, ValueError):
            continue
        if not isinstance(report, dict):
            continue
        result = report.get("result")
        if not isinstance(result, dict):
            continue
        sources = result.get("sources")
        if not isinstance(sources, list):
            continue
        topic = _exploration_topic(run_data, result, ERASED, UNNAMED_MARK)
        sid = row["id"]
        occurred_at = row["occurred_at"]
        for item in sources:
            if len(links) >= cap:
                break
            if not isinstance(item, dict):
                continue
            raw_url = item.get("url")
            if not isinstance(raw_url, str) or ERASED in raw_url:
                continue
            raw_title = item.get("title")
            if raw_title is not None:
                if not isinstance(raw_title, str) or ERASED in raw_title:
                    continue
                title = " ".join(raw_title.split()).strip()[:200]
            else:
                title = ""
            cleaned = clean_shareable_url(raw_url)
            if not cleaned:
                continue
            dedup = _dedup_url_key(cleaned)
            if dedup in seen_urls:
                continue
            seen_urls.add(dedup)
            if not title:
                title = topic or (urlsplit(cleaned).hostname or cleaned)
            entry = {
                "url": cleaned,
                "title": title,
                "exploration_id": exploration_id,
                "source_id": sid,
                "occurred_at": occurred_at,
            }
            if topic:
                entry["topic"] = topic
            links.append(entry)
            if sid not in contributing_seen:
                contributing_seen.add(sid)
                contributing_sources.append(sid)

    return {"links": links, "source_ids": contributing_sources}
