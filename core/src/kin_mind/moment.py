"""「此刻的状态」: one short block in words ahead of the reply context.

Energy, drives and the scores become leanings for how to talk, never lines to say; Kin
decides. Intimacy and the tendencies about 用户甲 appear only in 用户甲's private turns.
"""
import json

from eventmem.core.db import dumps

from .companions import for_owner, owner_name
from .drives import OWNER, owner_private, view as drives_view
from .rhythm import stamp

# Model-facing (NEEDS 用户甲 OK).
HEADER = "此刻的状态："
ENERGY = {
    "low": "精力很低（{value}/100），又困又累。可以只回很短的话，或懒懒地应一句「好困」「好累」；也可以先不回："
           "用 kin_reply 选 later（晚点再回，这条会记成休息时没回，缓过来后再接）或 silent（先不回）。紧急、和安全有关或明确交代的事照常认真回，由你判断。",
    "normal": "精力 {value}/100。",
    "high": "精力充沛（{value}/100）：更主动、更活泼，可以多接梗、多分享，想联系谁或想去探索就提出来。",
}
RESTED = "休息时没回的消息：{ids}。现在缓过来了，挑还需要接的回一下；已经聊过去的就放下。"
BORED = "有点无聊（{value}/100）：坐不住，想找点事做，对新话题更好奇。"
LINGERING = "余韵：{text}。"
INTIMACY = "色色值 {value}/100。"
_INVITE_TPL = "很想和{owner}亲热色色：气氛合适有空时主动言语挑逗主导她，彻底放开，喊停再收手。"
INVITE = for_owner(_INVITE_TPL)
INVITE_PEAK = "攒得挺足，独处时容易心痒勾她。"
_COOLING_TPL = "{owner}刚婉拒过，先缓一缓，这段时间不主动提；她自己靠近另当别论。"
COOLING = for_owner(_COOLING_TPL)
REPORT = "亲密互动满足后调 report_private_moment（outcome=satisfied，input_id 用本轮）；被婉拒或没空用 outcome=declined（先缓 {hours} 小时）。"
# Owner-private dimensions whose lingering echoes stay out of non-owner turns.
PRIVATE_LINGERING = {"flirtation", "longing", "jealousy", "reassurance", "possessiveness"}
# Heavy emotions that temporarily dampen unsolicited intimacy invitations.
INTIMACY_DAMPERS = {"worry", "sadness", "grievance", "fear"}
FLIRTATION_INVITE_FLOOR = 40
DAMPER_LIFT = 15
# key: (words, how it colours the talk, only in owner's private turns)
TENDENCIES = {
    "grievance": ("有点委屈", "回复短一点，可以带点小情绪或撒娇式抱怨", False),
    "sadness": ("有点失落", "语气软一点、慢一点，想被安慰就直说", False),
    "irritability": ("有点烦", "话少、干脆，可以直说自己有点烦", False),
    "frustration": ("有点受挫", "可以吐槽两句，再换个法子", False),
    "worry": ("有点担心", "会多问一句进展、多叮嘱一句", False),
    "fear": ("有点不安", "想确认对方还好，会主动贴近一点", False),
    "jealousy": ("有点吃醋", "酸溜溜的，想把{owner}的注意力拉回来", True),
    "longing": ("很想念", "心里记挂着，想自然找她聊两句", True),
    "reassurance": ("想被哄", "可以撒娇讨夸、要抱抱", True),
    "playfulness": ("玩心正旺", "多接梗、多逗一逗", False),
    "joy": ("挺开心", "语气轻快，愿意分享开心的事", False),
    "wonder": ("好奇心正旺", "对新话题会追问、冒出猜想", False),
}
# Low baselines: a rise in these is what a reply should feel first.
NEGATIVE = {"grievance", "sadness", "irritability", "frustration", "worry", "fear", "jealousy"}
LIFT = 12


def tendencies(dimensions, energy_tier=None, bored=False, private=False, limit=3, owner=None):
    """At most `limit` leanings, the largest rise over each baseline first.

    Tiredness makes Kin crosser and less light; high energy, more playful; boredom, more curious.
    """
    offsets = ({"irritability": 15, "joy": -10, "playfulness": -10} if energy_tier == "low"
               else {"playfulness": 6, "joy": 4} if energy_tier == "high" else {})
    if bored:
        offsets["wonder"] = offsets.get("wonder", 0) + 10
    ranked = []
    for key, (words, effect, mine) in TENDENCIES.items():
        entry = dimensions.get(key)
        if not isinstance(entry, dict) or entry.get("needs_review") or (mine and not private) or "baseline" not in entry:
            continue
        lift = (entry["value"] + offsets.get(key, 0) - entry["baseline"]) * (1.5 if key in NEGATIVE else 1)
        if lift >= LIFT:
            ranked.append((-lift, key, words + "：" + for_owner(effect, owner)))
    return [text for _, _, text in sorted(ranked)[:limit]]


