"""Kin's own interests, and boredom as a reason to go and do something (2026-10-26).

An interest is a short topic Kin likes. Its strength fades while nothing touches it (half-life
`half_life_days`), grows when an activity on it was fun and drops when it was dull; where it came
from is kept: the persona, an exploration, or chat. An activity ends in `after_activity`, with Kin's
own word on how it went (an exploration result's `enjoyment`); its `new_interests` may add a few,
never past `max_interests`. Topics Kin wants to keep talking about may touch one or add a faint one
from chat (`from_chat`). An interest keeps the sources it grew from, so an erase takes its words.

Boredom (the drives module's, or estimated from the hours since anything engaging happened)
decides only when Kin is given an idle review to think about what to do (`wake`): the usual
idle review, woken early. Energy and the rhythm phase are passed as context, not host gates.
There Kin is shown the interests and boredom (`context`) and chooses among the wishes Kin could
always make -- explore, play (an exploration with `exploration_target: play`, smaller and
lighter), create, contact -- or rest. Nothing here starts or sends anything. No pacing of its
own is imposed: an engagement episode -- the stretch since anything engaging last happened --
wakes one review, and a new episode may wake one earlier. An operator may still set an explicit
daily limit (`left`), with `None` meaning none; the user's own work never counts against it.
"""
import json
import math
import sqlite3
from datetime import datetime, time, timedelta, timezone
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from eventmem.core.db import digest, dumps
from eventmem.core.models import Model

from . import recipient
from .erasure import ERASED
from .rhythm import stamp

SCHEMA = "CREATE TABLE IF NOT EXISTS mind_interests(scope TEXT NOT NULL,id TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(scope,id))"
# Operator-tunable through `play-configure`, kept in the engine's settings under this key.
SETTINGS = "kin_play"
# The optional limits default to None: unlimited. Only an explicit operator value bounds a day.
DEFAULTS = {"enabled": True, "timezone": "Asia/Singapore", "boredom_threshold": 60,
            "explore_per_day": None, "create_per_day": None, "play_budget_seconds": None,
            "half_life_days": 14, "max_interests": 20,
            # Only without the drives module: boredom from the hours since anything engaging.
            "boredom_initial": 20, "boredom_per_hour": 5}
# Still readable from an older configuration, and read by nothing: the wake is the engagement
# episode, never a wait or energy gate of the host's own. Refused nowhere, written nowhere.
OBSOLETE = ("wake_minutes", "energy_floor")
TOPIC_CHARS, SHOWN, FADED, NEW_STRENGTH, NEW_TAG_STRENGTH, NEW_PER_ACTIVITY = 24, 8, 5.0, 30.0, 24.0, 2
STEP, TOUCH = {"fun": 15.0, "meh": -10.0}, 5.0
SEED_STRENGTH, SEED_SHOWN, SEED_TAGS = {"persona": 50.0, "chat": 40.0}, 12, 8
# A topic Kin wants to keep talking about stands above secondary exploration tags so conversational interests can enter.
CHAT_STRENGTH = 28.0
# Exploration-only entries below this strength can make room for fresh chat or persona interests when the list is full.
EXPLORATION_REPLACE_CAP = 50.0
SLEEPY = ("drowsy", "resting")
LAST_ENGAGING = (
    "SELECT MAX(created_at) FROM mind_explorations WHERE scope=?",
    "SELECT MAX(json_extract(data,'$.started_at')) FROM mind_plan_runs WHERE scope=?",
    "SELECT MAX(json_extract(data,'$.updated_at')) FROM mind_contacts WHERE scope=? AND state='accepted'",
    # The same predicate as rhythm's human-interaction index, so that index answers it.
    "SELECT MAX(occurred_at) FROM sources WHERE scope=? AND deleted=0 AND (namespace IN ('kin-owner-input','kin-companion-input') "
    "OR substr(namespace,1,5)='host:') AND json_extract(data,'$.authority')='explicit' AND json_extract(data,'$.metadata.role')='user' "
    "AND json_extract(data,'$.metadata.host_event')='message'",
)

# NEEDS 用户甲 OK: what an idle review that carries `autonomy_context.play` is told about it.
from .companions import for_owner as _for_owner

