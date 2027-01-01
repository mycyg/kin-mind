"""What an explicit erase takes out of the mind's own layers.

`Engine.delete` removes the records and sources and writes their tombstones; that table is the
deletion fact, and nothing else is kept to record one. Everything the mind built from those
records keeps a copy of their words somewhere of its own: the event graph, the state document
and every revision of it, the wishes moved to their archive, plans, appraisals, compressed
context. This module is the one place those layers are named, and the erase runs it inside the
delete's own transaction — except the state history, whose rows are rewritten by a job in
batches to keep the write transactions short.

The rule is the same everywhere. An entry that cites erased material — a wish, a concern, a
graph finding, an appraisal's proposal — loses its words (`ERASED`) and the erased references
become bare tombstone references, which never verify again, so the entry reads as needing
review. Its identity, status and revision stay: an erase takes text out, it does not decide
anything on Kin's behalf. A graph node that still stands on other evidence, and is not a
model-written claim, only loses the erased references.

Managed archives are scrubbed by the same job. Restoring a separately kept older copy
also passes through the history walk before any of its words can return.
"""
from __future__ import annotations

import json
import re
import sqlite3
import uuid
from pathlib import Path

from eventmem.core.db import Conflict, dumps

ERASED = "[已删除]"
# Keys whose value is words somebody wrote. Everything else — ids, states, times, kinds,
# numbers — is left as it was, so structure and history stay readable.
TEXT_KEYS = frozenset({
    "content", "topic", "reason", "completion", "meaning", "goal", "motivation", "query", "title",
    "applicable_when", "steps", "success_criteria", "counterexamples", "text", "summary",
    "statement", "name", "aliases", "style", "note", "notes", "quote", "narrative", "description",
    "excerpt", "detail", "message", "conclusions", "pending", "corrections", "unresolved",
    "preview", "question", "answer", "condition", "explanation", "claim", "prediction",
    "evidence_text", "locator_text", "rationale", "interpretation", "body",
    # Free text of the structured models that was missing here (CR5-MM-01): a sharing decision's
    # condition, a next move's alternative, a finding's suggested share, a trait episode's
    # distinction, an expression's stance, a session advice's recheck condition.
    "reconsider_when", "alternative", "suggested_share", "actionable_work", "why_distinct", "stance", "recheckCondition",
    # An exploration's brief is the wish's words, copied into its run.
    "selected_brief", "partial_findings",
    # A contact draft's text as its attempt row keeps it, for a send of unknown outcome (CL6D-MM-01).
    "text_excerpt",
    # Exploration / trait / reply-review / rhythm / person-impression free-text fields that also carry copied words.
    "snippet", "response_excerpt", "citation_title", "semantic_note", "public_text", "remainder_owed",
    "current_activity", "enjoyment", "reply_text", "recall_hint", "topic_key", "rendered",
    "suggested_text", "suggested_recall_hint", "previous_text",
    # WeChat archive event/message/file free-text fields.
    "progress_note", "continuity_reason", "latest_progress",
    "change_note", "event_key", "display_name", "conv_name", "sender_name",
    "file_name", "file_path", "local_path", "media_summary",
})
# Keys whose value is a list of such words: each string goes, and a structured item keeps its ids
# (a session advice's findings are records with a source id; an exploration's are sentences).
TEXT_LISTS = frozenset({
    "findings", "gaps", "unverified_claims", "open_questions", "advisory", "downstream", "remaining", "step_remaining", "review_gaps", "grounds",
    "avoid", "conditions_met", "preconditions", "queries", "bubbles", "topic_tags", "new_interests",
    "key_decisions", "open_items", "related_files", "participants", "conv_names", "quotes",
})
# Keys whose value maps names to words: every word goes, the names stay.
TEXT_MAPS = frozenset({"traits"})
# `action` is an enum in every command and free text in an owner request: only the second goes.
ENUM = re.compile(r"[a-z][a-z0-9_:-]{0,39}")
# Keys that hold either a code or an identifier, or words: a concern's `target`, a conflict's; a
# creation's `verification_gaps`, host codes beside the reviewer's own gaps; a graph edge's `role`,
# which the model writes in its own words where a message's `role` is `user` (CL6-MM-09). The
# words go.
CODE = re.compile(r"[a-z][a-z0-9_:.-]{0,79}")
CODED_TEXT = frozenset({"target", "role"})
CODED_LISTS = frozenset({"verification_gaps"})
# A conversation habit (habits.py) keeps 用户甲's own words -- the directions she named, the frequency
# she asked for -- as an entry's `value`, beside the evidence she said them in; a read of the habits
# and a proposal to change them repeat them as `preferences`. An entry that cites erased material
# loses its value's words with its reason, a proposal its preferences', and a read the preferences
# its erased entries gave it: a string goes, a list of them is emptied, a number or a switch stays
# (CL8-MM-01). Only a habit's: anywhere else a `value` is a number or an enum.
HABIT_ENTRY = frozenset({"value", "evidence", "reason", "at"})
HABIT_PREFERENCES = "preferences"
# `evaluated_sources` is everything an appraisal's model, or an executor's brief, was shown, recall-only
# sources included: a queue row or a run that names one of them erased loses every word the model or
# the executor wrote (CR5-MM-01). An enrichment row names the same for the memory its parent's model
# proposed, as `seed_sources` (CL6-MM-04). `evaluated_ids` is the rest of what an appraisal's model was
# shown -- the mind's state, methods, entries marked for review -- by the sources and records it names
# (CL6-MM-03).
REF_LISTS = ("evidence", "resolution_evidence", "refs", "evaluated_sources", "seed_sources")
ID_LISTS = ("runtime_source_ids", "evidence_ids", "source_ids", "record_ids", "input_ids", "result_ids", "member_ids",
            "evaluated_continuity", "evaluated_ids")
# A field copied from elsewhere names what it was written from beside it, as `<field>_evidence_ids`:
# an erase takes that field's words, and only that field's (CR5-MM-01).
FIELD_EVIDENCE = "_evidence_ids"
# A dict whose own `id` is a record or a source of the store is a copy of it: an excerpt the memory
# context labels by the record's id -- an event's `identity_evidence`, a topic candidate's `members`
# (memory.py) -- which a queue row keeps frozen for its retry, however much later that comes. It goes
# with the record, at the delete (CL7B-MM-03). Only the store's records and sources are ever erased
# (`db.NAMED`), so an `id` matches nothing but a copy of one: never a wish, a plan or a family (a
# graph node that projects a record takes its id, and names it in `record_ids` besides).
ID_KEYS = ("artifact_source_id", "source_id", "record_id", "id")
# A topic candidate copies a family of records, titled by one of them, and the store deletes the family
# with any of its members (`Engine.delete`): the copy goes with any member it shows (CL7B-MM-03).
MEMBER_LISTS = ("members",)
TOMBSTONE_KEYS = ("source_id", "record_id", "revision", "authority")
# Graph kinds whose words are a claim the model wrote from its evidence: they go whenever any of
# that evidence does. Other nodes keep their words while evidence of theirs remains.
CLAIM_KINDS = frozenset({"finding", "association"})
# Tables the graph, the history and the caches own, handled by name below; every other mind table
# with a `data` column gets the plain scrub.
SPECIAL = frozenset({"mind_events", "mind_graph_nodes", "mind_graph_edges", "mind_graph_revisions",
                     "mind_graph_commands", "mind_context_cache", "mind_judgment_cache",
                     "mind_semantic_cache", "mind_memory_config", "mind_memory_migrations",
                     "mind_context_deliveries", "mind_context_windows", "mind_event_digests",
                     # A deferred event route goes whole with what it names (event_deferrals).
                     "mind_event_deferrals", "mind_sealed_entries",
                     # Handled whole in _recall_rows: a mark goes with its item and with the message it cites.
                     "mind_recall_observations", "mind_recall_quiet", "mind_private_notes",
                     # Handled in _erase_person_impressions: cited items are deleted and affected persons marked dirty.
                     "mind_person_impressions", "mind_person_impression_items"})
# What was, or was about to be, put into a native window: a delivery (its body `text` and its
# `items`, which name what they rest on as `id`, `dependencies[].id` and the like) and a window's
# stored receipts (`text`, `rendered_text`, `index[].id`). Handled by name below (CR-MEM-02).
CONTEXT_TABLES = ("mind_context_deliveries", "mind_context_windows")
# What an erased delivery keeps: its identity, the hash of what it carried, where it was going and
# how far it got, so it can still be reconciled with the native history by marker and hash.
DELIVERY_KEPT = ("id", "session", "epoch", "event_id", "state", "kind", "marker", "native_item_id", "tokens",
                 "content_tokens", "overhead", "manifest_id", "prepared_at", "accepted_at", "native_at",
                 "historical", "needs_review", "evidence", "stale_reason")
# What relevance admission kept of a build (recall_admission): ids and numbers only, and a row that
# names anything the erase reached goes whole; so does every item vector kept for anything it reached.
# A quiet mark on an erased item goes with it; the plain scrub takes the rest of a mark's evidence and
# reason, as it does any row's.
RECALL_OBSERVATIONS = "mind_recall_observations"
RECALL_QUIET = "mind_recall_quiet"
RECALL_VECTORS = "mind_recall_vectors"
# Derived caches: a row that names erased material, or a graph item the erase took words from,
# goes whole. Rebuilding one costs a model call; keeping one keeps the words.
CACHES = ("mind_context_cache", "mind_semantic_cache")
# A cached semantic answer is served only in the generation it was asked in, and a delete moves the
# generation on (`Engine.delete`): none cached before it is served again, so at a delete every one
# goes, whatever it names -- one asked about something that names no source, the conversation habits,
# may repeat what the deleted message said (CL8-MM-01). The repair moves nothing on: its plan and its
# runs take only the ones that name what was erased, so a store with nothing left to erase plans nothing.
GENERATION_CACHES = frozenset({"mind_semantic_cache"})
# Where a conversation habit was set from what is erased: the habits and their history name it.
HABIT_TABLES = ("mind_conversation_habits", "mind_habit_revisions")
# The history rewrite's own progress, in the table every resumable migration of the mind uses.
HISTORY_MIGRATION = "history-erase"
# And what it has finished: every identifier whose rows no history holds words of any more — a
# pass with it completed, or no row named it — in one row that belongs to no scope, so a rerun
# of the same erase queues only what is still owed (CR-MEM-06).
HISTORY_CLEARED = "history-erase-cleared"
ALL_SCOPES = "*"
# One batch of the rewrite: this many rows at most, and about this many bytes of stored rows —
# a write transaction of a few hundred milliseconds, even for rows that are whole documents.
HISTORY_ROWS = 100
HISTORY_BYTES = 8 * 1024 * 1024


