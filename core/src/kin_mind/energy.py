"""One shared, host-estimated reserve. Activity receipts, not model scores or timers.

The tiny ledger deduplicates logical actions across recipients and transport retries.
Reads project elapsed recovery without writes. Nothing here authorizes or blocks work.
"""
import json
from hashlib import sha256
import math
from datetime import timedelta, timezone
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from eventmem.core.db import dumps
from .rhythm import stamp

SCHEMA = """
CREATE TABLE IF NOT EXISTS mind_energy_state(
 scope TEXT PRIMARY KEY,revision INTEGER NOT NULL,data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS mind_energy_events(
 scope TEXT NOT NULL,event_id TEXT NOT NULL,kind TEXT NOT NULL,applied_at TEXT NOT NULL,
 delta REAL NOT NULL,config_version INTEGER NOT NULL,data TEXT NOT NULL,
 PRIMARY KEY(scope,event_id));
CREATE INDEX IF NOT EXISTS mind_energy_recent ON mind_energy_events(scope,applied_at);
"""
DEFAULTS = {"enabled": False, "initial": 75.0, "recovery_per_hour": 1.0,
            "settling_recovery_per_hour": 2.0, "rest_recovery_per_hour": 8.0, "awake_fatigue_per_hour": 2.0,
            "rest_fatigue_recovery_per_hour": 10.0, "max_fatigue": 40.0,
            "timezone": "Asia/Singapore", "night_penalty": 20.0,
            # Minutes without any activity after which fatigue recovers as at rest; 0 turns it off.
            "idle_rest_minutes": 45.0, "low_threshold": 20.0, "high_threshold": 70.0,
            "costs": {"reply": 1.5, "explore": 4.0, "work": 6.0, "contact": 2.0, "play": 2.0},
            "state_notes": "", "expression_preferences": ""}


def _load(conn, scope):
    row = conn.execute("SELECT revision,data FROM mind_energy_state WHERE scope=?", (scope,)).fetchone()
    if not row:
        return 0, None
    data = json.loads(row[1])
    data["config"] = {**DEFAULTS, **data["config"], "costs": {**DEFAULTS["costs"], **data["config"].get("costs", {})}}
    data.setdefault("fatigue", 0.0)
    data.setdefault("mode", "awake")
    data.setdefault("active_executions", {})
    return row[0], data


def _idle_from(data):
    """When fatigue starts recovering without a rest phase: a quiet stretch after the last activity."""
    minutes = data["config"]["idle_rest_minutes"]
    if not minutes or data["active_executions"]:
        return None
    return stamp(data.get("last_activity_at") or data["as_of"]) + timedelta(minutes=minutes)


def _recovery_rate(data):
    mode = "awake" if data["active_executions"] else data["mode"]
    key = {"resting": "rest_recovery_per_hour", "settling": "settling_recovery_per_hour"}.get(mode, "recovery_per_hour")
    return data["config"][key]


def _project(data, at):
    start, end = stamp(data["as_of"]), stamp(at)
    cfg = data["config"]
    if not cfg["enabled"]:
        return data["value"], data["fatigue"]
    resting = data["mode"] == "resting" and not data["active_executions"]
    recovery = _recovery_rate(data)
    fatigue_rate = -cfg["rest_fatigue_recovery_per_hour"] if resting else cfg["awake_fatigue_per_hour"]
    # Recovery caps before expenditure; long offline intervals use the last recorded
    # phase, never a per-hour replay loop. Only fatigue eases in a quiet awake stretch:
    # the reserve still needs a real rest phase (2026-10-26: no rest proposal had come
    # since energy was enabled, so fatigue sat at its cap).
    idle = None if resting else _idle_from(data)
    busy = max(0.0, ((min(end, idle) if idle else end) - start).total_seconds() / 3600)
    quiet = max(0.0, (end - max(start, idle)).total_seconds() / 3600) if idle else 0.0
    fatigue = min(cfg["max_fatigue"], max(0.0, data["fatigue"] + fatigue_rate * busy))
    return (min(100.0, data["value"] + recovery * (busy + quiet)),
            max(0.0, fatigue - cfg["rest_fatigue_recovery_per_hour"] * quiet))


def _night_penalty(cfg, at):
    local = stamp(at).astimezone(ZoneInfo(cfg["timezone"]))
    hour = local.hour + local.minute / 60 + local.second / 3600
    # A local-clock context curve, not a sleep schedule or an action gate:
    # 22 -> 02 ramp up, 02 -> 06 plateau, 06 -> 08 ramp down.
    factor = (hour - 22) / 4 if hour >= 22 else ((hour + 2) / 4 if hour < 2
             else 1.0 if hour < 6 else (8 - hour) / 2 if hour < 8 else 0.0)
    return cfg["night_penalty"] * factor


