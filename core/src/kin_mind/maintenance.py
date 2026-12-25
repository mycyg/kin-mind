"""Housekeeping for what was derived, never for what was remembered: the metrics ring,
the erase's purge of compressed context (`mind_context_cache`), and idempotent DB compaction
(`compact_db`).

Compressed context is the summary a model produced of records that are all still there; drop a
row and the next reader pays one model call to write it again. `metrics` is telemetry, a ring:
one per name by default (`metrics_name_ring=True`), so a rare name is not pushed out by a noisy one.
"""

from __future__ import annotations

import json
import re
import sqlite3
import time
from datetime import timedelta, timezone
from pathlib import Path

from eventmem.core.db import digest, dumps, tokenize

RING_FLAG = "metrics_name_ring"
# What one metric name may keep once the ring is per name. Every name written anywhere
# in this source is a static string in the code, so the table's bound stays something
# an operator can work out in advance: the number of names, times this.
METRIC_RING = 2000
METRIC_RING_LEGACY = 20000
LEGACY_RING_SQL = "DELETE FROM metrics WHERE id < (SELECT MAX(id)-20000 FROM metrics)"
STATS_WINDOW = 2000
STATS_NAMES = ("recall_ms", "model_cost", "model_tokens")

DELETE_ERASED_SCOPES = (
    "DELETE FROM mind_context_cache WHERE scope IN"
    " (SELECT scope FROM mind_memory_config WHERE json_extract(data,'$.context_cache_sweep')=1)"
)

_HEX64 = re.compile(r"^[0-9a-f]{64}$")
_TERMINAL_APPRAISAL_STATES = ("complete", "superseded", "failed", "quarantined", "canceled")
_COMPACT_EVALUATED_IDS_LIMIT = 32


def _table(conn, name):
    return bool(conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (name,)).fetchone())


def purge_context_cache_on_erase(conn):
    """The whole compressed-context cache of every scope that opted into the sweep."""
    if not (_table(conn, "mind_context_cache") and _table(conn, "mind_memory_config")):
        return 0
    return conn.execute(DELETE_ERASED_SCOPES).rowcount


def ring_enabled(conn):
    """Per-name metrics ring is enabled by default unless explicitly opted out (`metrics_name_ring=0`)."""
    if not _table(conn, "mind_memory_config"):
        return True
    if conn.execute(
        "SELECT 1 FROM mind_memory_config WHERE json_extract(data,'$." + RING_FLAG + "')=1 LIMIT 1"
    ).fetchone():
        return True
    if conn.execute(
        "SELECT 1 FROM mind_memory_config WHERE json_extract(data,'$." + RING_FLAG + "')=0 LIMIT 1"
    ).fetchone():
        return False
    return True


def trim_metrics(conn, name, *, ring=None):
    """Bound telemetry independently of user memories."""
    ring = METRIC_RING if ring is None else ring
    if not ring_enabled(conn):
        conn.execute(LEGACY_RING_SQL)
        return
    conn.execute(
        "DELETE FROM metrics WHERE name=? AND id<=COALESCE("
        "(SELECT id FROM metrics WHERE name=? ORDER BY id DESC LIMIT 1 OFFSET ?),-1)",
        (name, name, ring),
    )


def _db_sizes(path: Path) -> dict:
    db_bytes = path.stat().st_size if path.exists() else 0
    wal = Path(str(path) + "-wal")
    wal_bytes = wal.stat().st_size if wal.exists() else 0
    return {"db_bytes": db_bytes, "wal_bytes": wal_bytes, "total_bytes": db_bytes + wal_bytes}


def _row_counts(conn) -> dict:
    tables = (
        "mind_appraisals", "mind_strength_observations", "mind_continuity_manifests",
        "mind_evidence_ref_originals", "jobs", "commands", "mind_context_deliveries",
        "mind_context_cache", "mind_semantic_cache", "mind_recall_vectors",
        "dirty", "revisions", "mind_concern_archive",
    )
    out = {}
    for name in tables:
        if _table(conn, name):
            out[name] = conn.execute(f"SELECT COUNT(*) FROM {name}").fetchone()[0]
    return out


