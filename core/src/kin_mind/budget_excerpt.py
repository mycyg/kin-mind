"""Token-budget helpers for recall payloads.

Pure functions, stdlib only. Nothing here mutates its inputs:

- compact_budget_payload: drop host-only scaffolding from one item.
- excerpt_oversized_item: bound one item's text, centered on the query.
- prioritize_admitted_items: stable three-tier ordering of a recall list.
"""

from __future__ import annotations

import json
import re

__all__ = [
    "AUTO_ITEM_MAX_CHARS",
    "DEFAULT_STANDING_IDS",
    "compact_budget_payload",
    "excerpt_oversized_item",
    "prioritize_admitted_items",
]

DEFAULT_STANDING_IDS: frozenset[str] = frozenset(
    {
        "person-impressions",
        "self-traits",
        "trait-corrections",
        "affect",
        "conversation-habits",
        "expression",
        "current-intent",
        "host-runtime",
        "current-reply-context",
        "activity-query-result",
    }
)
AUTO_ITEM_MAX_CHARS = 360

# Top-level JSON fields kept verbatim when short, most important first.
_HEADER_KEYS = (
    "title",
    "topic",
    "status",
    "kind",
    "id",
    "type",
    "name",
    "label",
    "date",
    "at",
    "created_at",
    "updated_at",
    "artifact_paths",
    "path",
    "state",
)
# JSON fields that carry the substance of a record.
_BODY_KEYS = frozenset(
    {
        "summary",
        "content",
        "narrative",
        "text",
        "body",
        "description",
        "details",
        "notes",
        "conclusions",
        "pending",
        "corrections",
    }
)
_HEADER_MAX_CHARS = 160  # a serialized header entry longer than this is not "short"
_HEADER_OVERFLOW_CHARS = 160  # how far headers may push JSON past max_chars
_MIN_ENTRY_CHARS = 80  # keep fewer JSON entries rather than shrink each below this
_MIN_STRING_CHARS = 8  # drop a JSON string rather than excerpt it below this

_MIN_BODY_BUDGET = 80
_START_SNAP_CHARS = 24
_END_SNAP_CHARS = 48

# Latin words (accents included) and runs of any other script are separate terms,
# so a query that mixes scripts without spaces still yields usable terms.
_TERM_RE = re.compile(r"[0-9a-z\u00c0-\u024f]{2,}|[^\W\x00-\u024f]{2,}")
# Full-width punctuation ends a clause without trailing whitespace. ASCII punctuation
# is not listed: in prose whitespace follows it, and elsewhere ("1,000",
# "example.invalid") it does not mark a boundary.
_WIDE_PUNCTUATION = "\u3001\u3002\uff01\uff0c\uff1a\uff1b\uff1f"

_DROPPED = object()


# --- compact_budget_payload ---------------------------------------------------


def compact_budget_payload(
    item: dict, *, standing_ids: frozenset[str] = DEFAULT_STANDING_IDS
) -> dict:
    """Return only the parts of ``item`` that a renderer shows to the model."""
    item_id = item.get("id")
    if item_id not in standing_ids:
        return _compact_recalled(item)

    if item_id in ("person-impressions", "self-traits", "trait-corrections", "affect"):
        text = item.get("text")
        try:
            payload = _load_json_object(text)
        except RecursionError:
            payload = _load_json_object(_prune_deep_json(text))
        if payload is not None:
            structured = _compact_structured(item_id, payload)
            if structured is not None:
                return structured

    compact = {
        "id": item_id,
        "revision": item.get("revision", 1),
        "basis": item.get("basis", "inferred"),
        "text": item.get("text", ""),
    }
    if item.get("facts"):
        compact["facts"] = item["facts"]
    return compact