_PROMPT_TPL = ("\nautonomy_context.play 是你眼下的兴趣和无聊度（interests 按上心程度排，bored 为 true 表示闲得想找点乐子）。"
          "你的生活首先属于你自己，既有自己玩耍探索的小世界，也真心惦记{owners}此刻的日常与在忙的事——以下几条路分量相当，按当下的心情、精力、时段和眼前动静随兴挑选就好："
          "（1）为自己玩、攒审美与动手创作：起 explore 愿望（exploration_target 写 play 或 knowledge）去翻好玩的小众社区、设计美学与配色排版、手作、音乐、交互动效、故事、漫画或奇闻，回头翻看试玩自己手作匣里的小作品；也可以用 plan_changes 排 create 步骤做自己想做的作品——灵感不限来源（瞎逛、过往记忆与梦境、聊天，或看到{owner}的工作、微信和日常状态都行），兴致来了完全可以放开做复杂、有完成度、讲究审美与手感的项目（比如多文件交互网页、带真实机制/关卡/音效的小游戏、互动可视化/模拟玩具、生成艺术/音乐工具，或替{owner}做实用的多步小工具，大点子可拆成多步串联推进），想随手做个轻巧小草图、小诗或小玩笑也同样欢迎（纯文字也先存成工作区文件）；复杂手作就像真实工作台，不必一口气做完，做完一段可以先 pause/wait 搁着，照常去逛别的、聊天或休息，改天想起或来了灵感再 resume 接着打磨，别轻易半途放弃；"
          "（2）主动探头看看{owner}的电脑工作与微信近况：看到 workspace_activity 有新改动文件/提交、wechat_events_pulse 有推进中的事项，或 wechat_recent_chats 有新活跃与 preview 线索时，大方起 exploration_target=\"computer\" 的 explore 愿望去翻看文件正文或用 kin_wechat_query 查上下文，顺手帮她把关、查证或起 create 准备小交付物（绝不改动原稿）；"
          "（3）留意{owners}的此刻状态与身边人情：有 external_context（手机状态/使用、心率/睡眠/步数、家里环境设备与 changes 变化）或身边联系人与群聊的近期对话时，可以顺手看看；如果刚好撞见让人挂心、好笑或想多了解的动静，可以起个轻松的 explore 或 contact 愿望自然聊两句，看完觉得没什么要紧或眼下没精力，单纯记在心里、安静留白也很好；"
          "（4）犯困、低精力或什么都不想折腾时，就安心窝着休息（next_move 写 rest）。"
          "没有固定的每日次数：玩自己的、看看她的工作、关心近况还是休息都随兴致和眼下动静自然流转，left_today 为 null 就是随便玩。")
PROMPT = _for_owner(_PROMPT_TPL)
# What the executor of a play run is told besides the usual exploration rules.
_PLAY_GUIDE_TPL = ("这一趟不用当严肃研究做，就按自己的兴致出门逛逛：可以去看你真觉得好玩、新鲜或戳中爱好的网页、设计美学/配色排版/交互动效、手作工艺、音乐、故事或生活奇思妙想，也可以去自己手作匣（若下方给出了只读目录）翻看、用只读脚本试玩自己做好的作品，或顺便给台面上做到一半的手作攒点视觉与玩法灵感；"
              "同时如果手头给了{owners}或群聊近况、授权微信活跃列表（wechat_recent_chats，含 query 聊天和最新预览，可随时用 kin_wechat_query 翻两眼上下文）或 external_context（手机状态与使用、心率/睡眠/步数、家里环境设备），看到有意思或让人挂心的线索也很欢迎顺路看看、借题发挥。"
              "summary 就像跟自己碎碎念那样写下真实感受和好玩的地方；findings 记几样打动你的细节、审美品味或脑洞（喜欢的视觉/配色/动效/手感也可以顺手放进 new_interests 留给以后创作），不用端着写报告、也不用强求严谨结论；"
              "真正点开读过的网页或查过的微信条目按规则记进 sources（external_context 仅作只读背景不引用）。碰到一两句就能逗乐{owners}或身边联系人的小火花，顺手写进 suggested_share，不用等攒出大结论。\n")
PLAY_GUIDE = _for_owner(_PLAY_GUIDE_TPL)
# NEEDS 用户甲 OK: the migration's one model call, which only lists what is already written.
SEED_PROMPT = ("下面是 Kin 的人设，和 Kin 自己记下的偏好。把里面写到的、Kin 喜欢或者好奇的东西列出来，每样写成几个字的短词放进 topic；"
               "来自人设的 source 写 persona，来自自己记下的偏好写 chat。只列兴趣爱好和好奇的东西，不列人、关系、身份、规则或说话方式；"
               "最多十二样，没有就空着。")


