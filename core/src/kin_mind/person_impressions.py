"""Compact, structured, source-backed impressions of the people Kin knows.

Each person gets a natural Chinese standing sketch (<= 800 chars) rendered from
structured items across four buckets (`fact`, `preference`, `dated_cue`, `recent`).
Every auto-synthesized item cites real `src_*` / `mem_*` evidence IDs so deletion
in `erasure.py` reaches every item, run log, cached context, and delivered copy.

Impressions are strictly derived views (`never_evidence`): they are never stored
as sources or records and never feed back into new factual claims.
"""
from __future__ import annotations

import json
import os
import re
import sqlite3
import time
from datetime import date, datetime, timedelta, timezone
from typing import Literal
from uuid import uuid4

from pydantic import Field

from eventmem.core.db import Conflict, Missing, digest, dumps
from eventmem.core.models import Model
from eventmem.core.read_policy import NON_EXPERIENCE, host_envelope
from eventmem.core.retrieval import tokens

from .autonomy_schema import optimized
from .companions import is_group, is_person, person_a
from .dialogue import configured_zoneinfo, is_public_dialogue, utc_time
from .evidence_classes import never_evidence
from .state import timestamp

BUCKETS = ("fact", "preference", "dated_cue", "recent")
BASES = ("explicit", "observed", "inferred", "owner_edited")
CHAR_BUDGET = 800
SECONDARY_CHAR_BUDGET = 350
MULTI_PERSON_TOTAL_BUDGET = 2400
MULTI_PERSON_FULL_LIMIT = 3
RECENT_TTL_DAYS = 14
REFRESH_COOLDOWN_SECONDS = 6 * 3600
CATCHUP_COOLDOWN_SECONDS = 30
FORCE_MAX_BATCHES = 8
FEATURE_FLAG = "person_impressions"

TOOL = "submit_person_impression"
PROMPT_VERSION = "person-impression-v1"
INPUT_TOKEN_CAP = 5000
MAX_ITEM_TEXT = 300
MAX_RECALL_HINT = 80
MAX_TOPIC_KEY = 80
MAX_UPSERTS = 24
MAX_RETIRES = 40
TIMEOUT_SECONDS = 240
LEASE_SECONDS = 600
BACKOFF_SECONDS = 300
BACKOFF_CAP_SECONDS = 6 * 3600
MAX_ATTEMPTS = 5

_ISO_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_RELATIVE_TIME_RE = re.compile(
    r"(过几天|前几天|这几天|最近几天|大后天|大前天|明天|后天|昨天|前天|下周|上周|下个月|上个月|刚才|今天|今晚|昨晚)"
)

SCHEMA = (
    "CREATE TABLE IF NOT EXISTS mind_person_impressions("
    " scope TEXT NOT NULL, person_id TEXT NOT NULL, revision INTEGER NOT NULL,"
    " dirty INTEGER NOT NULL, last_source_at TEXT, refreshed_at TEXT,"
    " next_at REAL NOT NULL, attempts INTEGER NOT NULL, data TEXT NOT NULL,"
    " PRIMARY KEY(scope, person_id))",
    "CREATE TABLE IF NOT EXISTS mind_person_impression_items("
    " scope TEXT NOT NULL, id TEXT NOT NULL, person_id TEXT NOT NULL,"
    " bucket TEXT NOT NULL, text TEXT NOT NULL, as_of TEXT, expires_at TEXT,"
    " basis TEXT NOT NULL, status TEXT NOT NULL, revision INTEGER NOT NULL,"
    " updated_at TEXT NOT NULL, data TEXT NOT NULL,"
    " PRIMARY KEY(scope, id))",
    "CREATE INDEX IF NOT EXISTS mind_person_impression_items_lookup"
    " ON mind_person_impression_items(scope, person_id, status, bucket)",
    "CREATE TABLE IF NOT EXISTS mind_person_impression_runs("
    " scope TEXT NOT NULL, id TEXT NOT NULL, person_id TEXT NOT NULL,"
    " state TEXT NOT NULL, created_at TEXT NOT NULL, data TEXT NOT NULL,"
    " PRIMARY KEY(scope, id))",
    "CREATE INDEX IF NOT EXISTS mind_person_impression_runs_person"
    " ON mind_person_impression_runs(scope, person_id, created_at DESC)",
)

IMPRESSION_SYSTEM = (
    "你是 Kin，正在给自己整理心里对某个熟人的简短印象笔记。下面的对话、记忆和更正用来帮你回顾，按这些材料整理就好。\n"
    "把值得平时心里有数的信息整理进四个分类（bucket）：\n"
    "- fact：长期生活事实、重要背景或稳定的人际情况；\n"
    "- preference：稳定常用的喜好、习惯、饮食或相处偏好；\n"
    "- dated_cue：带有明确绝对日期的重要周期、纪念日或时间节点；填具体日期 YYYY-MM-DD（as_of），"
    "别写“过几天、上周、明天、最近几天”这类会过期的相对时间词；"
    "对周期性节点（如生理期、定期复查、循环提醒），若新证据里出现了更新的实际起止日期，务必原地更新 as_of 为最新真实日期并顺延推算，"
    "若已过原推算日期但仍无实际日期证据，则如实保留未确认状态；\n"
    "- recent：近期会持续几天的近况（在做的项目、出行、正在折腾的事），建议填 as_of（YYYY-MM-DD），默认 14 天后自然淡出（也可填 expires_at）；"
    "一次性的小不适或聊天记岔乌龙不用写进长期印象卡。\n\n"
    "写作与更新要求：\n"
    "1. 用像熟人记在心里的自然中文口语来写，简明有人味；不要堆四字成语，不要写公文总结腔、档案体、行为规矩或自我检讨；\n"
    "2. 每个人最终展示给你的总印象会严格控制在 " + str(CHAR_BUDGET) + " 字以内：同主题的新信息优先用原 id 或 topic_key 原地合并更新，"
    "已经过时、结束或被更正的旧条目放进 retire_ids，不要越攒越长；\n"
    "3. 详细往事和具体原话不用硬塞进印象卡，在 recall_hint 里留一两个短关键词线索（给 kin_recall 以后顺藤摸瓜）就够了；\n"
    "4. 只写输入里有依据的内容：每条 upsert 的 evidence_ids 都要取自本次输入里的真实 src_* 或 mem_* 编号，不要自己编造；\n"
    "5. owner_edited=true 是小光手动记下的。新材料与它冲突时，用原 id 提交修改并引用对应证据。"
    "有小光后来明确说过的话就据此更新，推测要标为 inferred，间接证据或推测会留给小光确认。"
    "离世、搬家、换工作等状态变化优先引用原事实 id 更新。只有整条已经不适用时才放进 retire_ids，"
    "并在 retire_evidence 中按该条 id 列出直接支持淘汰的证据编号数组。"
    "群聊和家人提及的共同事物只补充相关事实，按 speaker 区分说话人，不把别人的个人经历或偏好写给当前对象。\n"
    "6. 如果这次的新资料里没有值得新增、更新或淘汰的内容，把 no_change 设为 true 并留空 upserts 和 retire_ids。\n"
    "整理完成后直接调用 " + TOOL + " 提交。"
)


class ImpressionUpsert(Model):
    id: str | None = Field(default=None, max_length=64, description="原地更新已有条目时填其 id；新增留空")
    bucket: Literal["fact", "preference", "dated_cue", "recent"]
    text: str = Field(min_length=1, max_length=MAX_ITEM_TEXT, description="自然简短的一句中文印象")
    as_of: str | None = Field(default=None, max_length=16, description="绝对日期 YYYY-MM-DD；dated_cue 必填")
    expires_at: str | None = Field(default=None, max_length=16, description="仅 recent 可填，YYYY-MM-DD，默认 14 天后")
    recall_hint: str | None = Field(default=None, max_length=MAX_RECALL_HINT, description="留给 kin_recall 的短关键词线索")
    topic_key: str | None = Field(default=None, max_length=MAX_TOPIC_KEY, description="同主题稳定键，用于原地更新")
    basis: Literal["explicit", "observed", "inferred"] = "explicit"
    evidence_ids: list[str] = Field(min_length=1, max_length=12, description="本次输入中真实存在的 src_* 或 mem_* 编号")


class PersonImpressionUpdate(Model):
    upserts: list[ImpressionUpsert] = Field(default_factory=list, max_length=MAX_UPSERTS)
    retire_ids: list[str] = Field(default_factory=list, max_length=MAX_RETIRES)
    retire_evidence: dict[str, list[str]] = Field(default_factory=dict, max_length=MAX_RETIRES)
    no_change: bool = False


# --- schema & basic helpers -----------------------------------------------------------------------

def _ensure(conn):
    for statement in SCHEMA:
        conn.execute(statement)


def installed(conn) -> bool:
    return bool(
        conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='mind_person_impressions'"
        ).fetchone()
    )


def is_enabled(conn, scope: str) -> bool:
    return optimized(conn, scope, FEATURE_FLAG)


def _now(mind) -> float:
    moment = timestamp(mind.clock())
    return (moment if moment.tzinfo else moment.replace(tzinfo=timezone.utc)).timestamp()


def _epoch(value: str | None) -> float:
    if not value:
        return 0.0
    moment = timestamp(value)
    return (moment if moment.tzinfo else moment.replace(tzinfo=timezone.utc)).timestamp()


def _today(mind, conn=None, scope: str | None = None) -> str:
    tz = configured_zoneinfo(mind, conn=conn, scope=scope)
    moment = timestamp(mind.clock())
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=timezone.utc)
    return moment.astimezone(tz).date().isoformat()


def _valid_iso_date(value: str | None) -> str | None:
    if value is None:
        return None
    cleaned = str(value).strip()
    if not cleaned:
        return None
    if not _ISO_DATE_RE.fullmatch(cleaned):
        raise ValueError(f"Invalid YYYY-MM-DD date: {cleaned}")
    date.fromisoformat(cleaned)
    return cleaned


def _safe_iso_date(value: str | None) -> str | None:
    try:
        return _valid_iso_date(value)
    except ValueError:
        return None


def _is_expired(item: dict, today_str: str) -> bool:
    if item.get("bucket") != "recent":
        return False
    exp = item.get("expires_at")
    return isinstance(exp, str) and bool(exp) and exp < today_str


def _clean_hint(value: str | None) -> str | None:
    if value is None:
        return None
    cleaned = " ".join(str(value).split()).strip()
    if not cleaned:
        return None
    return cleaned[:MAX_RECALL_HINT]


def _clean_topic_key(value: str | None) -> str | None:
    if value is None:
        return None
    cleaned = " ".join(str(value).split()).strip()
    if not cleaned:
        return None
    return cleaned[:MAX_TOPIC_KEY]


def _parse_people_arg(people) -> list[tuple[str, str]]:
    """Normalize `people` argument into ordered list of `(person_id, name)` for `person:*` IDs."""
    if not people:
        return []
    out: list[tuple[str, str]] = []
    seen: set[str] = set()
    for entry in people:
        if isinstance(entry, str):
            pid, name = entry.strip(), ""
        elif isinstance(entry, dict):
            pid = str(entry.get("id") or entry.get("person_id") or entry.get("personId") or "").strip()
            name = str(entry.get("name") or "").strip()
        else:
            continue
        if not is_person(pid) or pid in seen:
            continue
        seen.add(pid)
        out.append((pid, name))
    return out


def _default_name(person_id: str, name_map: dict[str, str] | None = None, *, conn=None, scope: str | None = None) -> str:
    if name_map and name_map.get(person_id):
        return name_map[person_id]
    from .companions import configured_person_name, DEFAULT_OWNER_NAME
    if conn is not None:
        configured = configured_person_name(conn, person_id, scope=scope)
        if configured:
            return configured
    if person_id == person_a:
        return DEFAULT_OWNER_NAME
    return person_id.split(":", 1)[-1]


def _item_from_row(row) -> dict:
    data = json.loads(row["data"]) if row["data"] else {}
    return {
        "id": row["id"],
        "person_id": row["person_id"],
        "bucket": row["bucket"],
        "text": row["text"],
        "as_of": row["as_of"],
        "expires_at": row["expires_at"],
        "recall_hint": data.get("recall_hint") or None,
        "topic_key": data.get("topic_key") or None,
        "evidence_ids": [e for e in (data.get("evidence_ids") or []) if isinstance(e, str) and e],
        "pinned": bool(data.get("pinned")) or row["basis"] == "owner_edited",
        "pending_suggestion": data.get("pending_suggestion") if isinstance(data.get("pending_suggestion"), dict) else None,
        "basis": row["basis"],
        "status": row["status"],
        "revision": int(row["revision"]),
        "updated_at": row["updated_at"],
    }


def _public_item(item: dict) -> dict:
    return {
        "id": item["id"],
        "person_id": item["person_id"],
        "bucket": item["bucket"],
        "text": item["text"],
        "as_of": item.get("as_of"),
        "expires_at": item.get("expires_at"),
        "recall_hint": item.get("recall_hint"),
        "basis": item["basis"],
        "status": item["status"],
        "revision": item["revision"],
        "updated_at": item["updated_at"],
        **({"pending_suggestion": item["pending_suggestion"]} if item.get("pending_suggestion") else {}),
    }


# --- natural Chinese budget-enforced renderer -----------------------------------------------------

