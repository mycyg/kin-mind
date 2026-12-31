"""Structured proposals shared by appraisal, tools and durable planning."""
import re
from datetime import date, datetime
from typing import Literal
from zoneinfo import ZoneInfo

from pydantic import AliasChoices, Field, StrictInt, model_validator

from eventmem.core.models import Model

from .companions import Recipient, known, person_a


class PlanStep(Model):
    id: str = Field(min_length=1, max_length=100)
    actor: Literal["explore", "create", "contact", "owner"] = Field(
        description="create 步骤由隔离工作区子代理执行，必须产出至少 1 个非空工作区文件（纯文字草稿也须写成 .md/.txt），不要在 goal 里写不写文件。"
    )
    goal: str = Field(min_length=1)
    completion: str = Field(min_length=1)
    depends_on: list[str] = Field(default_factory=list, max_length=24)
    preconditions: list[str] = Field(default_factory=list)
    not_before: str | None = None
    not_after: str | None = None
    owner_request_id: str | None = None
    input_ids: list[str] = Field(default_factory=list, max_length=16)
    activity_ref: dict | None = None


class PlanChange(Model):
    action: Literal["create", "update", "pause", "resume", "reschedule", "cancel"]
    recipient_person_id: Recipient | None = Field(
        default=None, description="Recipient of this request or goal; choose explicitly when creating from a shared review. Existing stable IDs keep their stored recipient.")
    id: str | None = None
    key: str | None = Field(default=None, max_length=160)
    expected_revision: int | None = Field(default=None, ge=1)
    goal: str | None = Field(default=None, min_length=1)
    motivation: str | None = Field(default=None, min_length=1)
    reason: str = Field(min_length=1)
    evidence_ids: list[str] = Field(min_length=1, max_length=24)
    next_review_at: str | None = None
    steps: list[PlanStep] | None = Field(default=None)
    desire_id: str | None = None

    @model_validator(mode="after")
    def shape(self):
        if self.action == "create" and not (self.key and self.goal and self.motivation and self.steps):
            raise ValueError("Create requires key, goal, motivation and steps")
        if self.action != "create" and not (self.id and self.expected_revision):
            raise ValueError("Changes require a stable ID and expected revision")
        if self.action == "reschedule" and not self.next_review_at:
            raise ValueError("Reschedule requires a review time")
        if self.steps:
            ids = [s.id for s in self.steps]
            if len(ids) != len(set(ids)):
                raise ValueError("Step IDs must be unique")
            edges = {s.id: s.depends_on for s in self.steps}
            def visit(i, path):
                if i in path or i not in edges:
                    raise ValueError("Dependencies must be an acyclic graph within this plan")
                for dep in edges[i]:
                    visit(dep, path | {i})
            for i in ids:
                visit(i, set())
        return self


class ActionDecision(Model):
    plan_id: str = Field(min_length=1, max_length=160)
    recipient_person_id: Recipient | None = Field(
        default=None, description="Recipient owning the plan; disambiguates a new plan key in a shared review. Existing stable IDs keep their stored recipient.")
    step_id: str = Field(min_length=1, max_length=100)
    expected_revision: int = Field(ge=1)
    action: Literal["execute", "wait", "abandon", "owner_accepted", "owner_completed", "owner_declined"]
    reason: str = Field(min_length=1)
    strength: StrictInt | None = Field(default=None, ge=0, le=100)
    evidence_ids: list[str] = Field(min_length=1, max_length=24)
    next_review_at: str | None = None
    conditions_met: list[str] = Field(default_factory=list)
    procedure_ids: list[str] = Field(default_factory=list, max_length=8)
    artifact_ids: list[str] = Field(default_factory=list, max_length=24,
                                    validation_alias=AliasChoices("artifact_ids", "artifact_hashes"))


class ProcedureCandidate(Model):
    key: str = Field(min_length=1, max_length=160)
    id: str | None = None
    expected_revision: int | None = Field(default=None, ge=1)
    title: str = Field(min_length=1)
    applicable_when: str = Field(min_length=1)
    steps: list[str] = Field(min_length=1)
    tools: list[str] = Field(default_factory=list, max_length=24)
    environment: dict[str, str] = Field(default_factory=dict, max_length=24)
    success_criteria: str = Field(min_length=1)
    counterexamples: list[str] = Field(default_factory=list, max_length=16)
    evidence_ids: list[str] = Field(min_length=1, max_length=24)
    result_ids: list[str] = Field(min_length=1, max_length=16)
    reason: str = Field(min_length=1)


_DAY_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_TIME_RE = re.compile(r"^\d{2}:\d{2}$")


def _calendar_zone(zone=None) -> ZoneInfo:
    if isinstance(zone, ZoneInfo):
        return zone
    if isinstance(zone, str) and zone:
        return ZoneInfo(zone)
    from .dialogue import configured_zoneinfo
    return configured_zoneinfo()


