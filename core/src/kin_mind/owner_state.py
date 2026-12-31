"""Local owner readings. Only daily aggregates and the owner's preferences are persisted."""

import json
import math
from datetime import timedelta, timezone
from statistics import median, quantiles
from zoneinfo import ZoneInfo

from eventmem.core.db import dumps
from eventmem.core.engine import root_id

from . import erasure
from .dialogue import configured_zoneinfo
from .drives import OWNER
from .state import ensure_schema, timestamp

SCHEMA = """
CREATE TABLE IF NOT EXISTS mind_owner_state_daily(
 scope TEXT NOT NULL, day TEXT NOT NULL, updated_at TEXT NOT NULL, data TEXT NOT NULL,
 PRIMARY KEY(scope,day));
CREATE TABLE IF NOT EXISTS mind_owner_state_prefs(scope TEXT PRIMARY KEY,data TEXT NOT NULL);
"""
AXES = ("energy", "company", "load")
BANDS = {"low": 25, "steady": 60, "high": 85}


def _preferences(conn, scope, request, now, today):
    row = conn.execute("SELECT data FROM mind_owner_state_prefs WHERE scope=?", (scope,)).fetchone()
    prefs = json.loads(row[0]) if row else {"opt_out_day": None, "corrections": {}}
    corrections = {k: v for k, v in prefs["corrections"].items() if timestamp(v["expires_at"]) > now}
    changed = corrections != prefs["corrections"]
    prefs["corrections"] = corrections
    action = request.get("action", "read")
    axis = request.get("axis")
    if action == "opt-out-today":
        if type(request.get("enabled")) is not bool:
            raise ValueError("enabled must be a boolean")
        prefs["opt_out_day"] = today if request["enabled"] else None
    elif action == "correct":
        band, note = request.get("band"), request.get("note", "")
        if axis not in AXES or band not in BANDS or not isinstance(note, str) or len(note) > 300:
            raise ValueError("Expected an axis, a band and an optional note up to 300 characters")
        corrections[axis] = {"band": band, "note": note, "at": now.isoformat(),
                             "expires_at": (now + timedelta(hours=6)).isoformat()}
    elif action == "clear-correction":
        if axis is None:
            corrections.clear()
        elif axis in AXES:
            corrections.pop(axis, None)
        else:
            raise ValueError("Unknown axis")
    elif action != "read":
        raise ValueError("Unknown owner state action")
    if action != "read" or changed:
        conn.execute("INSERT INTO mind_owner_state_prefs VALUES(?,?) ON CONFLICT(scope) "
                     "DO UPDATE SET data=excluded.data", (scope, dumps(prefs)))
    return prefs


def _number(value):
    return value if type(value) in (int, float) and math.isfinite(value) and value >= 0 else None


def _minutes(app):
    if not isinstance(app, dict):
        return _number(app) or 0
    for key in ("minutes", "duration_min", "duration_minutes", "screen_time_min", "foreground_minutes", "time_min"):
        if (value := _number(app.get(key))) is not None:
            return value
    return 0


def _record(value):
    return value if isinstance(value, dict) else {}


def _phone_stats(phone, fresh):
    status = _record(phone.get("status") or phone.get("device")) if fresh else {}
    device = _record(status.get("device")) or status
    usage = _record(phone.get("usage")) if fresh else {}
    if usage.get("usage_permission_granted") is False:
        usage = {}
    stats = {}
    for key, field in (("screen_time_min", "total_screen_time_min"), ("late_night_min", "late_night_minutes"),
                       ("unlocks", "unlock_count_today")):
        if (value := _number(usage.get(field))) is not None:
            stats[key] = value
    apps = usage.get("top_apps_today")
    if isinstance(apps, list) and any(isinstance(app, dict) for app in apps):
        stats["work_app_min"] = sum(_minutes(app) for app in apps if isinstance(app, dict) and str(app.get("category")).lower() in
                                    {"work", "dev", "development", "productivity", "business", "工作", "开发", "效率"})
    recent = usage.get("recent_2h")
    if isinstance(recent, list):
        stats["recent_min"] = sum(map(_minutes, recent))
    elif _number(recent) is not None:
        stats["recent_min"] = recent
    if type(device.get("dnd_active")) is bool:
        stats["dnd_obs"] = int(device["dnd_active"])
    watch = _record(phone.get("live_hr"))
    age = _number(watch.get("age_sec"))
    # A standalone watch sample has its own clock. A stale bridge snapshot cannot renew it.
    if (fresh or phone.get("telemetry_age_sec") is None) and age is not None and age < 6 * 3600 and _number(watch.get("bpm")):
        stats["hr_samples"] = 1
        if age < 900:
            stats["bpm"] = watch["bpm"]
    return stats, device