_BUCKET_PRIORITY = {"dated_cue": 1, "fact": 2, "preference": 3, "recent": 4}
_DISPLAY_GROUPS = (
    ("stable", ("fact", "preference"), "平时："),
    ("dated_cue", ("dated_cue",), "关键时间："),
    ("recent", ("recent",), "近况："),
)


def _priority_sort_key(item: dict):
    return 0 if item.get("basis") == "owner_edited" else _BUCKET_PRIORITY.get(item.get("bucket"), 5)


def _format_entry(item: dict, *, include_hint: bool = True) -> str:
    text = " ".join(str(item.get("text") or "").split()).strip().rstrip("；;")
    bucket = item.get("bucket")
    as_of = item.get("as_of")
    if bucket == "dated_cue" and as_of and as_of not in text:
        text = f"{as_of} {text}"
    elif bucket == "recent" and as_of and as_of not in text:
        text = f"{text}（{as_of}）"
    hint = _clean_hint(item.get("recall_hint")) if include_hint else None
    if hint:
        text = f"{text}（可查：{hint}）"
    return text


def _compose_lines(entries: list[tuple[dict, str]]) -> str:
    lines: list[str] = []
    for _, buckets, prefix in _DISPLAY_GROUPS:
        parts = [formatted for item, formatted in entries if item.get("bucket") in buckets and formatted]
        if parts:
            lines.append(prefix + "；".join(parts))
    return "\n".join(lines)


def render_person(items: list[dict], name: str = "", *, budget: int = CHAR_BUDGET, today: str | None = None) -> str:
    """Render active, non-expired impression items for one person into natural spoken Chinese,
    strictly guaranteeing `len(rendered) <= budget`.

    Priority order under budget pressure:
      `owner_edited` > `dated_cue` > `fact` > `preference` > newest `recent`.
    """
    if budget <= 0 or not items:
        return ""
    today_str = today or datetime.now(timezone.utc).date().isoformat()
    active = [
        item for item in items
        if item.get("status", "active") == "active"
        and isinstance(item.get("text"), str) and item["text"].strip()
        and not _is_expired(item, today_str)
    ]
    if not active:
        return ""

    # Sort descending by recency first, then stable sort ascending by priority tier so
    # within each bucket/tier the newest items win budget slots.
    ordered = sorted(
        active,
        key=lambda i: (str(i.get("as_of") or ""), str(i.get("updated_at") or ""), str(i.get("id") or "")),
        reverse=True,
    )
    ordered.sort(key=_priority_sort_key)

    selected: list[tuple[dict, str]] = []
    for item in ordered:
        full_fmt = _format_entry(item, include_hint=True)
        candidate = _compose_lines([*selected, (item, full_fmt)])
        if len(candidate) <= budget:
            selected.append((item, full_fmt))
            continue
        # Try dropping recall_hint if the entry itself fits without it.
        if item.get("recall_hint"):
            compact_fmt = _format_entry(item, include_hint=False)
            candidate_no_hint = _compose_lines([*selected, (item, compact_fmt)])
            if len(candidate_no_hint) <= budget:
                selected.append((item, compact_fmt))
                continue
        # If nothing fits yet, truncate the highest-priority single entry so we never drop everything.
        if not selected:
            base = _format_entry(item, include_hint=False)
            # Determine group prefix length for this bucket.
            prefix_len = next((len(prefix) for _, bkts, prefix in _DISPLAY_GROUPS if item.get("bucket") in bkts), 0)
            avail = budget - prefix_len
            if avail <= 0:
                return base[:budget]
            trimmed = base if len(base) <= avail else (base[: max(1, avail - 1)] + "…" if avail > 1 else base[:1])
            selected.append((item, trimmed))
            break

    rendered = _compose_lines(selected)
    if len(rendered) > budget:
        rendered = rendered[: max(0, budget - 1)] + "…" if budget > 1 else rendered[:budget]
    return rendered


# --- dirty tracking & scheduling ------------------------------------------------------------------

def mark_dirty(conn, scope: str, person_id: str, *, immediate: bool = False, now: float | None = None, reason: str | None = None) -> None:
    """Mark a person's impression card dirty for background refresh.

    - `immediate=True` (correction / erasure): schedules `next_at = 0` immediately.
    - `immediate=False` (normal dialogue turn): respects `REFRESH_COOLDOWN_SECONDS` (6h)
      after `refreshed_at`, while never delaying an already-immediate (`next_at == 0`) trigger.
    """
    if not is_person(person_id):
        return
    _ensure(conn)
    now_ts = time.time() if now is None else float(now)
    row = conn.execute(
        "SELECT revision, dirty, refreshed_at, next_at, attempts, data"
        " FROM mind_person_impressions WHERE scope=? AND person_id=?",
        (scope, person_id),
    ).fetchone()
    if row is None:
        data = {"dirty_version": 1, "eligible_since": now_ts}
        if immediate:
            data["urgent_dirty"] = True
            if reason:
                data["force_reason"] = reason
        # No prior refresh yet -> no 6h cooldown yet; eligible on next idle background tick.
        conn.execute(
            "INSERT INTO mind_person_impressions VALUES(?,?,?,?,?,?,?,?,?)",
            (scope, person_id, 0, 1, None, None, 0.0, 0, dumps(data)),
        )
        return

    data = json.loads(row["data"]) if row["data"] else {}
    data["dirty_version"] = data.get("dirty_version", 0) + 1
    if immediate:
        if reason:
            data["force_reason"] = reason
        data["urgent_dirty"] = True
        if not row["dirty"] or not isinstance(data.get("eligible_since"), (int, float)):
            data["eligible_since"] = now_ts
        conn.execute(
            "UPDATE mind_person_impressions SET dirty=1, next_at=0.0, attempts=0, data=?"
            " WHERE scope=? AND person_id=?",
            (dumps(data), scope, person_id),
        )
        return

    # Non-immediate mark: preserve an already-urgent next_at=0 trigger; otherwise apply 6h cooldown.
    # If prior transient failures exhausted MAX_ATTEMPTS and the backoff window has elapsed, reset
    # attempts so fresh conversation recovers the card instead of leaving it permanently deadlocked.
    existing_dirty = bool(row["dirty"])
    existing_next = float(row["next_at"])
    existing_attempts = int(row["attempts"] or 0)
    refreshed_epoch = _epoch(row["refreshed_at"])
    recover_exhausted = existing_dirty and existing_attempts >= MAX_ATTEMPTS and now_ts >= existing_next
    if existing_dirty and existing_next <= 0.0:
        next_at = 0.0
    elif recover_exhausted:
        cooldown_until = (refreshed_epoch + REFRESH_COOLDOWN_SECONDS) if refreshed_epoch > 0.0 else 0.0
        next_at = max(now_ts, cooldown_until)
    elif refreshed_epoch > 0.0:
        cooldown_until = refreshed_epoch + REFRESH_COOLDOWN_SECONDS
        next_at = max(now_ts, cooldown_until)
        if existing_dirty and existing_next > 0.0:
            next_at = min(existing_next, next_at)
    else:
        next_at = 0.0

    new_attempts = 0 if (not existing_dirty or recover_exhausted) else existing_attempts
    conn.execute(
        "UPDATE mind_person_impressions SET dirty=1, next_at=?, attempts=?, data=?"
        " WHERE scope=? AND person_id=?",
        (next_at, new_attempts, dumps(data), scope, person_id),
    )


def _load_people_aliases(conn, scope: str) -> dict[str, list[str]]:
    """Read optional `{person_id: [names...]}` from `mind_memory_config` for cross-person matching."""
    if not conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='mind_memory_config'"
    ).fetchone():
        return {}
    row = conn.execute("SELECT data FROM mind_memory_config WHERE scope=?", (scope,)).fetchone()
    if not row or not row[0]:
        return {}
    try:
        raw = (json.loads(row[0]) or {}).get("known_people_aliases")
    except ValueError:
        return {}
    if not isinstance(raw, dict):
        return {}
    out: dict[str, list[str]] = {}
    for pid, names in raw.items():
        if not is_person(pid) or not isinstance(names, list):
            continue
        cleaned = list(dict.fromkeys(
            n.strip() for n in names if isinstance(n, str) and len(n.strip()) >= 2
        ))
        if cleaned:
            out[pid] = cleaned
    return out


def _aliases_for_person(conn, scope: str, person_id: str, person_name: str) -> list[str]:
    names: list[str] = []
    if person_name and len(person_name.strip()) >= 2:
        names.append(person_name.strip())
    for alias in _load_people_aliases(conn, scope).get(person_id, ()):
        if alias not in names:
            names.append(alias)
    return names


_FACT_STOPWORDS = frozenset("""
一起 生活 家里 现在 喜欢 平时 经常 比较 一个 没有 已经 目前 最近 基本 主要 非常 特别 一直 还是 但是 因为 所以
如果 可以 需要 应该 我们 你们 他们 她们 自己 对方 别人 朋友 家人 同事 同学 伴侣 关系 工作 公司 上班 下班
周末 每天 白天 晚上 早上 中午 下午 上午 今天 昨天 明天 今年 去年 明年 时候 时间 地方 城市 这里 那里 附近
旁边 里面 外面 习惯 偏好 爱好 兴趣 状态 情况 问题 事情 东西 内容 信息 记得 知道 觉得 希望 准备 打算 开始
结束 完成 继续 保持 注意 联系 聊天 说话 见面 出门 回家 吃饭 喝水 睡觉 休息 散步 运动 学习 读书 看书
养了 两只 一只 三只 几只 小猫 小狗 猫咪 狗狗 宠物 孩子 女儿 儿子 父母 爸妈 爸爸 妈妈 哥哥 姐姐 弟弟 妹妹
老公 老婆 丈夫 妻子 先生 太太 住在 居住 老家 小区 房子 租房 买房 搬家 医院 学校 幼儿园 小学 中学 大学
项目 产品 部门 团队 负责 参与 开发 设计 身体 健康 过敏 饮食 口味 清淡 咖啡 奶茶 茶叶 早餐 午餐 晚餐 夜宵
水果 蔬菜 天气 旅游 旅行 出差 放假 生日 纪念日 节日 手机 电脑 游戏 电影 音乐 照片 微信 飞书 共同 彼此 互相
在一起 同住 合住 同居 名叫 叫做 叫作 昵称 名字 起名 外号 还有 以及 一些 这个 那个 它们 两个 一家 一般 常常
计划 猫叫 狗叫 一名 一位 公园 一点 正在 一种 喜爱 取名 叫做
child children son daughter kids kid two three one works working project projects city place moved long new partner
called named living near goes school enjoys often usually daily weekend weekends every
the an and or of to in on at by for with from as is am are was were be been being have has had do does did
it its he she his her him they them their we us our you your my me this that these those not but if so very
also like likes love loves live lives together home work family friend friends name named called pet pets cat cats dog dogs
""".split())
_FACT_TOKEN = re.compile(r"[\u3400-\u9fff]{2,8}|[a-zA-Z][a-zA-Z0-9-]{1,31}(?: [A-Z][a-zA-Z0-9-]+){0,2}")
_NAMING = re.compile(r"(?:名叫|叫做|叫作|昵称|名字是|取名为?|起名叫|外号叫|叫|住在|搬到|项目名为)[：:\s]*"
                     r"([\u3400-\u9fff]{2,8}?)(?=[的了和与在是都也很，。；、\s]|$)")
_LIST_PREFIX = re.compile(r"^(?:养了|有|叫|和|跟|与|一只|两只|三只|小猫|小狗|猫咪|狗狗|宠物)+")


def _anchor_pattern(term):
    if term.isascii():
        return r"(?<![a-zA-Z0-9])" + re.escape(term) + r"(?![a-zA-Z0-9])"
    return re.escape(term)


def _extract_fact_anchors_from_text(text: str, *, exclude_terms: set[str] | None = None) -> list[str]:
    """Collect names before segmentation so parts of a nickname don't become independent matches."""
    import jieba

    text = re.sub(r"[0-9〇零一二三四五六七八九十两]+[年月日号]", " ", text)
    for alias in sorted(exclude_terms or (), key=len, reverse=True):
        if alias:
            text = re.sub(_anchor_pattern(alias), " ", text, flags=re.I)
    anchors = {}

    def add(term):
        term = term.strip()
        if _FACT_TOKEN.fullmatch(term) and term.casefold() not in _FACT_STOPWORDS:
            anchors[term] = None

    for group in re.findall(r"""[（(「『“《"]([^）)」』”》"]+)[）)」』”》"]""", text):
        for term in re.split(r"[、，,/／和与及&]|\band\b", group):
            add(term)
    for name in _NAMING.findall(text):
        add(name)
    for clause in re.split(r"[，,。；;！!？?：:\s]+", text):
        if "、" in clause:
            for term in clause.split("、"):
                add(_LIST_PREFIX.sub("", term.rsplit("叫", 1)[-1]).rstrip("的了和与在是都也很"))
    for name in re.findall(r"(?:\b(?i:named|called|project)\s+|叫|名叫|项目)\s*([a-zA-Z][a-zA-Z0-9-]+(?: [A-Z][a-zA-Z0-9-]+){0,2})", text):
        add(name)
    for name in re.findall(r"\b(?:in|at)\s+([A-Z][a-zA-Z0-9-]+(?: [A-Z][a-zA-Z0-9-]+){0,2})", text):
        add(name)
    for term in sorted(anchors, key=len, reverse=True):
        text = re.sub(_anchor_pattern(term), " ", text)
    for term in re.findall(r"[A-Za-z][A-Za-z0-9-]+", text):
        if term[0].isupper() or term == text.strip():
            add(term)
    for term in jieba.lcut(re.sub(r"[a-zA-Z0-9-]+", " ", text)):
        add(term)
    return list(anchors)