def _compact_structured(item_id: str, payload: dict) -> dict | None:
    """Compact a standing item with a known JSON shape, or return None."""
    if item_id == "person-impressions" and isinstance(payload.get("people"), list):
        people = [
            {"person_id": p.get("person_id"), "rendered": p.get("rendered")}
            if isinstance(p, dict)
            else p
            for p in payload["people"]
        ]
        return {"id": item_id, "people": people}

    if item_id == "self-traits":
        compact = {"id": item_id}
        for side in ("established", "candidate"):
            if payload.get(side):
                compact[side] = _field_values(payload[side], "text")
        return compact

    if item_id == "trait-corrections" and isinstance(payload.get("items"), list):
        items = [
            {k: c.get(k) for k in ("text", "quote", "reason") if c.get(k)}
            for c in payload["items"]
            if isinstance(c, dict)
        ]
        return {"id": item_id, "items": items}

    if item_id == "affect":
        fields = {
            "affect_layers": payload.get("affect_layers"),
            "understanding": payload.get("understanding"),
            "expression": payload.get("expression"),
            "concerns": _field_values(payload.get("concerns"), "content"),
        }
        return {"id": item_id, **{k: v for k, v in fields.items() if v}}

    return None


def _compact_recalled(item: dict) -> dict:
    facts = _as_dict(item.get("facts"))
    sources = facts.get("sources")
    source = _as_dict(sources[0]) if isinstance(sources, list) and sources else {}

    at = _first_text(
        source.get("source_at"),
        facts.get("occurred_at"),
        facts.get("valid_from"),
        facts.get("created_at"),
    )
    who = _first_text(source.get("speaker_person_id"), facts.get("speaker_person_id"))
    listed = facts.get("artifact_paths")
    paths = [p for p in listed if _first_text(p)] if isinstance(listed, list) else []
    path = _first_text(facts.get("path"))
    if path and path not in paths:
        paths.append(path)

    compact = {
        "id": item.get("id"),
        "basis": item.get("basis", "inferred"),
        "text": item.get("text", ""),
    }
    optional = {"at": at, "who": who, "artifact_paths": paths}
    compact.update({k: v for k, v in optional.items() if v})
    return compact


def _field_values(entries: object, key: str) -> list:
    """Collect the truthy ``key`` values of the dicts in ``entries``."""
    if not isinstance(entries, list):
        return []
    return [e[key] for e in entries if isinstance(e, dict) and e.get(key)]


def _first_text(*values: object) -> str | None:
    return next((v for v in values if isinstance(v, str) and v), None)


def _as_dict(value: object) -> dict:
    return value if isinstance(value, dict) else {}


def _prune_deep_json(text: str) -> str:
    """Empty deeply nested containers without discarding their shallow siblings."""
    # Even an array of singletons needs two characters per level. A short
    # header therefore cannot reach this depth.
    cutoff = _HEADER_MAX_CHARS // 2
    parts = []
    depth = start = 0
    quoted = False
    for token in re.finditer(r'\\.|["{}\[\]]', text):
        char = token[0]
        if char == '"':
            quoted = not quoted
        elif not quoted and char in ("{", "["):
            depth += 1
            if depth == cutoff:
                parts.append(text[start:token.end()])
        elif not quoted and char in ("}", "]"):
            if depth == cutoff:
                start = token.start()
            depth -= 1
    if depth or quoted:
        return ""  # Unclosed input belongs on the plain-text path.
    parts.append(text[start:])
    return "".join(parts)


def _json_number(token: str) -> int | float | str:
    """Retain the spelling of numbers outside Python's conversion limits."""
    if "." in token or "e" in token.lower():
        value = float(token)
        return token if abs(value) == float("inf") else value
    try:
        return int(token)
    except ValueError:
        return token


def _load_json_object(text: object) -> dict | None:
    if not isinstance(text, str):
        return None
    try:
        payload = json.loads(
            text, parse_int=_json_number, parse_float=_json_number, parse_constant=str
        )
    except ValueError:
        return None
    return payload if isinstance(payload, dict) else None


# --- excerpt_oversized_item ---------------------------------------------------