def _dialogue(conn, scope, now, midnight):
    gone = erasure.erased_ids(conn)
    # Reply inputs index the same sources. Count each source once, including group turns.
    reply = ""
    if erasure._table(conn, "mind_reply_inputs"):
        reply = " OR id IN (SELECT source_id FROM mind_reply_inputs WHERE scope=?1)"
    rows = conn.execute(
        "SELECT id,occurred_at FROM sources s WHERE scope=? AND deleted=0 "
        "AND julianday(occurred_at) BETWEEN julianday(?) AND julianday(?) "
        "AND json_extract(data,'$.metadata.speaker_person_id')=? "
        "AND (namespace IN ('kin-owner-input','kin-companion-input') "
        "OR json_extract(data,'$.metadata.host_event')='message'" + reply + ")",
        (scope, min(midnight, now - timedelta(days=1)).isoformat(), now.isoformat(), OWNER))
    turns = {sid: timestamp(at) for sid, at in rows if sid not in gone and root_id(sid) not in gone}
    today = [at for at in turns.values() if at >= midnight]
    stats = {"owner_msgs": len(today)}
    if today:
        stats["active_span_h"] = (max(today) - min(today)).total_seconds() / 3600
    recent = {sid for sid, at in turns.items() if now - at <= timedelta(hours=6)}
    cues = set()
    if recent:
        row = conn.execute("SELECT json_extract(data,'$.last_assessment'),json_extract(data,'$.concerns') "
                           "FROM mind_state WHERE scope=?", (scope,)).fetchone()
        if row:
            last, concerns = (json.loads(raw) if raw else {} for raw in row)
            entries = [(last.get("understanding_at") or last.get("at"), last.get("understanding") or {})]
            entries.extend((c.get("updated_at"), c) for c in concerns.values() if c.get("status") == "active")
            for at, entry in entries:
                if (entry.get("basis") != "explicit" or not at or not now - timedelta(hours=6) <= timestamp(at) <= now
                        or erasure.cites(entry, gone)
                        or not any(ref.get("source_id") in recent for ref in entry.get("evidence", []))):
                    continue
                text = entry.get("meaning") or entry.get("content") or ""
                for cue, terms in (("tired", ("疲惫", "很累", "好累", "困了")), ("busy", ("很忙", "忙碌")),
                                   ("relaxed", ("轻松", "很闲"))):
                    if any(term in text for term in terms):
                        cues.add(cue)
    elapsed = (now - max(turns.values())).total_seconds() if turns else None
    return stats, elapsed, cues


def _reading(value=None, signals=(), base=None, ready=False, override=None):
    if override:
        value = BANDS[override["band"]]
        signals = [("correction", "按你刚才说的调整了")]
    if value is None:
        return {"value": None, "band": None, "confidence": "none", "baselineDelta": None,
                "overriddenByOwner": False, "overriddenUntil": None, "signals": []}
    value = max(0, min(100, round(value)))
    confidence = "high" if ready and (override or len(signals) >= 2) else "medium"
    if len(signals) == 1 and not override:
        confidence = "low"
    return {"value": value, "band": "low" if value < 40 else "steady" if value < 75 else "high",
            "confidence": confidence, "baselineDelta": round(value - base, 1) if base is not None else None,
            "overriddenByOwner": bool(override), "overriddenUntil": override["expires_at"] if override else None,
            "signals": [{"key": k, "label": v} for k, v in signals[:3]]}


def _metric(value, *keys):
    if isinstance(value, dict):
        return next((n for key in keys if (n := _number(value.get(key))) is not None), None)
    return _number(value)