def _at(data, now):
    return max(stamp(now), stamp(data["as_of"])).astimezone(timezone.utc).isoformat()


def _settle(data, at):
    reserve, fatigue = _project(data, at)
    data.update(value=reserve, fatigue=fatigue, as_of=at)


def phase_changed(conn, mind, phase):
    """Same transaction as a real rhythm proposal; repeats do not reset its clock."""
    from .drives import phase_changed as drives_phase
    drives_phase(conn, mind, phase)
    revision, data = _load(conn, mind.scope.key())
    mode = phase if phase in {"resting", "settling"} else "awake"
    if not data or data["mode"] == mode:
        return
    _settle(data, _at(data, mind.clock()))
    data["mode"] = mode
    conn.execute("UPDATE mind_energy_state SET revision=?,data=? WHERE scope=?",
                 (revision + 1, dumps(data), mind.scope.key()))


def tier(value, cfg):
    """low / normal / high by the configured thresholds; a reading for context, never a gate."""
    return "low" if value <= cfg["low_threshold"] else "high" if value >= cfg["high_threshold"] else "normal"


def view(conn, scope, at):
    revision, data = _load(conn, scope)
    if not data:
        return {"enabled": False, "basis": "host-estimated-role-state"}
    cfg = data["config"]
    at = _at(data, at)
    since = (stamp(at) - timedelta(hours=1)).isoformat()
    counts = {kind: 0 for kind in cfg["costs"]}
    for kind, count in conn.execute("SELECT kind,COUNT(*) FROM mind_energy_events WHERE scope=? AND applied_at>=? AND applied_at<=? GROUP BY kind", (scope, since, at)):
        counts[kind] = count
    reserve, fatigue = _project(data, at)
    night = _night_penalty(cfg, at)
    value = round(max(0.0, reserve - fatigue - night), 2)
    idle = None if data["mode"] == "resting" else _idle_from(data)
    rest = None if data["active_executions"] else "rhythm" if data["mode"] == "resting" else "idle" if idle and stamp(at) >= idle else None
    return {"enabled": cfg["enabled"], "value": value, "tier": tier(value, cfg), "rest": rest,
            "low_threshold": cfg["low_threshold"], "high_threshold": cfg["high_threshold"],
            "reserve": round(reserve, 2), "fatigue": round(fatigue, 2), "night_penalty": round(night, 2),
            "mode": "awake" if data["active_executions"] else data["mode"], "rhythm_mode": data["mode"],
            "active_execution_count": len(data["active_executions"]), "timezone": cfg["timezone"],
            "local_time": stamp(at).astimezone(ZoneInfo(cfg["timezone"])).isoformat(),
            "as_of": max(stamp(at), stamp(data["as_of"])).isoformat(), "revision": revision,
            "basis": "host-estimated-role-state", "config_version": data["config_version"],
            "recovery_per_hour": cfg["recovery_per_hour"], "costs": cfg["costs"],
            "settling_recovery_per_hour": cfg["settling_recovery_per_hour"],
            "effective_recovery_per_hour": _recovery_rate(data),
            "rest_recovery_per_hour": cfg["rest_recovery_per_hour"],
            "awake_fatigue_per_hour": cfg["awake_fatigue_per_hour"],
            "rest_fatigue_recovery_per_hour": cfg["rest_fatigue_recovery_per_hour"],
            "max_fatigue": cfg["max_fatigue"], "night_penalty_max": cfg["night_penalty"],
            "recent_costs": counts, "state_notes": cfg["state_notes"],
            "expression_preferences": cfg["expression_preferences"]}


