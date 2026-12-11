"""Archive resolved and archived concerns out of the hot `mind_state` document.

Active and easing concerns always remain in `mind_state.concerns`, along with any concern still
referenced by an active wish and the most recently active terminal concerns within the retention
window (`DAYS`, `KEEP`). Older terminal concerns move into `mind_concern_archive`, shrinking
`mind_state` and every subsequent `mind_events` revision while keeping identity, reopen lookup,
and erasure reach intact.
"""

from __future__ import annotations

import json
from datetime import timedelta, timezone

from eventmem.core.db import Conflict, digest, dumps

from .state import ensure_schema, timestamp

SCHEMA = """
CREATE TABLE IF NOT EXISTS mind_concern_archive(
 scope TEXT NOT NULL,id TEXT NOT NULL,status TEXT NOT NULL,kind TEXT NOT NULL,
 archived_at TEXT NOT NULL,archived_revision INTEGER NOT NULL,data TEXT NOT NULL,
 PRIMARY KEY(scope,id));
CREATE INDEX IF NOT EXISTS mind_concern_archive_status
 ON mind_concern_archive(scope,status,archived_at);
"""

TABLE = "mind_concern_archive"
FLAG = "concern_archive"
KIND = "concern-archive"
STATE_KEY = "concern_archive"
TERMINAL = frozenset({"resolved", "archived"})
LIVE_WISH = frozenset({"wanted", "waiting", "in_progress"})
DAYS, KEEP = 7, 10
DAYS_SETTING, KEEP_SETTING = "concern_retention_days", "concern_retention_keep"
DAYS_RANGE, KEEP_RANGE = (0, 3650), (0, 1000)
STALE_DAYS_SETTING = "concern_stale_days"
STALE_DAYS_RANGE = (1, 3650)
ACTIVITY = ("updated_at", "assessed_at", "created_at")
SAMPLE = 200
DEFERRED, UNCHANGED = "concern-retention-deferred", "concern-retention-unchanged"


def ensure(engine):
    ensure_schema(engine, "concern-archive", SCHEMA)


def installed(conn):
    return bool(conn.execute("SELECT 1 FROM sqlite_master WHERE name=?", (TABLE,)).fetchone())


def archived(conn, scope, identifier):
    """Return a copy of an archived concern by id, or None if not archived."""
    if not identifier or not installed(conn):
        return None
    row = conn.execute(f"SELECT data FROM {TABLE} WHERE scope=? AND id=?", (scope, identifier)).fetchone()
    return json.loads(row[0]) if row else None


def status_of(conn, scope, identifier):
    if not identifier or not installed(conn):
        return None
    row = conn.execute(f"SELECT status FROM {TABLE} WHERE scope=? AND id=?", (scope, identifier)).fetchone()
    return row[0] if row else None


def count(conn, scope):
    if not installed(conn):
        return 0
    return conn.execute(f"SELECT COUNT(*) FROM {TABLE} WHERE scope=?", (scope,)).fetchone()[0]


def sync_count(conn, scope, state):
    found = count(conn, scope)
    if found:
        state[STATE_KEY] = {"count": found}
    else:
        state.pop(STATE_KEY, None)
    return found


def remove_archived(conn, scope, state, identifier):
    """Remove an entry from the archive (e.g. on reopen) and refresh the state counter."""
    if not installed(conn):
        return False
    removed = conn.execute(f"DELETE FROM {TABLE} WHERE scope=? AND id=?", (scope, identifier)).rowcount > 0
    if removed:
        sync_count(conn, scope, state)
    return removed


def _moment(value):
    try:
        moment = timestamp(value)
    except (TypeError, ValueError, AttributeError):
        return None
    return moment if moment.tzinfo else moment.replace(tzinfo=timezone.utc)


def activity(concern):
    moments = [found for found in (_moment(concern.get(key)) for key in ACTIVITY if isinstance(concern.get(key), str))
               if found is not None]
    return max(moments) if moments else None