def cites(value, ids):
    """Whether this one dict rests on erased material, by its own references only. A receipt it
    keeps -- a wish's, a plan's, a trait's `decision_receipt` or `receipt`, the appraisal that wrote
    it -- says what that call's model read with its tools, and a committed entry does not go with
    what was only read: it goes with what it cites (decision 1, CL6E-MM-01). What a model read counts
    on the rows of its own process alone, `scrub_process`. A copy of an erased record, named by its own
    `id`, rests on it, and a topic candidate on each member it shows (CL7B-MM-03)."""
    # An activity pointer is a dependency of its surrounding words, rather than
    # evidence that its dream or reflection happened in the outside world.
    # This also reaches older registered bubbles that predate source_ids.
    activity = value.get("activity_ref")
    if isinstance(activity, dict) and activity.get("source_id") in ids:
        return True
    for key in ("references", "activity_refs"):
        references = value.get(key)
        if isinstance(references, list) and any(isinstance(ref, dict) and (
                ref.get("source_id") in ids or isinstance(ref.get("activity_ref"), dict)
                and ref["activity_ref"].get("source_id") in ids) for ref in references):
            return True
    for key in REF_LISTS:
        refs = value.get(key)
        if isinstance(refs, list) and any(isinstance(ref, dict) and (ref.get("source_id") in ids or ref.get("record_id") in ids)
                                          for ref in refs):
            return True
    for key in ID_LISTS:
        found = value.get(key)
        if isinstance(found, list) and any(isinstance(i, str) and i in ids for i in found):
            return True
    for key in MEMBER_LISTS:
        found = value.get(key)
        if isinstance(found, list) and any(isinstance(item, dict) and isinstance(item.get("id"), str) and item["id"] in ids
                                           for item in found):
            return True
    return any(value.get(key) in ids for key in ID_KEYS if isinstance(value.get(key), str))


# The rows of a model call's own process -- an appraisal's queue row, a contact draft's attempt, a
# daily review -- as against the mind's committed entries. Their words were written by a model that
# had its tool reads before it, and a row written before this release names those reads only in its
# receipts (CL6D-MM-01). Nowhere else: a wish, a plan, a trait keeps the receipt of the appraisal that
# wrote it and goes only with what it cites (CL6E-MM-01).
PROCESS_TABLES = frozenset({"mind_appraisals", "mind_contacts", "mind_daily_reviews", "mind_person_impression_runs"})
# Within such a row, the parts that keep a receipt of their own call: a proposal kept for reuse, an
# earlier attempt's rejected result.
PROCESS_PARTS = ("reuse", "rejected_results")


# Process rows that do not name what their model, or their executor, was shown besides what they
# cite -- the mind's state, methods, the dialogue a brief carried -- as every one a release before
# this one wrote does: an appraisal's queue row or a daily review of the model without
# `evaluated_ids` (CL6-MM-03), a draft's attempt without them (CL6D-MM-01), an exploration's run
# without `evaluated_sources`, a plan's run without `shown` (CR5-MM-02). No delete can tell whether
# one of them saw what it takes, so every delete takes their words, ids, states and receipts left as
# they are: a delete after one was written may have taken what it was shown, and one before -- made
# by a release that left the deleted words in the state and the layers a model was shown -- may have
# too (CL6D-MM-04). By table: the key that names what was shown, and the states of a row still at
# work, which is left to the code working it except in the repair, where nothing runs.
UNNAMED = {
    "mind_appraisals": ("evaluated_ids", frozenset({"running"})),
    "mind_daily_reviews": ("evaluated_ids", frozenset({"evaluating", "merging"})),
    "mind_contacts": ("evaluated_ids", frozenset({"drafting", "pending", "unconfirmed"})),
    "mind_explorations": ("evaluated_sources", frozenset({"running"})),
    "mind_plan_runs": ("shown", frozenset({"running", "unconfirmed"})),
    "mind_person_impression_runs": ("evaluated_ids", frozenset({"running"})),
}
# Written on such a row once it has been through: a later delete does not read it again.
UNNAMED_MARK = "unnamed_erased"
# The queue rows that are judged again, and what one keeps for its next attempt to take up instead
# of judging afresh: a stored proposal and its revalidation, and the memory context frozen for the
# retry. Without its words they would be taken up empty; without them the next attempt judges on what
# stands now, and names it (CL6D-MM-04).
REJUDGED = frozenset({"pending", "running", "batched", "needs-repair"})
TAKEN_UP = ("reuse", "tier", "revalidation", "frozen_memory_context")


def _afresh(data):
    """A queue row whose next attempt takes up nothing it kept: its stored proposal, revalidation
    and frozen context go, and a seed from its parent is refused, as a resume leaves one."""
    drop = [key for key in TAKEN_UP if key in data]
    seed = bool(data.get("seed_memory")) and not data.get("seed_rejected")
    if not drop and not seed:
        return data
    out = {key: value for key, value in data.items() if key not in drop}
    if seed:
        out["seed_rejected"] = True
    return out


def _unnamed(conn, table, counted, *, write=True, stopped=False):
    """The rows of `table` that do not name what they were shown (`UNNAMED`) without their words, and
    a queue row still to be judged also without what it kept to take up (`_afresh`). Returns how
    many changed that `counted` -- the rows the references already changed in this erase -- does not
    hold. A row at work is left to the code working it, unless `stopped`: the repair, while nothing
    runs. A row changed, here or by its references in this erase, is marked, so a later delete does
    not read it again; one with nothing to take is left as it is."""
    key, working = UNNAMED[table]
    changed = 0
    # By text, before anything is parsed: a row that names what it was shown carries the key, and
    # no release before this one wrote it anywhere in such a row. A row whose `evaluated_ids` was
    # compacted by maintenance (`evaluated_ids_compacted`) is treated as unnamed so deletion still
    # reaches any remaining derived prose.
    for row in conn.execute(
        f"SELECT rowid AS key,state,data FROM {table} WHERE (instr(data,?)=0 OR instr(data,?)>0) AND instr(data,?)=0",
        (f'"{key}"', '"evaluated_ids_compacted"', f'"{UNNAMED_MARK}"'),
    ).fetchall():
        if row["state"] in working and not stopped:
            continue
        try:
            data = json.loads(row["data"])
        except ValueError:
            continue
        if not isinstance(data, dict):
            continue
        # A daily review asked no model unless it keeps the receipt of one.
        new = data if table == "mind_daily_reviews" and "receipt" not in data else scrub(data, (), erase=True, receipts=False)
        if table == "mind_appraisals" and row["state"] in REJUDGED:
            new = _afresh(new)
        if new is data and row["key"] not in counted:
            continue
        if row["key"] not in counted:
            changed += 1
        if write:
            conn.execute(f"UPDATE {table} SET data=? WHERE rowid=?", (dumps({**new, UNNAMED_MARK: True}), row["key"]))
    return changed


def _receipt(key):
    return isinstance(key, str) and (key == "receipt" or key.endswith("_receipt"))


def _began(value, key=None):
    """The `tombstone_mark` the call behind the receipt `value[key]` began at, where `value` keeps
    one: beside that receipt (`seed_receipt`, `seed_tombstone_mark`), else the row's or the part's own."""
    for name in ([key[:-len("receipt")] + "tombstone_mark"] if key and key != "receipt" else []) + ["tombstone_mark"]:
        mark = value.get(name)
        if isinstance(mark, int) and not isinstance(mark, bool):
            return mark
    return None


def read_by(value, ids, after=None, inherited=None):
    """Whether a receipt `value` keeps at its own top level -- `receipt`, `seed_receipt`,
    `draft_receipt` -- says a tool returned any of `ids` to the model. `after(mark)`: those of `ids`
    deleted after `mark`. Given, a receipt counts only what was deleted after its call began (`_began`,
    else `inherited`, the mark of the row a part is in): what was deleted before, a tool could return
    only as a tombstone reference, with no words (CL6E-MM-02). The repair's reerase is the one erase
    that passes deletes so early; a row without a mark counts them all."""
    for key, item in value.items():
        if not (_receipt(key) and isinstance(item, (dict, list))):
            continue
        mark = _began(value, key) if after else None
        mark = inherited if mark is None else mark
        counted = ids if after is None or mark is None else after(mark)
        if any(i in counted for i in read_ids(item)):
            return True
    return False


def scrub_process(value, ids, *, after=None):
    """A process row (`PROCESS_TABLES`) with the words of everything resting on `ids` taken out: by
    its references, as `scrub` takes them, and by what its model read with its tools, as its own
    receipts say -- the whole row for the row's receipts, a stored proposal or a rejected result for
    theirs. What an earlier run already took out is left as it is (CL6D-MM-01, CL6E-MM-01).
    `after`: see `read_by`."""
    if not isinstance(value, dict):
        return scrub(value, ids)
    if read_by(value, ids, after):
        return scrub(value, ids, erase=True)
    row, out = _began(value), value
    for key in PROCESS_PARTS:
        part = value.get(key)
        if isinstance(part, dict) and read_by(part, ids, after, row):
            new = scrub(part, ids, erase=True)
        elif isinstance(part, list):
            new = [scrub(item, ids, erase=True) if isinstance(item, dict) and read_by(item, ids, after, row) else item
                   for item in part]
            new = part if all(a is b for a, b in zip(new, part)) else new
        else:
            continue
        if new is not part:
            out = {**out, key: new}
    return scrub(out, ids)


def _deleted_after(conn, ids):
    """`after(mark)` for `read_by`: those of `ids` deleted after `mark` -- tombstones are in the
    order of the deletes -- and any the store keeps no deletion fact for, as if deleted now."""
    ordered, stamps, found = sorted(i for i in ids if isinstance(i, str)), {}, {}
    for page in pages(conn, ordered, 500):
        stamps.update((row[0], row[1]) for row in conn.execute(
            "SELECT key,rowid FROM tombstones WHERE key IN (" + ",".join("?" * len(page)) + ")", page))

    def after(mark):
        if mark not in found:
            found[mark] = frozenset(i for i in ordered if stamps.get(i, mark + 1) > mark)
        return found[mark]
    return after


def _blank(value, ids=(), *, receipts=True):
    if isinstance(value, str):
        # What an earlier erase left is left as it is, the same object, so a second run of the
        # same erase changes nothing and can say so (CR-MEM-06).
        return value if not value or value == ERASED else ERASED
    if isinstance(value, list):
        if any(isinstance(item, dict) for item in value):
            # Structured items -- a plan's steps, with their ids, states and receipts -- stay, each
            # without its words: emptied, the plan would lose its steps, and every host call that
            # looks one up by id would fail on a plan whose evidence was deleted.
            return _blank_each(value, ids, receipts=receipts)
        return [] if value else value
    if isinstance(value, dict):
        return scrub(value, ids, erase=True, receipts=receipts)
    return value


def _blank_each(items, ids=(), *, receipts=True):
    out = [_blank(item, ids, receipts=receipts) if isinstance(item, str) else scrub(item, ids, erase=True, receipts=receipts) for item in items]
    return items if all(a is b for a, b in zip(out, items)) else out


def _blank_values(mapping, ids, *, receipts):
    out = {key: _blank(item, ids, receipts=receipts) if isinstance(item, str) else scrub(item, ids, erase=True, receipts=receipts) for key, item in mapping.items()}
    return mapping if all(out[key] is mapping[key] for key in mapping) else out