def _active_fact_anchors(conn, scope: str, *, person_id: str | None = None) -> dict[str, list[str]]:
    if not installed(conn):
        return {}
    owner_names = set(_aliases_for_person(conn, scope, person_a, _default_name(person_a, conn=conn, scope=scope)))
    query = (
        "SELECT person_id,text FROM mind_person_impression_items WHERE scope=? AND person_id<>? AND status='active'"
        " AND (basis='owner_edited' OR bucket='fact')"
    )
    if person_id:
        query += " AND person_id=?"
    anchors = {}
    for pid, text in conn.execute(query, (scope, person_a, person_id) if person_id else (scope, person_a)):
        terms = _extract_fact_anchors_from_text(text, exclude_terms=owner_names)
        anchors.setdefault(pid, {}).update(dict.fromkeys(terms))
    return {pid: list(terms) for pid, terms in anchors.items() if terms}


def _fact_anchors_for_person(conn, scope, person_id):
    return _active_fact_anchors(conn, scope, person_id=person_id).get(person_id, [])


def _matches_anchor(text, anchors):
    if not anchors:
        return False
    return any(re.search(_anchor_pattern(term), text, re.I) for term in anchors)


def mark_mentioned_dirty(
    conn,
    scope: str,
    text: str,
    *,
    exclude_person_id: str | None = None,
    speaker_person_id: str | None = None,
    recipient_person_id: str | None = None,
    conversation_kind: str | None = None,
    now: float | None = None,
) -> list[str]:
    """Names match for any speaker. Shared facts also link attributed family messages."""
    if not text:
        return []
    aliases_map = _load_people_aliases(conn, scope)
    facts = _active_fact_anchors(conn, scope) if is_person(speaker_person_id) else {}
    marked: list[str] = []
    for pid in dict.fromkeys([*aliases_map, *facts]):
        if pid == exclude_person_id or not is_person(pid):
            continue
        if any(alias in text for alias in aliases_map.get(pid, ())) or _matches_anchor(text, facts.get(pid)):
            mark_dirty(conn, scope, pid, immediate=False, now=now)
            marked.append(pid)
    return marked


STARVED_SECONDS = 3600


def _ready_since(row) -> float:
    next_at = float(row["next_at"])
    try:
        data = json.loads(row["data"]) if row["data"] else {}
    except Exception:
        data = {}
    eligible_since = data.get("eligible_since")
    if isinstance(eligible_since, (int, float)):
        return max(next_at, float(eligible_since))
    return next_at


def due(mind, *, waited: int = 0) -> int:
    """Count dirty persons whose refresh cooldown has elapsed (optionally overdue by >= `waited` seconds)."""
    scope = mind.scope.key()
    with mind.engine.db.connect() as conn:
        if not is_enabled(conn, scope) or not installed(conn):
            return 0
        now_ts = _now(mind)
        if waited <= 0:
            row = conn.execute(
                "SELECT COUNT(*) FROM mind_person_impressions"
                " WHERE scope=? AND dirty=1 AND next_at<=? AND attempts<?",
                (scope, now_ts, MAX_ATTEMPTS),
            ).fetchone()
            return int(row[0]) if row else 0
        cutoff = now_ts - int(waited)
        rows = conn.execute(
            "SELECT next_at, data FROM mind_person_impressions"
            " WHERE scope=? AND dirty=1 AND next_at<=? AND attempts<?",
            (scope, now_ts, MAX_ATTEMPTS),
        ).fetchall()
        return sum(1 for r in rows if _ready_since(r) <= cutoff)


def oldest_wait(mind) -> float:
    """Seconds the longest-waiting due dirty person impression has actually waited (0.0 if none)."""
    scope = mind.scope.key()
    with mind.engine.db.connect() as conn:
        if not is_enabled(conn, scope) or not installed(conn):
            return 0.0
        now_ts = _now(mind)
        rows = conn.execute(
            "SELECT next_at, data FROM mind_person_impressions"
            " WHERE scope=? AND dirty=1 AND next_at<=? AND attempts<?",
            (scope, now_ts, MAX_ATTEMPTS),
        ).fetchall()
        return max((max(0.0, now_ts - _ready_since(r)) for r in rows), default=0.0)


# --- input collection (delta or cold bootstrap, strictly bounded to ~5k tokens) -------------------

def _load_source_meta_map(conn, scope: str, source_ids: list[str]) -> dict[str, dict]:
    if not source_ids:
        return {}
    unique = list(dict.fromkeys(source_ids))
    out: dict[str, dict] = {}
    has_comp = bool(
        conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='mind_companion_sources'").fetchone()
    )
    for start in range(0, len(unique), 400):
        page = unique[start:start + 400]
        marks = ",".join("?" * len(page))
        for row in conn.execute(
            f"SELECT id, namespace, occurred_at, received_at, deleted, data FROM sources WHERE scope=? AND id IN ({marks})",
            (scope, *page),
        ).fetchall():
            if row["deleted"]:
                continue
            parsed = json.loads(row["data"]) if row["data"] else {}
            meta = parsed.get("metadata") if isinstance(parsed.get("metadata"), dict) else {}
            if never_evidence({"namespace": row["namespace"], "metadata": meta}):
                continue
            out[row["id"]] = {
                "id": row["id"],
                "namespace": row["namespace"],
                "occurred_at": row["occurred_at"],
                "received_at": row["received_at"],
                "authority": parsed.get("authority"),
                "metadata": meta,
            }
        if has_comp:
            for row in conn.execute(
                f"SELECT source_id, data FROM mind_companion_sources WHERE scope=? AND source_id IN ({marks})",
                (scope, *page),
            ).fetchall():
                if row["source_id"] in out:
                    out[row["source_id"]]["annotation"] = json.loads(row["data"]) if row["data"] else {}
    return out


def _source_speaker(info):
    return (info.get("annotation") or {}).get("speaker_person_id") or (info.get("metadata") or {}).get("speaker_person_id")


def _group_context(info):
    return info.get("conversation_kind") == "group" or is_group(info.get("recipient_person_id"))


def _explicit_owner_source(info):
    meta = info.get("metadata") or {}
    ann = info.get("annotation") or {}
    return (info.get("authority") == "explicit" and meta.get("role") in (None, "user")
            and meta.get("host_event") in (None, "message")
            and (_source_speaker(info) == person_a or info.get("namespace") == "kin-owner-input")
            and all(d.get("speaker_person_id") in (None, "", person_a)
                    and d.get("recipient_person_id") in (None, "", person_a)
                    and not _group_context(d) for d in (ann, meta)))


def _matches_person_turn(
    event: dict,
    src_info: dict | None,
    person_id: str,
    person_name: str,
    *,
    aliases: list[str] | None = None,
    fact_anchors: list[str] | None = None,
) -> bool:
    ann = (src_info or {}).get("annotation") or {}
    meta = (src_info or {}).get("metadata") or {}
    speaker = event.get("speaker_person_id") or ann.get("speaker_person_id") or meta.get("speaker_person_id") or event.get("actor")
    recipient = event.get("recipient_person_id") or ann.get("recipient_person_id") or meta.get("recipient_person_id")
    audience = list(event.get("audience_person_ids") or meta.get("audience_person_ids") or [])
    subjects = list(ann.get("subject_ids") or meta.get("subject_ids") or [])
    participants = [
        p.get("person_id") for p in (ann.get("participants") or meta.get("participants") or [])
        if isinstance(p, dict) and isinstance(p.get("person_id"), str)
    ]

    if person_id in {speaker, recipient} or person_id in audience or person_id in subjects or person_id in participants:
        return True
    if person_id == person_a:
        # Unattributed legacy turns belong to person:person_a (the owner).
        other_speaker = is_person(speaker) and speaker != person_a
        other_recipient = is_person(recipient) and recipient != person_a
        if not other_speaker and not other_recipient:
            return True
    text = str(event.get("text") or "")
    match_names = aliases if aliases is not None else ([person_name] if person_name and len(person_name) >= 2 else [])
    if any(len(name) >= 2 and name in text for name in match_names):
        return True
    return (event.get("kind") == "owner-message" and is_person(speaker)
            and _matches_anchor(text, fact_anchors))


_NON_PERSONAL_ORIGINS = frozenset({"external_material"})
_NON_PERSONAL_NAMESPACES = frozenset({
    "kin-web-observation",
    "kin-archive-memory",
    "mind-internal-event",
    "owner-approved-configuration",
})
_RAW_OBSERVATION_NAMESPACES = frozenset({
    "kin-web-observation",
    "kin-wechat-observation",
    "kin-computer-observation",
    "kin-exploration",
})
_NON_PERSONAL_HOST_EVENTS = frozenset({
    "web-observation",
    "wechat-observation",
    "computer-observation",
    "exploration-result",
    "artifact-created",
    "artifact-observed",
    "delivery",
    "task-result",
    "archive-memory",
})
_MAX_SKIPPED_RECORD_PAGES = 25


def _is_non_personal_record(kind: str, attrs: dict, src_infos: list[dict]) -> bool:
    if attrs.get("self_knowledge") or attrs.get("origin_kind") in NON_EXPERIENCE:
        return True
    if attrs.get("origin_kind") in _NON_PERSONAL_ORIGINS:
        return True
    if attrs.get("host_event") in _NON_PERSONAL_HOST_EVENTS:
        return True
    if attrs.get("internal") and attrs.get("host_event") != "diary":
        return True
    if src_infos:
        if all(
            (info.get("namespace") or "") in _NON_PERSONAL_NAMESPACES
            or (info.get("metadata") or {}).get("origin_kind") in _NON_PERSONAL_ORIGINS
            or (info.get("metadata") or {}).get("host_event") in _NON_PERSONAL_HOST_EVENTS
            for info in src_infos
        ):
            return True
        if kind == "observation" and all((info.get("namespace") or "") in _RAW_OBSERVATION_NAMESPACES for info in src_infos):
            return True
    return False


def _matches_person_record(
    record: dict,
    src_infos: list[dict],
    person_id: str,
    person_name: str,
    *,
    aliases: list[str] | None = None,
    fact_anchors: list[str] | None = None,
) -> bool:
    attrs = record.get("attributes") if isinstance(record.get("attributes"), dict) else {}
    mentioned_people: set[str] = set()
    for key in ("speaker_person_id", "recipient_person_id", "person_id", "actor"):
        val = attrs.get(key)
        if is_person(val):
            mentioned_people.add(val)
    for list_key in ("subject_ids", "audience_person_ids"):
        for val in attrs.get(list_key) or ():
            if is_person(val):
                mentioned_people.add(val)
    for info in src_infos:
        meta = info.get("metadata") or {}
        ann = info.get("annotation") or {}
        for d in (meta, ann):
            for key in ("speaker_person_id", "recipient_person_id", "person_id"):
                val = d.get(key)
                if is_person(val):
                    mentioned_people.add(val)
            for list_key in ("subject_ids", "audience_person_ids"):
                for val in d.get(list_key) or ():
                    if is_person(val):
                        mentioned_people.add(val)
    if person_id in mentioned_people:
        return True
    if person_id == person_a and not mentioned_people:
        return True
    match_names = aliases if aliases is not None else ([person_name] if person_name and len(person_name) >= 2 else [])
    blob = f"{record.get('title') or ''} {record.get('content') or ''}"
    if any(len(name) >= 2 and name in blob for name in match_names):
        return True
    return (_matches_anchor(blob, fact_anchors) and attrs.get("role") != "assistant"
            and (is_person(attrs.get("speaker_person_id")) or any(is_person(_source_speaker(i)) for i in src_infos)))