class CalendarChange(Model):
    kind: Literal["daily_plan", "mark", "reminder", "routine", "cycle"]
    action: Literal["add", "complete", "remove", "log", "unlog"]
    purpose: Literal["period", "other"] | None = None
    id: str | None = Field(default=None, max_length=160, description="complete、log 或 remove 必填：现有日程或周期条目的 id。")
    text: str | None = Field(default=None, max_length=300, description="add 必填：今日打算、标记、提醒、固定日常或周期事项的内容。")
    day: str | None = Field(default=None, max_length=32, description="daily_plan add 可选日期，或 cycle add/log/unlog 实际开始日期 YYYY-MM-DD。")
    from_day: str | None = Field(default=None, max_length=32, description="mark add 起始日期 YYYY-MM-DD。")
    to_day: str | None = Field(default=None, max_length=32, description="mark add 结束日期 YYYY-MM-DD，省略则同 from_day。")
    time: str | None = Field(default=None, max_length=16, description="HH:MM；routine add 必填，daily_plan/cycle add 可选。")
    weekdays: list[StrictInt] | None = Field(default=None, max_length=7, description="routine add 可选：1（周一）到 7（周日）。")
    at: str | None = Field(default=None, max_length=64, description="reminder add 必填：ISO-8601 时间或 YYYY-MM-DDTHH:MM。")
    prior_days: StrictInt | None = Field(default=None, ge=7, le=365, description="cycle add 可选：先验周期天数（7–365，默认 28）。")
    recipient_person_id: str | None = Field(
        default=None, max_length=120,
        description="daily_plan 或 reminder 的对象：自己填 \"own\" 或留空；给用户（person:person_a）填 \"person:person_a\"；给其他绑定联系人或群填对应的 person:*/group:* 编号。",
    )
    target: Literal["own", "owner"] | None = Field(
        default=None,
        description="兼容字段：own 表示自己，owner 表示 person:person_a；优先使用 recipient_person_id。",
    )
    remind_before_minutes: StrictInt | None = Field(
        default=None, ge=0, le=1440,
        description="可选：提前多少分钟提醒（0–1440），仅用于带 time 的 daily_plan 或 reminder。",
    )


def _parse_calendar_day(raw: str, field: str) -> str:
    value = raw.strip()
    if not _DAY_RE.fullmatch(value):
        raise ValueError(f"Invalid calendar {field}")
    date.fromisoformat(value)
    return value


def _parse_calendar_time(raw: str) -> str:
    value = raw.strip()
    if not _TIME_RE.fullmatch(value):
        raise ValueError("Invalid calendar time")
    hh, mm = int(value[:2]), int(value[3:])
    if not (0 <= hh <= 23 and 0 <= mm <= 59):
        raise ValueError("Invalid calendar time")
    return value


def _parse_calendar_at(raw: str) -> str:
    value = raw.strip()
    if "T" not in value and " " not in value:
        raise ValueError("Reminder at requires date and time")
    normalized = value.replace(" ", "T", 1) if " " in value and "T" not in value else value
    datetime.fromisoformat(normalized.replace("Z", "+00:00"))
    return normalized


def _resolve_calendar_recipient(change: CalendarChange, allowed_recipients: set[str] | None) -> tuple[str, str | None]:
    raw_rec = (change.recipient_person_id or "").strip() or None
    raw_target = change.target
    if raw_rec is not None:
        if raw_rec == "own":
            if raw_target == "owner":
                raise ValueError("Calendar target conflicts with recipient_person_id")
            return "own", "own"
        if not known(raw_rec):
            raise ValueError("Unknown calendar recipient_person_id")
        if allowed_recipients is not None and raw_rec not in allowed_recipients:
            raise ValueError("Calendar recipient is not bound")
        if raw_target == "own" or (raw_target == "owner" and raw_rec != person_a):
            raise ValueError("Calendar target conflicts with recipient_person_id")
        return raw_rec, ("owner" if raw_rec == person_a else None)
    if raw_target == "owner":
        return person_a, "owner"
    return "own", "own"