def _blank_words(items):
    out = [ERASED if isinstance(item, str) and item != ERASED and not CODE.fullmatch(item) else item for item in items]
    return items if all(a is b for a, b in zip(out, items)) else out


def _blank_keys(mapping, keys, ids, *, receipts):
    out = {key: _blank(item, ids, receipts=receipts) if key in keys else item for key, item in mapping.items()}
    return mapping if all(out[key] is mapping[key] for key in mapping) else out


def _habits_erased(value, ids):
    """The preferences a read of the habits has from its entries (`entries` beside them) that rest on `ids`."""
    entries = value.get("entries")
    if not isinstance(entries, dict):
        return frozenset()
    return frozenset(key for key, entry in entries.items() if isinstance(entry, dict) and cites(entry, ids))


def _field_cites(value, key, ids):
    found = value.get(key + FIELD_EVIDENCE)
    return isinstance(found, list) and any(isinstance(i, str) and i in ids for i in found)


def _tombstone(ref, ids):
    if isinstance(ref, dict) and (ref.get("source_id") in ids or ref.get("record_id") in ids):
        stone = {key: ref[key] for key in TOMBSTONE_KEYS if key in ref}
        stone["erased"] = True
        return ref if stone == ref else stone
    return ref


def scrub(value, ids, *, erase=False, receipts=True):
    """`value` with the words of everything resting on `ids` taken out. Unchanged parts are the
    same objects, so a caller can tell by identity whether anything moved. Idempotent, and local:
    a dict's result depends only on the dict itself and what it inherited, never on siblings.
    `receipts=False` leaves every receipt (`receipt`, `*_receipt`) as it is: what a call was, its
    tools by name, what they returned by id -- no words of anyone's."""
    if isinstance(value, list):
        out = [scrub(item, ids, erase=erase, receipts=receipts) for item in value]
        return value if all(a is b for a, b in zip(out, value)) else out
    if not isinstance(value, dict):
        return value
    deferred = value.get("kind") == "contact" and value.get("id") in ids
    deferred_choice = value.get("action") == "defer" and value.get("desire_id") in ids
    erase = erase or cites(value, ids - {value["id"]} if deferred else ids)
    # A deferred reply can depend on a recalled source independently of its input.
    lost_reason = deferred or deferred_choice or _field_cites(value, "reason", ids) or _field_cites(value, "content", ids)
    if value.get("action") == "defer" and (erase or lost_reason) and value.get("resting"):
        value = {**value, "resting": False}
    if (value.get("held_reply") or deferred and value.get("status") == "waiting") and (
            erase or lost_reason or _field_cites(value.get("contact_wait") or {}, "reason", ids)):
        value = {**value, "status": "abandoned"}
        value.pop("contact_wait", None)
        value.pop("held_reply", None)
    sensitive_file = erase and (value.get("sensitive") is True or ".kin-sensitive/" in str(value.get("path", "")))
    out, changed = {}, False
    for key, item in value.items():
        if not receipts and _receipt(key):
            new = item
        elif sensitive_file and key in {"path", "relative", "members", "display_name", "displayName", "original_name"}:
            changed = True
            continue
        elif key in {"artifacts", "delivery_artifacts"} and isinstance(item, list) and ids:
            # An isolated output inherits no sibling's inputs. A forced scrub has no
            # target ids, so it always follows the ordinary recursive branch below.
            new = [scrub(a, ids, erase=erase and not (isinstance(a, dict) and a.get("per_artifact_provenance") is True),
                         receipts=receipts) for a in item]
            new = item if all(a is b for a, b in zip(new, item)) else new
        elif erase and key in TEXT_KEYS:
            new = _blank(item, ids, receipts=receipts)
        elif _field_cites(value, key, ids) or (key + FIELD_EVIDENCE not in value and (
                deferred and key in ("reason", "content") or deferred_choice and key == "reason")):
            # A field copied from what was erased, whatever its shape: its words go.
            new = _blank(item, ids, receipts=receipts) if isinstance(item, str) else scrub(item, ids, erase=True, receipts=receipts)
        elif erase and key in TEXT_LISTS and isinstance(item, list):
            new = _blank_each(item, ids, receipts=receipts)
        elif erase and key in TEXT_MAPS and isinstance(item, dict):
            new = _blank_values(item, ids, receipts=receipts)
        elif erase and key == "action" and isinstance(item, str) and item != ERASED and not ENUM.fullmatch(item):
            new = ERASED
        elif erase and key in CODED_TEXT and isinstance(item, str) and item != ERASED and not CODE.fullmatch(item):
            new = ERASED
        elif erase and key in CODED_LISTS and isinstance(item, list):
            new = _blank_words(item)
        elif erase and key == "value" and HABIT_ENTRY <= value.keys():
            new = _blank(item, ids, receipts=receipts)
        elif key == HABIT_PREFERENCES and isinstance(item, dict) and (erase or _habits_erased(value, ids)):
            new = _blank_keys(item, item if erase else _habits_erased(value, ids), ids, receipts=receipts)
        elif key in REF_LISTS and isinstance(item, list):
            new = [_tombstone(ref, ids) for ref in item]
            new = item if all(a is b for a, b in zip(new, item)) else new
            new = scrub(new, ids, erase=erase, receipts=receipts) if new is item else new
        else:
            new = scrub(item, ids, erase=erase, receipts=receipts)
        changed = changed or new is not item
        out[key] = new
    return out if changed else value


def drop_deleted(conn, value, since=None, *, process=False):
    """`value` as it may be written now, inside the transaction that writes it: whatever it names
    that the store has deleted since it was read -- the tombstone is the deletion fact -- is taken
    out by this module's own rule, `scrub`, or `scrub_process` for a row of a model call's own
    process (`process`). Identities, states, error codes and usage stay. A value that names nothing
    deleted comes back as it is (CR4-MM-02, CR5-MM-01, CL6E-MM-01). `since`: the `tombstone_mark`
    taken before `value` was read, when there is one -- a delete before it had already taken its
    words out of all `value` was read from, so only the deletes after it count (`tombstoned_since`,
    CL6E-MM-02). What it names is read string by string (`named_in`), never from its JSON, where an
    escaped line break stands right before an id as a letter and hides it (CL8-FLOW-03)."""
    from eventmem.core.db import named_in

    erased = tombstoned_since(conn, named_in(value), since)
    if not erased:
        return value
    return scrub_process(value, frozenset(erased)) if process else scrub(value, frozenset(erased))


def pages(conn, values, size=200, *, reserved=0):
    if hasattr(conn, "getlimit"):
        size = min(size, conn.getlimit(sqlite3.SQLITE_LIMIT_VARIABLE_NUMBER) - reserved)
    if size <= 0:
        raise ValueError("Too few SQLite variables for query")
    for start in range(0, len(values), size):
        yield values[start:start + size]


def tombstoned(conn, ids):
    """Those of `ids` the store holds a deletion fact for."""
    ids, erased = sorted(set(ids)), set()
    for page in pages(conn, ids, 500):
        erased.update(row[0] for row in conn.execute(
            "SELECT key FROM tombstones WHERE key IN (" + ",".join("?" * len(page)) + ")", page))
    return erased


def held(conn, ids):
    """Those of `ids` the store holds now, as records or sources."""
    ids, found = sorted({i for i in ids if isinstance(i, str)}), set()
    for page in pages(conn, ids, 500):
        marks = ",".join("?" * len(page))
        found.update(row[0] for row in conn.execute(f"SELECT id FROM records WHERE deleted=0 AND id IN ({marks})", page))
        found.update(row[0] for row in conn.execute(f"SELECT id FROM sources WHERE deleted=0 AND id IN ({marks})", page))
    return found


def shown_ids(conn, value, since=None):
    """Every source and record `value` names that the store holds now: all a model shown `value`
    may have written from, beyond the references it is asked about -- the mind's state, methods,
    entries marked for review. What it wrote is committed and kept only while none of them has
    been deleted, and a queue row names them, so a delete finds its words (CL6-MM-03). `since`: the
    `tombstone_mark` taken before `value` was read -- then what was deleted after it is named too
    (`seen`), wherever in between the read and this the delete came (CL6E-MM-02). Read string by
    string, as `drop_deleted` reads (CL8-FLOW-03)."""
    from eventmem.core.db import named_in

    ids = named_in(value)
    return sorted(held(conn, ids) if since is None else seen(conn, ids, since))


def read_ids(receipt):
    """Every id a receipt says a tool returned to the model: `tool_calls[].ids`, as the host records
    a fork turn (boundaries.mjs `forkReceipt`), wherever the receipt carries one -- the call itself
    (`native_receipt`), and the other turns of the same attempt it keeps beside it: a schema, advice
    or sharing repair, an evidence compression, a light question (`reuse.revalidation`), and a
    stored proposal's own receipt. What a call returned was read, whether the proposal cites it or
    not, and whether the call then succeeded or not (CL6D-MM-01)."""
    found = []

    def walk(value):
        if isinstance(value, dict):
            for key, item in value.items():
                if key == "tool_calls" and isinstance(item, list):
                    for call in item:
                        for entry in (call.get("ids") if isinstance(call, dict) and isinstance(call.get("ids"), list) else ()):
                            identifier = entry.get("id") if isinstance(entry, dict) else entry
                            if isinstance(identifier, str) and identifier:
                                found.append(identifier)
                else:
                    walk(item)
        elif isinstance(value, list):
            for item in value:
                walk(item)

    walk(receipt)
    return list(dict.fromkeys(found))


def tool_read_ids(conn, receipt, since=None):
    """What a model read with its tools while it answered (`read_ids`), as far as the store knows
    it: held now, or deleted -- a deleted one must stop what was written from it, where it is
    checked. An id the store never held (a graph node, a plan, a wish) names nothing a delete could
    take, and where a derived source is stored it would read as one deleted: it is left out.
    Beside `shown_ids`, this is everything the model had before it (CL6D-MM-01). `since`: the
    `tombstone_mark` its attempt began at -- a tool that returned an id deleted before it returned
    a tombstone reference, no words, and that id is left out too (`seen`, CL6E-MM-02)."""
    return sorted(seen(conn, read_ids(receipt), since))


def reads_truncated(receipt):
    """Whether a receipt says a fork turn read more than it names: the host keeps 64 tool calls,
    1000 ids a call and 2000 a turn, and marks `truncated` a turn it cut or whose calls the owned
    ACP says it could not read whole (boundaries.mjs `forkReceipt`), wherever the receipt carries
    one. What was read past them is named nowhere, so no check by id can clear it; `deleted_since`
    can (CL6D-MM-01, CL6E-MM-04). A turn of the `legacy` assessment channel -- a turn in the main
    session itself, with its tools -- keeps no record of what they read at all: the same, from the
    first read."""
    def walk(value):
        if isinstance(value, dict):
            if value.get("channel") == "legacy" or (isinstance(value.get("tool_calls"), list) and value.get("truncated") is True):
                return True
            return any(walk(item) for item in value.values())
        if isinstance(value, list):
            return any(walk(item) for item in value)
        return False

    return walk(receipt)