def _collect_material(
    mind,
    conn,
    person_id: str,
    person_name: str,
    *,
    last_source_at: str | None,
    last_event_seq: int = 0,
    resume: dict | None = None,
    is_bootstrap: bool,
    current_items: list[dict],
    today_str: str,
) -> dict:
    """Collect either incremental delta (since `last_source_at`) or cold-bootstrap seed material,
    strictly capped under `INPUT_TOKEN_CAP` tokens. Returns payload + allowed evidence sets."""
    from eventmem.core.read_policy import envelope_prefixes

    scope = mind.scope.key()
    prefixes = envelope_prefixes(mind.engine, conn)
    aliases = _aliases_for_person(conn, scope, person_id, person_name)
    fact_anchors = _fact_anchors_for_person(conn, scope, person_id) if person_id != person_a else None
    display_name = person_name
    fallback_slug = person_id.split(":", 1)[-1]
    if display_name == fallback_slug:
        configured = _load_people_aliases(conn, scope).get(person_id) or []
        if configured:
            display_name = configured[0]
    allowed_ids: set[str] = set()
    explicit_user_times: dict[str, str] = {}
    shared_only: dict[str, list[str]] = {}

    def shared_evidence(ids, text):
        terms = [t for t in fact_anchors or () if _matches_anchor(text, [t])]
        for eid in ids:
            shared_only[eid] = terms

    max_seen_at = last_source_at
    max_seen_seq = int(last_event_seq or 0)
    resume = resume or {}
    remaining = {}
    # A cold seed favours recent dialogue and salient facts. Their order is
    # not the order of the incremental cursors.
    seed_tail = {}
    turn_positions = []
    graph_positions = []
    more_turns = False

    def note_explicit(eid, ts):
        if ts and (eid not in explicit_user_times or _epoch(ts) > _epoch(explicit_user_times[eid])):
            explicit_user_times[eid] = ts

    def bump_seen(ts: str | None):
        nonlocal max_seen_at
        if ts and (not max_seen_at or ts > max_seen_at):
            max_seen_at = ts

    # 1. Dialogue turns from mind_runtime_events
    turns_out: list[dict] = []
    if conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='mind_runtime_events'").fetchone():
        if is_bootstrap:
            raw_rows = conn.execute(
                "SELECT seq, occurred_at, data FROM mind_runtime_events"
                " WHERE scope=? AND kind IN ('owner-message','assistant-message','delivery')"
                " ORDER BY julianday(occurred_at) DESC, seq DESC LIMIT 80",
                (scope,),
            ).fetchall()
            raw_rows = list(reversed(raw_rows))
        else:
            raw_rows = conn.execute(
                "SELECT seq, occurred_at, data FROM mind_runtime_events"
                " WHERE scope=? AND kind IN ('owner-message','assistant-message','delivery')"
                " AND seq>? ORDER BY seq LIMIT 121",
                (scope, max_seen_seq),
            ).fetchall()
            more_turns = len(raw_rows) > 120
            raw_rows = raw_rows[:120]

        parsed_events = []
        turn_sids = []
        for row in raw_rows:
            max_seen_seq = max(max_seen_seq, int(row["seq"]))
            try:
                ev = json.loads(row["data"])
            except ValueError:
                continue
            if not is_public_dialogue(ev, prefixes):
                continue
            sid = ev.get("source_id")
            if not isinstance(sid, str) or not sid.startswith("src_"):
                continue
            parsed_events.append((row["seq"], row["occurred_at"], ev))
            turn_sids.append(sid)

        src_map = _load_source_meta_map(conn, scope, turn_sids)
        for seq, occurred_at, ev in parsed_events:
            sid = ev["source_id"]
            src_info = src_map.get(sid)
            if src_info is None:
                continue
            if not _matches_person_turn(ev, src_info, person_id, display_name, aliases=aliases, fact_anchors=fact_anchors):
                continue
            text = " ".join(str(ev.get("text") or "").split()).strip()
            if not text:
                continue
            role = "user" if ev.get("kind") == "owner-message" else "assistant"
            speaker = ev.get("speaker_person_id") or _source_speaker(src_info) or ev.get("actor") or (
                person_a if role == "user" else "agent:kin"
            )
            ts = utc_time(ev.get("at") or occurred_at) or occurred_at
            turn_positions.append(seq)
            allowed_ids.add(sid)
            if role == "user" and speaker in (None, "", person_a) and _explicit_owner_source(src_info):
                note_explicit(sid, ts)
            if fact_anchors and not _matches_person_turn(ev, src_info, person_id, display_name, aliases=aliases):
                shared_evidence([sid], text)
            turns_out.append({
                "source_id": sid,
                "role": role,
                "speaker": speaker,
                "at": ts,
                "text": text[:450],
            })
        if is_bootstrap and len(turns_out) > 24:
            turns_out = turns_out[-24:]
            turn_positions = turn_positions[-24:]

    # 2. Structured memory records from `records`
    records_out: list[dict] = []
    corrections_out: list[dict] = []
    seen_rec_ids: set[str] = set()
    last_scanned_rec_at: str | None = None
    rec_cursor = resume.get("records", (last_source_at or "", None))
    max_record_pages = 1 if is_bootstrap else _MAX_SKIPPED_RECORD_PAGES

    for _page in range(max_record_pages):
        if is_bootstrap:
            stable_rows = conn.execute(
                "SELECT id, kind, updated_at, valid_from, revision, importance, data FROM records"
                " WHERE scope=? AND deleted=0 AND status='active'"
                " AND kind IN ('preference','fact','commitment','relationship','self_narrative')"
                " ORDER BY importance DESC, updated_at DESC LIMIT 80",
                (scope,),
            ).fetchall()
            recent_rows = conn.execute(
                "SELECT id, kind, updated_at, valid_from, revision, importance, data FROM records"
                " WHERE scope=? AND deleted=0 AND status='active'"
                " AND kind IN ('episode','observation','knowledge')"
                " ORDER BY updated_at DESC LIMIT 50",
                (scope,),
            ).fetchall()
            rec_rows = [*stable_rows, *recent_rows]
        else:
            rec_rows = conn.execute(
                "SELECT id, kind, updated_at, valid_from, revision, importance, data FROM records"
                " WHERE scope=? AND deleted=0 AND status='active'"
                " AND kind IN ('fact','preference','commitment','observation','relationship','episode','self_narrative','knowledge')"
                " AND (updated_at,id)>=(?,?) ORDER BY updated_at,id LIMIT 81",
                (scope, *rec_cursor),
            ).fetchall()
            if len(rec_rows) > 80:
                tail = rec_rows.pop()
                remaining["records"] = (tail["updated_at"], tail["id"])
            else:
                remaining.pop("records", None)
        if rec_rows:
            last_scanned_rec_at = rec_rows[-1]["updated_at"]

        # Load evidence source_ids for candidate records in batch
        rec_ids = [r["id"] for r in rec_rows]
        rec_to_sids: dict[str, list[str]] = {}
        all_rec_sids: list[str] = []
        for start in range(0, len(rec_ids), 400):
            page = rec_ids[start:start + 400]
            marks = ",".join("?" * len(page))
            for erow in conn.execute(
                f"SELECT record_id, source_id FROM evidence WHERE record_id IN ({marks})",
                page,
            ).fetchall():
                rec_to_sids.setdefault(erow["record_id"], []).append(erow["source_id"])
                all_rec_sids.append(erow["source_id"])
        rec_src_map = _load_source_meta_map(conn, scope, all_rec_sids)

        for row in rec_rows:
            rid = row["id"]
            if rid in seen_rec_ids:
                continue
            seen_rec_ids.add(rid)
            try:
                rec = json.loads(row["data"])
            except ValueError:
                continue
            attrs = rec.get("attributes") if isinstance(rec.get("attributes"), dict) else {}
            content = str(rec.get("content") or "").strip()
            if not content or host_envelope(content):
                continue
            linked_sids = [sid for sid in rec_to_sids.get(rid, []) if sid in rec_src_map]
            # Skip records whose backing sources are all deleted or never_evidence.
            if rec_to_sids.get(rid) and not linked_sids:
                continue
            src_infos = [rec_src_map[sid] for sid in linked_sids]
            if _is_non_personal_record(row["kind"], attrs, src_infos):
                continue
            if not _matches_person_record(rec, src_infos, person_id, display_name, aliases=aliases, fact_anchors=fact_anchors):
                continue
            allowed_ids.add(rid)
            allowed_ids.update(linked_sids)
            # A later extraction or valid_from must not turn old words into a new statement.
            owner_record = (attrs.get("speaker_person_id") in (None, "", person_a)
                            and attrs.get("role") != "assistant" and not _group_context(attrs))
            for info in src_infos:
                if _explicit_owner_source(info):
                    note_explicit(info["id"], info["occurred_at"])
                    if owner_record:
                        note_explicit(rid, info["occurred_at"])
            if (owner_record and not src_infos and rec.get("confirmation") == "explicit"
                    and not rec.get("generated") and attrs.get("role") == "user"):
                note_explicit(rid, row["valid_from"])
            if "\n更正：" in content and row["revision"] > 1 and owner_record and any(map(_explicit_owner_source, src_infos)):
                note_explicit(rid, row["updated_at"])

            if fact_anchors and not _matches_person_record(rec, src_infos, person_id, display_name, aliases=aliases):
                shared_evidence([rid, *linked_sids], f"{rec.get('title')} {content}")
            entry = {
                "speaker": attrs.get("speaker_person_id") or list(dict.fromkeys(filter(None, map(_source_speaker, src_infos)))),
                "record_id": rid,
                "kind": row["kind"],
                "title": str(rec.get("title") or "")[:120],
                "content": content[:380],
                "at": row["valid_from"] or row["updated_at"],
                "updated_at": row["updated_at"],
                **({"source_ids": linked_sids[:4]} if linked_sids else {}),
            }
            if "\n更正：" in content or int(row["revision"] or 1) > 1:
                corrections_out.append(entry)
            else:
                records_out.append(entry)

        if records_out or corrections_out or "records" not in remaining:
            break
        rec_cursor = remaining["records"]

    # 3. Recently corrected graph nodes (exposing their real source_ids / record_ids)
    if last_source_at and conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='mind_graph_nodes'"
    ).fetchone():
        grows = conn.execute(
            "SELECT id, updated_at, data FROM mind_graph_nodes"
            " WHERE scope=? AND state!='deleted' AND (updated_at,id)>=(?,?) AND instr(data,'更正：')>0"
            " ORDER BY updated_at,id LIMIT 21",
            (scope, *resume.get("graph", (last_source_at, None))),
        ).fetchall()
        if len(grows) > 20:
            tail = grows.pop()
            remaining["graph"] = (tail["updated_at"], tail["id"])
        g_sids = []
        parsed_g = []
        for grow in grows:
            try:
                gdata = json.loads(grow["data"])
            except ValueError:
                continue
            sids = [s for s in (gdata.get("source_ids") or []) if isinstance(s, str) and s.startswith("src_")]
            g_sids.extend(sids)
            parsed_g.append((grow["updated_at"], grow["id"], gdata, sids))
        g_src_map = _load_source_meta_map(conn, scope, g_sids)
        for updated_at, gid, gdata, sids in parsed_g:
            live_sids = [s for s in sids if s in g_src_map]
            if not live_sids:
                continue
            infos = [g_src_map[s] for s in live_sids]
            if not _matches_person_record(
                {**gdata, "content": gdata.get("text")}, infos,
                person_id, display_name, aliases=aliases, fact_anchors=fact_anchors,
            ):
                continue
            if fact_anchors and not _matches_person_record(
                {**gdata, "content": gdata.get("text")}, infos, person_id, display_name, aliases=aliases,
            ):
                shared_evidence(live_sids, f"{gdata.get('title')} {gdata.get('text')}")
            for s in live_sids:
                allowed_ids.add(s)
                if _explicit_owner_source(g_src_map[s]):
                    note_explicit(s, g_src_map[s]["occurred_at"])
            corrections_out.append({
                "kind": "graph_correction",
                "speaker": list(dict.fromkeys(filter(None, map(_source_speaker, infos)))),
                "title": str(gdata.get("title") or "")[:120],
                "content": str(gdata.get("text") or "")[:380],
                "updated_at": updated_at,
                "source_ids": live_sids[:4],
            })
            graph_positions.append((updated_at, gid))

    # 4. Also allow existing active items' live evidence IDs so the model can merge/reword existing items cleanly.
    existing_eids = [eid for item in current_items for eid in item.get("evidence_ids") or ()]
    if existing_eids:
        from .erasure import held, tombstoned
        live_existing = held(conn, existing_eids) - tombstoned(conn, existing_eids)
        allowed_ids.update(live_existing)

    # Build request payload and strictly enforce INPUT_TOKEN_CAP (~5000 tokens).
    shown_current = [
        {
            "id": item["id"],
            "bucket": item["bucket"],
            "text": item["text"],
            **({"as_of": item["as_of"]} if item.get("as_of") else {}),
            **({"expires_at": item["expires_at"]} if item.get("expires_at") else {}),
            **({"recall_hint": item["recall_hint"]} if item.get("recall_hint") else {}),
            **({"topic_key": item["topic_key"]} if item.get("topic_key") else {}),
            "owner_edited": item["basis"] == "owner_edited",
            "updated_at": item["updated_at"],
            **({"evidence_ids": item["evidence_ids"]} if item.get("evidence_ids") else {}),
        }
        for item in current_items
    ]

    # Keep at least half the input available for new evidence and the request envelope.
    while shown_current and tokens(dumps(shown_current)) > INPUT_TOKEN_CAP // 2:
        shown_current.pop()

    def build_payload():
        return {
            "prompt_version": PROMPT_VERSION,
            "person_id": person_id,
            "person_name": display_name,
            "today": today_str,
            "char_budget": CHAR_BUDGET,
            "mode": "bootstrap" if is_bootstrap else "incremental",
            "current_items": shown_current,
            **({"corrections": corrections_out} if corrections_out else {}),
            **({"dialogue_turns": turns_out} if turns_out else {}),
            **({"memory_records": records_out} if records_out else {}),
        }

    payload = build_payload()
    while tokens(dumps(payload)) > INPUT_TOKEN_CAP:
        if shown_current and len(turns_out) + len(records_out) + len(corrections_out) <= 1:
            shown_current.pop()
            continue
        if is_bootstrap:
            if len(records_out) > 4 or (records_out and len(turns_out) <= 4):
                item = records_out.pop()
            elif turns_out:
                turns_out.pop(0)
                position = turn_positions.pop(0) - 1
                seed_tail["seq"] = min(position, seed_tail.get("seq", position))
                payload = build_payload()
                continue
            elif corrections_out:
                item = corrections_out.pop()
            else:
                break
            position = (item["updated_at"], item["record_id"])
            seed_tail["records"] = min(position, seed_tail.get("records", position))
        elif turns_out and len(turns_out) >= len(records_out) + len(corrections_out):
            turns_out.pop()
            max_seen_seq = turn_positions.pop() - 1
            more_turns = True
        elif graph_positions:
            corrections_out.pop()
            remaining["graph"] = graph_positions.pop()
        elif records_out or corrections_out:
            # Both lists come from the same ordered query. Resume at the first
            # omitted record, including ties on updated_at.
            lane = max((items for items in (records_out, corrections_out) if items),
                       key=lambda items: (items[-1]["updated_at"], items[-1]["record_id"]))
            item = lane.pop()
            remaining["records"] = (item["updated_at"], item["record_id"])
        else:
            break
        payload = build_payload()

    for turn in turns_out:
        bump_seen(turn["at"])
    for item in (*records_out, *corrections_out):
        bump_seen(item["updated_at"])
    if seed_tail:
        seed_tail["scanned_at"] = max((row["updated_at"] for row in rec_rows), default=last_source_at)
        remaining["seed"] = seed_tail
    if not is_bootstrap and "records" not in remaining and last_scanned_rec_at:
        # An exhausted page includes rows safely filtered out for other people.
        bump_seen(last_scanned_rec_at)

    # Recompute exact allowed_ids from what is actually shown in the trimmed payload + live existing evidence.
    shown_ids: set[str] = set()
    for t in turns_out:
        shown_ids.add(t["source_id"])
    for r in (*records_out, *corrections_out):
        if isinstance(r.get("record_id"), str):
            shown_ids.add(r["record_id"])
        for sid in r.get("source_ids") or ():
            shown_ids.add(sid)
    for item in shown_current:
        for eid in item.get("evidence_ids") or ():
            if eid in allowed_ids:
                shown_ids.add(eid)
    allowed_ids &= shown_ids

    has_material = bool(turns_out or records_out or corrections_out)
    return {
        "payload": payload,
        "allowed_ids": allowed_ids,
        "shared_only": shared_only,
        "explicit_user_times": {k: v for k, v in explicit_user_times.items() if k in allowed_ids},
        "evaluated_ids": sorted(shown_ids),
        "max_seen_at": max_seen_at,
        "max_seen_seq": max_seen_seq,
        "resume": remaining,
        "more": more_turns or bool(remaining),
        "has_material": has_material,
    }