def configure(mind, request):
    if not isinstance(request, dict) or set(request) - set(DEFAULTS):
        raise ValueError("Unknown energy configuration")
    with mind.engine.db.connect(write=True) as conn:
        revision, data = _load(conn, mind.scope.key())
        previous = data["config"] if data else DEFAULTS
        if "costs" in request and not isinstance(request["costs"], dict):
            raise ValueError("Energy costs must be a mapping")
        cfg = {**previous, **request, "costs": {**previous["costs"], **request.get("costs", {})}}
        if type(cfg["enabled"]) is not bool or set(cfg["costs"]) != set(DEFAULTS["costs"]):
            raise ValueError("Invalid energy configuration")
        for value in [*(cfg[key] for key in ("initial", "recovery_per_hour", "settling_recovery_per_hour", "rest_recovery_per_hour", "awake_fatigue_per_hour", "rest_fatigue_recovery_per_hour", "max_fatigue", "night_penalty", "low_threshold", "high_threshold")), *cfg["costs"].values()]:
            if isinstance(value, bool) or not isinstance(value, (float, int)) or not math.isfinite(value) or not 0 <= value <= 100:
                raise ValueError("Energy parameters must be finite values from 0 to 100")
        idle_mins = cfg["idle_rest_minutes"]
        if isinstance(idle_mins, bool) or not isinstance(idle_mins, (float, int)) or not math.isfinite(idle_mins) or not 0 <= idle_mins <= 480:
            raise ValueError("idle_rest_minutes must be a finite value from 0 to 480")
        try:
            ZoneInfo(cfg["timezone"])
        except (ZoneInfoNotFoundError, TypeError, ValueError) as error:
            raise ValueError("Energy timezone must be an IANA timezone") from error
        for name in ("state_notes", "expression_preferences"):
            if not isinstance(cfg[name], str) or len(cfg[name]) > 4000:
                raise ValueError("Energy notes must be text up to 4000 characters")
        rhythm = (mind._load(conn) or {}).get("rhythm") or {}
        phase = rhythm.get("phase") or rhythm.get("base_phase")
        mode = phase if phase in {"resting", "settling"} else "awake"
        if data and cfg == previous and data["mode"] == mode:
            return {"state": "configured", "energy_context": view(conn, mind.scope.key(), mind.clock())}
        at = max(stamp(mind.clock()), stamp(data["as_of"])).astimezone(timezone.utc).isoformat() if data else stamp(mind.clock()).astimezone(timezone.utc).isoformat()
        value, fatigue = _project(data, at) if data else (cfg["initial"], 0.0)
        data = {"value": value, "fatigue": min(fatigue, cfg["max_fatigue"]), "mode": mode,
                "active_executions": (data or {}).get("active_executions", {}),
                **({"last_activity_at": data["last_activity_at"]} if data and data.get("last_activity_at") else {}),
                "as_of": at, "config": cfg, "config_version": (data or {}).get("config_version", 0) + 1}
        conn.execute("INSERT INTO mind_energy_state VALUES(?,?,?) ON CONFLICT(scope) DO UPDATE SET revision=excluded.revision,data=excluded.data", (mind.scope.key(), revision + 1, dumps(data)))
        return {"state": "configured", "energy_context": view(conn, mind.scope.key(), at)}


def record(conn, mind, kind, activity_id, *, metadata=None):
    """Called by trusted execution/response hooks, in their owning write transaction."""
    if kind not in DEFAULTS["costs"] or not isinstance(activity_id, str) or not activity_id.strip() or len(activity_id) > 240:
        raise ValueError("Energy activity requires a supported kind and stable logical id")
    scope, now = mind.scope.key(), mind.clock()
    from .drives import engaged
    revision, data = _load(conn, scope)
    if not data or not data["config"]["enabled"]:
        engaged(conn, mind, kind, activity_id)
        return {"state": "disabled", "energy_context": view(conn, scope, now)}
    at = max(stamp(now), stamp(data["as_of"])).astimezone(timezone.utc).isoformat()
    event_id = kind + ":" + activity_id
    cost = data["config"]["costs"][kind]
    inserted = conn.execute("INSERT OR IGNORE INTO mind_energy_events VALUES(?,?,?,?,?,?,?)",
                            (scope, event_id, kind, at, -cost, data["config_version"], dumps(metadata or {}))).rowcount
    if inserted:
        _settle(data, at)
        data.update(value=max(0.0, data["value"] - cost), last_event_id=event_id, last_activity_at=at)
        conn.execute("UPDATE mind_energy_state SET revision=?,data=? WHERE scope=?", (revision + 1, dumps(data), scope))
    # Deduct energy first so `drives.engaged()` settles against the post-activity energy tier.
    engaged(conn, mind, kind, activity_id)
    return {"state": "applied" if inserted else "duplicate", "energy_context": view(conn, scope, at)}


def contact_accepted(conn, mind, attempt_id):
    """Use the host's existing logical activity ID; retries settle it once."""
    activity_id = "contact:" + sha256(("contact:" + attempt_id).encode()).hexdigest()
    return record(conn, mind, "contact", activity_id)