def tombstone_mark(conn):
    """How far the deletion facts go now. Tombstones are only ever added, so their rows are in the
    order of the deletes: `deleted_since` this mark is what was deleted after it."""
    return conn.execute("SELECT COALESCE(MAX(rowid), 0) FROM tombstones").fetchone()[0]


def deleted_since(conn, mark):
    """Every source and record deleted after `mark` (`tombstone_mark`): all that a model which began
    after the mark may have read and no receipt names, once the receipt is `truncated`. Without a
    mark, every delete counts."""
    mark = mark if isinstance(mark, int) and not isinstance(mark, bool) else 0
    return {row[0] for row in conn.execute("SELECT key FROM tombstones WHERE rowid>?", (mark,))}


def tombstoned_since(conn, ids, mark):
    """Those of `ids` deleted after `mark` (`tombstone_mark`). What was deleted before a model began
    had had its words taken out of every layer it could read by the delete's own transaction: an id
    of it -- a tombstone reference left in the state, a tool's answer quoting one -- is all that
    could reach the model, and a check of what the model had before it counts only the deletes after
    its mark. The state keeps such references for good, so counting the earlier ones would refuse
    every answer after the first delete (CL6E-MM-02). Without a mark, every delete counts."""
    if not isinstance(mark, int) or isinstance(mark, bool):
        return tombstoned(conn, [i for i in ids if isinstance(i, str)])
    ids, erased = sorted({i for i in ids if isinstance(i, str)}), set()
    for page in pages(conn, ids, 500, reserved=1):
        erased.update(row[0] for row in conn.execute(
            "SELECT key FROM tombstones WHERE rowid>? AND key IN (" + ",".join("?" * len(page)) + ")", [mark, *page]))
    return erased


def seen(conn, ids, mark):
    """What of `ids` a model that began at `mark` may have had before it: what the store holds, and
    what was deleted after the mark (`tombstoned_since`). The rest it never had, or had as an id
    alone (CL6E-MM-02)."""
    ids = [i for i in ids if isinstance(i, str)]
    return held(conn, ids) | tombstoned_since(conn, ids, mark)


def drop_refs(value, ids):
    """A graph node that still stands on other evidence: only the erased references go."""
    out = dict(value)
    for key in REF_LISTS:
        if isinstance(out.get(key), list):
            out[key] = [ref for ref in out[key] if not (isinstance(ref, dict) and (ref.get("source_id") in ids or ref.get("record_id") in ids))]
    for key in ID_LISTS:
        if isinstance(out.get(key), list):
            out[key] = [i for i in out[key] if i not in ids]
    return out


def mentions(conn, table, ids, columns="rowid AS key,data", *, column="data"):
    """Rows of `table` whose `column` names any of `ids`, found by text before anything is
    parsed. Each row once, keyed by the first column asked for."""
    ids, found = sorted(ids), {}
    for page in pages(conn, ids, 200):
        where = " OR ".join(f"instr({column},?)>0" for _ in page)
        for row in conn.execute(f"SELECT {columns} FROM {table} WHERE {where}", page).fetchall():
            found.setdefault(row[0], row)
    return list(found.values())


def _tables(conn):
    rows = conn.execute("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'mind\\_%' ESCAPE '\\'").fetchall()
    found = []
    for (name,) in rows:
        if name in SPECIAL:
            continue
        if any(column[1] == "data" for column in conn.execute(f"PRAGMA table_info({name})")):
            found.append(name)
    return found


def _table(conn, name):
    return bool(conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (name,)).fetchone())


def legacy_reply_links(conn):
    """Recover old links from scoped input and desire identities, never from similar wording."""
    updates, review = {}, []
    if not _table(conn, "mind_reply_choices"):
        return updates, review
    inputs = _table(conn, "mind_reply_inputs")
    states = {}
    for key, scope, input_id, raw in conn.execute(
            "SELECT rowid,scope,input_id,data FROM mind_reply_choices WHERE json_valid(data) "
            "AND json_type(data,'$.reason_evidence_ids') IS NULL"):
        choice = json.loads(raw)
        linked = set()
        unresolved = False
        for target in (input_id, choice.get("merged_into")):
            if not target:
                continue
            source = choice.get("source_id") if target == input_id else None
            if not source and inputs:
                match = conn.execute("SELECT source_id FROM mind_reply_inputs WHERE scope=? AND id=?",
                                     (scope, target)).fetchone()
                source = match and match[0]
            if source:
                linked.update((target, source))
            else:
                unresolved = True
        if did := choice.get("desire_id"):
            if scope not in states:
                row = _table(conn, "mind_state") and conn.execute(
                    "SELECT data FROM mind_state WHERE scope=?", (scope,)).fetchone()
                states[scope] = json.loads(row[0]).get("desires", {}) if row else {}
            desire = states[scope].get(did, {})
            for item in (desire, desire.get("contact_wait") or {}):
                linked.update(item.get("reason_evidence_ids") or ())
        if unresolved or not linked:
            review.append({"scope": scope, "input_id": input_id})
        else:
            updates[key] = {**choice, "reason_evidence_ids": sorted(linked)}
    return updates, review


def _deferred_ids(conn, ids):
    """Legacy choices may carry the only link from a reason to its deferred desire."""
    if not _table(conn, "mind_reply_choices"):
        return set()
    choices = (json.loads(row["data"]) for row in mentions(conn, "mind_reply_choices", ids))
    return {choice["desire_id"] for choice in choices if choice.get("desire_id")
            and (cites(choice, ids) or _field_cites(choice, "reason", ids))}


def erase(conn, records, sources, at, *, write=True, again=False, stopped=False):
    """Every layer except the state history, inside the caller's transaction; the history is
    `queue_history`'s. Returns what was changed, by layer, as counts.

    Idempotent: what an earlier run of the same erase already took out is found and left alone —
    no new revision, no fresh timestamp, no cache dropped a second time — so a rerun changes
    nothing and returns nothing (CR-MEM-06). `again` is such a rerun, the repair's: when it
    changes nothing it records nothing either, where a delete always counts itself. `write=False`
    changes nothing at all, and returns what a run would change: the repair's dry run reads its
    plan from it. `stopped`: nothing runs meanwhile -- the repair -- so a process row at work is
    no longer at work. The process rows that do not name what they were shown are counted apart,
    as `unnamed:<table>` (CL6D-MM-04)."""
    ids = frozenset(records) | frozenset(sources)
    # A sealed entry that is, or rests on, what goes goes whole: its words were never in the store,
    # and nothing of it is left to open (sealed.py).
    from .sealed import erase as erase_sealed
    counts = {"sealed_entries": erase_sealed(conn, ids, write=write)}
    if ids:
        from .chronology import erase_temporal_facts
        from .embed_resilience import erase_vector_items
        from .memory_sleep import erase_sleep_records

        matches = "IN (SELECT value FROM json_each(:ids))"
        for table, purge, predicate in (
            ("mind_temporal_facts", erase_temporal_facts, f"source_id {matches}"),
            ("mind_vector_items", erase_vector_items, f"item_id {matches}"),
            ("mind_sleep_archive", erase_sleep_records,
             f"original_id {matches} OR EXISTS (SELECT 1 FROM json_each(source_ids_json) WHERE value {matches})"),
        ):
            if _table(conn, table):
                counts[table] = purge(conn, ids) if write else conn.execute(
                    f"SELECT COUNT(*) FROM {table} WHERE {predicate}", {"ids": json.dumps(list(ids))}
                ).fetchone()[0]
    from .judgment_cache import invalidate
    if not ids or not _table(conn, "mind_state"):
        if ids:
            counts["judgment_cache"] = invalidate(conn, ids, write=write)
            (counts["recall_observations"], counts["recall_quiet"],
             counts["recall_vectors"], counts["private_notes"]) = _recall_rows(conn, ids, ids, write=write)
        return {key: value for key, value in counts.items() if value}
    graph, touched, affected_events, erased_nodes = _graph(conn, ids, frozenset(records), at, write=write)
    links, _ = legacy_reply_links(conn)
    deferred = _deferred_ids(conn, ids)
    deferred.update(c["desire_id"] for c in links.values() if c.get("desire_id") and _field_cites(c, "reason", ids))
    touched = touched | deferred
    counts["graph"] = graph
    nodes, changed = set(), {}
    counts["mind_event_digests"] = _erase_digests(conn, ids, affected_events, erased_nodes, at, write=write)
    if _table(conn, "mind_event_deferrals"):
        from .event_deferrals import forget
        counts["mind_event_deferrals"] = forget(conn, ids, write=write)
    for table in _tables(conn):
        targets = ids | deferred if table == "mind_state" else ids
        counts[table] = _plain(conn, table, targets, nodes if table == "mind_memory_nodes" else None, write=write,
                               keys=changed.setdefault(table, set()), links=links if table == "mind_reply_choices" else None)
    if nodes and _table(conn, "mind_sleep_archive"):
        from .memory_sleep import erase_sleep_records
        if write:
            extra_sleep = erase_sleep_records(conn, nodes)
        else:
            matches = "IN (SELECT value FROM json_each(:ids))"
            extra_sleep = conn.execute(
                "SELECT COUNT(*) FROM mind_sleep_archive"
                " WHERE original_id IN (SELECT value FROM json_each(:nodes))"
                f" AND NOT (original_id {matches}"
                f" OR EXISTS (SELECT 1 FROM json_each(source_ids_json) WHERE value {matches}))",
                {"nodes": json.dumps(sorted(nodes)), "ids": json.dumps(list(ids))},
            ).fetchone()[0]
        if extra_sleep:
            counts["mind_sleep_archive"] = counts.get("mind_sleep_archive", 0) + extra_sleep
    all_erased_nodes = frozenset().union(*affected_events.values(), *erased_nodes.values()) if (affected_events or erased_nodes) else frozenset()
    if all_erased_nodes and _table(conn, "mind_isolation_archive"):
        counts["mind_isolation_archive"] = counts.get("mind_isolation_archive", 0) + _erase_isolation_archive(
            conn, ids, all_erased_nodes, changed.get("mind_isolation_archive", set()), write=write)
    for table in UNNAMED:
        if _table(conn, table):
            counts["unnamed:" + table] = _unnamed(conn, table, changed.get(table, set()), write=write, stopped=stopped)
    # The skip receipts and the main session's marks (memory_formation): a row that names an erased
    # source goes whole, and a mark goes with every source it named, its reason with it.
    from .memory_formation import erase as erase_formation
    counts["memory_formation"] = erase_formation(conn, ids, write=write)
    counts["mind_person_impression_items"] = _erase_person_impressions(conn, ids | touched | frozenset(nodes), at, write=write)
    # A cache that summarised a graph item the erase took words from holds those words too.
    for table in CACHES:
        every = table in GENERATION_CACHES and write and not again
        counts[table] = _drop_cache(conn, table, None if every else ids | touched, write=write)
    # So does everything rendered for a native window from any of them (CR-MEM-02).
    counts["context_receipts"] = _context_receipts(conn, ids | touched | frozenset(nodes), at, write=write)
    (counts["recall_observations"], counts["recall_quiet"],
     counts["recall_vectors"], counts["private_notes"]) = _recall_rows(
        conn, ids, ids | touched | frozenset(nodes), write=write)
    # And, where a conversation habit was set from any of them, what a release before this one rendered
    # from the habits: it names nothing they rest on (CL8-MM-01).
    rendered, compressed = _unnamed_habits(conn, _habit_scopes(conn, ids), ids | touched | frozenset(nodes),
                                           ids | touched, at, write=write)
    counts["context_receipts"] += rendered
    counts["mind_context_cache"] += compressed
    counts["judgment_cache"] = invalidate(conn, ids | touched, write=write)
    counts = {key: value for key, value in counts.items() if value}
    if write and (counts or not again):
        conn.execute("INSERT INTO metrics(name,value,created_at,data) VALUES('memory_erased',1,?,?)",
                     (at, dumps(counts)))
    return counts