def validate_calendar_change(
    change: CalendarChange | dict,
    *,
    now_iso: str,
    allowed_recipients: set[str] | None = None,
    timezone: str | ZoneInfo | None = None,
) -> dict:
    """Validate and normalize one background calendar change into the host contract."""
    item = change if isinstance(change, CalendarChange) else CalendarChange.model_validate(change)
    if item.action == "complete" and item.kind != "daily_plan":
        raise ValueError("Only daily_plan supports complete")
    if item.action in {"log", "unlog"}:
        if item.kind != "cycle":
            raise ValueError(f"Only cycle supports {item.action}")
        identifier = (item.id or item.text or "").strip()
        if not identifier:
            raise ValueError(f"cycle {item.action} requires id or text")
        day_raw = item.day if (item.day and item.day.strip()) else item.from_day
        if not day_raw or not day_raw.strip():
            raise ValueError(f"cycle {item.action} requires day")
        day = _parse_calendar_day(day_raw, "day")
        rec, _ = _resolve_calendar_recipient(item, allowed_recipients) if (item.recipient_person_id or item.target) else (None, None)
        return {
            "kind": "cycle",
            "action": item.action,
            "id": identifier,
            "day": day,
            **({"recipient_person_id": rec} if rec else {}),
        }
    if item.action in {"complete", "remove"}:
        identifier = (item.id or "").strip()
        if not identifier:
            raise ValueError("Calendar change requires id")
        return {"kind": item.kind, "action": item.action, "id": identifier}
    text = " ".join((item.text or "").split())
    if not text:
        raise ValueError("Calendar add requires text")
    if item.kind == "daily_plan":
        today = datetime.fromisoformat(now_iso.replace("Z", "+00:00")).astimezone(_calendar_zone(timezone)).date().isoformat()
        day = _parse_calendar_day(item.day, "day") if item.day and item.day.strip() else today
        clock_time = _parse_calendar_time(item.time) if item.time and item.time.strip() else None
        rbm = item.remind_before_minutes
        if rbm is not None:
            if isinstance(rbm, bool) or not 0 <= rbm <= 1440:
                raise ValueError("Invalid remind_before_minutes")
            if rbm > 0 and not clock_time:
                raise ValueError("daily_plan remind_before_minutes requires time")
        rec, tgt = _resolve_calendar_recipient(item, allowed_recipients)
        return {
            "kind": "daily_plan",
            "action": "add",
            "day": day,
            "text": text,
            **({"time": clock_time} if clock_time else {}),
            "recipient_person_id": rec,
            **({"target": tgt} if tgt else {}),
            **({"remind_before_minutes": rbm} if clock_time and rbm is not None else {}),
        }
    if item.kind == "mark":
        start_raw = item.from_day if (item.from_day and item.from_day.strip()) else item.day
        if not start_raw or not start_raw.strip():
            raise ValueError("mark add requires from_day")
        from_day = _parse_calendar_day(start_raw, "from_day")
        to_day = _parse_calendar_day(item.to_day, "to_day") if item.to_day and item.to_day.strip() else from_day
        if to_day < from_day:
            raise ValueError("mark to_day must not precede from_day")
        return {"kind": "mark", "action": "add", "from_day": from_day, "to_day": to_day, "text": text}
    if item.kind == "reminder":
        if not item.at or not item.at.strip():
            raise ValueError("reminder add requires at")
        at = _parse_calendar_at(item.at)
        rbm = item.remind_before_minutes
        if rbm is not None and (isinstance(rbm, bool) or not 0 <= rbm <= 1440):
            raise ValueError("Invalid remind_before_minutes")
        rec, tgt = _resolve_calendar_recipient(item, allowed_recipients)
        return {
            "kind": "reminder",
            "action": "add",
            "at": at,
            "text": text,
            "recipient_person_id": rec,
            **({"target": tgt} if tgt else {}),
            **({"remind_before_minutes": rbm} if rbm is not None else {}),
        }
    if item.kind == "cycle":
        day_raw = item.day if (item.day and item.day.strip()) else item.from_day
        day = _parse_calendar_day(day_raw, "day") if day_raw and day_raw.strip() else None
        clock_time = _parse_calendar_time(item.time) if item.time and item.time.strip() else None
        prior = item.prior_days
        if prior is not None and (isinstance(prior, bool) or not 7 <= prior <= 365):
            raise ValueError("Invalid cycle prior_days")
        rec, tgt = _resolve_calendar_recipient(item, allowed_recipients)
        return {
            "kind": "cycle",
            "action": "add",
            "text": text,
            **({"purpose": item.purpose} if item.purpose else {}),
            **({"day": day} if day else {}),
            **({"prior_days": prior} if prior is not None else {}),
            **({"time": clock_time} if clock_time else {}),
            "recipient_person_id": rec,
            **({"target": tgt} if tgt else {}),
        }
    # kind == "routine"
    if not item.time or not item.time.strip():
        raise ValueError("routine add requires time")
    clock_time = _parse_calendar_time(item.time)
    weekdays = None
    if item.weekdays is not None:
        if any(isinstance(day, bool) or not isinstance(day, int) or not 1 <= day <= 7 for day in item.weekdays):
            raise ValueError("routine weekdays must be integers from 1 to 7")
        weekdays = sorted(set(item.weekdays)) or None
    has_recipient = bool((item.recipient_person_id or "").strip() or (item.target or "").strip())
    rec, tgt = _resolve_calendar_recipient(item, allowed_recipients) if has_recipient else (None, None)
    return {
        "kind": "routine",
        "action": "add",
        "text": text,
        "time": clock_time,
        **({"weekdays": weekdays} if weekdays else {}),
        **({"recipient_person_id": rec} if rec else {}),
        **({"target": tgt} if tgt else {}),
    }