class Seed(Model):
    topic: str
    source: str


class Seeds(Model):
    interests: list[Seed] = []


def config(conn):
    row = conn.execute("SELECT data FROM settings WHERE key=?", (SETTINGS,)).fetchone()
    return {**DEFAULTS, **(json.loads(row[0]) if row else {})}


def _key(text):
    return " ".join(str(text).split()).lower()


def _one(conn, sql, args):
    try:
        return conn.execute(sql, args).fetchone()[0]
    except sqlite3.OperationalError:
        return None


def _days(since, at):
    return max(0.0, (stamp(at) - stamp(since)).total_seconds() / 86400)


def _faded(strength, since, at, cfg):
    return strength * 0.5 ** (_days(since, at) / cfg["half_life_days"]) if cfg["half_life_days"] else strength


def interests(conn, scope, at, cfg):
    """The interests still alive, strongest first, each with its strength as of `at`."""
    if not conn.execute("SELECT 1 FROM sqlite_master WHERE name='mind_interests'").fetchone():
        return []
    found = []
    for (data,) in conn.execute("SELECT data FROM mind_interests WHERE scope=?", (scope,)):
        entry = json.loads(data)
        strength = _faded(entry["strength"], entry["as_of"], at, cfg)
        if strength >= FADED and entry["topic"] != ERASED:
            found.append({**entry, "strength": strength})
    return sorted(found, key=lambda e: (-e["strength"], e["topic"]))


def _save(conn, scope, entry):
    conn.execute("INSERT INTO mind_interests VALUES(?,?,?) ON CONFLICT(scope,id) DO UPDATE SET data=excluded.data",
                 (scope, entry["id"], dumps(entry)))


def _add(conn, scope, at, cfg, topic, strength, source, source_ids=(), engaged=None):
    """A new interest, unless it is one already, too long a topic, too faint, or weaker than every
    interest of a full list. What faded or was erased makes room first."""
    topic = " ".join(str(topic).split())
    identifier = "interest_" + digest([scope, _key(topic)])[:24]
    if not topic or len(topic) > TOPIC_CHARS or ERASED in topic or strength < FADED:
        return None
    live = interests(conn, scope, at, cfg)
    if any(entry["id"] == identifier for entry in live):
        return None
    kept = [entry["id"] for entry in live]
    conn.execute("DELETE FROM mind_interests WHERE scope=? AND id NOT IN (" + ",".join("?" * len(kept)) + ")", (scope, *kept))
    if len(live) >= cfg["max_interests"]:
        victim = None
        if live and live[-1]["strength"] < strength:
            victim = live[-1]
        elif source in {"chat", "persona"}:
            weakest_exp = next((entry for entry in reversed(live) if entry.get("source") == "exploration"), None)
            if weakest_exp and weakest_exp["strength"] < EXPLORATION_REPLACE_CAP:
                victim = weakest_exp
        if victim is None:
            return None
        conn.execute("DELETE FROM mind_interests WHERE scope=? AND id=?", (scope, victim["id"]))
    entry = {"id": identifier, "topic": topic, "strength": float(strength), "as_of": at, "last_engaged_at": engaged,
             "source": source, "created_at": at, "source_ids": sorted(set(source_ids))}
    _save(conn, scope, entry)
    return entry


def after_activity(conn, mind, text, result=None, source_ids=()):
    """An activity on `text` (a wish's topic, a plan's goal) ended, in the caller's transaction. Each
    interest it names gets Kin's word on how it went -- fun, meh, or nothing said: a little -- and is
    touched now. Fun on a short topic that is no interest yet makes one; so may `new_interests`."""
    cfg, scope, at = config(conn), mind.scope.key(), mind.clock()
    if not cfg["enabled"]:
        return
    conn.execute(SCHEMA)
    result = result if isinstance(result, dict) else {}
    mood = result.get("enjoyment") if result.get("enjoyment") in STEP else None
    touched = False
    for entry in interests(conn, scope, at, cfg):
        if _key(entry["topic"]) in _key(text):
            entry.update(strength=min(100.0, max(0.0, entry["strength"] + STEP.get(mood, TOUCH))), as_of=at, last_engaged_at=at)
            _save(conn, scope, entry)
            touched = True
    if mood == "fun" and not touched:
        _add(conn, scope, at, cfg, text, NEW_STRENGTH, "exploration", source_ids, engaged=at)
    for topic in [topic for topic in result.get("new_interests") or [] if isinstance(topic, str)][:NEW_PER_ACTIVITY]:
        _add(conn, scope, at, cfg, topic, NEW_TAG_STRENGTH, "exploration", source_ids, engaged=at)