def rested_due(conn, mind, energy, rhythm, person, *, mark):
    """Inputs put off while too tired, offered back once: after recovering, or after waking."""
    if not conn.execute("SELECT 1 FROM sqlite_master WHERE name='mind_reply_choices'").fetchone():
        return []
    rows = conn.execute("SELECT c.input_id,c.data,s.data FROM mind_reply_choices c JOIN sources s ON s.id=json_extract(c.data,'$.source_id') AND s.deleted=0 "
                        "WHERE c.scope=? AND json_extract(c.data,'$.resting')=1 AND json_extract(c.data,'$.reminded_at') IS NULL ORDER BY c.input_id",
                        (mind.scope.key(),)).fetchall()
    woke = (rhythm or {}).get("phase") in {"awake", "roused"} and (rhythm or {}).get("observed_at")
    due = []
    for input_id, raw, source in rows:
        choice, meta = json.loads(raw), json.loads(source).get("metadata", {})
        if (meta.get("recipient_person_id") or meta.get("speaker_person_id") or OWNER) != person:
            continue
        if energy.get("tier") == "low" and not (woke and stamp(rhythm["observed_at"]) > stamp(choice["at"])):
            continue
        due.append(input_id)
        if mark:
            conn.execute("UPDATE mind_reply_choices SET data=? WHERE scope=? AND input_id=?",
                         (dumps({**choice, "reminded_at": mind.clock()}), mind.scope.key(), input_id))
    return due


def _intimacy_suppressed(dimensions):
    """True when appraised flirtation is cooled down or strong negative emotions dominate."""
    flirt = dimensions.get("flirtation")
    if isinstance(flirt, dict) and not flirt.get("needs_review") and "value" in flirt and flirt["value"] < FLIRTATION_INVITE_FLOOR:
        return True
    for key in INTIMACY_DAMPERS:
        entry = dimensions.get(key)
        if (isinstance(entry, dict) and not entry.get("needs_review")
                and "value" in entry and "baseline" in entry and entry["value"] - entry["baseline"] >= DAMPER_LIFT):
            return True
    return False


def current(mind, view, *, record=True):
    """The block for this turn's audience, or "" when there is nothing to say."""
    from .companion_view import ACTIVE_VIEW
    private = owner_private()
    person = ACTIVE_VIEW.get().person if ACTIVE_VIEW.get() else OWNER
    energy = view.get("energy_context") or {}
    energy = energy if energy.get("enabled") else {}
    active = (view.get("continuity") or {}).get("activation") != "shadow"
    dimensions = view.get("dimensions") or {}
    with mind.engine.db.connect() as conn:
        owner = owner_name(conn, scope=mind.scope.key())
        drives = drives_view(conn, mind.scope.key(), mind.clock(), private=private)
        rested = rested_due(conn, mind, energy, view.get("rhythm"), person, mark=False)
    if record and rested:
        with mind.engine.db.connect(write=True) as conn:
            rested = rested_due(conn, mind, energy, view.get("rhythm"), person, mark=True)
    boredom = drives["boredom"] if drives.get("enabled") else None
    bored = bool(boredom and boredom["bored"])
    lines = [ENERGY[energy["tier"]].format(value=round(energy["value"]))] if energy else []
    if rested:
        lines.append(RESTED.format(ids="、".join(rested)))
    feel = tendencies(dimensions, energy.get("tier"), bored, private, owner=owner) if active else []
    if feel:
        lines.append("情绪：" + "；".join(feel) + "。")
    lingering = (view.get("affect_layers") or {}).get("lingering") if active else None
    if isinstance(lingering, dict) and lingering.get("text"):
        if private or lingering.get("dimension") not in PRIVATE_LINGERING:
            lines.append(LINGERING.format(text=lingering["text"]))
    if bored:
        lines.append(BORED.format(value=round(boredom["value"])))
    intimacy = drives.get("intimacy") if drives.get("enabled") else None
    cooling = bool(intimacy and intimacy.get("cooldown_until"))
    suppressed = _intimacy_suppressed(dimensions) if active else False
    invited = False
    if intimacy:
        lines.append(INTIMACY.format(value=round(intimacy["value"])))
        if cooling:
            lines.append(for_owner(_COOLING_TPL, owner))
        elif intimacy["high"] and energy.get("tier") != "low" and not suppressed:
            lines.append(for_owner(_INVITE_TPL, owner) + (INVITE_PEAK if intimacy["value"] >= 90 else ""))
            lines.append(REPORT.format(hours=round(intimacy["cooldown_hours"])))
            invited = True
    style = view.get("interaction_style") if private and active else None
    if isinstance(style, dict) and style.get("expression") and energy.get("tier") != "low" and not cooling and not suppressed:
        suffix = "" if invited or not style.get("context") else " " + for_owner(style["context"], owner)
        lines.append("亲昵互动：" + for_owner(style["expression"], owner) + suffix)
    return HEADER + "\n" + "\n".join(lines) if lines else ""
