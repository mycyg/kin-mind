"""Orbit. Stream a day's revisions and sample each segment before applying the next."""

import json
from datetime import date as Date
from datetime import datetime, timedelta
from datetime import timezone as Timezone
from heapq import merge
from itertools import groupby
from operator import itemgetter
from zoneinfo import ZoneInfo

from eventmem.core.engine import root_id

from . import (
    affect_layers,
    diary,
    dreams,
    drives,
    energy,
    erasure,
    history,
    rhythm,
    sealed,
)
from .provenance import erased, excerpt
from .state import project, timestamp

UTC = Timezone.utc


def _hour(moment, zone):
    local = moment.astimezone(zone)
    return local.hour + local.minute / 60 + local.second / 3600


def _snapshot(state, moment, kind, zone, reserve, private, gone):
    at = moment.isoformat()
    view = state if private else drives.without_intimacy(state)
    dimensions = {}
    for key, entry in view["dimensions"].items():
        if erased(entry, gone) or entry.get("event_id") in gone:
            continue
        value = project(entry, at)
        slow, _ = affect_layers.undertone(entry, affect_layers.anchor_of(view, key), at, instant=value)
        dimensions[key] = {"projected_value": value, "baseline": entry["baseline"], "undertone": {"value": slow}}
    phase = view.get("rhythm")
    cycle = rhythm.rhythm_view(None if phase and erased(phase, gone) else phase, at, {})
    block = affect_layers.build_view(view, dimensions, cycle, at, zone.key)
    echo = block["lingering"]
    if echo and echo["dimension"] not in dimensions:
        echo = None
    delta = {k: v["projected_value"] - v["baseline"] for k, v in dimensions.items()}
    positive = sum(delta.get(k, 0) for k in ("joy", "mood", "contentment"))
    negative = sum(delta.get(k, 0) for k in ("sadness", "irritability", "frustration", "grievance"))
    active = ("expressive_energy", "anticipation", "wonder", "playfulness", "fear")
    arousal = sum(dimensions.get(k, {}).get("projected_value", 0) for k in active) / (100 * len(active))
    value = None
    if reserve:
        remaining, fatigue = energy._project(reserve, at)
        value = round(max(0, remaining - fatigue - energy._night_penalty(reserve["config"], at)), 2)
    pulse = block["vitals"]
    return {"at": at, "local_hour": _hour(moment, zone), "kind": kind, "feeling": block["feeling"]["text"],
            "undertone": block["undertone"]["text"], "lingering": echo and echo["text"],
            "valence": round(max(-1, min(1, (positive - negative) / 100)), 4), "arousal": round(arousal, 4),
            "energy": value, "rhythm_phase": cycle["phase"],
            "vitals": {"heart_rate": pulse["heart_rate_bpm"], "breath_rate": pulse["breaths_per_min"]}}