def _cutoff_iso(mind, days: int) -> tuple[str, float]:
    from .state import timestamp
    now_dt = timestamp(mind.clock())
    if now_dt.tzinfo is None:
        now_dt = now_dt.replace(tzinfo=timezone.utc)
    cutoff_dt = now_dt - timedelta(days=max(0, int(days)))
    return cutoff_dt.isoformat(), cutoff_dt.timestamp()


def _orphan_originals(conn):
    from . import evidence_refs as refs

    tables = refs._existing(conn)
    for scope, container in conn.execute(f"SELECT DISTINCT scope,container FROM {refs.TABLE}").fetchall():
        originals = {(entry, path): rid for rid, entry, path in conn.execute(
            f"SELECT rowid,entry,path FROM {refs.TABLE} WHERE scope=? AND container=?", (scope, container))}
        if container in refs.DOCUMENT_CONTAINERS and "mind_state" in tables:
            row = conn.execute("SELECT data FROM mind_state WHERE scope=?", (scope,)).fetchone()
            state = json.loads(row[0]) if row else None
            if refs.marked(state):
                for path, _, _, ref in refs._refs(state):
                    name, entry, key = refs._place(path)
                    if name == container and refs.is_slim(ref):
                        originals.pop((entry, key), None)
                for table, name in refs._archives(conn):
                    if name == container:
                        for entry, raw in conn.execute(f"SELECT id,data FROM {table} WHERE scope=?", (scope,)):
                            for path, _, _, ref in refs._refs(json.loads(raw)):
                                if refs.is_slim(ref):
                                    _, key, location = refs._archive_place(name, entry, path)
                                    originals.pop((key, location), None)
        elif container in refs.TABLES and container in tables:
            _, table = refs.TABLES[container]
            marked = refs.table_marked(conn, scope, container)
            # Undo clears a group's mark before walking its remaining batches.
            for entry, raw in conn.execute(
                f"SELECT {table.entry},data FROM {table.name} WHERE ({table.scope}) "
                f"AND ({table.entry}) IN (SELECT entry FROM {refs.TABLE} "
                "WHERE scope=:scope AND container=:container AND path='')",
                {"scope": scope, "container": container}):
                if marked or refs.has_slim(json.loads(raw)):
                    originals.pop((str(entry), ""), None)
        yield from originals.values()


def _rebuild_search(engine, dry_run):
    # Tokenize a page under a read snapshot. Recheck changed rows before publishing
    # so a concurrent revision or erasure cannot put stale text back in the index.
    after = rebuilt = 0
    while True:
        with engine.db.connect() as conn:
            rows = conn.execute(
                "SELECT r.rowid,r.id,r.data,r.deleted,s.id,s.tokens FROM records r "
                "LEFT JOIN search s ON s.rowid=r.rowid WHERE r.rowid>? ORDER BY r.rowid LIMIT 200",
                (after,)).fetchall()
            if not rows:
                break
            after = rows[-1][0]
            changes = []
            for rid, identifier, raw, deleted, old_id, old_tokens in rows:
                try:
                    data = json.loads(raw) if not deleted else None
                except ValueError:
                    continue
                expected = None
                if data and engine._indexable(conn, data):
                    expected = (identifier, tokenize(data.get("title", "") + " " + data.get("content", "")))
                if expected != ((old_id, old_tokens) if old_id is not None else None):
                    changes.append((rid, identifier, raw, deleted, expected))
        if dry_run or not changes:
            rebuilt += len(changes)
            continue
        with engine.db.connect(write=True) as conn:
            for rid, identifier, raw, deleted, expected in changes:
                if not conn.execute("SELECT 1 FROM records WHERE rowid=? AND id=? AND data=? AND deleted=?",
                                    (rid, identifier, raw, deleted)).fetchone():
                    continue
                if not deleted and engine._indexable(conn, json.loads(raw)) != (expected is not None):
                    continue
                conn.execute("DELETE FROM search WHERE rowid=?", (rid,))
                if expected:
                    conn.execute("INSERT INTO search(rowid,id,tokens) VALUES(?,?,?)", (rid, *expected))
                rebuilt += 1

    after = 0
    while True:
        with engine.db.connect() as conn:
            rows = conn.execute("SELECT s.rowid,r.id FROM search s LEFT JOIN records r ON r.rowid=s.rowid "
                                "WHERE s.rowid>? ORDER BY s.rowid LIMIT 200", (after,)).fetchall()
            if not rows:
                break
            after = rows[-1][0]
            stale = [rid for rid, identifier in rows if identifier is None]
        if dry_run:
            rebuilt += len(stale)
        elif stale:
            with engine.db.connect(write=True) as conn:
                rebuilt += conn.executemany(
                    "DELETE FROM search WHERE rowid=? AND NOT EXISTS (SELECT 1 FROM records WHERE rowid=?)",
                    ((rid, rid) for rid in stale)).rowcount
    if rebuilt and not dry_run:
        with engine.db.connect(write=True) as conn:
            conn.execute("INSERT INTO search(search) VALUES('optimize')")
    return rebuilt