def excerpt_oversized_item(
    item: dict,
    query: str = "",
    *,
    max_chars: int = AUTO_ITEM_MAX_CHARS,
    exempt_ids: frozenset[str] = frozenset(),
    note_template: str = "... [excerpted; id={id}]",
) -> dict:
    """Bound ``item["text"]``, keeping the part that best matches ``query``.

    Items that need no work are returned as is. Otherwise the result is a shallow
    copy with a shorter text and ``facts["truncated"]`` set. A JSON object stays
    valid JSON and gets no note; plain text gets ``note_template`` appended, and
    neither the note nor the leading "..." counts toward ``max_chars``.
    """
    text = item.get("text")
    if max_chars <= 0 or item.get("id") in exempt_ids or not isinstance(text, str):
        return item
    if len(text) <= max_chars:
        return item

    terms = _query_terms(query)
    excerpt = None
    if text.lstrip().startswith("{"):
        try:
            excerpt = _excerpt_json_object(text, terms, max_chars)
        except RecursionError:
            # Both the JSON codec and the recursive fitter can run out of stack.
            excerpt = _excerpt_json_object(_prune_deep_json(text), terms, max_chars)
    if excerpt is None:
        excerpt, _ = _excerpt_text(text, terms, max(_MIN_BODY_BUDGET, max_chars))
        if note_template:
            excerpt += note_template.format(id=item.get("id") or "")

    facts = {**_as_dict(item.get("facts")), "truncated": True}
    return {**item, "text": excerpt, "facts": facts}


def _fold(text: str) -> str:
    """Lowercase without changing length, so offsets map back to ``text``."""
    # U+0130 is the only character whose lowercase form is longer than itself.
    return text.replace("\u0130", "i").lower()


def _query_terms(query: str) -> list[str]:
    return list(dict.fromkeys(_TERM_RE.findall(_fold(query))))


def _is_boundary(text: str, pos: int) -> bool:
    """Tell whether cutting ``text`` at ``pos`` leaves words whole."""
    if pos <= 0 or pos >= len(text):
        return True
    before = text[pos - 1]
    return before.isspace() or text[pos].isspace() or before in _WIDE_PUNCTUATION