def _snapshots(conn, scope, start, stop, zone, minutes, private, gone, stored):
    anchor = conn.execute("SELECT revision FROM mind_events WHERE scope=? AND julianday(occurred_at)<julianday(?) "
                          "ORDER BY revision DESC LIMIT 1", (scope, start.isoformat())).fetchone()
    state = history.materialize(conn, scope, anchor[0]) if anchor else {}
    bounds = (scope, start.isoformat(), stop.isoformat())
    events = conn.execute("SELECT id,revision,kind,occurred_at,data FROM mind_events WHERE scope=? "
                          "AND julianday(occurred_at)>=julianday(?) AND julianday(occurred_at)<=julianday(?) "
                          "ORDER BY revision", bounds)
    reserve = None
    if stored and stored["config"]["enabled"]:
        # Receipts store deltas, not historical balances. Use the actual anchor when it precedes
        # this day, otherwise replay from the configured initial reserve, never today's end value.
        cfg = {**stored["config"], "timezone": zone.key}
        reserve = {**stored, "config": cfg}
        if timestamp(stored["as_of"]) >= start:
            reserve = {"config": cfg, "value": cfg["initial"], "fatigue": 0, "active_executions": {},
                       "as_of": start.isoformat(), "mode": (state.get("rhythm") or {}).get("phase", "awake")}
    costs = conn.execute("SELECT applied_at,delta,data FROM mind_energy_events WHERE scope=? "
                         "AND julianday(applied_at)>=julianday(?) AND julianday(applied_at)<=julianday(?) "
                         "ORDER BY applied_at", bounds)
    drives_today = conn.execute("SELECT at,kind FROM mind_drive_events WHERE scope=? AND julianday(at)>=julianday(?) "
                                "AND julianday(at)<=julianday(?) AND (? OR kind NOT LIKE 'intimacy%') ORDER BY at",
                                (*bounds, private))
    step = timedelta(minutes=minutes)
    samples = ((start + i * step, "hourly", None) for i in range((stop - start) // step + 1))
    stream = merge(((timestamp(row["occurred_at"]), "revision", row) for row in events),
                   ((timestamp(at), "cost", (delta, raw)) for at, delta, raw in costs),
                   ((timestamp(at), "drive", kind) for at, kind in drives_today), samples, key=itemgetter(0))
    snapshots = []
    for moment, group in groupby(stream, key=itemgetter(0)):
        if moment > stop:
            break
        at = moment.isoformat()
        hourly = transition = False
        for _, event, row in group:
            if event == "hourly":
                hourly = True
            elif event == "revision":
                data = json.loads(row["data"])
                if history.is_patch(data):
                    if data["base"] != state.get("revision"):
                        history._unreadable(row["revision"])
                    state = history._apply(state, data["patch"], at=row["revision"])
                else:
                    state = history.snapshot_of(data)
                    if state is None:
                        history._unreadable(row["revision"])
                if row["id"] not in gone and row["kind"] != "initialize":
                    transition |= any(entry.get("event_id") == row["id"] and (private or key != "flirtation")
                                      and not erased(entry, gone) for key, entry in state["dimensions"].items())
                if reserve:
                    phase = (state.get("rhythm") or {}).get("phase")
                    mode = phase if phase in ("settling", "resting") else "awake"
                    if reserve["mode"] != mode:
                        energy._settle(reserve, at)
                        reserve["mode"] = mode
            elif reserve and (event == "cost" or row == "engaged"):
                # Engaged receipts can also occur without a charge. They end an idle interval.
                if event == "cost" and erased(json.loads(row[1]), gone):
                    continue
                energy._settle(reserve, at)
                reserve["last_activity_at"] = at
                if event == "cost":
                    reserve["value"] = min(100, max(0, reserve["value"] + row[0]))
        if state and (hourly or transition):
            for kind, due in (("hourly", hourly), ("transition", transition)):
                if due:
                    snapshots.append(_snapshot(state, moment, kind, zone, reserve, private, gone))
    return snapshots


def _moments(conn, scope, date, start, stop, zone, gone):
    tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    bounds = (scope, start.isoformat(), stop.isoformat())
    items = []

    def add(identifier, at, kind, title, preview=None, source=None):
        if identifier in gone or source in gone or (source and root_id(source) in gone):
            return
        moment = timestamp(at).astimezone(UTC) if at != date else None
        if moment and not start <= moment <= stop:
            return
        items.append({"id": identifier, "at": moment.isoformat() if moment else date,
                      "local_hour": _hour(moment, zone) if moment else None, "kind": kind,
                      "title": title, "preview": excerpt(preview, kind, 140) or None, "source_id": source})

    if "mind_appraisal_attempts" in tables:
        for identifier, at in conn.execute(
                "SELECT appraisal_id,finished_at FROM mind_appraisal_attempts WHERE scope=? "
                "AND julianday(finished_at) BETWEEN julianday(?) AND julianday(?) "
                "AND outcome IN ('committed','reused','revalidated')", bounds):
            add(identifier, at, "review", "静下来想了想")
    if sealed.TABLE in tables:
        for row in conn.execute(
                "SELECT id,kind,state,unlock_at,created_at,opened_at,source_id,inputs FROM mind_sealed_entries "
                "WHERE scope=? AND (julianday(opened_at) BETWEEN julianday(?) AND julianday(?) OR unlock_at=?)",
                (*bounds, date)):
            if gone.intersection(json.loads(row["inputs"])):
                continue
            entry = sealed.view(row)
            add(row["id"], row["opened_at"] or date, "darkroom",
                entry["placeholder"] or ("拆开了一封信" if row["kind"] == "letter" else "打开了一篇日记"),
                source=entry.get("source_id"))
    sources = conn.execute(
        "SELECT id,namespace,occurred_at,data FROM sources WHERE scope=? AND deleted=0 "
        "AND julianday(occurred_at) BETWEEN julianday(?) AND julianday(?) AND namespace IN (?,?,?)",
        (*bounds, diary.REFLECTIONS, dreams.NAMESPACE, sealed.LETTER_NAMESPACE)).fetchall()
    records = {}
    for page in erasure.pages(conn, [root_id(row["id"]) for row in sources], reserved=1):
        records.update((rid, None if deleted else json.loads(raw)) for rid, deleted, raw in conn.execute(
            "SELECT id,deleted,data FROM records WHERE scope=? AND id IN (" + ",".join("?" * len(page)) + ")",
            (scope, *page)))
    for sid, ns, at, raw in sources:
        data = json.loads(raw)
        meta = data.get("metadata") or {}
        if erased(meta, gone) or erased({"evidence": data.get("derived_from", [])}, gone):
            continue
        record = records.get(root_id(sid), {})
        if record is None or erased(record, gone):
            continue
        if ns == dreams.NAMESPACE or meta.get("host_event") == "dream":
            kind, title = "dream", dreams.TITLE
        elif ns == sealed.LETTER_NAMESPACE:
            kind, title = "letter", "一封信"
        else:
            kind, title = "diary", "日记"
        add(sid, at, kind, title, None if meta.get("sensitive") else record.get("content"), sid)
    for table, field, kind, title in (
            ("mind_explorations", "created_at", "outing", "出门探索"),
            ("mind_contacts", "json_extract(data,'$.updated_at')", "sent", "发出了消息")):
        if table not in tables:
            continue
        condition = "state='accepted'" if kind == "sent" else "state!='deleted'"
        for identifier, at, raw in conn.execute(
                f"SELECT id,{field},data FROM {table} WHERE scope=? AND {condition} "
                f"AND julianday({field}) BETWEEN julianday(?) AND julianday(?)", bounds):
            data = json.loads(raw)
            if erased(data, gone) or erasure.ERASED in raw:
                continue
            sid = data.get("source_id")
            add(identifier, at, kind, title, source=sid if isinstance(sid, str) and sid.startswith("src_") else None)
    return sorted(items, key=itemgetter("at", "id"))


def build_day_timeline(db, scope, date: str, timezone: str | None = None, bucket_minutes: int = 60,
                       include_private: bool = False, *, now=None):
    if not isinstance(date, str) or len(date) != 10:
        raise ValueError("Expected YYYY-MM-DD")
    day = Date.fromisoformat(date)
    if day.isoformat() != date:
        raise ValueError("Expected YYYY-MM-DD")
    if type(bucket_minutes) is not int or bucket_minutes not in (30, 60) or type(include_private) is not bool:
        raise ValueError("Expected a 30 or 60 minute bucket and a boolean privacy setting")
    now = (now or datetime.now(UTC)).astimezone(UTC)
    with db.connect() as conn:
        stored = energy._load(conn, scope)[1]
        try:
            zone = ZoneInfo(timezone if timezone is not None else
                            (stored and stored["config"].get("timezone")) or "Asia/Shanghai")
        except (KeyError, TypeError, ValueError) as error:
            if timezone is not None:
                raise ValueError("Expected an IANA timezone") from error
            zone = ZoneInfo("Asia/Shanghai")
        midnight = datetime.combine(day, datetime.min.time(), zone)
        start, end = midnight.astimezone(UTC), (midnight + timedelta(days=1)).astimezone(UTC)
        result = {"date": date, "tz": zone.key, "is_today": now.astimezone(zone).date() == day,
                  "as_of": min(now, end).isoformat(), "snapshots": [], "moments": []}
        stop = min(now, end - timedelta(microseconds=1))
        if start <= stop:
            gone = erasure.erased_ids(conn)
            result["snapshots"] = _snapshots(conn, scope, start, stop, zone, bucket_minutes, include_private, gone, stored)
            result["moments"] = _moments(conn, scope, date, start, stop, zone, gone)
            result = erasure.scrub(result, gone)
        return result