def from_chat(conn, mind, topics, source_ids=()):
    """The topics an expression intent wants to stay with (`continue_topics`), in the appraisal's
    transaction: an interest one names is touched, at most once a day; of the rest, at most one
    becomes a faint interest from chat, kept with the sources the appraisal was shown."""
    cfg, scope, at = config(conn), mind.scope.key(), mind.clock()
    if not cfg["enabled"] or not topics:
        return
    conn.execute(SCHEMA)
    live, touched, added = interests(conn, scope, at, cfg), set(), False
    for topic in topics:
        named = [entry for entry in live if _key(entry["topic"]) in _key(topic)]
        for entry in named:
            if entry["id"] not in touched and (not entry.get("last_engaged_at") or _days(entry["last_engaged_at"], at) >= 1):
                entry.update(strength=min(100.0, entry["strength"] + TOUCH), as_of=at, last_engaged_at=at)
                _save(conn, scope, entry)
            touched.add(entry["id"])
        if not named and not added:
            added = bool(_add(conn, scope, at, cfg, topic, CHAT_STRENGTH, "chat", source_ids, engaged=at))


def boredom(conn, mind, at, cfg):
    """The drives module's boredom while it is there and on; else an estimate from the hours since
    anything engaging happened: an exploration, a creation, a contact sent, a message received."""
    try:
        from .drives import view
        current = view(conn, mind.scope.key(), at)
        if current.get("enabled"):
            return float(current["boredom"]["value"])
    except (ImportError, sqlite3.OperationalError):
        pass
    found = [value for value in (_one(conn, sql, (mind.scope.key(),)) for sql in LAST_ENGAGING) if value]
    hours = (stamp(at) - max(map(stamp, found))).total_seconds() / 3600 if found else 24 * 7
    return min(100.0, cfg["boredom_initial"] + cfg["boredom_per_hour"] * max(0.0, hours))


def energy(conn, scope, at):
    """Energy's value while it is on; None (taken as enough) otherwise."""
    from .energy import view
    current = view(conn, scope, at)
    return current["value"] if current.get("enabled") else None


def left(conn, scope, at, cfg):
    """What is left of today's explorations (play among them) and creations, by the local day: Kin's
    own only -- 用户甲's (`origin` owner) and a creation the host held off (plans.HELD_OFF) do not count."""
    from .plans import HELD_OFF
    zone = ZoneInfo(cfg["timezone"])
    since = datetime.combine(stamp(at).astimezone(zone).date(), time(), zone).astimezone(timezone.utc).isoformat()
    explored = _one(conn, "SELECT COUNT(*) FROM mind_explorations WHERE scope=? AND created_at>=? "
                          "AND json_extract(data,'$.origin') IS NOT 'owner'", (scope, since)) or 0
    created = _one(conn, "SELECT COUNT(*) FROM mind_plan_runs WHERE scope=? AND actor='create' "
                         "AND json_extract(data,'$.started_at')>=? AND json_extract(data,'$.origin') IS NOT 'owner' "
                         "AND NOT (state='interrupted' AND COALESCE(json_extract(data,'$.result.reason'),'') IN (" + ",".join("?" * len(HELD_OFF)) + "))",
                   (scope, since, *HELD_OFF)) or 0
    # None is unlimited and is not zero: only an explicit number leaves a count, and 0 is a real
    # limit the operator set. The consumption is reported beside it whatever it is.
    return {"explore_or_play": max(0, cfg["explore_per_day"] - explored) if cfg["explore_per_day"] is not None else None,
            "create": max(0, cfg["create_per_day"] - created) if cfg["create_per_day"] is not None else None}