# --- background incremental synthesis -------------------------------------------------------------

def _advance(data, material):
    data.pop("rejected_retries", None)
    data["last_event_seq"] = material["max_seen_seq"]
    if material["resume"]:
        data["resume"] = material["resume"]
    else:
        data.pop("resume", None)


def _backoff(attempts: int) -> float:
    return min(BACKOFF_CAP_SECONDS, BACKOFF_SECONDS * (2 ** max(0, attempts - 1)))


def _error_code(error: Exception) -> str:
    if type(error) is RuntimeError and str(error).startswith("deepseek-"):
        return str(error)
    return getattr(error, "code", None) or type(error).__name__


def _apply_update(
    conn,
    scope: str,
    person_id: str,
    update: PersonImpressionUpdate,
    *,
    now_iso: str,
    today_str: str,
    allowed_ids: set[str],
    explicit_user_times: dict[str, str],
    existing_by_id: dict[str, dict],
    shared_only: dict[str, list[str]],
) -> dict:
    """Validate and apply model-proposed upserts and retirements inside the caller's write txn."""
    from .erasure import held, tombstoned

    accepted_upserts = 0
    rejected_upserts: list[dict] = []
    retired_count = 0
    accepted_evidence: set[str] = set()
    upserted_ids: set[str] = set()
    suggested_ids: set[str] = set()
    suggestions_added = 0
    updated_owner_edited = []
    retired_owner_edited = []
    changed = False

    def suggest(target, suggestion):
        nonlocal changed, suggestions_added
        suggested_ids.add(target["id"])
        previous = target.get("pending_suggestion")
        if previous and {**previous, "created_at": now_iso} == suggestion:
            return
        conn.execute(
            "UPDATE mind_person_impression_items SET data=json_set(data,'$.pending_suggestion',json(?))"
            " WHERE scope=? AND id=?",
            (dumps(suggestion), scope, target["id"]),
        )
        suggestions_added += 1
        target["pending_suggestion"] = suggestion
        changed = True
        reason = "owner-edited-suggested" if suggestion["action"] == "update" else suggestion["reason"]
        rejected_upserts.append({"bucket": suggestion["suggested_bucket"], "reason": reason, "item_id": target["id"]})

    # Pre-check live status of every cited ID in this update.
    cited_all = [eid for u in update.upserts for eid in u.evidence_ids]
    cited_all.extend(eid for rid in update.retire_ids for eid in update.retire_evidence.get(rid, []))
    live_ids = (held(conn, cited_all) - tombstoned(conn, cited_all)) if cited_all else set()

    def newer_owner_evidence(eid, target):
        # Evidence routed solely by a shared topic cannot displace another fact on the same card.
        return (eid in explicit_user_times and _epoch(explicit_user_times[eid]) > _epoch(target["updated_at"])
                and (eid not in shared_only or _matches_anchor(target["text"], shared_only[eid])))

    by_topic = {
        item["topic_key"]: item
        for item in existing_by_id.values()
        if item.get("status") == "active" and item.get("topic_key")
    }

    if not update.no_change:
        for index, upsert in enumerate(update.upserts):
            item = {"bucket": upsert.bucket, "index": index}
            if upsert.id:
                item["item_id"] = upsert.id
            text = " ".join(upsert.text.split()).strip()
            if not text or len(text) > MAX_ITEM_TEXT:
                rejected_upserts.append({**item, "reason": "invalid-text"})
                continue

            # Strict evidence verification: every cited ID must be real, live, and shown in input.
            eids = list(dict.fromkeys(e.strip() for e in upsert.evidence_ids if isinstance(e, str) and e.strip()))
            if not eids or any(
                not eid.startswith(("src_", "mem_")) or eid not in allowed_ids or eid not in live_ids
                for eid in eids
            ):
                rejected_upserts.append({**item, "reason": "invalid-evidence"})
                continue

            if all(eid in shared_only for eid in eids) and not any(_matches_anchor(text, shared_only[e]) for e in eids):
                rejected_upserts.append({**item, "reason": "unrelated-shared-fact"})
                continue

            # Bucket-specific date validation
            as_of = _safe_iso_date(upsert.as_of) if upsert.as_of else None
            if upsert.as_of and as_of is None:
                rejected_upserts.append({**item, "reason": "invalid-as-of"})
                continue
            expires_at = _safe_iso_date(upsert.expires_at) if upsert.expires_at else None
            if upsert.expires_at and expires_at is None:
                rejected_upserts.append({**item, "reason": "invalid-expires-at"})
                continue

            if upsert.bucket == "dated_cue":
                if not as_of:
                    rejected_upserts.append({**item, "reason": "dated-cue-missing-date"})
                    continue
                if _RELATIVE_TIME_RE.search(text):
                    rejected_upserts.append({**item, "reason": "dated-cue-relative-time"})
                    continue
                expires_at = None
            elif upsert.bucket == "recent":
                as_of = as_of or today_str
                if not expires_at:
                    expires_at = (date.fromisoformat(as_of) + timedelta(days=RECENT_TTL_DAYS)).isoformat()
                if expires_at < today_str:
                    rejected_upserts.append({**item, "reason": "recent-already-expired"})
                    continue
            else:
                expires_at = None

            topic_key = _clean_topic_key(upsert.topic_key)
            recall_hint = _clean_hint(upsert.recall_hint)

            # Resolve existing target by explicit id or matching topic_key
            target = None
            if upsert.id and upsert.id in existing_by_id:
                target = existing_by_id[upsert.id]
            elif topic_key and topic_key in by_topic:
                target = by_topic[topic_key]

            basis = upsert.basis
            if target is not None and target["basis"] == "owner_edited":
                has_newer_explicit = any(newer_owner_evidence(eid, target) for eid in eids)
                if not has_newer_explicit or basis == "inferred":
                    if text != target["text"] or upsert.bucket != target["bucket"]:
                        suggest(target, {
                            "suggested_text": text, "suggested_bucket": upsert.bucket, "action": "update",
                            "reason": "inferred-conflict" if basis == "inferred" else "owner-edited-conflict",
                            "evidence_ids": eids, "created_at": now_iso,
                            **({"suggested_as_of": as_of} if as_of else {}),
                            **({"suggested_expires_at": expires_at} if expires_at else {}),
                            **({"suggested_recall_hint": recall_hint} if recall_hint else {}),
                        })
                    continue
                basis = "explicit"
                updated_owner_edited.append({
                    "id": target["id"], "previous_text": target["text"], "text": text, "evidence_ids": eids,
                })

            item_id = target["id"] if target is not None else "imp_" + uuid4().hex[:16]
            new_rev = (target["revision"] + 1) if target is not None else 1
            item_data = {
                "evidence_ids": eids,
                "recall_hint": recall_hint,
                "topic_key": topic_key,
                "pinned": False,
            }
            conn.execute(
                "INSERT INTO mind_person_impression_items VALUES(?,?,?,?,?,?,?,?,?,?,?,?)"
                " ON CONFLICT(scope, id) DO UPDATE SET"
                " bucket=excluded.bucket, text=excluded.text, as_of=excluded.as_of,"
                " expires_at=excluded.expires_at, basis=excluded.basis, status='active',"
                " revision=excluded.revision, updated_at=excluded.updated_at, data=excluded.data",
                (
                    scope, item_id, person_id, upsert.bucket, text, as_of, expires_at,
                    basis, "active", new_rev, now_iso, dumps(item_data),
                ),
            )
            new_record = {
                "id": item_id, "person_id": person_id, "bucket": upsert.bucket, "text": text,
                "as_of": as_of, "expires_at": expires_at, "recall_hint": recall_hint,
                "topic_key": topic_key, "evidence_ids": eids, "pinned": False,
                "basis": basis, "status": "active", "revision": new_rev, "updated_at": now_iso,
            }
            existing_by_id[item_id] = new_record
            if topic_key:
                by_topic[topic_key] = new_record
            upserted_ids.add(item_id)
            accepted_evidence.update(eids)
            accepted_upserts += 1
            changed = True

        for rid in dict.fromkeys(update.retire_ids):
            if rid in upserted_ids or rid in suggested_ids:
                continue
            target = existing_by_id.get(rid)
            if not target or target.get("status") != "active":
                continue
            if target["basis"] == "owner_edited":
                cited = set(update.retire_evidence.get(rid, [])) & allowed_ids & live_ids
                newer = sorted(eid for eid in cited if newer_owner_evidence(eid, target))
                if not newer:
                    suggest(target, {
                        "suggested_text": "", "suggested_bucket": target["bucket"], "action": "retire",
                        "reason": "owner-edited-retire-suggested",
                        "evidence_ids": sorted(cited or allowed_ids - set(target.get("evidence_ids") or ()))[:6],
                        "created_at": now_iso,
                    })
                    continue
                retired_owner_edited.append({"id": rid, "previous_text": target["text"], "evidence_ids": newer[:6]})
            conn.execute(
                "UPDATE mind_person_impression_items SET status='retired', revision=revision+1, updated_at=?,"
                " data=json_remove(data,'$.pending_suggestion')"
                " WHERE scope=? AND id=?",
                (now_iso, scope, rid),
            )
            target["status"] = "retired"
            retired_count += 1
            changed = True

    return {
        "changed": changed,
        "accepted_upserts": accepted_upserts,
        "rejected_upserts": rejected_upserts,
        "retired": retired_count,
        "suggestions_added": suggestions_added,
        "updated_owner_edited": updated_owner_edited,
        "retired_owner_edited": retired_owner_edited,
        "evidence_ids": sorted(accepted_evidence),
    }


def _recover_runs(conn, scope, now):
    for row in conn.execute(
        "SELECT id,person_id,created_at,data FROM mind_person_impression_runs WHERE scope=? AND state='running'",
        (scope,),
    ).fetchall():
        data = json.loads(row["data"])
        pid = data.get("owner_pid")
        if _epoch(row["created_at"]) + LEASE_SECONDS > now:
            if not pid:
                continue
            try:
                os.kill(pid, 0)
                continue
            except PermissionError:
                continue
            except ProcessLookupError:
                pass
        conn.execute("UPDATE mind_person_impression_runs SET state='failed', data=? WHERE scope=? AND id=?",
                     (dumps({**data, "error": "interrupted"}), scope, row["id"]))
        conn.execute("UPDATE mind_person_impressions SET dirty=1, next_at=0, attempts=0 WHERE scope=? AND person_id=?",
                     (scope, row["person_id"]))