def proposal_inputs(conn, scope, data):
    """Older evolution proposals named the originating appraisal instead of copying its inputs."""
    if "evidence_ids" in data or not data.get("job_id"):
        return data.get("evidence_ids", [])
    row = conn.execute("SELECT data FROM mind_appraisals WHERE scope=? AND id=?", (scope, data["job_id"])).fetchone()
    if not row:
        return None
    job = json.loads(row[0])
    refs = job.get("evaluated_sources") or []
    if any(ref.get("erased") for ref in refs):
        return None
    return sorted(set(job.get("evaluated_ids") or ()) | set(job.get("evidence_ids") or ())
                  | {ref[k] for ref in refs for k in ("record_id", "source_id")}) or None


def _plain(conn, table, ids, changed_ids=None, *, write=True, keys=None, links=None):
    changed, after = 0, None
    from .evidence_refs import TABLE as ORIGINALS
    from .evidence_refs import erase_kept
    if table == "mind_evolution_proposals":
        # Legacy rows may name only the parent job, which may already be scrubbed in this transaction.
        rows = conn.execute("SELECT rowid AS key,scope,data FROM mind_evolution_proposals").fetchall()
    else:
        rows = mentions(conn, table, ids, "rowid AS key,path,data" if table == ORIGINALS else "rowid AS key,data")
    if links:
        seen = {row["key"] for row in rows}
        rows.extend({"key": key} for key, choice in links.items() if key not in seen and _field_cites(choice, "reason", ids))
    for row in rows:
        if table == ORIGINALS and row["path"] == "":
            # A table's kept originals: what they keep of the erased goes whole (evidence_refs).
            try:
                left = erase_kept(json.loads(row["data"]), ids)
            except ValueError:
                continue
            if left is None:
                continue
            changed += 1
            if keys is not None:
                keys.add(row["key"])
            if write:
                if left:
                    conn.execute(f"UPDATE {table} SET data=? WHERE rowid=?", (dumps(left), row["key"]))
                else:
                    conn.execute(f"DELETE FROM {table} WHERE rowid=?", (row["key"],))
            continue
        try:
            data = links[row["key"]] if links and row["key"] in links else json.loads(row["data"])
        except ValueError:
            continue
        if table == "mind_evolution_proposals":
            if data.get("erased"):
                continue
            inputs = proposal_inputs(conn, row["scope"], data)
            if inputs is None or ids.intersection(inputs):
                new = {**scrub(data, ids, erase=True), "erased": True}
            else:
                new = scrub(data, ids)
        elif table in PROCESS_TABLES:
            # What a row's model read counts from where its call began (CL6E-MM-02).
            after = after or _deleted_after(conn, ids)
            new = scrub_process(data, ids, after=after)
        else:
            new = scrub(data, ids)
        if new is data:
            continue
        changed += 1
        if keys is not None:
            keys.add(row["key"])
        if changed_ids is not None and isinstance(data.get("id"), str):
            changed_ids.add(data["id"])
        if not write:
            continue
        conn.execute(f"UPDATE {table} SET data=? WHERE rowid=?", (dumps(new), row["key"]))
        if table == "mind_memory_nodes":
            from .memory import index_node
            index_node(conn, row["key"], new)
    return changed


def erased_delivery(value, at):
    """A delivery that rendered erased words: they go, from its body and from every item it
    carried; its identity, hash and state stay for reconciliation, and it is never sent again."""
    kept = {key: value[key] for key in DELIVERY_KEPT if key in value}
    items = [{key: item[key] for key in ("id", "revision", "depth") if key in item}
             for item in value.get("items") or [] if isinstance(item, dict)]
    return {**kept, "text": ERASED, "items": items, "erased_at": value.get("erased_at") or at}


def erased_receipt(value, at):
    """A window's stored receipt of the same kind: its rendered words go, its ids stay."""
    new = scrub(value, (), erase=True)
    if isinstance(value.get("rendered_text"), str) and value["rendered_text"]:
        new = {**new, "rendered_text": ERASED}
    return {**new, "erased_at": value.get("erased_at") or at}


def _context_receipts(conn, doomed, at, *, write=True):
    """Every delivery and stored window receipt that names erased material anywhere in what it
    rests on, by its real structure: `items[].id`, `items[].dependencies[].id`, a graph item's
    dependencies, a receipt's `index[].id`. Found by text, so no shape of reference is missed."""
    changed = 0
    if not doomed:
        return changed
    if _table(conn, "mind_context_deliveries"):
        for row in mentions(conn, "mind_context_deliveries", doomed, "rowid AS key,data"):
            value = json.loads(row["data"])
            if value.get("erased_at") and value.get("text") == ERASED:
                continue
            if write:
                conn.execute("UPDATE mind_context_deliveries SET data=? WHERE rowid=?",
                             (dumps(erased_delivery(value, at)), row["key"]))
            changed += 1
    if _table(conn, "mind_context_windows"):
        marks = sorted(doomed)
        for row in mentions(conn, "mind_context_windows", doomed, "rowid AS key,data"):
            value = json.loads(row["data"])
            receipts = value.get("receipts") or {}
            new = {key: (erased_receipt(receipt, at) if isinstance(receipt, dict) and not receipt.get("erased_at")
                         and any(mark in dumps(receipt) for mark in marks) else receipt)
                   for key, receipt in receipts.items()}
            if any(new[key] is not receipts[key] for key in receipts):
                if write:
                    conn.execute("UPDATE mind_context_windows SET data=? WHERE rowid=?",
                                 (dumps({**value, "receipts": new}), row["key"]))
                changed += sum(new[key] is not receipts[key] for key in receipts)
    return changed


def _references(value, ids):
    if isinstance(value, dict):
        return any(_references(item, ids) for item in value.values())
    if isinstance(value, list):
        return any(_references(item, ids) for item in value)
    return isinstance(value, str) and value in ids


def _recall_rows(conn, erased, doomed, *, write=True):
    """The admission observations naming anything the erase reached, the item vectors kept for it,
    the private notes resting on it, and the quiet marks on what it erased or resting on a message
    of 用户甲's it erased, as a conversation habit's preference goes with what it was said in: all go
    whole. Counts, as (observations, marks, vectors, private_notes)."""
    doomed = frozenset(doomed) | frozenset(erased)
    observations = marks = vectors = private_notes = 0
    if doomed and _table(conn, "mind_private_notes"):
        rows = []
        for row in mentions(conn, "mind_private_notes", doomed, "rowid AS key,id,data"):
            note = json.loads(row["data"])
            if any(_references(note.get(key), doomed) for key in ("evidence_ids", "source_ids", "rests_on")):
                rows.append(row)
        note_ids = {r["id"] for r in rows if isinstance(r["id"], str)}
        for row in rows if write else ():
            conn.execute("DELETE FROM mind_private_notes WHERE rowid=?", (row["key"],))
        private_notes = len(rows)
        if note_ids:
            doomed = doomed | note_ids
    if doomed and _table(conn, RECALL_OBSERVATIONS):
        rows = [row["key"] for row in mentions(conn, RECALL_OBSERVATIONS, doomed)
                if _references(json.loads(row["data"]), doomed)]
        for key in rows if write else ():
            conn.execute(f"DELETE FROM {RECALL_OBSERVATIONS} WHERE rowid=?", (key,))
        observations = len(rows)
    if doomed and _table(conn, RECALL_QUIET):
        # A mark names its item (including graph/memory nodes) and, when the main session set it,
        # the message it cites (`evidence`).
        rows = {row["key"] for row in mentions(conn, RECALL_QUIET, doomed)
                if _references(json.loads(row["data"]), doomed)}
        for page in pages(conn, sorted(doomed)):
            marks_ = ",".join("?" * len(page))
            rows.update(row[0] for row in conn.execute(
                f"SELECT rowid FROM {RECALL_QUIET} WHERE item_id IN ({marks_})", page))
        for key in rows if write else ():
            conn.execute(f"DELETE FROM {RECALL_QUIET} WHERE rowid=?", (key,))
        marks = len(rows)
    if doomed and _table(conn, RECALL_VECTORS):
        wanted = sorted(doomed)
        for page in pages(conn, wanted, 200):
            marks_ = ",".join("?" for _ in page)
            found = [row[0] for row in conn.execute(f"SELECT rowid FROM {RECALL_VECTORS} WHERE item_id IN ({marks_})", page)]
            for key in found if write else ():
                conn.execute(f"DELETE FROM {RECALL_VECTORS} WHERE rowid=?", (key,))
            vectors += len(found)
    return observations, marks, vectors, private_notes


def _erase_person_impressions(conn, doomed, at, *, write=True):
    """Delete any `mind_person_impression_items` rows citing anything in `doomed`, bump the
    affected person's revision, and mark them immediately dirty (`dirty=1, next_at=0`)."""
    if not doomed or not _table(conn, "mind_person_impression_items"):
        return 0
    matched_keys = []
    suggestions = []
    affected = set()
    for row in mentions(conn, "mind_person_impression_items", doomed, "rowid AS key,scope,person_id,data"):
        try:
            data = json.loads(row["data"]) if row["data"] else {}
        except ValueError:
            continue
        if not isinstance(data, dict):
            continue
        suggestion = data.get("pending_suggestion")
        if cites(data, doomed):
            matched_keys.append(row["key"])
        elif isinstance(suggestion, dict) and cites(suggestion, doomed):
            del data["pending_suggestion"]
            suggestions.append((dumps(data), row["key"]))
        else:
            continue
        affected.add((row["scope"], row["person_id"]))
    if not affected:
        return 0
    if write:
        conn.executemany(
            "UPDATE mind_person_impression_items SET revision=revision+1, data=? WHERE rowid=?", suggestions,
        )
        for key in matched_keys:
            conn.execute("DELETE FROM mind_person_impression_items WHERE rowid=?", (key,))
        if _table(conn, "mind_person_impressions"):
            for scope, person_id in sorted(affected):
                existing = conn.execute(
                    "SELECT data FROM mind_person_impressions WHERE scope=? AND person_id=?",
                    (scope, person_id),
                ).fetchone()
                if existing is not None:
                    try:
                        mdata = json.loads(existing["data"]) if existing["data"] else {}
                    except ValueError:
                        mdata = {}
                    mdata["erased_dirty"] = True
                    mdata["last_erased_at"] = at
                    conn.execute(
                        "UPDATE mind_person_impressions SET revision=revision+1, dirty=1, next_at=0.0, attempts=0, data=?"
                        " WHERE scope=? AND person_id=?",
                        (dumps(mdata), scope, person_id),
                    )
                else:
                    conn.execute(
                        "INSERT INTO mind_person_impressions VALUES(?,?,?,?,?,?,?,?,?)",
                        (scope, person_id, 1, 1, None, None, 0.0, 0, dumps({"erased_dirty": True, "last_erased_at": at})),
                    )
    return len(matched_keys) + len(suggestions)