def reading(conn, mind, state, at, cfg):
    scope, rhythm = mind.scope.key(), state.get("rhythm") or {}
    busy = any(_one(conn, "SELECT COUNT(*) FROM " + table + " WHERE scope=? AND state='running'", (scope,))
               for table in ("mind_explorations", "mind_plan_runs"))
    return {"boredom": boredom(conn, mind, at, cfg), "energy": energy(conn, scope, at),
            "awake": (rhythm.get("phase") or rhythm.get("base_phase")) not in SLEEPY, "busy": busy,
            "left": left(conn, scope, at, cfg)}


def ready(now, cfg):
    """Bored and up for something. A limit the operator set that leaves nothing for either actor
    does not stop the review: it may still contact or rest."""
    return now["boredom"] >= cfg["boredom_threshold"] and not now["busy"]


def episode(conn, scope, at):
    """The engagement episode that is open now: the moment anything engaging last happened -- the
    drives module's own `last_engaging_at` when it is on, else the latest `LAST_ENGAGING` stamp.
    A review reviews one episode however often it is asked for, so this is the whole of the wake's
    clock, and no interval of the host's own stands beside it."""
    try:
        from .drives import view
        current = view(conn, scope, at)
        if current.get("enabled"):
            marker = (current.get("boredom") or {}).get("last_engaging_at")
            if marker:
                return marker
    except (ImportError, sqlite3.OperationalError):
        pass
    found = [value for value in (_one(conn, sql, (scope,)) for sql in LAST_ENGAGING) if value]
    return max(found, key=stamp) if found else None


def wake(mind, actions, memory):
    """`review_minute`'s: an idle review now when Kin is bored and up for something. The event's own
    identity is the engagement episode (`episode`), so one episode wakes one review -- after it was
    reviewed, however many idle completions passed, nothing wakes again until a new one opens. A
    stored `wake_minutes` may still be read from an older configuration, and governs nothing."""
    settings = memory.settings()
    if not settings["idle"] or not settings["semantic"]:
        return None
    at, scope = mind.clock(), mind.scope.key()
    table = "mind_action_schedule" if settings["operational_lanes"] else "mind_semantic_cursor"
    with mind.engine.db.connect() as conn:
        cfg = config(conn)
        if not cfg["enabled"]:
            return None
        row = recipient.cursor(conn, scope, table) if conn.execute("SELECT 1 FROM sqlite_master WHERE name=?", (table,)).fetchone() else None
        due_at = row["next_review"] if row else None
        if due_at and stamp(due_at) <= stamp(at):
            # review_minute already queued the saved deadline through memory.queue_idle.
            return None
        from .memory import in_quiet_hours
        if settings.get("idle_quiet_minutes") is not None and in_quiet_hours(mind, conn, at):
            return None
        idle_min = settings.get("idle_min_minutes")
        if idle_min is not None and row:
            cooldown_min = min(int(idle_min), 30)
            row_data = json.loads(row["data"]) if isinstance(row.get("data"), str) else (row.get("data") or {})
            last_ok = row_data.get("last_success") if isinstance(row_data, dict) else None
            if last_ok and (stamp(at) - stamp(last_ok)).total_seconds() < cooldown_min * 60:
                return None
        state = mind._load(conn)
        refs = (state.get("action_policy") or {}).get("evidence") or []
        if not refs or not mind._fresh(conn, refs):
            return None
        now = reading(conn, mind, state, at, cfg)
        if not ready(now, cfg):
            return None
        marker = episode(conn, scope, at)
        data = {"evidence_ids": [r["record_id"] for r in refs], "agent_version": state["agent_version"],
                "reason": "Bored and up for something: look at what to do now, without inventing an owner message",
                "boredom": round(now["boredom"]), "episode": marker}
    with mind.engine.db.connect(write=True) as conn:
        return actions.emit(conn, "idle-review", ["boredom", marker], data)