def _run_one_person(mind, provider, person_id: str, person_name: str, *, force: bool, deadline: float,
                    allow_reseed: bool = True) -> dict | None:
    from . import attempts, erasure
    from .appraisal import DeepSeek
    from .model_lanes import ModelAdmissionWait

    scope = mind.scope.key()
    now_iso = mind.clock()
    now_ts = _now(mind)
    today_str = _today(mind)

    with mind.engine.db.connect(write=True) as conn:
        _ensure(conn)
        meta_row = conn.execute(
            "SELECT * FROM mind_person_impressions WHERE scope=? AND person_id=?",
            (scope, person_id),
        ).fetchone()
        if meta_row is None:
            conn.execute(
                "INSERT INTO mind_person_impressions VALUES(?,?,?,?,?,?,?,?,?)",
                (scope, person_id, 0, 1, None, None, 0.0, 0, "{}"),
            )
            meta = {
                "revision": 0, "dirty": 1, "last_source_at": None, "refreshed_at": None,
                "next_at": 0.0, "attempts": 0, "data": {},
            }
        else:
            meta = {
                "revision": int(meta_row["revision"]),
                "dirty": int(meta_row["dirty"]),
                "last_source_at": meta_row["last_source_at"],
                "refreshed_at": meta_row["refreshed_at"],
                "next_at": float(meta_row["next_at"]),
                "attempts": int(meta_row["attempts"]),
                "data": json.loads(meta_row["data"]) if meta_row["data"] else {},
            }

        if conn.execute("SELECT 1 FROM mind_person_impression_runs WHERE scope=? AND person_id=? AND state='running'",
                        (scope, person_id)).fetchone():
            return None

        # Retire expired recent items right away inside the transaction.
        all_rows = conn.execute(
            "SELECT * FROM mind_person_impression_items WHERE scope=? AND person_id=? AND status='active'",
            (scope, person_id),
        ).fetchall()
        active_items = [_item_from_row(r) for r in all_rows]
        expired_items = [item for item in active_items if _is_expired(item, today_str)]
        live_items = [item for item in active_items if not _is_expired(item, today_str)]
        for exp in expired_items:
            conn.execute(
                "UPDATE mind_person_impression_items SET status='retired', revision=revision+1, updated_at=?,"
                " data=json_remove(data,'$.pending_suggestion') WHERE scope=? AND id=?",
                (now_iso, scope, exp["id"]),
            )
        if expired_items:
            meta["revision"] += 1
            conn.execute(
                "UPDATE mind_person_impressions SET revision=? WHERE scope=? AND person_id=?",
                (meta["revision"], scope, person_id),
            )

        is_bootstrap = meta["refreshed_at"] is None
        last_seq = int(meta["data"].get("last_event_seq") or 0)
        resume = dict(meta["data"].get("resume") or {})
        seed = resume.pop("seed", {})
        # Urgent corrections look for new evidence immediately. The historical
        # remainder still gets its regular refresh even if that look is empty.
        seed_due = _epoch(meta["refreshed_at"]) + CATCHUP_COOLDOWN_SECONDS
        if seed and (force or not meta["data"].get("urgent_dirty") or now_ts >= seed_due):
            last_seq = min(last_seq, seed.get("seq", last_seq))
            if "records" in seed:
                resume["records"] = seed["records"]
            seed = {}
        elif seed and seed.get("scanned_at"):
            resume.setdefault("records", (seed["scanned_at"], None))
        mark = erasure.tombstone_mark(conn)
        material = _collect_material(
            mind,
            conn,
            person_id,
            person_name,
            last_source_at=meta["last_source_at"],
            last_event_seq=last_seq,
            resume=resume,
            is_bootstrap=is_bootstrap,
            current_items=live_items,
            today_str=today_str,
        )
        if seed:
            material["resume"]["seed"] = seed
            material["more"] = True
        # If forced manual refresh found no new incremental delta, re-seed from historical records.
        if force and allow_reseed and not is_bootstrap and not material["has_material"] and not material["more"]:
            is_bootstrap = True
            material = _collect_material(
                mind,
                conn,
                person_id,
                person_name,
                last_source_at=None,
                last_event_seq=0,
                is_bootstrap=True,
                current_items=live_items,
                today_str=today_str,
            )

        # An empty bootstrap cannot advance: the next run would sample the same rows.
        advanced = not is_bootstrap and (
            material["max_seen_seq"] > int(meta["data"].get("last_event_seq") or 0)
            or (material["max_seen_at"] or "") > (meta["last_source_at"] or "")
            or dumps(material["resume"]) != dumps(meta["data"].get("resume") or {})
        )
        batch = {
            "person_id": person_id, "expired_retired": len(expired_items),
            "has_more": material["more"], "remaining_dirty": material["more"],
            "progress": bool(advanced or expired_items or material["has_material"]),
            "accepted_upserts": 0, "retired": 0, "suggestions_added": 0, **{key: [] for key in CHANGE_LISTS},
        }
        # Short-circuit with 0 LLM calls when nothing meaningful changed.
        if not material["has_material"]:
            meta_data = {k: v for k, v in meta["data"].items() if k not in ("urgent_dirty", "erased_dirty", "force_reason", "error")}
            _advance(meta_data, material)
            cooldown = CATCHUP_COOLDOWN_SECONDS if material["more"] else REFRESH_COOLDOWN_SECONDS
            next_at = seed_due if seed else now_ts + cooldown
            conn.execute(
                "UPDATE mind_person_impressions SET dirty=?, last_source_at=COALESCE(?, last_source_at),"
                " attempts=0, next_at=?, data=? WHERE scope=? AND person_id=?",
                (material["more"], material["max_seen_at"], next_at, dumps(meta_data), scope, person_id),
            )
            return {
                **batch,
                "outcome": "refreshed" if expired_items else "skipped",
                "reason": "expired-retired" if expired_items else "no-delta",
                "model_calls": 0,
            }

        if deadline - time.monotonic() < 30:
            return None

        # Lease this person so concurrent background workers don't duplicate the call.
        claimed_version = meta["data"].get("dirty_version", 0)
        new_attempts = meta["attempts"] + 1
        conn.execute(
            "UPDATE mind_person_impressions SET attempts=?, next_at=? WHERE scope=? AND person_id=?",
            (new_attempts, now_ts + LEASE_SECONDS, scope, person_id),
        )
        run_id = "imprun_" + uuid4().hex[:16]
        conn.execute(
            "INSERT INTO mind_person_impression_runs VALUES(?,?,?,?,?,?)",
            (
                scope,
                run_id,
                person_id,
                "running",
                now_iso,
                dumps({
                    "owner_pid": os.getpid(),
                    "evaluated_ids": material["evaluated_ids"],
                    "tombstone_mark": mark,
                    "mode": "bootstrap" if is_bootstrap else "incremental",
                    "prompt_version": PROMPT_VERSION,
                }),
            ),
        )

    # Execute structured LLM call outside the SQLite write lock.
    active_provider = provider or DeepSeek.from_engine(mind.engine, role="memoryMaintenance")
    active_provider.background = True
    previous_timeout = getattr(active_provider, "timeout", None)
    active_provider.timeout = min(TIMEOUT_SECONDS, previous_timeout or TIMEOUT_SECONDS,
                                  deadline - time.monotonic() - 1)

    update_obj: PersonImpressionUpdate | None = None
    receipt: dict | None = None
    err_code: str | None = None
    transient_wait = False
    with attempts.collect(active_provider) as calls:
        try:
            update_obj, receipt = active_provider.structured(
                TOOL,
                PersonImpressionUpdate,
                IMPRESSION_SYSTEM,
                material["payload"],
                max_tokens=8192,
                retries=0,
            )
        except ModelAdmissionWait as error:
            err_code = _error_code(error)
            transient_wait = True
        except Exception as error:  # noqa: BLE001 - retry with backoff on model/network failure
            err_code = _error_code(error)

        finally:
            active_provider.timeout = previous_timeout

    # Settle inside a write transaction.
    with mind.engine.db.connect(write=True) as conn:
        _ensure(conn)
        run_data: dict = {
            "evaluated_ids": material["evaluated_ids"],
            "tombstone_mark": mark,
            "mode": "bootstrap" if is_bootstrap else "incremental",
            "prompt_version": PROMPT_VERSION,
            "expired_retired": len(expired_items),
        }
        if calls:
            run_data["calls"] = [
                {k: c.get(k) for k in ("purpose", "tool", "outcome", "model", "request_id", "usage", "usage_status", "elapsed_ms")}
                for c in calls
            ]
        if receipt:
            run_data["receipt"] = {
                k: receipt.get(k)
                for k in ("provider", "model", "reasoning", "request_id", "usage", "usage_status", "verified_at", "elapsed_ms")
            }

        cur_row = conn.execute(
            "SELECT revision, next_at, data FROM mind_person_impressions WHERE scope=? AND person_id=?",
            (scope, person_id),
        ).fetchone()
        cur_data = json.loads(cur_row["data"])
        urgent = cur_row["next_at"] == 0 and (cur_data.get("urgent_dirty") or cur_data.get("erased_dirty"))
        requested = bool(urgent) or cur_data.get("dirty_version", 0) != claimed_version

        # Check whether any shown evidence was erased while the LLM call was in flight.
        gone_during_call = erasure.tombstoned_since(conn, material["evaluated_ids"], mark)
        if update_obj is not None and gone_during_call:
            run_data["error"] = "evidence-erased-during-run"
            conn.execute(
                "UPDATE mind_person_impression_runs SET state='withheld', data=? WHERE scope=? AND id=?",
                (dumps(run_data), scope, run_id),
            )
            meta_data = {**cur_data, "erased_dirty": True, "error": "evidence-erased-during-run"}
            conn.execute(
                "UPDATE mind_person_impressions SET dirty=1, next_at=0.0, attempts=0, data=? WHERE scope=? AND person_id=?",
                (dumps(meta_data), scope, person_id),
            )
            return {
                **batch, "remaining_dirty": True,
                "outcome": "skipped",
                "reason": "evidence-erased-during-run",
                "model_calls": len(calls) or 1,
            }

        if update_obj is None:
            run_data["error"] = err_code or "unknown-error"
            conn.execute(
                "UPDATE mind_person_impression_runs SET state='failed', data=? WHERE scope=? AND id=?",
                (dumps(run_data), scope, run_id),
            )
            next_attempts = max(0, new_attempts - 1) if transient_wait else new_attempts
            next_at = now_ts + (BACKOFF_SECONDS if transient_wait else _backoff(new_attempts))
            if urgent:
                next_attempts, next_at = 0, cur_row["next_at"]
            meta_data = {**cur_data, "error": run_data["error"]}
            conn.execute(
                "UPDATE mind_person_impressions SET dirty=1, attempts=?, next_at=?, data=? WHERE scope=? AND person_id=?",
                (next_attempts, next_at, dumps(meta_data), scope, person_id),
            )
            return {
                **batch, "remaining_dirty": True,
                "outcome": "failed",
                "error": run_data["error"],
                "model_calls": len(calls) or 1,
            }

        # Reload current items under write lock before applying.
        fresh_rows = conn.execute(
            "SELECT * FROM mind_person_impression_items WHERE scope=? AND person_id=? AND status='active'",
            (scope, person_id),
        ).fetchall()
        existing_by_id = {r["id"]: _item_from_row(r) for r in fresh_rows}

        applied = _apply_update(
            conn,
            scope,
            person_id,
            update_obj,
            now_iso=now_iso,
            today_str=today_str,
            allowed_ids=material["allowed_ids"],
            explicit_user_times=material["explicit_user_times"],
            existing_by_id=existing_by_id,
            shared_only=material["shared_only"],
        )
        rejected_only = bool(applied["rejected_upserts"]) and not any(
            applied[k] for k in ("accepted_upserts", "suggestions_added", "retired")
        )
        # Keep the cursor for two retries. A permanently invalid page must not block later evidence.
        retries = cur_data.pop("rejected_retries", 0)
        retry = rejected_only and retries < 2
        if retry:
            cur_data["rejected_retries"] = retries + 1
        run_data.update(applied, no_change=bool(update_obj.no_change))
        conn.execute(
            "UPDATE mind_person_impression_runs SET state=?, data=? WHERE scope=? AND id=?",
            ("partial" if rejected_only else "complete", dumps(run_data), scope, run_id),
        )

        # Bump revision if anything changed (or if this was the first refresh).
        cur_rev = int(cur_row["revision"])
        new_rev = cur_rev + 1 if (applied["changed"] or expired_items) else cur_rev
        cur_data.pop("error", None)
        if not urgent:
            for k in ("urgent_dirty", "erased_dirty", "force_reason"):
                cur_data.pop(k, None)
        cur_data["last_run_id"] = run_id
        if rejected_only:
            cur_data["error"] = applied["rejected_upserts"][0]["reason"]
        if retry:
            material["more"] = True
            material["max_seen_at"] = None
            batch.update(has_more=True, progress=False)
        else:
            _advance(cur_data, material)

        if urgent:
            next_at = cur_row["next_at"]
        elif material["more"]:
            next_at = now_ts + CATCHUP_COOLDOWN_SECONDS
            if requested:
                next_at = min(cur_row["next_at"], next_at)
        elif requested:
            next_at = cur_row["next_at"]
        else:
            next_at = now_ts + REFRESH_COOLDOWN_SECONDS
        conn.execute(
            "UPDATE mind_person_impressions SET revision=?, dirty=?, last_source_at=COALESCE(?, last_source_at),"
            " refreshed_at=?, next_at=?, attempts=0, data=?"
            " WHERE scope=? AND person_id=?",
            (
                new_rev,
                requested or material["more"],
                material["max_seen_at"],
                meta["refreshed_at"] if retry else now_iso,
                next_at,
                dumps(cur_data),
                scope,
                person_id,
            ),
        )
        conn.execute(
            "INSERT INTO metrics(name, value, created_at, data) VALUES('person_impression_run', 1, ?, ?)",
            (
                now_iso,
                dumps({
                    "person_id": person_id,
                    "accepted": applied["accepted_upserts"],
                    "rejected": len(applied["rejected_upserts"]),
                    "retired": applied["retired"],
                    "expired_retired": len(expired_items),
                    "no_change": bool(update_obj.no_change),
                    "model_calls": len(calls) or 1,
                }),
            ),
        )

    outcome = "refreshed" if (applied["changed"] or expired_items) else "skipped"
    return {
        **batch,
        "outcome": outcome,
        **({"reason": "no-change"} if outcome == "skipped" else {}),
        "remaining_dirty": requested or material["more"],
        "suggestions_added": applied["suggestions_added"],
        "accepted_upserts": applied["accepted_upserts"],
        **{key: applied[key] for key in CHANGE_LISTS},
        **({"partial": True, "reason": cur_data["error"]} if rejected_only else {}),
        "retired": applied["retired"],
        "model_calls": len(calls) or 1,
    }