def window(conn, scope, days=None, keep=None, stale_days=None):
    from .autonomy_schema import settings
    stored = settings(conn, scope)
    days = stored.get(DAYS_SETTING, DAYS) if days is None else days
    keep = stored.get(KEEP_SETTING, KEEP) if keep is None else keep
    stale = stored.get(STALE_DAYS_SETTING) if stale_days is None else stale_days
    if type(days) is not int or not DAYS_RANGE[0] <= days <= DAYS_RANGE[1]:
        raise ValueError("A concern retention window is a whole number of days")
    if type(keep) is not int or not KEEP_RANGE[0] <= keep <= KEEP_RANGE[1]:
        raise ValueError("A concern retention cap is a whole number of concerns")
    if stale is not None and (type(stale) is not int or not STALE_DAYS_RANGE[0] <= stale <= STALE_DAYS_RANGE[1]):
        raise ValueError("A stale concern window is a positive whole number of days or null")
    return days, keep, stale


def _has_future_window(concern, now):
    for key in ("surface_after", "surface_until"):
        moment = _moment(concern.get(key))
        if moment is not None and moment > now:
            return True
    return False


def survey(conn, mind, state, at, *, days=DAYS, keep=KEEP, stale_days=None):
    """Decide which concerns stay and which move to `mind_concern_archive`.

    Any concern linked by an open wish or carrying an upcoming timed surface window is held.
    Among terminal (`resolved`/`archived`) concerns, keep up to `keep` newest whose latest
    activity falls within `days` days. When `stale_days` is configured, inactive `active`/`easing`
    concerns untouched for longer than `stale_days` days also age out to `archived`.
    """
    now = _moment(at)
    floor = now - timedelta(days=max(0, days))
    stale_floor = (now - timedelta(days=stale_days)) if stale_days else None
    concerns = state.get("concerns") or {}
    wish_held = set()
    for desire in (state.get("desires") or {}).values():
        if desire.get("status") in LIVE_WISH:
            wish_held.update((desire.get("concern_revisions") or {}).keys())
    terminal = {cid: c for cid, c in concerns.items() if c.get("status") in TERMINAL}
    moments = {cid: activity(c) for cid, c in terminal.items()}
    recent = sorted(
        (cid for cid, m in moments.items() if m is not None and m >= floor),
        key=lambda cid: (moments[cid], cid),
        reverse=True,
    )[:max(0, keep)]
    chosen = set(recent)
    holding, moving, stale_moving = {}, [], []
    for cid, concern in concerns.items():
        if concern.get("status") in TERMINAL:
            if cid in chosen:
                continue
            if cid in wish_held:
                holding[cid] = ["wish-open"]
            else:
                moving.append(cid)
        elif stale_floor is not None and concern.get("status") in {"active", "easing"}:
            latest = activity(concern)
            until = _moment(concern.get("surface_until")) if isinstance(concern.get("surface_until"), str) else None
            expired_window = until is not None and until < floor
            aged_out = latest is not None and latest < stale_floor
            if not (aged_out or expired_window):
                continue
            if cid in wish_held:
                holding[cid] = ["wish-open"]
            elif _has_future_window(concern, now):
                holding[cid] = ["timed-window"]
            else:
                moving.append(cid)
                stale_moving.append(cid)
    return {"kept": recent, "holding": holding, "moving": sorted(moving), "stale_moving": sorted(stale_moving)}


def _store(conn, scope, state, identifier, concern, at):
    from .evidence_refs import marked, slimmed
    payload = slimmed(concern) if marked(state) else concern
    conn.execute(
        f"INSERT OR REPLACE INTO {TABLE} VALUES(?,?,?,?,?,?,?)",
        (scope, identifier, concern.get("status") or "archived", concern.get("kind") or "concern",
         at, state["revision"] + 1, dumps(payload)),
    )