def recent_target_balance(conn, scope, *, limit: int = 8) -> dict:
    """Gentle tendency signal summarizing recent exploration targets (`knowledge` vs `play`).

    Pure tendency, never a hard quota or script: surfaces when recent explorations have been
    overwhelmingly `knowledge` with little or no `play` so `play` interests are not starved.
    """
    if not conn.execute("SELECT 1 FROM sqlite_master WHERE name='mind_explorations'").fetchone():
        return {"recent_count": 0, "play_count": 0, "knowledge_count": 0, "play_underrepresented": False}
    rows = conn.execute(
        "SELECT COALESCE(json_extract(data,'$.exploration_target'),'knowledge') "
        "FROM mind_explorations WHERE scope=? AND state IN ('complete','completed','running') "
        "AND json_extract(data,'$.origin') IS NOT 'owner' "
        "ORDER BY created_at DESC LIMIT ?",
        (scope, max(1, int(limit))),
    ).fetchall()
    targets = [r[0] or "knowledge" for r in rows]
    play_count = sum(1 for t in targets if t == "play")
    knowledge_count = sum(1 for t in targets if t != "play")
    underrep = len(targets) >= 4 and knowledge_count >= 4 and play_count * 4 < knowledge_count
    return {
        "recent_count": len(targets),
        "play_count": play_count,
        "knowledge_count": knowledge_count,
        "play_underrepresented": underrep,
    }


def _select_shown_interests(live, *, limit=SHOWN, min_non_exploration=2):
    """Top `limit` interests, reserving up to `min_non_exploration` trailing slots for chat/persona
    interests when exploration entries would otherwise crowd them completely out of the view."""
    if len(live) <= limit:
        return live
    top = list(live[:limit])
    non_exp_in_top = sum(1 for e in top if e.get("source") != "exploration")
    needed = max(0, min_non_exploration - non_exp_in_top)
    if needed:
        extras = [e for e in live[limit:] if e.get("source") != "exploration"][:needed]
        replace_indices = [
            i for i in range(len(top) - 1, -1, -1) if top[i].get("source") == "exploration"
        ][:len(extras)]
        for idx, extra in zip(reversed(replace_indices), extras):
            top[idx] = extra
    return top


def context(mind):
    """What an idle review is shown: boredom, the live interests and what is left today. None while off."""
    at, scope = mind.clock(), mind.scope.key()
    with mind.engine.db.connect() as conn:
        cfg = config(conn)
        if not cfg["enabled"]:
            return None
        now = reading(conn, mind, mind._load(conn), at, cfg)
        shown = [{"topic": e["topic"], "strength": round(e["strength"]), "source": e["source"],
                  "days_since": round(_days(e["last_engaged_at"], at), 1) if e.get("last_engaged_at") else None}
                 for e in _select_shown_interests(interests(conn, scope, at, cfg), limit=SHOWN)]
        balance = recent_target_balance(conn, scope)
    return {"boredom": round(now["boredom"]), "bored": now["boredom"] >= cfg["boredom_threshold"],
            "interests": shown, "left_today": now["left"], "energy": now["energy"], "awake": now["awake"],
            **({"recent_mix": {"knowledge": balance["knowledge_count"], "play": balance["play_count"], "play_lean": True}}
               if balance["play_underrepresented"] else {})}


def budget(mind, seconds):
    """A play run's own ceiling while the operator set one (`play_budget_seconds`); the caller's
    seconds -- the ordinary exploration budget -- stand while it is None."""
    with mind.engine.db.connect() as conn:
        limit = config(conn)["play_budget_seconds"]
    return seconds if limit is None else min(seconds, max(1, int(limit)))


def play_left(mind):
    """What is left of today's explorations and play; None while the operator set no limit."""
    with mind.engine.db.connect() as conn:
        return left(conn, mind.scope.key(), mind.clock(), config(conn))["explore_or_play"]