CHANGE_LISTS = ("updated_owner_edited", "retired_owner_edited", "rejected_upserts")


def run(mind, provider=None, *, person_id: str | None = None, people=None, force: bool = False,
        limit: int | None = None, max_batches: int | None = None, budget_ms: int = 240_000,
        dirty_only: bool = False, on_progress=None) -> dict:
    """Run one background batch or catch up each requested person on a manual refresh."""
    deadline = time.monotonic() + min(TIMEOUT_SECONDS, budget_ms / 1000)
    counters = ("model_calls", "accepted_upserts", "retired", "suggestions_added")
    result = {
        "processed_batches": 0, "remaining_people": 0, "progress": False, **{k: [] for k in CHANGE_LISTS},
        "state": "idle", "ok": True, "refreshed": [], "skipped": [], "failed": [], "details": [],
        "has_more": False, "remaining_dirty": False, "batches_run": 0, **dict.fromkeys(counters, 0),
    }
    scope = mind.scope.key()
    with mind.engine.db.connect(write=True) as conn:
        if not is_enabled(conn, scope):
            return {**result, "state": "disabled"}
        now_ts = _now(mind)
        if installed(conn):
            _recover_runs(conn, scope, now_ts)
        parsed_people = _parse_people_arg(people)
        name_map = {pid: name for pid, name in parsed_people if name}
        targets: list[str] = []

        if person_id:
            if not is_person(person_id):
                raise ValueError(f"Invalid person_id: {person_id}")
            targets = [person_id]
        elif force and dirty_only:
            if installed(conn):
                targets = [pid for (pid,) in conn.execute(
                    "SELECT person_id FROM mind_person_impressions WHERE scope=? AND dirty=1 ORDER BY person_id",
                    (scope,),
                ) if is_person(pid)]
        elif force:
            seen: set[str] = set()
            for pid, _ in parsed_people:
                if pid not in seen:
                    seen.add(pid)
                    targets.append(pid)
            if installed(conn):
                for (pid,) in conn.execute(
                    "SELECT person_id FROM mind_person_impressions WHERE scope=? ORDER BY person_id",
                    (scope,),
                ).fetchall():
                    if is_person(pid) and pid not in seen:
                        seen.add(pid)
                        targets.append(pid)
            if not targets:
                targets = [person_a]
        else:
            if not installed(conn):
                return result
            rows = conn.execute(
                "SELECT person_id FROM mind_person_impressions"
                " WHERE scope=? AND dirty=1 AND next_at<=? AND attempts<?"
                " ORDER BY next_at ASC, person_id ASC",
                (scope, now_ts, MAX_ATTEMPTS),
            ).fetchall()
            targets = [r["person_id"] for r in rows if is_person(r["person_id"])]

    if limit is not None and limit > 0:
        targets = targets[:limit]

    if not targets:
        return result

    effective_max = max_batches if max_batches is not None and max_batches > 0 else FORCE_MAX_BATCHES
    if not force:
        effective_max = 1
    partial = False
    remaining = set()
    for index, pid in enumerate(targets):
        if deadline - time.monotonic() < 30:
            remaining.update(targets[index:])
            break
        name = _default_name(pid, name_map, conn=mind, scope=scope)
        detail = {"person_id": pid, "outcome": "skipped", **{k: [] for k in CHANGE_LISTS}, "expired_retired": 0,
                  **dict.fromkeys(counters, 0)}
        for batch_idx in range(effective_max):
            batch = None
            if deadline - time.monotonic() >= 30:
                try:
                    batch = _run_one_person(mind, provider, pid, name, force=force, deadline=deadline,
                                            allow_reseed=batch_idx == 0)
                except Exception as exc:
                    if person_id or not force:
                        raise
                    # Preserve settled batches and continue with the other cards.
                    detail.update(outcome="failed", error=str(exc), remaining_dirty=True)
                    detail.setdefault("batches_run", 0)
                    detail.setdefault("has_more", False)
                    result.setdefault("error", detail["error"])
                    break
            if batch is None:
                remaining.add(pid)
                detail.update(remaining_dirty=True, has_more=True)
                break
            detail["batches_run"] = batch_idx + 1
            for key in (*counters, "expired_retired"):
                detail[key] += batch[key]
            for key in CHANGE_LISTS:
                detail[key].extend(batch.get(key, []))
            if batch["outcome"] != "failed" and batch.get("progress") and batch.get("reason") != "evidence-erased-during-run":
                result["progress"] = True
            detail.update(has_more=batch["has_more"], remaining_dirty=batch["remaining_dirty"])
            if on_progress:
                outstanding = len(remaining) + len(targets) - index - 1 + int(batch["remaining_dirty"])
                on_progress(pid, result["batches_run"] + detail["batches_run"], outstanding)
            if batch["outcome"] == "failed":
                detail.update(outcome="failed", error=batch["error"])
                result.setdefault("error", batch["error"])
                break
            if batch["outcome"] == "refreshed":
                detail["outcome"] = "refreshed"
            if batch.get("partial"):
                partial = True
                detail["reason"] = batch["reason"]
                break
            if batch.get("reason") == "evidence-erased-during-run":
                detail["outcome"] = "skipped"
                break
            if not batch["has_more"] or (batch["outcome"] == "skipped" and batch.get("reason") == "no-delta"
                                         and not batch["progress"]):
                break
        if "batches_run" not in detail:
            continue
        if detail["remaining_dirty"]:
            remaining.add(pid)
        for key in CHANGE_LISTS:
            result[key].extend(detail[key])
        if batch and detail["outcome"] == "skipped" and batch.get("reason"):
            detail["reason"] = batch["reason"]
        elif detail["outcome"] == "refreshed" and detail["expired_retired"] and not detail["model_calls"]:
            detail["reason"] = "expired-retired"
        result["details"].append(detail)
        result[detail["outcome"]].append(pid)
        for key in (*counters, "batches_run"):
            result[key] += detail[key]
        result["has_more"] |= detail["has_more"]
        result["remaining_dirty"] |= detail["remaining_dirty"]

    result["ok"] = not result["failed"]
    if remaining and force:
        with mind.engine.db.connect(write=True) as conn:
            _ensure(conn)
            for pid in remaining:
                if not conn.execute("SELECT 1 FROM mind_person_impressions WHERE scope=? AND person_id=? AND dirty=1",
                                    (scope, pid)).fetchone():
                    mark_dirty(conn, scope, pid, now=now_ts)
    if dirty_only and not person_id:
        with mind.engine.db.connect() as conn:
            remaining.update(pid for (pid,) in conn.execute(
                "SELECT person_id FROM mind_person_impressions WHERE scope=? AND dirty=1", (scope,),
            ) if is_person(pid))
    result.update(processed_batches=result["batches_run"], remaining_people=len(remaining), remaining_dirty=bool(remaining))
    result["state"] = "failed" if not result["ok"] else "partial" if partial or remaining else "complete"
    return result


# --- standing context & appraisal static prefix export --------------------------------------------

def _resolve_backing_ids(conn, items: list[dict]) -> tuple[list[str], list[str]]:
    """Collect live `source_ids` and `record_ids` backing `items`, resolving `mem_*` -> `src_*`
    so erasure reach covers both record and source deletions."""
    from .erasure import held, tombstoned

    raw_eids = [eid for item in items for eid in (item.get("evidence_ids") or ()) if isinstance(eid, str) and eid]
    if not raw_eids:
        return [], []
    live = held(conn, raw_eids) - tombstoned(conn, raw_eids)
    sources = {eid for eid in live if eid.startswith("src_")}
    records = {eid for eid in live if eid.startswith("mem_")}

    if records:
        rec_list = sorted(records)
        extra_sources: set[str] = set()
        for start in range(0, len(rec_list), 400):
            page = rec_list[start:start + 400]
            marks = ",".join("?" * len(page))
            for (sid,) in conn.execute(
                f"SELECT DISTINCT source_id FROM evidence WHERE record_id IN ({marks})",
                page,
            ).fetchall():
                if isinstance(sid, str) and sid.startswith("src_"):
                    extra_sources.add(sid)
        if extra_sources:
            live_extra = held(conn, extra_sources) - tombstoned(conn, extra_sources)
            sources.update(live_extra)
    return sorted(sources), sorted(records)


def _select_people_payload(mind, conn, *, active_recipient: str | None = None, known_people=None) -> list[dict]:
    scope = mind.scope.key()
    if not is_enabled(conn, scope) or not installed(conn):
        return []
    today_str = _today(mind, conn=conn, scope=scope)
    item_rows = conn.execute(
        "SELECT * FROM mind_person_impression_items WHERE scope=? AND status='active'",
        (scope,),
    ).fetchall()
    if not item_rows:
        return []

    by_person: dict[str, list[dict]] = {}
    for row in item_rows:
        item = _item_from_row(row)
        if not _is_expired(item, today_str):
            by_person.setdefault(item["person_id"], []).append(item)
    if not by_person:
        return []

    meta_rows = {
        r["person_id"]: dict(r)
        for r in conn.execute(
            "SELECT person_id, revision, refreshed_at FROM mind_person_impressions WHERE scope=?",
            (scope,),
        ).fetchall()
    }

    parsed_known = _parse_people_arg(known_people)
    known_ids = [pid for pid, _ in parsed_known]
    name_map = {pid: name for pid, name in parsed_known if name}

    active_ids = list(by_person.keys())
    total_people = len(set(known_ids) | set(active_ids)) if known_ids else len(active_ids)

    def recency_key(pid: str):
        m = meta_rows.get(pid) or {}
        max_upd = max((i.get("updated_at") or "" for i in by_person[pid]), default="")
        return (str(m.get("refreshed_at") or ""), max_upd, pid)

    selected_specs: list[tuple[str, int]] = []
    if total_people <= MULTI_PERSON_FULL_LIMIT and len(active_ids) <= MULTI_PERSON_FULL_LIMIT:
        # Include ALL active people; active conversation recipient first!
        ordered: list[str] = []
        if active_recipient and is_person(active_recipient) and active_recipient in by_person:
            ordered.append(active_recipient)
        for pid in known_ids:
            if pid in by_person and pid not in ordered:
                ordered.append(pid)
        for pid in sorted(active_ids, key=recency_key, reverse=True):
            if pid not in ordered:
                ordered.append(pid)
        selected_specs = [(pid, CHAR_BUDGET) for pid in ordered]
    else:
        # > 3 people: active recipient (or up to 3 group members) full <=800 + up to 2 others <=350, total <=2400.
        chosen: set[str] = set()
        if active_recipient and is_person(active_recipient) and active_recipient in by_person:
            selected_specs.append((active_recipient, CHAR_BUDGET))
            chosen.add(active_recipient)
            others = sorted([pid for pid in active_ids if pid not in chosen], key=recency_key, reverse=True)
            for pid in others[:2]:
                selected_specs.append((pid, SECONDARY_CHAR_BUDGET))
                chosen.add(pid)
        elif active_recipient and is_group(active_recipient):
            ordered_group: list[str] = []
            for pid in known_ids:
                if pid in by_person and pid not in ordered_group:
                    ordered_group.append(pid)
            for pid in sorted(active_ids, key=recency_key, reverse=True):
                if pid not in ordered_group:
                    ordered_group.append(pid)
            for idx, pid in enumerate(ordered_group[:3]):
                selected_specs.append((pid, CHAR_BUDGET if idx == 0 else min(CHAR_BUDGET, SECONDARY_CHAR_BUDGET)))
        else:
            # No specific recipient: pick top 1 full + 2 secondary by recency.
            ordered_all = sorted(active_ids, key=recency_key, reverse=True)
            if person_a in ordered_all:
                ordered_all.remove(person_a)
                ordered_all.insert(0, person_a)
            for idx, pid in enumerate(ordered_all[:3]):
                selected_specs.append((pid, CHAR_BUDGET if idx == 0 else SECONDARY_CHAR_BUDGET))

    remaining_total = MULTI_PERSON_TOTAL_BUDGET
    people_payload: list[dict] = []
    for pid, p_budget in selected_specs:
        if remaining_total <= 0:
            break
        effective_budget = min(p_budget, remaining_total)
        items = by_person[pid]
        rendered = render_person(items, _default_name(pid, name_map, conn=conn, scope=scope), budget=effective_budget, today=today_str)
        if not rendered:
            continue
        remaining_total -= len(rendered)
        meta = meta_rows.get(pid) or {}
        p_sources, p_records = _resolve_backing_ids(conn, items)
        people_payload.append({
            "person_id": pid,
            "revision": int(meta.get("revision") or 1),
            "char_count": len(rendered),
            "budget": effective_budget,
            "refreshed_at": meta.get("refreshed_at"),
            "rendered": rendered,
            "source_ids": p_sources,
            "record_ids": p_records,
        })
    return people_payload