def _score(stats, device, elapsed, cues, calendar, local, history, phone):
    tag = phone.get("context_tag")
    context = {
        "home": ("在家", 0, 0), "office": ("在办公室", 3, 0),
        "commute": ("正在通勤", 8, -6), "sleep-prep": ("准备休息", 0, -10),
        "busy": ("正在忙", 12, -10), "available": ("现在有空", -5, 10),
    }.get(tag) if isinstance(tag, str) else None
    health = phone.get("health")
    if not isinstance(health, dict) or health.get("stale"):
        health = {}
    sleep = health.get("sleep")
    minutes = _metric(sleep, "totalMinutes", "durationMinutes", "minutes", "total_minutes", "duration_min", "value")
    if isinstance(sleep, dict) and _number(sleep.get("hours")) is not None:
        minutes = sleep["hours"] * 60
    elif minutes is not None and 0 < minutes <= 24 and not isinstance(sleep, dict):
        minutes *= 60
    resting = _metric(health.get("restingHeartRate"), "bpm", "value", "avgBpm")
    pulse = _metric(health.get("heartRate"), "bpm", "value", "latestBpm")
    steps = _metric(health.get("steps"), "count", "total", "value")
    period = health.get("activity")
    activity = _metric(period, "activeMinutes", "durationMinutes", "minutes")
    # Health Connect sends an interval for the latest activity, without a minute count.
    if activity is None and isinstance(period, dict):
        start, end = period.get("start"), period.get("end")
        if isinstance(start, str) and isinstance(end, str):
            try:
                activity = max(0, (timestamp(end) - timestamp(start)).total_seconds() // 60)
            except (ValueError, TypeError):
                activity = None
    oxygen = _metric(health.get("oxygenSaturation"), "percent", "value", "pct")

    def typical(key, fallback):
        values = [row[key] for row in history if key in row]
        if len(values) < 3:
            return fallback, 0
        low, mid, high = quantiles(values, n=4, method="inclusive")
        return mid, high - low

    scores = {}
    signals = []
    late, screen = stats.get("late_night_min"), stats.get("screen_time_min")
    power = 75
    if tag == "sleep-prep":
        power -= 6
        signals.append(("context", "手机显示正在准备休息"))
    if minutes and minutes <= 1440:
        power -= min(12, max(0, 420 - minutes) / 15)
        signals.append(("sleep", f"最近睡了 {int(minutes // 60)} 小时 {int(minutes % 60)} 分钟"))
    if resting and resting >= 85:
        power -= min(6, (resting - 80) / 3)
        signals.append(("resting_hr", f"静息心率记录为每分钟 {resting:g} 次"))
    if "bpm" not in stats and pulse:
        signals.append(("heart_rate", f"手机记录心率每分钟 {pulse:g} 次"))
    if oxygen and oxygen <= 100:
        signals.append(("oxygen", f"手机记录血氧饱和度 {oxygen:g}%"))
    if late is not None:
        usual, spread = typical("late_night_min", 30)
        power -= min(35, max(0, late - 30) * 20 / max(30, usual + spread))
        signals.append(("late_night", f"凌晨用机 {late:g} 分钟"))
    if screen is not None:
        usual, spread = typical("screen_time_min", 300)
        power -= min(15, max(0, screen - usual - spread / 2) / 12)
        signals.append(("screen", f"今天亮屏 {screen:g} 分钟"))
    if "recent_min" in stats:
        usual, spread = typical("recent_min", 95)
        recent = stats["recent_min"]
        power -= 10 if recent > 95 else min(5, max(0, recent - usual - spread) / 8)
        signals.append(("recent", f"近两小时用机 {recent:g} 分钟"))
    minute = local.hour * 60 + local.minute
    if device.get("screen_on") and (minute >= 1410 or minute < 330):
        power -= 8 * (1 + (minute + 30) % 1440 // 60)
        signals.append(("night_screen", "深夜还亮着屏"))
    if "bpm" in stats:
        bpm = stats["bpm"]
        power -= min(8, max(0, bpm - 85) / 3)
        signals.append(("watch", f"手表最近测到心率 {bpm:g} 次/分"))
    elif stats.get("hr_samples"):
        signals.append(("watch", "近六小时有手表记录"))
    if not signals and (device or "unlocks" in stats or "work_app_min" in stats):
        signals.append(("phone", "手机近期有同步"))
    if signals and "tired" in cues:
        power -= 15
        signals.insert(0, ("tired", "你提到有些累"))
    scores["energy"] = (power if signals else None, signals)

    signals = []
    count = stats["owner_msgs"]
    usual, _ = typical("owner_msgs", 8)
    company = min(95, 15 + 45 * count / max(1, usual))
    if elapsed is not None:
        signals.append(("messages", f"今天收到你 {count} 条消息" if count else "过去一天聊过天"))
        if elapsed < 3600:
            company += 12
            signals.append(("recent_chat", "一小时内刚聊过"))
    elif device and device.get("online") is not False:
        signals.append(("online", "手机近期有同步"))
    if signals and stats.get("dnd_obs") and (elapsed is None or elapsed > 4 * 3600):
        company -= 10
        signals.append(("dnd", "手机开着勿扰"))
    if context and context[2]:
        company += context[2]
        signals.insert(0, ("context", "手机显示" + context[0]))
    scores["company"] = (company if signals else None, signals)

    signals = []
    load = 30
    if context:
        load += context[1]
        signals.append(("context", "手机显示" + context[0]))
    if activity or steps:
        load += min(6, max((activity or 0) / 15, (steps or 0) / 2000))
        signals.append(("activity", f"最近一次活动了 {activity:g} 分钟" if activity else f"今天走了 {steps:g} 步"))
    if "unlocks" in stats:
        unlocks = stats["unlocks"]
        usual, spread = typical("unlocks", 60)
        load += min(25, 25 * max(0, unlocks - usual) / max(10, usual, spread))
        signals.append(("unlocks", f"今天解锁 {unlocks:g} 次"))
    if "work_app_min" in stats:
        work = stats["work_app_min"]
        load += min(25, work / 5)
        signals.append(("work_apps", f"工作类应用已用 {work:g} 分钟"))
    if not signals and (screen is not None or late is not None or "recent_min" in stats):
        signals.append(("usage", "有今天的用机记录"))
    pending = _number(calendar.get("pending_items")) or 0
    active = _number(calendar.get("active_work")) or 0
    if pending or active:
        load += min(20, 4 * pending + 6 * active)
        signals.insert(0, ("calendar", f"手头有 {pending + active:g} 项待办和任务"))
    if signals and cues & {"busy", "relaxed"}:
        busy = "busy" in cues
        load += 10 if busy else -10
        signals.insert(0, ("self_report", "你说最近很忙" if busy else "你说最近挺轻松"))
    scores["load"] = (load if signals else None, signals)
    return scores


def handle_owner_state(mind, request=None):
    request = request or {}
    scope = mind.scope.key()
    now = timestamp(mind.clock()).astimezone(timezone.utc)
    ensure_schema(mind.engine, "owner-state", SCHEMA)
    with mind.engine.db.connect(write=True) as conn:
        tz_name = request.get("timezone")
        if isinstance(tz_name, str) and tz_name.strip():
            try:
                zone = ZoneInfo(tz_name.strip())
            except (KeyError, ValueError):
                zone = configured_zoneinfo(conn=conn, scope=scope)
        else:
            zone = configured_zoneinfo(conn=conn, scope=scope)
        local = now.astimezone(zone)
        today = local.date().isoformat()
        prefs = _preferences(conn, scope, request, now, today)
        opted = prefs["opt_out_day"] == today
        result = {"date": today, "status": "opted-out", "doNotReadToday": opted, "baselineDays": 0,
                  "baselineReady": False, "telemetryFresh": False, "telemetryAgeSec": None,
                  "axes": {axis: _reading() for axis in AXES}, "reasoning": None, "updatedAt": now.isoformat()}
        if opted:
            return result
        phone = _record(request.get("phone"))
        age = _number(phone.get("telemetry_age_sec"))
        fresh = age is not None and age <= 12 * 3600
        stats, device = _phone_stats(phone, fresh)
        midnight = local.replace(hour=0, minute=0, second=0, microsecond=0).astimezone(timezone.utc)
        dialogue, elapsed, cues = _dialogue(conn, scope, now, midnight)
        stats.update(dialogue)
        floor = (local.date() - timedelta(days=14)).isoformat()
        conn.execute("DELETE FROM mind_owner_state_daily WHERE scope=? AND day<?", (scope, floor))
        history = [json.loads(row[0]) for row in conn.execute(
            "SELECT data FROM mind_owner_state_daily WHERE scope=? AND day<?", (scope, today))]
        ready = len(history) >= 3
        scores = _score(stats, device, elapsed, cues, request.get("calendar_load") or {}, local, history,
                        phone if fresh or phone.get("telemetry_age_sec") is None else {})
        axes = {}
        for axis, (value, signals) in scores.items():
            previous = [row[axis] for row in history if axis in row]
            base = median(previous) if len(previous) >= 3 else None
            axes[axis] = _reading(value, signals, base, ready, prefs["corrections"].get(axis))
            if value is not None:
                stats[axis] = max(0, min(100, round(value)))
        if stats.get("energy") is not None or dialogue["owner_msgs"]:
            # Keep only the sample count, never the watch reading or any dialogue.
            stats.pop("bpm", None)
            conn.execute("INSERT INTO mind_owner_state_daily VALUES(?,?,?,?) ON CONFLICT(scope,day) "
                         "DO UPDATE SET updated_at=excluded.updated_at,data=json_patch(data,excluded.data)",
                         (scope, today, now.isoformat(), dumps(stats)))
        reasons = list(dict.fromkeys(axis["signals"][0]["label"] for axis in axes.values() if axis["signals"]))
        count = sum(axis["value"] is not None for axis in axes.values())
        result.update(axes=axes, baselineDays=len(history), baselineReady=ready, telemetryFresh=fresh,
                      telemetryAgeSec=age, status="ready" if count == 3 else "partial" if count else "insufficient",
                      reasoning="，".join(reasons[:2]) + "。" if reasons else None)
        return result