def _drop_cache(conn, table, ids, *, write=True):
    """Compressed context and cached semantic answers are the same words in a model's
    phrasing, and derived: the rows that name what the erase touched go, whatever the sweep
    setting of the scope says -- every row, where `ids` is None."""
    if (ids is not None and not ids) or not _table(conn, table):
        return 0
    doomed = ([row[0] for row in conn.execute(f"SELECT rowid FROM {table}")] if ids is None
              else [row["key"] for row in mentions(conn, table, ids, "rowid AS key")])
    for key in doomed if write else ():
        conn.execute(f"DELETE FROM {table} WHERE rowid=?", (key,))
    return len(doomed)


def _habit_scopes(conn, ids):
    """The scopes whose conversation habits, now or in their history, were set from any of `ids`."""
    return frozenset(row[0] for table in HABIT_TABLES if _table(conn, table)
                     for row in mentions(conn, table, ids, "scope"))


def _unnamed_habits(conn, scopes, doomed, cached, at, *, write=True):
    """In `scopes`, what a release before this one rendered from the conversation habits holds her
    words and names nothing they rest on: every delivery and window receipt that shows them
    (`context.unnamed_habits`) is erased as `_context_receipts` erases one, every compression that
    may hold them (`context.unnamed_compression`) dropped. What names anything of `doomed` -- of
    `cached`, a compression -- is the id rule's, which comes first, so a dry run counts each once, as
    a run takes it. Returns the deliveries and receipts, and the compressions."""
    from .context import HABITS_ITEM, unnamed_compression, unnamed_habits

    def showing(table, needle=None):
        if not scopes or not _table(conn, table):
            return []
        return conn.execute(f"SELECT rowid AS key,data FROM {table} WHERE scope IN ({','.join('?' * len(scopes))})"
                            + (" AND instr(data,?)>0" if needle else ""), (*sorted(scopes), *([needle] if needle else []))).fetchall()

    def named(table, ids):
        return {row["key"] for row in mentions(conn, table, ids, "rowid AS key")} if ids else set()

    rendered = compressed = 0
    if found := showing("mind_context_deliveries", HABITS_ITEM):
        taken = named("mind_context_deliveries", doomed)
        for row in found:
            value = json.loads(row["data"])
            if row["key"] in taken or value.get("erased_at") and value.get("text") == ERASED or not unnamed_habits(value.get("items")):
                continue
            if write:
                conn.execute("UPDATE mind_context_deliveries SET data=? WHERE rowid=?",
                             (dumps(erased_delivery(value, at)), row["key"]))
            rendered += 1
    if found := showing("mind_context_windows", HABITS_ITEM):
        taken, marks = named("mind_context_windows", doomed), sorted(doomed)
        for row in found:
            value = json.loads(row["data"])
            receipts = value.get("receipts") or {}
            new = {key: (erased_receipt(receipt, at) if isinstance(receipt, dict) and not receipt.get("erased_at")
                         and unnamed_habits(receipt.get("index"))
                         and not (row["key"] in taken and any(mark in dumps(receipt) for mark in marks)) else receipt)
                   for key, receipt in receipts.items()}
            erased = sum(new[key] is not receipts[key] for key in receipts)
            if erased and write:
                conn.execute("UPDATE mind_context_windows SET data=? WHERE rowid=?",
                             (dumps({**value, "receipts": new}), row["key"]))
            rendered += erased
    if found := showing("mind_context_cache"):
        taken = named("mind_context_cache", cached)
        for row in found:
            try:
                value = json.loads(row["data"])
            except ValueError:
                continue
            if row["key"] in taken or not unnamed_compression(value):
                continue
            if write:
                conn.execute("DELETE FROM mind_context_cache WHERE rowid=?", (row["key"],))
            compressed += 1
    return rendered, compressed


def _digest_erased(state, raw):
    try:
        data = json.loads(raw or "{}")
    except ValueError:
        return False
    if state == "dirty" and data == {"dirty_reason": "erased-evidence"}:
        return True
    if state == "excluded" and not any(k in data for k in ("narrative", "conclusions", "pending", "corrections", "unresolved")):
        return True
    return False


def _erase_digests(conn, ids, affected_events, erased_nodes, at, *, write=True):
    """Clear narratives from every event digest touching erased evidence or erased graph nodes
    (including saved-experience-projection digests that carry no dependency rows)."""
    if not _table(conn, "mind_event_digests"):
        return 0
    from .lifecycle import ancestors, mark_dirty
    from .state import timestamp

    rows = {}
    all_affected = set(ids)
    for scope in affected_events.keys() | erased_nodes.keys():
        identifiers = affected_events.get(scope, ())
        targets = set(identifiers) | set(erased_nodes.get(scope, ()))
        all_affected.update(targets)
        if identifiers:
            targets.update(ancestors(conn, scope, identifiers))
        for page in pages(conn, sorted(targets), reserved=1):
            marks_ = ",".join("?" for _ in page)
            for row in conn.execute(
                f"SELECT scope,event_id,state,dirty_at,data FROM mind_event_digests WHERE scope=? AND event_id IN ({marks_})",
                (scope, *page),
            ).fetchall():
                rows[(row["scope"], row["event_id"])] = row
    if all_affected:
        for row in mentions(conn, "mind_event_digests", all_affected, "rowid AS key,scope,event_id,state,dirty_at,data"):
            rows[(row["scope"], row["event_id"])] = row
    # Also sweep any legacy digest already marked dirty for erased-evidence that still retained narrative words.
    for row in conn.execute(
        "SELECT scope,event_id,state,dirty_at,data FROM mind_event_digests "
        "WHERE json_extract(data,'$.dirty_reason')='erased-evidence'"
    ).fetchall():
        rows[(row["scope"], row["event_id"])] = row
    cleared = 0
    payload = dumps({"dirty_reason": "erased-evidence"})
    for (scope, event_id), row in rows.items():
        if _digest_erased(row["state"], row["data"]):
            continue
        cleared += 1
        if write:
            first = row["dirty_at"] if row["state"] in {"dirty", "refreshing"} else at
            due = min(timestamp(at).timestamp() + 30, timestamp(first).timestamp() + 300)
            conn.execute(
                "UPDATE mind_event_digests SET state='dirty',generation=generation+1,dirty_at=?,due_at=?,data=? "
                "WHERE scope=? AND event_id=?",
                (first, due, payload, scope, event_id),
            )
    if write:
        for scope, identifiers in affected_events.items():
            # Mark any active ancestor that did not yet have a digest row so it recomputes cleanly.
            missing = [anc for anc in ancestors(conn, scope, identifiers) if (scope, anc) not in rows]
            if missing:
                mark_dirty(conn, scope, missing, at, "erased-evidence")
    return cleared


def _erase_isolation_archive(conn, ids, node_ids, already_counted, *, write=True):
    changed = 0
    for page in pages(conn, sorted(node_ids)):
        marks_ = ",".join("?" for _ in page)
        for row in conn.execute(
            f"SELECT rowid AS key,data FROM mind_isolation_archive WHERE identifier IN ({marks_})", page
        ).fetchall():
            if row["key"] in already_counted:
                continue
            try:
                data = json.loads(row["data"])
            except ValueError:
                continue
            new = scrub(data, ids, erase=True)
            if new is data:
                continue
            changed += 1
            if write:
                conn.execute("UPDATE mind_isolation_archive SET data=? WHERE rowid=?", (dumps(new), row["key"]))
    return changed


def _graph(conn, ids, records, at, *, write=True):
    """The graph's own nodes and edges, every stored revision of them and every command that
    kept a `before` copy. Returns how many items changed, their identifiers, affected event ids by
    scope, and erased graph node ids by scope.

    An item an earlier erase already took the words out of still names the identifiers, in the
    tombstone references it keeps, so it is found again; it is changed only if its content or
    state would really change. Otherwise it keeps its revision, its time and its history, and it
    is not counted as touched, so nothing downstream of it is dropped or summarised again."""
    if not _table(conn, "mind_graph_nodes"):
        return 0, frozenset(), {}, {}
    from .graph import index_node

    touched = {}
    affected_events = {}
    erased_nodes = {}
    revisions = _table(conn, "mind_graph_revisions")
    search = _table(conn, "mind_graph_search")
    identity = _table(conn, "mind_graph_identity")
    for table, edge in (("mind_graph_nodes", False), ("mind_graph_edges", True)):
        if edge and not _table(conn, table):
            continue
        for row in mentions(conn, table, ids, "id,scope,revision,state,data"):
            value = json.loads(row["data"])
            if not cites(value, ids):
                continue
            remaining = [ref for ref in value.get("evidence") or [] if isinstance(ref, dict)
                         and ref.get("source_id") not in ids and ref.get("record_id") not in ids]
            gone = (not remaining or row["id"] in records or value.get("kind") in CLAIM_KINDS
                    or (edge and bool(value.get("reason"))))
            if not edge and (gone or row["state"] == "deleted"):
                erased_nodes.setdefault(row["scope"], set()).add(row["id"])
            new = scrub(value, ids) if gone else drop_refs(value, ids)
            if gone:
                new = {**new, "state": "deleted", "erased_at": value.get("erased_at") or at}
            if new == value and row["state"] == new.get("state", row["state"]):
                continue
            touched[row["id"]] = (row["scope"], gone)
            scope_events = affected_events.setdefault(row["scope"], set())
            scope_events.add(row["id"])
            if edge and value.get("predicate") == "part_of" and isinstance(value.get("object"), str):
                scope_events.add(value["object"])
            if not write:
                continue
            revision = row["revision"] + 1
            new = {**new, "revision": revision, "updated_at": at}
            if edge:
                conn.execute("UPDATE mind_graph_edges SET revision=?,state=?,data=? WHERE id=?",
                             (revision, new["state"], dumps(new), row["id"]))
            else:
                conn.execute("UPDATE mind_graph_nodes SET revision=?,state=?,updated_at=?,data=? WHERE id=?",
                             (revision, new["state"], at, dumps(new), row["id"]))
                if search:
                    index_node(conn, new)
                if gone and identity:
                    conn.execute("DELETE FROM mind_graph_identity WHERE node_id=?", (row["id"],))
            if revisions:
                conn.execute("INSERT OR REPLACE INTO mind_graph_revisions VALUES(?,?,?,?)",
                             (row["id"], revision, "edge" if edge else "node", dumps(new)))
    if not write:
        return len(touched), frozenset(touched), affected_events, erased_nodes
    # Every earlier revision, and every command's `before`, holds the same words.
    for row in mentions(conn, "mind_graph_revisions", ids, "rowid AS key,id,data") if revisions else ():
        value = json.loads(row["data"])
        gone = touched.get(row["id"], (None, True))[1]
        new = scrub(value, ids) if gone else drop_refs(value, ids)
        if new != value:
            conn.execute("UPDATE mind_graph_revisions SET data=? WHERE rowid=?", (dumps(new), row["key"]))
    for row in mentions(conn, "mind_graph_commands", ids) if _table(conn, "mind_graph_commands") else ():
        value = json.loads(row["data"])
        before = value.get("before")
        if not isinstance(before, dict):
            new = scrub(value, ids)
        else:
            kept = {identifier: (scrub(old, ids) if touched.get(identifier, (None, True))[1] else drop_refs(old, ids))
                    if isinstance(old, dict) else old for identifier, old in before.items()}
            new = scrub({**value, "before": kept}, ids)
        if new != value:
            conn.execute("UPDATE mind_graph_commands SET data=? WHERE rowid=?", (dumps(new), row["key"]))
    if _table(conn, "mind_graph_record_refs"):
        for record in records:
            conn.execute("DELETE FROM mind_graph_record_refs WHERE record_id=?", (record,))
    return len(touched), frozenset(touched), affected_events, erased_nodes