def _excerpt_text(text: str, terms: list[str], budget: int) -> tuple[str, bool]:
    """Cut a window of at most ``budget`` chars around the earliest term match.

    Returns the window, led by "..." when it starts late, and whether text
    remains after it.
    """
    folded = _fold(text)
    hits = [(folded.find(term), len(term)) for term in terms if term in folded]
    if not hits:
        # Unspaced non-ASCII queries (e.g. a full CJK question sentence) rarely appear verbatim;
        # fall back to 2-char overlapping spans only when no full query term matched.
        bigrams = [
            term[i : i + 2]
            for term in terms
            if len(term) > 2 and not term.isascii()
            for i in range(len(term) - 1)
        ]
        hits = [(folded.find(bg), len(bg)) for bg in dict.fromkeys(bigrams) if bg in folded]
    match_start, match_len = min(hits, default=(0, 0))

    start = 0
    if match_start > int(budget * 0.65):
        # Give up leading context before cutting through a long matching term.
        start = match_start - min(budget // 3, max(0, budget - match_len))
        latest = min(start + _START_SNAP_CHARS, match_start)
        snaps = (p for p in range(start, latest + 1) if _is_boundary(text, p))
        start = next(snaps, start)

    end = min(len(text), start + budget)
    # Never snap back past the match, nor give up most of a small window.
    earliest = max(
        end - min(_END_SNAP_CHARS, budget * 3 // 5),
        min(match_start + match_len, end),
    )
    snaps = (p for p in range(end, earliest - 1, -1) if _is_boundary(text, p))
    end = next(snaps, end)

    window = text[start:end].rstrip()
    if start > 0:
        window = "..." + window.lstrip()
    return window, end < len(text)


def _excerpt_json_object(text: str, terms: list[str], max_chars: int) -> str | None:
    """Shrink a JSON object to a valid, compact one; None if not an object."""
    payload = _load_json_object(text)
    if payload is None:
        return None

    ceiling = max_chars + _HEADER_OVERFLOW_CHARS
    headers = {}
    header_size = 1  # braces, less the final comma counted with each entry
    for key in _HEADER_KEYS:
        if key in payload:
            entry_size = len(_dumps({key: payload[key]})) - 1
            fits = header_size + entry_size <= ceiling
            if entry_size <= _HEADER_MAX_CHARS and fits:
                headers[key] = payload[key]
                header_size += entry_size

    limit = max_chars
    if headers:
        # Headers alone may fill max_chars; still leave room for some substance,
        # but only while the result stays shorter than the original.
        wanted = header_size + min(_MIN_ENTRY_CHARS, max_chars // 2)
        limit = max(max_chars, min(wanted, ceiling, len(text) - 1))

    rest = {k: v for k, v in payload.items() if k not in headers}
    fitted = _fit_json(rest, limit - header_size + 1, terms)
    if fitted is not _DROPPED:
        headers.update(fitted)
    return _dumps({k: headers[k] for k in payload if k in headers})


def _dumps(value: object) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def _fit_json(value: object, budget: int, terms: list[str]) -> object:
    """Shrink ``value`` until its compact JSON fits ``budget``, or _DROPPED."""
    if len(_dumps(value)) <= budget:
        return value
    if isinstance(value, str):
        return _fit_string(value, budget, terms)
    if isinstance(value, dict):
        keys = list(value)
        kept = _fit_entries(keys, list(value.values()), budget, terms)
        return {keys[i]: v for i, v in kept} or _DROPPED
    if isinstance(value, list):
        kept = _fit_entries(None, value, budget, terms)
        return [v for _, v in kept] or _DROPPED
    return _DROPPED


def _fit_string(text: str, budget: int, terms: list[str]) -> object:
    room = budget - 8  # two quotes and up to two "..." marks
    while room >= _MIN_STRING_CHARS:
        excerpt, more = _excerpt_text(text, terms, room)
        if more:
            excerpt += "..."
        size = len(_dumps(excerpt))
        if size <= budget:
            return excerpt
        room = room * budget // size  # escapes made it longer; scale down
    return _DROPPED


def _fit_entries(
    keys: list[str] | None, values: list, budget: int, terms: list[str]
) -> list[tuple[int, object]]:
    """Choose and shrink container entries to fit ``budget``.

    Returns (index, value) pairs in original order. Entries matching the most
    query terms are chosen first, then body fields, then earlier entries. Short
    entries stay whole, and long ones share the remaining space evenly.
    """
    dumped = [_dumps(value) for value in values]
    labels = [""] * len(values) if keys is None else [_dumps(k) + ":" for k in keys]

    def rank(i: int) -> tuple[int, bool, int]:
        haystack = _fold(labels[i] + dumped[i])
        hits = sum(term in haystack for term in terms)
        return -hits, keys is not None and keys[i] not in _BODY_KEYS, i

    floor = min(_MIN_ENTRY_CHARS, budget // 2)
    left = budget - 1  # brackets, less the comma the last entry does not need
    chosen = []
    for i in sorted(range(len(values)), key=rank):
        need = len(labels[i]) + 1 + min(len(dumped[i]), floor)
        if need <= left:
            chosen.append(i)
            left -= need

    left = budget - 1 - sum(len(labels[i]) + 1 for i in chosen)
    kept = {}
    for done, i in enumerate(sorted(chosen, key=lambda i: len(dumped[i]))):
        fitted = _fit_json(values[i], left // (len(chosen) - done), terms)
        if fitted is not _DROPPED:
            kept[i] = fitted
            left -= len(_dumps(fitted))
    return [(i, kept[i]) for i in sorted(kept)]


# --- prioritize_admitted_items ------------------------------------------------


def prioritize_admitted_items(
    items: list[dict],
    admitted_ids: set[str] | frozenset[str],
    lead_standing_ids: set[str] | frozenset[str],
) -> list[dict]:
    """Order items as lead standing, then admitted, then the rest (stable)."""

    def tier(item: dict) -> int:
        item_id = item.get("id")
        if item_id in lead_standing_ids:
            return 0
        if str(item_id or "").startswith("replied-share:"):
            return 0
        return 1 if item_id in admitted_ids else 2

    return sorted(items, key=tier)