def execution(conn, mind, kind, activity_id, execution_id, execution_state):
    """A real executor receipt; terminal state lives in the existing cost event.

    A finish is accepted only from a host with proof that execution happened.
    Thus a finish arriving before its start can account once and mark it terminal,
    never leaving a late start busy. This does not authorize or cancel the job.
    """
    if kind not in {"work", "explore", "play"} or execution_state not in {"started", "finished"} or not isinstance(execution_id, str) or not execution_id.strip() or len(execution_id) > 240:
        raise ValueError("Energy execution requires work/explore/play and a stable execution id/state")
    scope = mind.scope.key()
    if execution_state == "started":
        # Recovery may settle the actual run before a durable host outbox
        # replays its start. Existing terminal facts dominate that late receipt.
        table = "mind_plan_runs" if kind == "work" else "mind_explorations"
        if conn.execute("SELECT 1 FROM sqlite_master WHERE name=?", (table,)).fetchone():
            terminal = conn.execute("SELECT state,data FROM " + table + " WHERE scope=? AND id=?", (scope, execution_id)).fetchone()
            prior_key = json.loads(terminal["data"]).get("energy_activity_id") if terminal else None
            if terminal and terminal["state"] != "running" and (not prior_key or prior_key == activity_id):
                execution_state = "finished"
    result = record(conn, mind, kind, activity_id)
    revision, data = _load(conn, scope)
    event_id = kind + ":" + activity_id
    row = conn.execute("SELECT data FROM mind_energy_events WHERE scope=? AND event_id=?", (scope, event_id)).fetchone()
    if not data or not row:
        return result
    receipt = json.loads(row[0])
    executions = receipt.setdefault("executions", {})
    prior = executions.get(execution_id)
    if prior == "finished" or prior == execution_state:
        return result
    at = _at(data, mind.clock())
    _settle(data, at)
    data["last_activity_at"] = at
    executions[execution_id] = execution_state
    if execution_state == "started":
        data["active_executions"][execution_id] = {"kind": kind, "activity_id": activity_id}
    else:
        data["active_executions"].pop(execution_id, None)
    conn.execute("UPDATE mind_energy_events SET data=? WHERE scope=? AND event_id=?", (dumps(receipt), scope, event_id))
    conn.execute("UPDATE mind_energy_state SET revision=?,data=? WHERE scope=?", (revision + 1, dumps(data), scope))
    return {**result, "energy_context": view(conn, scope, at)}


def finish_recorded_execution(conn, mind, kind, activity_id, execution_id):
    """Settle an existing receipt, including a host fallback the plan never saw."""
    if not activity_id:
        return
    row = conn.execute("SELECT data FROM mind_energy_events WHERE scope=? AND event_id=?",
                       (mind.scope.key(), kind + ":" + activity_id)).fetchone()
    if row and json.loads(row[0]).get("executions", {}).get(execution_id) == "started":
        execution(conn, mind, kind, activity_id, execution_id, "finished")


def reconcile_executions(conn, mind):
    """Release any `active_executions` whose exploration or plan run is no longer running."""
    if not conn.execute("SELECT 1 FROM sqlite_master WHERE name='mind_energy_state'").fetchone():
        return []
    scope = mind.scope.key()
    _, data = _load(conn, scope)
    if not data or not data["active_executions"]:
        return []
    has_explorations = bool(conn.execute("SELECT 1 FROM sqlite_master WHERE name='mind_explorations'").fetchone())
    has_plan_runs = bool(conn.execute("SELECT 1 FROM sqlite_master WHERE name='mind_plan_runs'").fetchone())
    orphans = []
    for execution_id, meta in list(data["active_executions"].items()):
        kind = meta.get("kind") if isinstance(meta, dict) else None
        activity_id = meta.get("activity_id") if isinstance(meta, dict) else None
        if kind in {"explore", "play"}:
            row = (conn.execute("SELECT state FROM mind_explorations WHERE scope=? AND id=?", (scope, execution_id)).fetchone()
                   if has_explorations else None)
            if row and row["state"] == "running":
                continue
        elif kind == "work":
            row = (conn.execute("SELECT state FROM mind_plan_runs WHERE scope=? AND id=?", (scope, execution_id)).fetchone()
                   if has_plan_runs else None)
            if row and row["state"] == "running":
                continue
        orphans.append((execution_id, kind, activity_id))
    if not orphans:
        return []
    released = []
    for execution_id, kind, activity_id in orphans:
        if kind in {"explore", "play", "work"} and isinstance(activity_id, str) and activity_id.strip():
            execution(conn, mind, kind, activity_id, execution_id, "finished")
        revision, current = _load(conn, scope)
        if current and execution_id in current["active_executions"]:
            at = _at(current, mind.clock())
            _settle(current, at)
            current["active_executions"].pop(execution_id, None)
            conn.execute("UPDATE mind_energy_state SET revision=?,data=? WHERE scope=?",
                         (revision + 1, dumps(current), scope))
        released.append(execution_id)
    return released


def activity(mind, request):
    # Public only to the host dispatch, never exported as a model tool.
    keys = set(request)
    if keys not in ({"kind", "activity_id"}, {"kind", "activity_id", "execution_id", "execution_state"}):
        raise ValueError("Host activity requires kind/activity_id and optionally both execution receipt fields")
    with mind.engine.db.connect(write=True) as conn:
        if "execution_id" in request:
            return execution(conn, mind, **request)
        return record(conn, mind, request["kind"], request["activity_id"])