# --- the state history ------------------------------------------------------------------------
#
# Every revision of the state is a row of `mind_events`, and a row may be a whole document or a
# patch against the row before it, hashed so that a rebuild can be checked. Taking words out of
# one row changes the state every later row stands on, so the rows are rewritten forward, one
# batch per transaction, and every hash on the way is computed again from the scrubbed state.
#
# Scrubbing commutes with the history: a scrubbed row applied to a scrubbed state gives the
# scrubbed state of the next revision, because `scrub` is idempotent and local. So a whole
# document can be scrubbed on its own, a patch is applied to the scrubbed state before it and the
# sections it touched are scrubbed again, and a restore that scrubs archived documents lands on
# exactly the states the rewrite produced.

def erased_ids(conn):
    """Every deletion fact the store holds."""
    return frozenset(row[0] for row in conn.execute("SELECT key FROM tombstones"))


def queue_history(engine, conn, ids, *, reuse=False, blobs=(), workdirs=None):
    """Inside the delete's transaction: hand the history to the worker. Identifiers only — the
    job carries no words — and no scan here: which scopes and rows name them is looked up by the
    job on a read connection, so the delete does not hold the write lock across the history.

    `reuse`: a step for exactly these identifiers that is still to run is the one returned,
    rather than a second (the repair's rerun, CR-MEM-06). A step that failed is not reused."""
    from .history_compaction import archive_pending
    if not ids or not (blobs or workdirs or archive_pending(conn, ids, engine.db.root) or _table(conn, "mind_events")):
        return None
    payload = {"ids": sorted(ids)}
    if blobs:
        payload["blobs"] = sorted(blobs)
    if workdirs:
        payload["workdirs"] = [{"path": path, "run_id": Path(path).name, "state": state}
                               for path, state in sorted(workdirs.items())]
    if reuse:
        row = conn.execute("SELECT id FROM jobs WHERE kind='erase_history' AND state IN ('pending','retry','running')"
                           " AND payload=? LIMIT 1", (dumps(payload),)).fetchone()
        if row:
            return row["id"]
    return engine.enqueue("erase_history", payload, f"erase-history:{uuid.uuid4().hex}",
                          conn=conn, priority=90)


def history_covered(conn):
    """The identifiers the history rewrite has finished with or still owes a pass for. What is
    not in here is all a rerun of an erase has left to queue (CR-MEM-06)."""
    if not _table(conn, "mind_memory_migrations"):
        return frozenset()
    covered = set()
    for row in conn.execute("SELECT name,data FROM mind_memory_migrations WHERE name IN (?,?)",
                            (HISTORY_MIGRATION, HISTORY_CLEARED)):
        data = json.loads(row["data"])
        if row["name"] == HISTORY_CLEARED:
            covered.update(data.get("ids") or ())
        else:
            for owed in data.get("passes") or ():
                covered.update(owed.get("ids") or ())
    return frozenset(covered)


def cleanup_status(conn, request, root):
    """Read the original receipts and unfinished passes without running or waiting for a worker."""
    from .history_compaction import archive_pending
    jobs = set(request.get("job_ids") or ())
    if request.get("job_id"):
        jobs.add(request["job_id"])
    ids = set(request.get("record_ids") or ()) | set(request.get("source_ids") or ()) | set(request.get("ids") or ())
    everything = not jobs and not ids
    owed = set()
    if _table(conn, "mind_memory_migrations"):
        for (raw,) in conn.execute("SELECT data FROM mind_memory_migrations WHERE name=?", (HISTORY_MIGRATION,)):
            for task in json.loads(raw).get("passes", ()):
                owed.update(task["ids"])
    pending, errors, found, planned = [], [], set(), set()
    runners = []
    files = 0
    rows = conn.execute(
        "SELECT id,kind,state,error,payload FROM jobs WHERE kind IN ('erase_history','purge_vectors') "
        "AND (state!='complete' OR id IN (SELECT value FROM json_each(?)) "
        "OR (kind='erase_history' AND ? AND json_extract(payload,'$.ids') IS NOT NULL))",
        (dumps(sorted(jobs)), bool(owed)))
    for job, kind, state, error, raw in rows:
        payload = json.loads(raw)
        if payload.get("run") and state != "complete":
            runners.append((job, state, error))
        linked = set(payload.get("ids", ()))
        if not everything and job not in jobs and not linked.intersection(ids):
            continue
        found.add(job)
        if kind == "erase_history":
            planned.update(linked)
        ids.update(linked)
        if payload.get("run") and not owed:
            continue
        remaining = len(payload.get("blobs", ())) + len(payload.get("workdirs", ()))
        if state != "complete" or remaining or (kind == "erase_history" and owed.intersection(linked)):
            pending.append(job)
            files += remaining
            if error:
                errors.append(error)
            elif state in ("failed", "canceled"):
                errors.append(state)
    if everything:
        ids.update(erased_ids(conn))
    elif ids.intersection(owed):
        for job, state, error in runners:
            if job not in pending and state in ("failed", "retry"):
                pending.append(job)
                errors.append(error or state)
    erased = ids if everything else tombstoned(conn, ids)
    unfinished = owed.intersection(erased)
    if _table(conn, "mind_events"):
        unknown = erased - history_covered(conn)
        unfinished.update(unknown & planned)
        # Only old deletions lacking a receipt need a lookup in the history itself.
        unknown -= planned
        if unknown and _spans(conn, unknown):
            unfinished.update(unknown)
    archives = archive_pending(conn, erased, root)
    if jobs - found and not erased:
        errors.append("cleanup-receipt-missing")
        pending.extend(sorted(jobs - found))
    result = {"cleanup": "pending" if pending or unfinished or archives else "complete",
              "job_ids": pending, "history_ids": len(unfinished), "files": files, "archives": len(archives)}
    if errors:
        result["cleanup_error"] = ", ".join(dict.fromkeys(errors))
    return result


def history_owed(conn):
    """How many passes of the rewrite are still owed, over every scope."""
    if not _table(conn, "mind_memory_migrations"):
        return 0
    return sum(len(json.loads(data).get("passes") or ()) for (data,) in conn.execute(
        "SELECT data FROM mind_memory_migrations WHERE name=?", (HISTORY_MIGRATION,)))


def _clear(conn, ids):
    """Record that no history holds words resting on `ids` any more. Written only when that
    changes, so a rerun that finds them cleared writes nothing."""
    row = conn.execute("SELECT data FROM mind_memory_migrations WHERE scope=? AND name=?",
                       (ALL_SCOPES, HISTORY_CLEARED)).fetchone()
    known = set(json.loads(row["data"]).get("ids") or ()) if row else set()
    if set(ids) <= known:
        return
    known |= set(ids)
    conn.execute("INSERT OR REPLACE INTO mind_memory_migrations VALUES(?,?,?,?)",
                 (ALL_SCOPES, HISTORY_CLEARED, len(known), dumps({"ids": sorted(known)})))


def history_step(engine, payload):
    """The worker's side, in two kinds of step. A step with `ids` finds the rows that name them
    and adds a pass for each scope to that scope's progress row; a `run` step rewrites one batch of
    the oldest pass still owed and wakes the next. The progress lives in the store, so runs that
    overlap, fail or are retried only ever read where the last one got to."""
    if payload.get("ids"):
        with engine.db.connect() as conn:
            from . import history_compaction
            archives = history_compaction.archive_pending(conn, payload["ids"], engine.db.root)
            if archives:
                history_compaction.erase_archives(conn, archives)
            # What is already rewritten, or owed by a pass, is not walked again (CR-MEM-06).
            ids = frozenset(payload["ids"]) - history_covered(conn)
            spans = _spans(conn, ids) if ids and _table(conn, "mind_events") else {}

        def plan(conn):
            _ready(conn)
            if archives:
                history_compaction.record_cleanup(conn, archives)
            for scope, (first, last) in sorted(spans.items()):
                _add_pass(conn, scope, ids, first, last)
            if spans:
                _wake(engine, conn)
            elif ids:
                # No row of any history names them: there is nothing to rewrite, now or later,
                # because nothing can cite a deleted source again.
                _clear(conn, ids)
        return plan

    def run(conn):
        from . import history

        if not _table(conn, "mind_memory_migrations"):
            return
        if history.compacting(conn):
            # Compaction owns every row until it finishes: a wait, not a failed attempt.
            from eventmem.core.jobs import Wait
            raise Wait(history.COMPACTING)
        row = conn.execute(
            "SELECT scope FROM mind_memory_migrations WHERE name=? AND json_array_length(data,'$.passes')>0"
            " ORDER BY scope LIMIT 1", (HISTORY_MIGRATION,)).fetchone()
        if row is None:
            return
        scope = row["scope"]
        _, data = _load(conn, scope)
        current = data["passes"][0]
        ids = frozenset(current["ids"])
        after, orig = current.get("after"), current.get("orig_hash")
        if after is None:
            after, orig = _start(conn, scope, current["first"])
        result = rewrite_history(conn, scope, ids, after=after, last=current["last"], orig_hash=orig,
                                 fresh=current.get("after") is None)
        data["rewritten"] = data.get("rewritten", 0) + result["rewritten"]
        data["broken"] = data.get("broken", 0) + result["broken"]
        if result["state"] == "complete":
            data["passes"] = data["passes"][1:]
            data["completed"] = data.get("completed", 0) + 1
            _clear(conn, ids)
        else:
            data["passes"][0] = {**current, "after": result["after"], "orig_hash": result["orig_hash"]}
        _save(conn, scope, result["after"], data)
        if conn.execute("SELECT 1 FROM mind_memory_migrations WHERE name=? AND json_array_length(data,'$.passes')>0 LIMIT 1",
                        (HISTORY_MIGRATION,)).fetchone():
            _wake(engine, conn)
    return run