def archive(mind, *, apply=False, days=None, keep=None, stale_days=None, limit=None, sample=SAMPLE, automatic=False):
    """Move eligible resolved/archived (and optionally aged-out stale) concerns into `mind_concern_archive`."""
    from .desire_archive import _assessing
    scope, at = mind.scope.key(), mind.clock()
    if apply:
        ensure(mind.engine)
    with mind.engine.db.connect() as conn:
        days, keep, stale = window(conn, scope, days, keep, stale_days)
        state = mind._load(conn)
        found = survey(conn, mind, state, at, days=days, keep=keep, stale_days=stale)
        stored = count(conn, scope)
    moving = found["moving"] if limit is None else found["moving"][:max(0, int(limit))]
    base = {
        "scope": scope, "revision": state["revision"], "concerns": len(state.get("concerns") or {}),
        "days": days, "keep": keep, **({"stale_days": stale} if stale is not None else {}), "archived": stored,
        "would_archive": moving[:sample], "would_archive_count": len(moving),
        "kept": found["kept"][:sample], "kept_count": len(found["kept"]),
        "holding_count": len(found["holding"]),
    }
    if not moving:
        return {**base, "state": "archived" if apply else "dry-run", "moved": [], "moved_count": 0, "event_id": None}
    if not apply:
        return {**base, "state": "dry-run"}

    def move(conn, current, event_id):
        if automatic:
            busy = _assessing(conn, scope)
            if busy:
                raise Conflict("An assessment that was shown the concerns is still running",
                               kind="runtime", code=DEFERRED, actual=len(busy))
        again = set(survey(conn, mind, current, mind.clock(), days=days, keep=keep, stale_days=stale)["moving"])
        chosen = [cid for cid in moving if cid in again]
        if not chosen:
            raise Conflict("Nothing the rule would move is left to move", kind="runtime", code=UNCHANGED)
        moved_at = mind.clock()
        concerns = current.setdefault("concerns", {})
        for cid in chosen:
            concern = concerns.pop(cid)
            if concern.get("status") not in TERMINAL:
                concern["status"] = "archived"
                concern["archived_at"] = moved_at
                concern["archive_reason"] = "aged-out-inactive"
            _store(conn, scope, current, cid, concern, moved_at)
        sync_count(conn, scope, current)
        return {"archived": chosen}

    payload = {
        "command_id": KIND + ":" + digest([moving, state["revision"], days, keep, stale])[:32],
        "agent_version": state["agent_version"],
        "expected_revision": state["revision"],
        "concern_ids": moving,
    }
    try:
        result = mind._mutate(payload, KIND, move, rebase=lambda conn, current: True)
    except Conflict as error:
        if getattr(error, "code", None) not in {DEFERRED, UNCHANGED}:
            raise
        return {**base, "state": "deferred" if error.code == DEFERRED else "archived",
                "moved": [], "moved_count": 0, "event_id": None,
                **({"reason": DEFERRED} if error.code == DEFERRED else {})}
    with mind.engine.db.connect() as conn:
        current = mind._load(conn)
        remaining = survey(conn, mind, current, mind.clock(), days=days, keep=keep, stale_days=stale)
        moved = result["archived"]
        return {
            "scope": scope, "state": "archived", "revision": current["revision"],
            "concerns": len(current.get("concerns") or {}), "days": days, "keep": keep,
            **({"stale_days": stale} if stale is not None else {}),
            "archived": count(conn, scope),
            "would_archive": remaining["moving"][:sample], "would_archive_count": len(remaining["moving"]),
            "kept": remaining["kept"][:sample], "kept_count": len(remaining["kept"]),
            "holding_count": len(remaining["holding"]),
            "moved": moved[:sample], "moved_count": len(moved), "event_id": result["event_id"],
        }


def retain(mind):
    """Run concern retention after a committed assessment when enabled (default True)."""
    from .autonomy_schema import settings
    from .conflicts import classify
    try:
        with mind.engine.db.connect() as conn:
            cfg = settings(conn, mind.scope.key())
            if cfg.get(FLAG, True) is False:
                return {"state": "disabled"}
        report = archive(mind, apply=True, sample=0, automatic=True)
    except Exception as error:  # noqa: BLE001 - review continues; next commit tries again
        found = classify(error)
        return {"state": "failed", "error": type(error).__name__, **({"code": found.code} if found.code else {})}
    state = report["state"]
    if state == "archived" and not report.get("moved_count"):
        state = "idle"
    return {"state": state, **{k: report.get(k) for k in (
        "moved_count", "kept_count", "holding_count", "revision", "event_id", "days", "keep"
    ) if report.get(k) is not None}}