def compact_db(mind, *, vacuum: bool = False, days: int = 7, keep: int = 10, dry_run: bool = False) -> dict:
    """Safe, idempotent compaction of derived/historical bloat without touching remembered data.

    - Archives resolved/archived concerns out of hot `mind_state` (`mind_concern_archive`)
    - Slims bulky `runtime`/`evidence` on settled `exploration_decisions`
    - Slims aged terminal `mind_appraisals` (> `days`: drops `frozen_memory_context` & compacts giant `evaluated_ids`)
    - Trims bloated `mind_strength_observations.data` JSON dumps to lightweight summaries
    - Clears retired `mind_continuity_manifests` & orphaned `mind_evidence_ref_originals`
    - Prunes aged completed `jobs`, aged `commands`, aged terminal `mind_context_deliveries`,
      dead `legacy_sha256` cache rows, stuck non-active `dirty` rows, and duplicate rev-1 `revisions`
    - Rebuilds FTS5 `search` rows whose tokenization changed under fixed `tokenize()`
    - Optionally runs `VACUUM` + `PRAGMA wal_checkpoint(TRUNCATE)` when `vacuum=True`
    """
    from . import concern_archive, evidence_refs
    from .chronology import ensure_temporal_schema
    from .embed_resilience import ensure_embed_resilience_schema
    from .exploration_decisions import slim_settled_decisions
    from .memory_sleep import ensure_sleep_schema
    from .reinforcement import compact_observation

    engine = mind.engine
    scope = mind.scope.key()
    cutoff_iso, cutoff_epoch = _cutoff_iso(mind, days)
    now_epoch = time.time()

    before_sizes = _db_sizes(engine.db.path)
    with engine.db.connect() as conn:
        before_rows = _row_counts(conn)

    steps = {
        "concerns_archived": 0,
        "decisions_slimmed": 0,
        "appraisals_slimmed": 0,
        "strength_observations_trimmed": 0,
        "continuity_manifests_cleared": 0,
        "evidence_ref_originals_cleared": 0,
        "jobs_pruned": 0,
        "commands_pruned": 0,
        "context_deliveries_pruned": 0,
        "legacy_cache_pruned": 0,
        "dirty_pruned": 0,
        "revisions_deduped": 0,
        "fts_rebuilt": 0,
    }

    # 1. Archive resolved/archived concerns out of hot `mind_state` (if mind_state is initialized).
    has_state = False
    with engine.db.connect() as conn:
        has_state = _table(conn, "mind_state") and bool(
            conn.execute("SELECT 1 FROM mind_state WHERE scope=?", (scope,)).fetchone()
        )
    if has_state:
        c_report = concern_archive.archive(mind, apply=not dry_run, days=days, keep=keep)
        steps["concerns_archived"] = (
            c_report.get("would_archive_count", 0) if dry_run else c_report.get("moved_count", 0)
        )

        # 2. Slim bulky runtime/evidence on settled exploration_decisions in mind_state.
        with engine.db.connect() as conn:
            preview = mind._load(conn)
            slim_count = slim_settled_decisions(preview)
        if slim_count:
            if dry_run:
                steps["decisions_slimmed"] = slim_count
            else:
                def _slim_decisions(conn, current, event_id):
                    return {"slimmed": slim_settled_decisions(current)}
                with engine.db.connect() as conn:
                    st = mind._load(conn)
                payload = {
                    "command_id": "compact-decisions:" + digest([scope, st["revision"], slim_count])[:32],
                    "agent_version": st["agent_version"],
                    "expected_revision": st["revision"],
                }
                res = mind._mutate(payload, "compact-decisions", _slim_decisions, rebase=lambda c, cur: True)
                steps["decisions_slimmed"] = res.get("slimmed", 0)

    # 3-11. Table compaction inside one write (or read for dry_run) transaction.
    with engine.db.connect(write=not dry_run) as conn:
        if not dry_run:
            ensure_temporal_schema(conn)
            ensure_embed_resilience_schema(conn)
            ensure_sleep_schema(conn)

        # 3. Slim aged terminal mind_appraisals (> days).
        if _table(conn, "mind_appraisals"):
            marks = ",".join("?" for _ in _TERMINAL_APPRAISAL_STATES)
            rows = conn.execute(
                f"SELECT id, available, data FROM mind_appraisals WHERE state IN ({marks}) AND available<?",
                (*_TERMINAL_APPRAISAL_STATES, cutoff_epoch),
            ).fetchall()
            for row in rows:
                try:
                    data = json.loads(row["data"])
                except ValueError:
                    continue
                if not isinstance(data, dict):
                    continue
                started = data.get("attempt_started_at")
                if isinstance(started, str) and started >= cutoff_iso:
                    continue
                changed = False
                if "frozen_memory_context" in data and not evidence_refs.has_slim(data["frozen_memory_context"]):
                    data.pop("frozen_memory_context", None)
                    changed = True
                eval_ids = data.get("evaluated_ids")
                if isinstance(eval_ids, list) and len(eval_ids) > _COMPACT_EVALUATED_IDS_LIMIT:
                    data["evaluated_ids_count"] = len(eval_ids)
                    data["evaluated_ids"] = []
                    data["evaluated_ids_compacted"] = True
                    changed = True
                if changed:
                    steps["appraisals_slimmed"] += 1
                    if not dry_run:
                        conn.execute("UPDATE mind_appraisals SET data=? WHERE id=?", (dumps(data), row["id"]))

        # 4. Trim bloated mind_strength_observations.data.
        if _table(conn, "mind_strength_observations"):
            rows = conn.execute(
                "SELECT scope, version, day, data FROM mind_strength_observations"
            ).fetchall()
            for row in rows:
                try:
                    data = json.loads(row["data"])
                except ValueError:
                    continue
                if not isinstance(data, dict):
                    continue
                if "strengths" in data or len(row["data"]) > 1024:
                    slimmed = compact_observation(data)
                    slimmed.setdefault("day", row["day"])
                    encoded = dumps(slimmed)
                    if encoded != row["data"]:
                        steps["strength_observations_trimmed"] += 1
                        if not dry_run:
                            conn.execute(
                                "UPDATE mind_strength_observations SET data=? WHERE scope=? AND version=? AND day=?",
                                (encoded, row["scope"], row["version"], row["day"]),
                            )

        # 5. Clear retired mind_continuity_manifests & orphaned mind_evidence_ref_originals.
        if _table(conn, "mind_continuity_manifests"):
            cnt = conn.execute("SELECT COUNT(*) FROM mind_continuity_manifests").fetchone()[0]
            steps["continuity_manifests_cleared"] = cnt
            if not dry_run and cnt:
                conn.execute("DELETE FROM mind_continuity_manifests")

        if _table(conn, "mind_evidence_ref_originals"):
            orphans = list(_orphan_originals(conn))
            steps["evidence_ref_originals_cleared"] = len(orphans)
            if not dry_run:
                conn.executemany("DELETE FROM mind_evidence_ref_originals WHERE rowid=?", ((rid,) for rid in orphans))

        # 6. Prune aged completed/canceled jobs (not referenced as dependency of any live job).
        if _table(conn, "jobs"):
            job_where = (
                "state IN ('complete','canceled') AND updated_at<? "
                "AND NOT EXISTS (SELECT 1 FROM job_dependencies d JOIN jobs child ON child.id=d.job_id "
                "WHERE d.dependency_id=jobs.id AND child.state NOT IN ('complete','failed','canceled'))"
            )
            if dry_run:
                steps["jobs_pruned"] = conn.execute(
                    f"SELECT COUNT(*) FROM jobs WHERE {job_where}", (cutoff_iso,)
                ).fetchone()[0]
            else:
                if _table(conn, "job_dependencies"):
                    conn.execute(
                        f"DELETE FROM job_dependencies WHERE job_id IN (SELECT id FROM jobs WHERE {job_where}) "
                        f"OR dependency_id IN (SELECT id FROM jobs WHERE {job_where})",
                        (cutoff_iso, cutoff_iso),
                    )
                if _table(conn, "job_recovery"):
                    conn.execute(
                        f"DELETE FROM job_recovery WHERE job_id IN (SELECT id FROM jobs WHERE {job_where})",
                        (cutoff_iso,),
                    )
                steps["jobs_pruned"] = conn.execute(
                    f"DELETE FROM jobs WHERE {job_where}", (cutoff_iso,)
                ).rowcount

        # 7. Prune spent kept-call receipts.
        if _table(conn, "commands"):
            prune_cmd_ids = []
            # Orphaned or aged terminal kept-call:<job_id>:* entries.
            for row in conn.execute("SELECT id FROM commands WHERE id LIKE 'kept-call:%'").fetchall():
                parts = row["id"].split(":", 2)
                if len(parts) < 2:
                    continue
                jid = parts[1]
                jrow = conn.execute("SELECT state, updated_at FROM jobs WHERE id=?", (jid,)).fetchone()
                if jrow is None or (jrow["state"] in ("complete", "failed", "canceled") and jrow["updated_at"] < cutoff_iso):
                    prune_cmd_ids.append(row["id"])
            # A mind command is a durable replay receipt. Neither its opaque id
            # nor the age of the resulting event proves that retries have ended.
            steps["commands_pruned"] = len(prune_cmd_ids)
            if not dry_run and prune_cmd_ids:
                for start in range(0, len(prune_cmd_ids), 500):
                    page = prune_cmd_ids[start:start + 500]
                    marks = ",".join("?" for _ in page)
                    conn.execute(f"DELETE FROM commands WHERE id IN ({marks})", page)

        # 8. Prune aged terminal mind_context_deliveries.
        if _table(conn, "mind_context_deliveries"):
            del_where = "state IN ('accepted','stale','failed','superseded') AND at<?"
            if dry_run:
                steps["context_deliveries_pruned"] = conn.execute(
                    f"SELECT COUNT(*) FROM mind_context_deliveries WHERE {del_where}", (cutoff_iso,)
                ).fetchone()[0]
            else:
                steps["context_deliveries_pruned"] = conn.execute(
                    f"DELETE FROM mind_context_deliveries WHERE {del_where}", (cutoff_iso,)
                ).rowcount

        # 9. Prune dead legacy_sha256 cache rows (context cache, semantic cache, recall vectors).
        legacy_pruned = 0
        if _table(conn, "mind_context_cache"):
            dead_ctx = [
                r["id"] for r in conn.execute("SELECT id FROM mind_context_cache").fetchall()
                if _HEX64.match(r["id"]) or r["id"].startswith(("legacy:", "legacy_sha256:", "overview:"))
            ]
            legacy_pruned += len(dead_ctx)
            if not dry_run and dead_ctx:
                for start in range(0, len(dead_ctx), 500):
                    page = dead_ctx[start:start + 500]
                    marks = ",".join("?" for _ in page)
                    conn.execute(f"DELETE FROM mind_context_cache WHERE id IN ({marks})", page)
        if _table(conn, "mind_semantic_cache"):
            if dry_run:
                legacy_pruned += conn.execute(
                    "SELECT COUNT(*) FROM mind_semantic_cache WHERE expires_at<?", (now_epoch,)
                ).fetchone()[0]
            else:
                legacy_pruned += conn.execute(
                    "DELETE FROM mind_semantic_cache WHERE expires_at<?", (now_epoch,)
                ).rowcount
        if _table(conn, "mind_recall_vectors"):
            dead_vec = [
                (r["scope"], r["key"])
                for r in conn.execute("SELECT scope, key FROM mind_recall_vectors").fetchall()
                if _HEX64.match(r["key"]) or r["key"].startswith(("legacy:", "legacy_sha256:"))
            ]
            legacy_pruned += len(dead_vec)
            if not dry_run and dead_vec:
                conn.executemany(
                    "DELETE FROM mind_recall_vectors WHERE scope=? AND key=?", dead_vec
                )
        steps["legacy_cache_pruned"] = legacy_pruned

        # 10. Prune stuck non-active / deleted `dirty` rows.
        if _table(conn, "dirty") and _table(conn, "records"):
            dirty_where = (
                "record_id IN (SELECT d.record_id FROM dirty d LEFT JOIN records r ON r.id=d.record_id "
                "WHERE r.id IS NULL OR r.status!='active' OR r.deleted!=0)"
            )
            if dry_run:
                steps["dirty_pruned"] = conn.execute(
                    f"SELECT COUNT(*) FROM dirty WHERE {dirty_where}"
                ).fetchone()[0]
            else:
                steps["dirty_pruned"] = conn.execute(f"DELETE FROM dirty WHERE {dirty_where}").rowcount

        # 11. Deduplicate redundant rev-1 rows in `revisions` for records still at revision 1.
        if _table(conn, "revisions") and _table(conn, "records"):
            # Backup reads the original locator even if the live row was edited directly.
            rev_where = ("revision=1 AND record_id IN (SELECT id FROM records WHERE revision=1) "
                         "AND NOT (COALESCE(json_extract(data,'$.locator.blob'),'')<>'' "
                         "AND COALESCE(json_array_length(data,'$.source_ids'),0)=0)")
            if dry_run:
                steps["revisions_deduped"] = conn.execute(
                    f"SELECT COUNT(*) FROM revisions WHERE {rev_where}"
                ).fetchone()[0]
            else:
                steps["revisions_deduped"] = conn.execute(f"DELETE FROM revisions WHERE {rev_where}").rowcount

        has_search = _table(conn, "search") and _table(conn, "records")

    # 12. Release the maintenance transaction before processing the index.
    if has_search:
        steps["fts_rebuilt"] = _rebuild_search(engine, dry_run)

    # 13. VACUUM + WAL checkpoint when requested.
    vacuumed = False
    if vacuum and not dry_run:
        close_pool = getattr(engine.db, "close_pooled", None)
        if callable(close_pool):
            close_pool()
        vconn = sqlite3.connect(engine.db.path, timeout=60, isolation_level=None)
        try:
            vconn.execute("PRAGMA busy_timeout=60000")
            vconn.execute("VACUUM")
            vconn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
            vacuumed = True
        finally:
            vconn.close()

    after_sizes = _db_sizes(engine.db.path)
    with engine.db.connect() as conn:
        after_rows = _row_counts(conn)

    return {
        "ok": True,
        "dry_run": bool(dry_run),
        "vacuum": vacuumed,
        "cutoff": cutoff_iso,
        "before": {**before_sizes, "rows": before_rows},
        "after": {**after_sizes, "rows": after_rows},
        "saved_bytes": max(0, before_sizes["total_bytes"] - after_sizes["total_bytes"]),
        "steps": steps,
    }