def standing_item(mind, conn, *, active_recipient: str | None = None, known_people=None) -> dict | None:
    """Build the `person-impressions` standing context item for `Contexts.build()`."""
    people_payload = _select_people_payload(
        mind, conn, active_recipient=active_recipient, known_people=known_people,
    )
    if not people_payload:
        return None
    all_sources = sorted({sid for p in people_payload for sid in p["source_ids"]})
    all_records = sorted({rid for p in people_payload for rid in p["record_ids"]})
    combined_rev = int(
        digest([(p["person_id"], p["revision"], p["rendered"]) for p in people_payload])[:8],
        16,
    ) or 1
    return {
        "id": "person-impressions",
        "revision": combined_rev,
        "basis": "derived_impression",
        "source_ids": all_sources,
        "record_ids": all_records,
        "text": dumps({"version": 1, "people": people_payload}),
    }


def appraisal_context(mind, conn=None, *, active_recipient: str | None = None, known_people=None) -> dict | None:
    """Compact deterministic impression summary for full action appraisals' static KV-cache prefix.

    Sorted deterministically by `person_id` with no volatile timestamps so consecutive turns stay
    byte-identical until an impression actually changes. Carries `source_ids`/`record_ids` for
    `erasure.shown_ids` tracking (stripped before serialization to the model in `_appraisal_context`).
    """
    def _build(c):
        people_payload = _select_people_payload(
            mind, c, active_recipient=active_recipient, known_people=known_people,
        )
        if not people_payload:
            return None
        stable_people = sorted(people_payload, key=lambda p: p["person_id"])
        all_sources = sorted({sid for p in stable_people for sid in p["source_ids"]})
        all_records = sorted({rid for p in stable_people for rid in p["record_ids"]})
        return {
            "notice": "以下是我心里对大家的大致印象（具体原话或更早旧事记不清请查记忆库）：",
            "people": [
                {"person_id": p["person_id"], "rendered": p["rendered"]}
                for p in stable_people
            ],
            "source_ids": all_sources,
            "record_ids": all_records,
        }

    if conn is not None:
        return _build(conn)
    with mind.engine.db.connect() as own_conn:
        return _build(own_conn)


# --- CRUD APIs for host & UI ----------------------------------------------------------------------

def _person_card(conn, mind, scope: str, person_id: str, name: str, today_str: str) -> dict:
    meta = conn.execute(
        "SELECT revision, dirty, refreshed_at FROM mind_person_impressions WHERE scope=? AND person_id=?",
        (scope, person_id),
    ).fetchone() if installed(conn) else None
    rows = conn.execute(
        "SELECT * FROM mind_person_impression_items WHERE scope=? AND person_id=? AND status='active'"
        " ORDER BY updated_at DESC, id ASC",
        (scope, person_id),
    ).fetchall() if installed(conn) else []
    active_items = [item for item in (_item_from_row(r) for r in rows) if not _is_expired(item, today_str)]
    rendered = render_person(active_items, name, budget=CHAR_BUDGET, today=today_str)
    return {
        "person_id": person_id,
        "name": name,
        "revision": int(meta["revision"]) if meta else 0,
        "refreshed_at": meta["refreshed_at"] if meta else None,
        "dirty": bool(meta["dirty"]) if meta else False,
        "char_count": len(rendered),
        "budget": CHAR_BUDGET,
        "rendered": rendered,
        "items": [_public_item(item) for item in active_items],
    }


def list_impressions(mind, people=None) -> dict:
    """Return full structured impression cards for configured and stored people."""
    scope = mind.scope.key()
    parsed = _parse_people_arg(people)
    name_map = {pid: name for pid, name in parsed if name}
    ordered_ids: list[str] = [pid for pid, _ in parsed]
    seen = set(ordered_ids)

    with mind.engine.db.connect() as conn:
        enabled_flag = is_enabled(conn, scope)
        today_str = _today(mind, conn=conn, scope=scope)
        if installed(conn):
            for (pid,) in conn.execute(
                "SELECT person_id FROM mind_person_impressions WHERE scope=? ORDER BY person_id",
                (scope,),
            ).fetchall():
                if is_person(pid) and pid not in seen:
                    seen.add(pid)
                    ordered_ids.append(pid)
            for (pid,) in conn.execute(
                "SELECT DISTINCT person_id FROM mind_person_impression_items WHERE scope=? AND status='active' ORDER BY person_id",
                (scope,),
            ).fetchall():
                if is_person(pid) and pid not in seen:
                    seen.add(pid)
                    ordered_ids.append(pid)
        cards = [
            _person_card(conn, mind, scope, pid, _default_name(pid, name_map, conn=conn, scope=scope), today_str)
            for pid in ordered_ids
        ]
    return {
        "enabled": enabled_flag,
        "budget": CHAR_BUDGET,
        "people": cards,
    }


def edit_item(
    mind,
    *,
    person_id: str,
    bucket: str,
    text: str,
    item_id: str | None = None,
    as_of: str | None = None,
    expires_at: str | None = None,
    recall_hint: str | None = None,
    topic_key: str | None = None,
    name: str | None = None,
) -> dict:
    """Create or edit an `owner_edited` impression item for `person_id`."""
    if not is_person(person_id):
        raise ValueError(f"Invalid person_id: {person_id}")
    if bucket not in BUCKETS:
        raise ValueError(f"Invalid bucket: {bucket}")
    if not isinstance(text, str) or not text.strip() or len(text.strip()) > MAX_ITEM_TEXT:
        raise ValueError(f"Impression text must be 1..{MAX_ITEM_TEXT} characters")

    clean_text = " ".join(text.split()).strip()
    valid_as_of = _valid_iso_date(as_of) if as_of is not None and str(as_of).strip() != "" else None
    valid_expires = _valid_iso_date(expires_at) if expires_at is not None and str(expires_at).strip() != "" else None
    if recall_hint is not None and len(str(recall_hint).strip()) > MAX_RECALL_HINT:
        raise ValueError(f"recall_hint must be at most {MAX_RECALL_HINT} characters")
    clean_hint = _clean_hint(recall_hint)
    clean_topic = _clean_topic_key(topic_key)

    scope = mind.scope.key()
    now_iso = mind.clock()
    with mind.engine.db.connect(write=True) as conn:
        _ensure(conn)
        today_str = _today(mind, conn=conn, scope=scope)
        if bucket == "dated_cue":
            valid_as_of = valid_as_of or today_str
            valid_expires = None
        elif bucket == "recent":
            valid_as_of = valid_as_of or today_str
            valid_expires = valid_expires or (date.fromisoformat(valid_as_of) + timedelta(days=RECENT_TTL_DAYS)).isoformat()
        else:
            valid_expires = None

        existing_rev = 0
        existing_topic = None
        if item_id:
            row = conn.execute(
                "SELECT person_id, revision, data FROM mind_person_impression_items WHERE scope=? AND id=?",
                (scope, item_id),
            ).fetchone()
            if row is None:
                raise Missing(item_id)
            if row["person_id"] != person_id:
                raise Conflict("Impression item belongs to another person")
            existing_rev = int(row["revision"])
            existing_data = json.loads(row["data"]) if row["data"] else {}
            existing_topic = existing_data.get("topic_key")
            target_id = item_id
        else:
            target_id = "imp_" + uuid4().hex[:16]

        # A manual edit replaces any pending suggestion and its evidence.
        item_data = {
            "evidence_ids": [],
            "recall_hint": clean_hint,
            "topic_key": clean_topic if clean_topic is not None else existing_topic,
            "pinned": True,
        }
        new_item_rev = existing_rev + 1
        conn.execute(
            "INSERT INTO mind_person_impression_items VALUES(?,?,?,?,?,?,?,?,?,?,?,?)"
            " ON CONFLICT(scope, id) DO UPDATE SET"
            " bucket=excluded.bucket, text=excluded.text, as_of=excluded.as_of,"
            " expires_at=excluded.expires_at, basis='owner_edited', status='active',"
            " revision=excluded.revision, updated_at=excluded.updated_at, data=excluded.data",
            (
                scope, target_id, person_id, bucket, clean_text, valid_as_of, valid_expires,
                "owner_edited", "active", new_item_rev, now_iso, dumps(item_data),
            ),
        )
        # Bump person revision so standing context immediately picks up the owner's edit.
        meta_row = conn.execute(
            "SELECT revision FROM mind_person_impressions WHERE scope=? AND person_id=?",
            (scope, person_id),
        ).fetchone()
        if meta_row is None:
            conn.execute(
                "INSERT INTO mind_person_impressions VALUES(?,?,?,?,?,?,?,?,?)",
                (scope, person_id, 1, 0, None, None, 0.0, 0, "{}"),
            )
        else:
            conn.execute(
                "UPDATE mind_person_impressions SET revision=revision+1 WHERE scope=? AND person_id=?",
                (scope, person_id),
            )
        card = _person_card(conn, mind, scope, person_id, name or _default_name(person_id, conn=conn, scope=scope), today_str)
        saved_item = next((i for i in card["items"] if i["id"] == target_id), None)
    return {"ok": True, "person": card, "item": saved_item}


def accept_suggestion(mind, *, person_id: str, item_id: str, name: str | None = None) -> dict:
    return _resolve_suggestion(mind, person_id, item_id, name, accept=True)


def dismiss_suggestion(mind, *, person_id: str, item_id: str, name: str | None = None) -> dict:
    return _resolve_suggestion(mind, person_id, item_id, name, accept=False)


def _resolve_suggestion(mind, person_id, item_id, name, *, accept):
    if not is_person(person_id):
        raise ValueError(f"Invalid person_id: {person_id}")
    if not isinstance(item_id, str) or not item_id.strip():
        raise ValueError("item_id is required")
    scope = mind.scope.key()
    with mind.engine.db.connect(write=True) as conn:
        _ensure(conn)
        row = conn.execute(
            "SELECT * FROM mind_person_impression_items WHERE scope=? AND id=?", (scope, item_id),
        ).fetchone()
        if row is None:
            raise Missing(item_id)
        if row["person_id"] != person_id:
            raise Conflict("Impression item belongs to another person")
        data = json.loads(row["data"])
        suggestion = data.pop("pending_suggestion", None)
        if row["status"] != "active" or not isinstance(suggestion, dict):
            raise ValueError("Impression item has no pending suggestion")
        action = suggestion["action"] if accept else "dismiss"
        today = _today(mind, conn=conn, scope=scope)
        now_iso = mind.clock()
        if action == "update":
            bucket = suggestion.get("suggested_bucket") or row["bucket"]
            as_of = suggestion.get("suggested_as_of")
            expires_at = None
            if bucket in ("recent", "dated_cue"):
                as_of = as_of or row["as_of"] or today
            if bucket == "recent":
                expires_at = suggestion.get("suggested_expires_at") or row["expires_at"] or (
                    date.fromisoformat(as_of) + timedelta(days=RECENT_TTL_DAYS)
                ).isoformat()
            data.update(pinned=True, evidence_ids=[],
                        recall_hint=suggestion.get("suggested_recall_hint", data.get("recall_hint")))
            conn.execute(
                "UPDATE mind_person_impression_items SET bucket=?, text=?, as_of=?, expires_at=?,"
                " basis='owner_edited', status='active', revision=revision+1, updated_at=?, data=? WHERE scope=? AND id=?",
                (bucket, suggestion["suggested_text"], as_of, expires_at, now_iso, dumps(data), scope, item_id),
            )
        else:
            conn.execute(
                "UPDATE mind_person_impression_items SET status=?, revision=revision+1, updated_at=?, data=?"
                " WHERE scope=? AND id=?",
                ("retired" if action == "retire" else row["status"], now_iso, dumps(data), scope, item_id),
            )
        conn.execute(
            "UPDATE mind_person_impressions SET revision=revision+1 WHERE scope=? AND person_id=?", (scope, person_id),
        )
        card = _person_card(conn, mind, scope, person_id, name or _default_name(person_id, conn=conn, scope=scope), today)
        saved_item = next((item for item in card["items"] if item["id"] == item_id), None)
    return {"ok": True, "action": action, "person": card, "item": saved_item,
            **({"retired_id": item_id} if action == "retire" else {})}


def delete_item(mind, *, person_id: str, item_id: str, name: str | None = None) -> dict:
    """Delete an impression item for `person_id` and bump the person's revision."""
    if not is_person(person_id):
        raise ValueError(f"Invalid person_id: {person_id}")
    if not isinstance(item_id, str) or not item_id.strip():
        raise ValueError("item_id is required")

    scope = mind.scope.key()
    with mind.engine.db.connect(write=True) as conn:
        _ensure(conn)
        today_str = _today(mind, conn=conn, scope=scope)
        row = conn.execute(
            "SELECT person_id FROM mind_person_impression_items WHERE scope=? AND id=?",
            (scope, item_id),
        ).fetchone()
        if row is None:
            raise Missing(item_id)
        if row["person_id"] != person_id:
            raise Conflict("Impression item belongs to another person")
        conn.execute(
            "DELETE FROM mind_person_impression_items WHERE scope=? AND id=?",
            (scope, item_id),
        )
        meta_row = conn.execute(
            "SELECT revision FROM mind_person_impressions WHERE scope=? AND person_id=?",
            (scope, person_id),
        ).fetchone()
        if meta_row is not None:
            conn.execute(
                "UPDATE mind_person_impressions SET revision=revision+1 WHERE scope=? AND person_id=?",
                (scope, person_id),
            )
        card = _person_card(conn, mind, scope, person_id, name or _default_name(person_id, conn=conn, scope=scope), today_str)
    return {"ok": True, "person": card, "deleted_id": item_id}