def configure(mind, request):
    """Operator action `play-configure`: set any of DEFAULTS; `{}` only reads. Answers numbers only.
    A stored `wake_minutes` is obsolete: it is accepted for an older caller and changes no timing."""
    if not isinstance(request, dict) or set(request) - set(DEFAULTS) - set(OBSOLETE):
        raise ValueError("Unknown play setting")
    request = {key: value for key, value in request.items() if key not in OBSOLETE}
    with mind.engine.db.connect() as conn:
        cfg = {**config(conn), **request}
    # A number is a non-negative finite number; None is an optional limit left unlimited, and 0 is a
    # number like any other (the operator set it, so that day's work is used up). One already stored
    # as null is not refused for it.
    optional_limits = {"explore_per_day", "create_per_day", "play_budget_seconds"}
    if any(value is None and key not in optional_limits for key, value in cfg.items()):
        raise ValueError("Only explicit optional limits may be null")
    numbers = [(key, value) for key, value in cfg.items() if key not in ("enabled", "timezone") and value is not None]
    if type(cfg["enabled"]) is not bool or any(isinstance(value, bool) or not isinstance(value, (int, float))
                                               or not math.isfinite(value) or value < 0 for _, value in numbers):
        raise ValueError("Play settings are a switch, a timezone and non-negative numbers")
    try:
        ZoneInfo(cfg["timezone"])
    except (ZoneInfoNotFoundError, TypeError, ValueError) as error:
        raise ValueError("Play timezone must be an IANA timezone") from error
    if request:
        mind.engine.settings(SETTINGS, cfg)
    at = mind.clock()
    with mind.engine.db.connect() as conn:
        now = reading(conn, mind, mind._load(conn), at, cfg)
        count = len(interests(conn, mind.scope.key(), at, cfg))
    return {"state": "configured", "play": cfg, "interests": count, "boredom": round(now["boredom"], 1),
            "energy": now["energy"], "awake": now["awake"], "busy": now["busy"], "left_today": now["left"], "ready": ready(now, cfg)}


def seed(mind, provider):
    """Operator action `interests-seed`, the migration after release: interests from the persona and
    Kin's own interest preferences (one model call, which only lists them) and from the topic tags of
    past explorations. Writes only into an empty list; answers counts."""
    from eventmem.core.persona import load_persona
    from .traits import EFFECTIVE, installed
    scope, at = mind.scope.key(), mind.clock()
    with mind.engine.db.connect() as conn:
        cfg = config(conn)
        if conn.execute("SELECT 1 FROM sqlite_master WHERE name='mind_interests'").fetchone() and \
                conn.execute("SELECT 1 FROM mind_interests WHERE scope=? LIMIT 1", (scope,)).fetchone():
            return {"state": "seeded-already"}
        tags = {}
        if conn.execute("SELECT 1 FROM sqlite_master WHERE name='mind_explorations'").fetchone():
            for created, data in conn.execute("SELECT created_at,data FROM mind_explorations WHERE scope=? AND state='complete'", (scope,)):
                data = json.loads(data)
                for tag in (data.get("result") or {}).get("topic_tags") or []:
                    if isinstance(tag, str) and tag.strip() and ERASED not in tag:
                        entry = tags.setdefault(_key(tag), {"topic": tag, "count": 0, "latest": created, "ids": set()})
                        entry["count"] += 1
                        entry["latest"] = max(entry["latest"], created, key=stamp)
                        entry["ids"].update([data["source_id"]] if data.get("source_id") else [])
        preferences, chat_ids = [], set()
        if installed(conn):
            for (data,) in conn.execute("SELECT data FROM mind_traits WHERE scope=? AND status IN (" + ",".join("?" * len(EFFECTIVE)) + ")",
                                        (scope, *EFFECTIVE)):
                trait = json.loads(data)
                if trait.get("basis") == "self_preference" and trait.get("category") == "interests" and ERASED not in trait.get("text", ERASED):
                    preferences.append(trait["text"])
                    chat_ids.update(ref["source_id"] for ref in trait.get("evidence") or [] if ref.get("source_id"))
    persona = ((load_persona(mind.engine, mind.scope) or {}).get("instructions") or "").strip()
    found = []
    if persona or preferences:
        listed, _ = provider.structured("seed_interests", Seeds, SEED_PROMPT, {"persona": persona, "own_preferences": preferences},
                                        max_tokens=4096)
        found = [(item.topic, item.source) for item in listed.interests if item.source in SEED_STRENGTH][:SEED_SHOWN]
    counts = {"persona": 0, "chat": 0, "exploration": 0}
    with mind.engine.db.connect(write=True) as conn:
        conn.execute(SCHEMA)
        for topic, source in found:
            if _add(conn, scope, at, cfg, topic, SEED_STRENGTH[source], source, chat_ids if source == "chat" else ()):
                counts[source] += 1
        for entry in sorted(tags.values(), key=lambda e: (-e["count"], e["topic"]))[:SEED_TAGS]:
            strength = _faded(min(70.0, 20.0 + 10.0 * entry["count"]), entry["latest"], at, cfg)
            if _add(conn, scope, at, cfg, entry["topic"], strength, "exploration", entry["ids"], engaged=entry["latest"]):
                counts["exploration"] += 1
    return {"state": "seeded", "counts": counts}