def _ready(conn):
    """The progress table, as `memory.SCHEMA` defines it, for a store whose mind never opened it."""
    conn.execute("CREATE TABLE IF NOT EXISTS mind_memory_migrations(scope TEXT NOT NULL,name TEXT NOT NULL,"
                 "cursor INTEGER NOT NULL,data TEXT NOT NULL,PRIMARY KEY(scope,name))")


def _spans(conn, ids):
    """For each scope, the first and the last revision whose row names any of `ids`."""
    spans = {}
    for row in mentions(conn, "mind_events", ids | _deferred_ids(conn, ids), "rowid AS key,scope,revision"):
        first, last = spans.get(row["scope"], (row["revision"], row["revision"]))
        spans[row["scope"]] = (min(first, row["revision"]), max(last, row["revision"]))
    return spans


def _load(conn, scope):
    row = conn.execute("SELECT cursor,data FROM mind_memory_migrations WHERE scope=? AND name=?",
                       (scope, HISTORY_MIGRATION)).fetchone()
    return (row["cursor"], json.loads(row["data"])) if row else (0, {"passes": []})


def _save(conn, scope, cursor, data):
    conn.execute("INSERT OR REPLACE INTO mind_memory_migrations VALUES(?,?,?,?)",
                 (scope, HISTORY_MIGRATION, int(cursor or 0), dumps(data)))


def _add_pass(conn, scope, ids, first, last):
    """A pass that has not started yet takes the new identifiers in; one that has is left to
    finish, because its rows so far were hashed for the identifiers it started with."""
    cursor, data = _load(conn, scope)
    passes = data["passes"]
    if passes and passes[-1].get("after") is None:
        waiting = passes[-1]
        passes[-1] = {**waiting, "ids": sorted(set(waiting["ids"]) | ids),
                      "first": min(waiting["first"], first), "last": max(waiting["last"], last)}
    else:
        passes.append({"ids": sorted(ids), "first": first, "last": last, "after": None, "orig_hash": None})
    _save(conn, scope, cursor, data)


def status(conn, scope_key):
    """The history rewrite as the operational status shows it: passes still owed, rows rewritten,
    rows that were already unreadable when the rewrite reached them."""
    if not _table(conn, "mind_memory_migrations"):
        return {"passes_owed": 0}
    _, data = _load(conn, scope_key)
    return {"passes_owed": len(data.get("passes") or ()), "completed": data.get("completed", 0),
            "rewritten": data.get("rewritten", 0), "broken": data.get("broken", 0)}


def resume_history(engine, conn):
    """For the maintenance tick: a pass still owed with no step queued to run it gets one, so a
    step that failed for good does not leave the words in the history until the next delete."""
    if not _table(conn, "mind_memory_migrations") or not conn.execute(
            "SELECT 1 FROM mind_memory_migrations WHERE name=? AND json_array_length(data,'$.passes')>0 LIMIT 1",
            (HISTORY_MIGRATION,)).fetchone():
        return False
    if conn.execute("SELECT 1 FROM jobs WHERE kind='erase_history' AND state IN ('pending','retry','running') LIMIT 1").fetchone():
        return False
    _wake(engine, conn)
    return True


def _wake(engine, conn):
    """One `run` step waiting is enough: every step reads the progress rows for itself."""
    if conn.execute("SELECT 1 FROM jobs WHERE kind='erase_history' AND state IN ('pending','retry')"
                    " AND json_extract(payload,'$.run')=1 LIMIT 1").fetchone():
        return
    engine.enqueue("erase_history", {"run": True}, f"erase-history-run:{uuid.uuid4().hex}", conn=conn, priority=90)


def _start(conn, scope, first):
    """Resume from the preceding database revision."""
    row = conn.execute("SELECT revision FROM mind_events WHERE scope=? AND revision<? ORDER BY revision DESC LIMIT 1",
                       (scope, first)).fetchone()
    return (row["revision"] if row else first - 1), None


def _scrub_ops(patch, ids):
    """A patch whose base cannot be rebuilt: the words in the values it sets go, nothing else."""
    out = [[op[0], op[1], scrub(op[2], ids)] if isinstance(op, list) and len(op) == 3 and op[0] == "set" else op
           for op in patch]
    return patch if all(a is b or a == b for a, b in zip(out, patch)) else out


def _patched(state, patch, ids):
    """`state` with a stored patch applied and the sections it touched scrubbed again.

    `state` is already scrubbed and is never modified: what the patch did not touch is the very
    same object in the answer, which keeps the diff and the scrub from walking the whole
    document for every row. A section is scrubbed whole when the patch reached inside a value
    that itself rests on erased material, because its new words rest on that too."""
    from . import history

    out, touched, copied = dict(state), {}, set()
    for op in patch:
        if not isinstance(op, list) or len(op) < 2 or op[0] not in ("set", "del") or not isinstance(op[1], list) \
                or not 1 <= len(op[1]) <= history.MAX_DEPTH or (op[0] == "set" and len(op) != 3):
            raise ValueError("history-erase-unreadable-patch")
        path = op[1]
        if len(path) == 1:
            if op[0] == "set":
                out[path[0]] = op[2]
            else:
                out.pop(path[0], None)
            touched[path[0]] = None
            copied.discard(path[0])
            continue
        section = out.get(path[0])
        if not isinstance(section, dict):
            raise ValueError("history-erase-unreadable-patch")
        if path[0] not in copied:
            # A copy before the first change: neither the parent state nor the stored patch
            # is ever modified in place.
            section = out[path[0]] = dict(section)
            copied.add(path[0])
        if op[0] == "set":
            section[path[1]] = op[2]
        else:
            section.pop(path[1], None)
        if touched.get(path[0], ()) is not None:
            touched.setdefault(path[0], set()).add(path[1])
    for key, inner in touched.items():
        section = out.get(key)
        if key not in out:
            continue
        if (inner is None or not isinstance(section, dict) or cites(section, ids)
                or any(_field_cites(section, k.removesuffix(FIELD_EVIDENCE), ids) for k in inner)):
            out[key] = scrub(section, ids)
            continue
        cleaned = {k: scrub(v, ids) if k in inner else v for k, v in section.items()}
        if any(cleaned[k] is not section[k] for k in section):
            out[key] = cleaned
    return out


class Walk:
    """Scrub existing snapshots/patches in database revision order."""
    def __init__(self, ids, state, previous, orig_hash=None, *, trusted=False):
        self.ids, self.state, self.previous = frozenset(ids), state, previous
        self.orig = None  # old queued cursors may still carry the unused field
        self.broken = 0

    @classmethod
    def before(cls, conn, scope, revision, ids, *, orig_hash=None, trusted=False):
        from . import history
        ids = frozenset(ids) | _deferred_ids(conn, ids)
        if revision is None or not conn.execute("SELECT 1 FROM mind_events WHERE scope=? AND revision=?",
                                                (scope, revision)).fetchone():
            return cls(ids, None, revision)
        try:
            state = history.materialize(conn, scope, revision)
        except Conflict as error:
            if error.code != history.REBUILD_FAILED:
                raise
            state = None
        return cls(ids, state, revision)

    def step(self, revision, data):
        from . import history
        request = data.get("request")
        out = {k: v for k, v in data.items() if k not in {"base_hash", "state_hash"}}
        if history.is_patch(data):
            linked = self.state is not None and data.get("base") == self.previous
            if linked:
                try:
                    new = _patched(self.state, data["patch"], self.ids)
                except ValueError:
                    linked = False
            if linked:
                out["patch"], out["snapshot"] = history.diff(self.state, new), history.shim(new)
                self.state = new
            else:
                self.broken += 1
                out["patch"] = _scrub_ops(data["patch"], self.ids)
                self.state = None
        else:
            whole = history.snapshot_of(data)
            if whole is None:
                self.broken += 1
                self.state = None
            else:
                self.state = scrub(whole, self.ids)
                out["snapshot"] = self.state
        if request is not None:
            out["request"] = scrub(request, self.ids) if isinstance(request, (dict, list)) else request
        self.previous = revision
        changed = history.canonical({k:v for k,v in out.items() if k not in {"state_hash", "base_hash"}}) != history.canonical({k:v for k,v in data.items() if k not in {"state_hash", "base_hash"}})
        return (out if changed else data), changed


def rewrite_history(conn, scope, ids, *, after, last=None, orig_hash=None, fresh=False, trusted=False,
                    rows=HISTORY_ROWS, budget=HISTORY_BYTES):
    """Rewrite one scope's history forward from the row after `after`, so that no revision holds
    erased words while retaining existing revision links.

    Stops at the first row that no longer changes once it is past `last` — the last row that
    named the identifiers when the pass was planned — because from there on the state is what it
    always was. Stops too after `rows` rows or `budget` bytes, and says where to go on from and
    what the last row claimed before it was rewritten, which is what the next batch checks the
    row after it against. Nothing before `after` is touched."""
    walk = Walk.before(conn, scope, after, ids, orig_hash=orig_hash, trusted=trusted)
    rewritten = done = spent = 0
    while True:
        page = conn.execute("SELECT revision,data FROM mind_events WHERE scope=? AND revision>? ORDER BY revision LIMIT 50",
                            (scope, walk.previous if walk.previous is not None else -1)).fetchall()
        if not page:
            return {"state": "complete", "rewritten": rewritten, "after": walk.previous,
                    "orig_hash": walk.orig, "broken": walk.broken}
        for row in page:
            revision = row["revision"]
            try:
                data = json.loads(row["data"])
            except ValueError:
                data = None
            if not isinstance(data, dict):
                walk.broken += 1
                walk.state = walk.known = walk.orig = walk.orig_whole = None
                walk.previous = revision
                changed = False
            else:
                out, changed = walk.step(revision, data)
                if changed:
                    from . import history
                    conn.execute("UPDATE mind_events SET data=? WHERE scope=? AND revision=?",
                                 (history.canonical(out), scope, revision))
                    rewritten += 1
            done += 1
            spent += len(row["data"])
            if not changed and (last is None or revision >= last):
                return {"state": "complete", "rewritten": rewritten, "after": revision,
                        "orig_hash": walk.orig, "broken": walk.broken}
            if done >= rows or spent >= budget:
                return {"state": "partial", "rewritten": rewritten, "after": revision,
                        "orig_hash": walk.orig, "broken": walk.broken}
