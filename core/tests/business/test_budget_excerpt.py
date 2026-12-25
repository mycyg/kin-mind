"""Unit tests for budget_excerpt. Run: python3 -m unittest -v test_budget_excerpt.py"""

import ast
import copy
import json
import random
import unittest
from pathlib import Path

from kin_mind import budget_excerpt
from kin_mind.budget_excerpt import (
    AUTO_ITEM_MAX_CHARS,
    DEFAULT_STANDING_IDS,
    compact_budget_payload,
    excerpt_oversized_item,
    prioritize_admitted_items,
)

NOTE = "... [excerpted; id=item-001]"
CEILING_SLACK = 160
FILLER = "lorem ipsum dolor sit amet "


def compact_json(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def recalled_item(**overrides):
    item = {
        "id": "item-001",
        "revision": 4,
        "basis": "explicit",
        "text": "user-a prefers short status notes",
        "source_ids": ["src-1"],
        "record_ids": ["rec-1"],
        "dependencies": ["dep-1"],
        "evidence": [{"quote": "short notes please"}],
        "source_age_hours": 12.5,
        "source_id": "src-1",
        "facts": {
            "as_of": "2026-01-05T00:00:00Z",
            "state": "current",
            "state_basis": "explicit",
            "time": {"zone": "UTC"},
            "relations_available": True,
            "sources": [
                {
                    "source_at": "2026-01-02T03:04:05Z",
                    "recorded_at": "2026-01-02T03:05:00Z",
                    "speaker_person_id": "user-a",
                    "source_id": "src-1",
                }
            ],
        },
    }
    item.update(overrides)
    return item


class ModuleContractTests(unittest.TestCase):
    def test_constants(self):
        self.assertEqual(AUTO_ITEM_MAX_CHARS, 360)
        self.assertIsInstance(DEFAULT_STANDING_IDS, frozenset)
        self.assertEqual(
            DEFAULT_STANDING_IDS,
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
            },
        )

    def test_module_is_ascii_and_imports_only_expected_stdlib(self):
        source = Path(budget_excerpt.__file__).read_bytes()
        self.assertTrue(source.isascii())
        imported = set()
        for node in ast.walk(ast.parse(source)):
            if isinstance(node, ast.Import):
                imported.update(alias.name for alias in node.names)
            elif isinstance(node, ast.ImportFrom):
                imported.add(node.module)
        self.assertEqual(imported, {"__future__", "json", "re"})


class CompactStructuredStandingTests(unittest.TestCase):
    def compact(self, item_id, payload, **extra):
        item = {"id": item_id, "revision": 2, "text": json.dumps(payload), **extra}
        before = copy.deepcopy(item)
        result = compact_budget_payload(item)
        self.assertEqual(item, before)
        return result

    def test_person_impressions_keeps_id_and_rendered(self):
        result = self.compact(
            "person-impressions",
            {
                "people": [
                    {"person_id": "user-a", "rendered": "calm", "evidence": ["e1"]},
                    {"person_id": "user-b"},
                    "opaque",
                ],
                "revision": 9,
            },
        )
        self.assertEqual(
            result,
            {
                "id": "person-impressions",
                "people": [
                    {"person_id": "user-a", "rendered": "calm"},
                    {"person_id": "user-b", "rendered": None},
                    "opaque",
                ],
            },
        )

    def test_person_impressions_empty_list(self):
        self.assertEqual(
            self.compact("person-impressions", {"people": []}),
            {"id": "person-impressions", "people": []},
        )

    def test_person_impressions_without_people_list_uses_generic_shape(self):
        payload = {"people": {"user-a": "calm"}}
        self.assertEqual(
            self.compact("person-impressions", payload),
            {
                "id": "person-impressions",
                "revision": 2,
                "basis": "inferred",
                "text": json.dumps(payload),
            },
        )

    def test_self_traits_keeps_texts_of_present_sides(self):
        result = self.compact(
            "self-traits",
            {
                "established": [
                    {"text": "curious", "support": 3},
                    {"text": ""},
                    {"support": 1},
                    "stray",
                ],
                "candidate": [],
                "other": [{"text": "ignored"}],
            },
        )
        self.assertEqual(result, {"id": "self-traits", "established": ["curious"]})

    def test_self_traits_both_sides_and_none(self):
        self.assertEqual(
            self.compact(
                "self-traits",
                {"established": [{"text": "a"}], "candidate": [{"text": "b"}]},
            ),
            {"id": "self-traits", "established": ["a"], "candidate": ["b"]},
        )
        self.assertEqual(self.compact("self-traits", {}), {"id": "self-traits"})

    def test_self_traits_side_without_usable_text_is_an_empty_list(self):
        self.assertEqual(
            self.compact("self-traits", {"established": [{"support": 1}]}),
            {"id": "self-traits", "established": []},
        )

    def test_self_traits_malformed_side_does_not_raise(self):
        self.assertEqual(
            self.compact("self-traits", {"established": 5}),
            {"id": "self-traits", "established": []},
        )

    def test_trait_corrections_keeps_truthy_display_fields(self):
        result = self.compact(
            "trait-corrections",
            {
                "items": [
                    {"text": "not shy", "quote": "I like crowds", "reason": "", "at": 1},
                    {"at": 2},
                    "stray",
                ]
            },
        )
        self.assertEqual(
            result,
            {
                "id": "trait-corrections",
                "items": [{"text": "not shy", "quote": "I like crowds"}, {}],
            },
        )

    def test_trait_corrections_without_items_list_uses_generic_shape(self):
        result = self.compact("trait-corrections", {"items": None})
        self.assertEqual(set(result), {"id", "revision", "basis", "text"})

    def test_affect_keeps_truthy_fields(self):
        result = self.compact(
            "affect",
            {
                "affect_layers": {"mood": "steady"},
                "understanding": "",
                "expression": "warm",
                "concerns": [{"content": "deadline", "weight": 2}, {"weight": 1}, "x"],
                "internal": "hidden",
            },
        )
        self.assertEqual(
            result,
            {
                "id": "affect",
                "affect_layers": {"mood": "steady"},
                "expression": "warm",
                "concerns": ["deadline"],
            },
        )

    def test_affect_with_nothing_to_show(self):
        self.assertEqual(self.compact("affect", {"concerns": None}), {"id": "affect"})

    def test_deep_metadata_does_not_hide_standing_fields(self):
        text = '{"expression":"warm","internal":' + "[" * 100_000 + "]" * 100_000 + "}"
        item = {"id": "affect", "text": text}
        self.assertEqual(
            compact_budget_payload(item), {"id": "affect", "expression": "warm"}
        )

    def test_unparseable_or_non_object_text_uses_generic_shape(self):
        for text in ("not json", "[1, 2]", "null", "", "{" * 100_000):
            for item_id in (
                "person-impressions",
                "self-traits",
                "trait-corrections",
                "affect",
            ):
                with self.subTest(item_id=item_id, text=text[:10]):
                    self.assertEqual(
                        compact_budget_payload({"id": item_id, "text": text}),
                        {
                            "id": item_id,
                            "revision": 1,
                            "basis": "inferred",
                            "text": text,
                        },
                    )

    def test_non_string_text_uses_generic_shape(self):
        self.assertEqual(
            compact_budget_payload({"id": "affect", "text": {"expression": "warm"}}),
            {
                "id": "affect",
                "revision": 1,
                "basis": "inferred",
                "text": {"expression": "warm"},
            },
        )


class CompactGenericStandingTests(unittest.TestCase):
    def test_defaults(self):
        self.assertEqual(
            compact_budget_payload({"id": "current-intent"}),
            {
                "id": "current-intent",
                "revision": 1,
                "basis": "inferred",
                "text": "",
            },
        )

    def test_keeps_facts_and_drops_other_keys(self):
        item = recalled_item(id="host-runtime")
        self.assertEqual(
            compact_budget_payload(item),
            {
                "id": "host-runtime",
                "revision": 4,
                "basis": "explicit",
                "text": item["text"],
                "facts": item["facts"],
            },
        )

    def test_empty_facts_are_omitted(self):
        for facts in ({}, None):
            with self.subTest(facts=facts):
                result = compact_budget_payload({"id": "expression", "facts": facts})
                self.assertNotIn("facts", result)

    def test_json_text_of_other_standing_items_is_left_alone(self):
        text = json.dumps({"people": [], "items": []})
        result = compact_budget_payload({"id": "conversation-habits", "text": text})
        self.assertEqual(result["text"], text)

    def test_custom_standing_ids(self):
        item = recalled_item(id="item-001")
        as_standing = compact_budget_payload(item, standing_ids=frozenset({"item-001"}))
        self.assertEqual(as_standing["revision"], 4)
        self.assertEqual(as_standing["facts"], item["facts"])

        affect = {"id": "affect", "text": '{"expression":"warm"}'}
        self.assertEqual(
            compact_budget_payload(affect, standing_ids=frozenset()),
            {"id": "affect", "basis": "inferred", "text": '{"expression":"warm"}'},
        )


class CompactRecalledTests(unittest.TestCase):
    def test_strips_provenance_and_keeps_rendered_fields(self):
        item = recalled_item()
        before = copy.deepcopy(item)
        self.assertEqual(
            compact_budget_payload(item),
            {
                "id": "item-001",
                "basis": "explicit",
                "text": "user-a prefers short status notes",
                "at": "2026-01-02T03:04:05Z",
                "who": "user-a",
            },
        )
        self.assertEqual(item, before)

    def test_minimal_item_has_no_optional_keys(self):
        self.assertEqual(
            compact_budget_payload({"id": "item-002"}),
            {"id": "item-002", "basis": "inferred", "text": ""},
        )

    def test_at_falls_back_in_order(self):
        facts = {
            "sources": [{"source_at": "t-source"}],
            "occurred_at": "t-occurred",
            "valid_from": "t-valid",
            "created_at": "t-created",
        }
        steps = [
            ("t-source", lambda f: f["sources"][0].update(source_at="")),
            ("t-occurred", lambda f: f.update(occurred_at=None)),
            ("t-valid", lambda f: f.update(valid_from=1700000000)),
            ("t-created", lambda f: f.pop("created_at")),
        ]
        for expected, remove in steps:
            with self.subTest(expected=expected):
                result = compact_budget_payload({"id": "item-001", "facts": facts})
                self.assertEqual(result["at"], expected)
            remove(facts)
        result = compact_budget_payload({"id": "item-001", "facts": facts})
        self.assertNotIn("at", result)

    def test_only_first_source_is_used(self):
        facts = {
            "sources": [{}, {"source_at": "t-2", "speaker_person_id": "user-b"}],
            "speaker_person_id": "user-a",
        }
        result = compact_budget_payload({"id": "item-001", "facts": facts})
        self.assertEqual(result["who"], "user-a")
        self.assertNotIn("at", result)

    def test_mixed_sources_preserve_first_source_and_fallback_order(self):
        source = {"source_at": "then", "speaker_person_id": "speaker"}
        for sources, expected in (
            ([source, None, "ref"], ("then", "speaker")),
            ([None, "ref", source], ("fallback", "author")),
        ):
            facts = {
                "sources": sources,
                "occurred_at": "fallback",
                "speaker_person_id": "author",
            }
            item = recalled_item(text=FILLER * 40, facts=facts)
            before = copy.deepcopy(item)
            excerpt = excerpt_oversized_item(item)
            self.assertIs(excerpt["facts"]["sources"], sources)
            compact = compact_budget_payload(excerpt)
            self.assertEqual((compact["at"], compact["who"]), expected)
            self.assertEqual(item, before)

    def test_malformed_facts_and_sources_are_tolerated(self):
        for facts in (
            None,
            [],
            ["x"],
            "text",
            {"sources": []},
            {"sources": ["src-1"]},
            {"sources": {"0": {}}},
            {"sources": None, "artifact_paths": "a.txt", "path": 3},
        ):
            with self.subTest(facts=facts):
                self.assertEqual(
                    compact_budget_payload({"id": "item-001", "facts": facts}),
                    {"id": "item-001", "basis": "inferred", "text": ""},
                )

    def test_artifact_paths(self):
        cases = [
            ({"artifact_paths": ["a.txt", "b.txt"]}, ["a.txt", "b.txt"]),
            ({"path": "a.txt"}, ["a.txt"]),
            ({"artifact_paths": ["a.txt"], "path": "b.txt"}, ["a.txt", "b.txt"]),
            ({"artifact_paths": ["a.txt"], "path": "a.txt"}, ["a.txt"]),
            ({"artifact_paths": ["a.txt", 7, None, ""], "path": ""}, ["a.txt"]),
            ({"artifact_paths": [], "path": ""}, None),
        ]
        for facts, expected in cases:
            with self.subTest(facts=facts):
                before = copy.deepcopy(facts)
                result = compact_budget_payload({"id": "item-001", "facts": facts})
                self.assertEqual(result.get("artifact_paths"), expected)
                self.assertEqual("artifact_paths" in result, expected is not None)
                self.assertEqual(facts, before)


class ExcerptPassThroughTests(unittest.TestCase):
    def test_returns_same_item_when_no_work_is_needed(self):
        long_text = "x" * 1000
        cases = [
            ({"id": "item-001", "text": long_text}, {"max_chars": 0}),
            ({"id": "item-001", "text": long_text}, {"max_chars": -5}),
            (
                {"id": "item-001", "text": long_text},
                {"exempt_ids": frozenset({"item-001"})},
            ),
            ({"id": "item-001", "text": "x" * 360}, {}),
            ({"id": "item-001", "text": None}, {}),
            ({"id": "item-001", "text": ["x"] * 1000}, {}),
            ({"id": "item-001"}, {}),
        ]
        for item, kwargs in cases:
            with self.subTest(kwargs=kwargs, text=str(item.get("text"))[:10]):
                before = copy.deepcopy(item)
                self.assertIs(excerpt_oversized_item(item, "x", **kwargs), item)
                self.assertEqual(item, before)

    def test_one_char_over_the_limit_is_excerpted(self):
        result = excerpt_oversized_item({"id": "item-001", "text": "x" * 361})
        self.assertIs(result["facts"]["truncated"], True)


class ExcerptPlainTextTests(unittest.TestCase):
    def excerpt(self, text, query="", **kwargs):
        item = {"id": "item-001", "text": text}
        return excerpt_oversized_item(item, query, **kwargs)["text"]

    def body(self, text, query="", **kwargs):
        """The excerpt without its note and leading mark; must occur in text."""
        result = self.excerpt(text, query, **kwargs)
        self.assertTrue(result.endswith(NOTE))
        body = result[: -len(NOTE)]
        if body.startswith("..."):
            body = body[3:]
        self.assertIn(body, text)
        return body

    def test_preserves_provenance_and_never_mutates(self):
        item = recalled_item(text=FILLER * 40)
        before = copy.deepcopy(item)
        result = excerpt_oversized_item(item, "dolor")
        self.assertEqual(item, before)
        self.assertIsNot(result["facts"], item["facts"])
        self.assertEqual(result["facts"], {**item["facts"], "truncated": True})
        for key in set(item) - {"text", "facts"}:
            self.assertEqual(result[key], item[key])
        self.assertEqual(set(result), set(item))

    def test_missing_or_malformed_facts(self):
        for extra in ({}, {"facts": None}, {"facts": ["x"]}):
            with self.subTest(extra=extra):
                item = {"id": "item-001", "text": "x" * 500, **extra}
                result = excerpt_oversized_item(item)
                self.assertEqual(result["facts"], {"truncated": True})

    def test_without_match_keeps_the_start(self):
        text = FILLER * 40
        for query in ("", "absent", "?! x"):
            with self.subTest(query=query):
                body = self.body(text, query)
                self.assertTrue(text.startswith(body))
                self.assertLessEqual(len(body), 360)
                self.assertGreaterEqual(len(body), 360 - 48)

    def test_match_position_threshold(self):
        # int(360 * 0.65) == 234: at 234 the window starts at 0, at 235 it moves.
        for index, moves in ((234, False), (235, True)):
            with self.subTest(index=index):
                text = ("ab " * 200)[: index - 1] + " needle" + " cd" * 200
                self.assertEqual(text.index("needle"), index)
                result = self.excerpt(text, "needle")
                self.assertEqual(result.startswith("..."), moves)
                self.assertIn("needle", result)

    def test_late_match_is_centered_on_whole_words(self):
        text = FILLER * 60 + "the zebra crossed " + FILLER * 60
        body = self.body(text, "zebra")
        self.assertIn("the zebra crossed", body)
        self.assertLessEqual(len(body), 360)
        self.assertLessEqual(set(body.split()), set(text.split()))
        self.assertLessEqual(body.index("zebra"), 120)
        self.assertGreaterEqual(body.index("zebra"), 120 - 24 - 1)

    def test_start_already_on_a_word_does_not_skip_it(self):
        text = "a" * 879 + " " + "b" * 119 + " needle " + "c" * 500
        self.assertEqual(text.index("needle") - 360 // 3, 880)
        self.assertTrue(self.body(text, "needle").startswith("b" * 119 + " needle"))

    def test_match_at_the_very_end(self):
        text = FILLER * 60 + "needle"
        result = self.excerpt(text, "needle", note_template="")
        self.assertTrue(result.startswith("..."))
        self.assertTrue(result.endswith(" needle"))

    def test_earliest_term_wins_regardless_of_query_order(self):
        text = FILLER * 20 + "first " + FILLER * 40 + "second " + FILLER * 20
        for query in ("first second", "second first"):
            with self.subTest(query=query):
                body = self.body(text, query)
                self.assertIn("first", body)
                self.assertNotIn("second", body)

    def test_match_is_case_insensitive(self):
        text = FILLER * 40 + "The NeeDLe is here " + FILLER * 40
        self.assertIn("NeeDLe", self.body(text, "nEEdlE"))

    def test_query_terms(self):
        text = FILLER * 40 + "x marks v2 rollout " + FILLER * 40
        self.assertTrue(text.startswith(self.body(text, "x, ?")))  # x is too short
        self.assertIn("v2 rollout", self.body(text, "(v2)!"))

    def test_non_ascii_terms(self):
        project = "\u9879\u76ee"
        text = FILLER * 40 + project + " caf\u00e9 " + FILLER * 40
        self.assertIn(project, self.body(text, project))
        self.assertIn(project, self.body(text, "kin" + project))  # mixed scripts
        self.assertIn("caf\u00e9", self.body(text, "CAF\u00c9"))
        # An accented word is one term; "ve" alone would match far too early.
        text = "have " + FILLER * 40 + "na\u00efve " + FILLER
        self.assertIn("na\u00efve", self.body(text, "na\u00efve"))

    def test_offsets_survive_characters_that_grow_when_lowercased(self):
        text = "\u0130 " * 1000 + "needle " + "z " * 1000
        self.assertIn("needle", self.body(text, "needle"))

    def test_space_free_text_snaps_to_wide_punctuation(self):
        clause = "\u4e00" * 29 + "\u3002"
        body = self.body(clause * 40, note_template="... [excerpted; id={id}]")
        self.assertEqual(body, clause * 12)
        body = self.body(clause * 40, max_chars=100)
        self.assertEqual(body, clause * 3)

    def test_ascii_punctuation_inside_a_token_is_not_a_boundary(self):
        text = "a" * 340 + " https://example.invalid/path " + "b" * 500
        self.assertEqual(self.body(text), "a" * 340)

    def test_unbroken_text_is_hard_cut(self):
        self.assertEqual(self.body("x" * 1000), "x" * 360)

    def test_space_free_long_query_fits_in_window(self):
        query = "春夏秋冬" * 16
        text = "海" * 500 + query + "山" * 500
        body = self.body(text, query, max_chars=80)
        self.assertIn(query, body)
        self.assertLessEqual(len(body), 80)

    def test_boundary_further_than_the_snap_distance_is_ignored(self):
        # Cutting right after the space is 48 chars back, then 49.
        self.assertEqual(self.body("a" * 311 + " " + "b" * 500), "a" * 311)
        text = "a" * 310 + " " + "b" * 500
        self.assertEqual(self.body(text), text[:360])

    def test_end_snap_never_drops_the_match(self):
        term = "n" * 40
        text = "a " * 26 + term + " " + "z" * 200
        self.assertIn("n" * 28, self.body(text, term, max_chars=80))

    def test_small_limits_use_the_minimum_body_budget(self):
        body = self.body("x" * 500, max_chars=10)
        self.assertEqual(len(body), 80)

    def test_note_template(self):
        text = "x" * 500
        self.assertEqual(self.excerpt(text, note_template=""), "x" * 360)
        self.assertEqual(
            self.excerpt(text, note_template=" (see {id})"),
            "x" * 360 + " (see item-001)",
        )
        for item in ({"text": text}, {"id": None, "text": text}):
            with self.subTest(item_id=item.get("id", "missing")):
                result = excerpt_oversized_item(item)
                self.assertTrue(result["text"].endswith("... [excerpted; id=]"))

    def test_non_object_json_is_plain_text(self):
        for text in (
            json.dumps(["entry"] * 200),
            "{" + "broken json " * 60,
            '{"data":' + "[" * 100_000,
            json.dumps({"content": "x" * 900})[:-1],
        ):
            with self.subTest(text=text[:12]):
                self.assertTrue(self.excerpt(text).endswith(NOTE))


class ExcerptJsonTests(unittest.TestCase):
    def excerpt(self, payload, query="", max_chars=AUTO_ITEM_MAX_CHARS, text=None):
        """Excerpt ``payload`` and check what must hold for every JSON object."""
        text = compact_json(payload) if text is None else text
        item = recalled_item(text=text)
        before = copy.deepcopy(item)
        result = excerpt_oversized_item(item, query, max_chars=max_chars)
        self.assertEqual(item, before)
        self.assertEqual(result["facts"], {**item["facts"], "truncated": True})
        self.assertEqual(result["evidence"], item["evidence"])
        self.assertNotIn("[excerpted", result["text"])
        parsed = json.loads(result["text"])
        self.assertIsInstance(parsed, dict)
        self.assertEqual(compact_json(parsed), result["text"])
        self.assertLessEqual(len(result["text"]), max_chars + CEILING_SLACK)
        return parsed, len(result["text"])

    def test_short_headers_stay_intact_and_body_shrinks(self):
        headers = {
            "title": "Ledger sync",
            "topic": "finance",
            "status": "open",
            "kind": "note",
            "id": "rec-9",
            "date": "2026-01-02",
            "artifact_paths": ["out/a.txt", "out/b.txt"],
            "state": {"phase": 2},
        }
        parsed, size = self.excerpt({**headers, "summary": FILLER * 80})
        self.assertLessEqual(size, 360)
        self.assertEqual({k: parsed[k] for k in headers}, headers)
        self.assertTrue(parsed["summary"].startswith("lorem ipsum"))
        self.assertTrue(parsed["summary"].endswith("..."))
        self.assertEqual(list(parsed), [*headers, "summary"])

    def test_every_header_key_is_kept(self):
        for key in (
            "title topic status kind id type name label date at created_at "
            "updated_at artifact_paths path state"
        ).split():
            with self.subTest(key=key):
                parsed, _ = self.excerpt({"content": "x" * 900, key: "v" * 100})
                self.assertEqual(parsed[key], "v" * 100)

    def test_query_match_survives_in_every_body_field(self):
        for key in (
            "summary content narrative text body description details notes "
            "conclusions pending corrections"
        ).split():
            with self.subTest(key=key):
                long_text = FILLER * 50 + "the needle was found " + FILLER * 50
                payload = {"title": "T", "misc": FILLER * 50, key: long_text}
                parsed, size = self.excerpt(payload, "needle")
                self.assertLessEqual(size, 360)
                self.assertIn("the needle was found", parsed[key])
                self.assertTrue(parsed[key].startswith("..."))

    def test_matching_list_entries_win_over_earlier_ones(self):
        entries = [f"entry {i} with some ordinary words" for i in range(60)]
        entries[45] = "entry 45 mentions the needle"
        parsed, size = self.excerpt({"title": "T", "pending": entries}, "needle")
        self.assertLessEqual(size, 360)
        self.assertIn(entries[45], parsed["pending"])
        self.assertEqual(parsed["pending"][0], entries[0])
        positions = [entries.index(e) for e in parsed["pending"]]
        self.assertEqual(positions, sorted(positions))

    def test_list_of_dicts_shrinks(self):
        entries = [
            {"text": FILLER * 10, "status": "open", "rank": i} for i in range(40)
        ]
        entries[30]["text"] = FILLER * 10 + "needle " + FILLER * 10
        parsed, size = self.excerpt({"title": "T", "conclusions": entries}, "needle")
        self.assertLessEqual(size, 360)
        self.assertTrue(any("needle" in e["text"] for e in parsed["conclusions"]))

    def test_body_fields_win_over_unknown_fields(self):
        payload = {f"extra_{i}": FILLER * 10 for i in range(30)}
        payload["content"] = "body text " * 100
        parsed, size = self.excerpt(payload)
        self.assertLessEqual(size, 360)
        self.assertTrue(parsed["content"].startswith("body text"))

    def test_pretty_printed_json_that_fits_once_compact_loses_nothing(self):
        payload = {"title": "T", "pending": ["a"] * 20, "count": 3}
        text = json.dumps(payload, indent=8)
        self.assertGreater(len(text), 260)
        parsed, _ = self.excerpt(payload, text="\n " + text, max_chars=200)
        self.assertEqual(parsed, payload)

    def test_exact_fit_does_not_lose_content_or_headers(self):
        payload = {"content": "x" * 150}
        text = compact_json(payload)
        parsed, _ = self.excerpt(payload, max_chars=len(text), text=text + " ")
        self.assertEqual(parsed, payload)

        headers = {"title": "a" * 110, "topic": "b" * 110}
        limit = len(compact_json(headers)) - CEILING_SLACK
        parsed, _ = self.excerpt({**headers, "body": FILLER * 60}, max_chars=limit)
        self.assertEqual(parsed, headers)

    def test_many_headers_may_exceed_the_target_but_not_the_ceiling(self):
        headers = {k: k[0] * 40 for k in ("title", "topic", "status", "kind", "id")}
        headers.update(date="2026-01-02", path="out/a.txt", label="l" * 60)
        parsed, size = self.excerpt({**headers, "content": FILLER * 40})
        self.assertGreater(size, 360)
        self.assertEqual({k: parsed[k] for k in headers}, headers)
        self.assertTrue(parsed["content"].startswith("lorem"))

    def test_too_many_headers_still_respect_the_ceiling(self):
        keys = "title topic status kind id type name label date at path state".split()
        parsed, _ = self.excerpt({k: "v" * 120 for k in keys})
        self.assertEqual(parsed["title"], "v" * 120)

    def test_giant_header_is_capped(self):
        parsed, size = self.excerpt({"title": "word " * 500, "status": "open"})
        self.assertLessEqual(size, 360)
        self.assertEqual(parsed["status"], "open")
        self.assertTrue(parsed["title"].startswith("word word"))

    def test_near_limit_object_is_actually_shortened(self):
        payload = {k: "v" * 60 for k in ("title", "topic", "status", "kind", "id")}
        payload["content"] = "short body text"
        text = compact_json(payload)
        self.assertTrue(360 < len(text) < 520)
        _, size = self.excerpt(payload)
        self.assertLess(size, len(text))

    def test_opaque_values_stay_valid_and_bounded(self):
        payloads = {
            "blob": {"blob": "x" * 5000},
            "nested": {"data": {"a": {"b": {"c": "x" * 5000}}}},
            "many keys": {f"k{i}": i for i in range(500)},
            "numbers": {"values": list(range(1000))},
            "giant number": {"n": 10**2000, "content": "kept"},
            "giant key": {"k" * 5000: 1, "content": "kept"},
            "only giant key": {"k" * 5000: 1},
        }
        for name, payload in payloads.items():
            with self.subTest(name=name):
                parsed, size = self.excerpt(payload)
                self.assertLessEqual(size, 360)
                if name != "only giant key":
                    self.assertTrue(parsed)
                if "content" in payload:
                    self.assertEqual(parsed["content"], "kept")

    def test_escape_heavy_text_is_measured_after_escaping(self):
        for unit in ('"', "\\", "\n", "\x01", 'say "hi"\n'):
            with self.subTest(unit=unit):
                parsed, size = self.excerpt({"title": "T", "content": unit * 900})
                self.assertLessEqual(size, 360)
                self.assertIn("content", parsed)

    def test_non_ascii_is_not_escaped(self):
        payload = {"title": "\u9879\u76ee", "content": "\u4e00\u3002" * 500}
        parsed, size = self.excerpt(payload)
        self.assertLessEqual(size, 360)
        self.assertEqual(parsed["title"], "\u9879\u76ee")
        self.assertGreater(len(parsed["content"]), 250)

    def test_small_limits(self):
        for max_chars in (1, 5, 20, 50, 100):
            with self.subTest(max_chars=max_chars):
                _, size = self.excerpt({"content": "word " * 300}, max_chars=max_chars)
                self.assertLessEqual(size, max(max_chars, 2))

    def test_giant_string_in_list_keeps_the_query(self):
        query = "春夏秋冬" * 16
        payload = {"body": ["海" * 500_000 + query + "山" * 500_000]}
        parsed, size = self.excerpt(payload, query, max_chars=110)
        self.assertIn(query, parsed["body"][0])
        self.assertLessEqual(size, 110)

    def test_extreme_numbers_do_not_break_json_or_lose_siblings(self):
        for number in ("1e999", "9" * 5000):
            text = '{"title":"T","value":' + number + ',"body":"' + FILLER * 50 + '"}'
            parsed, size = self.excerpt(None, text=text)
            self.assertEqual(parsed["title"], "T")
            self.assertIn("body", parsed)
            json.dumps(parsed, allow_nan=False)
            self.assertLessEqual(size, 360)

    def test_deeply_nested_json_preserves_headers_and_shallow_matches(self):
        for depth in (100, 450, 900, 5000, 100_000):
            for max_chars in (360, 5000):
                with self.subTest(depth=depth, max_chars=max_chars):
                    nested = '{"a":[' * depth + json.dumps('"}]\\' * 2000) + ']}' * depth
                    text = '{"title":"T","data":' + nested + ',"body":"needle"}'
                    parsed, _ = self.excerpt(None, "needle", max_chars, text)
                    self.assertEqual(parsed["title"], "T")
                    self.assertEqual(parsed["body"], "needle")

    def test_random_objects_stay_valid_bounded_and_unmutated(self):
        rng = random.Random(20260102)
        words = ["ledger", "note", "\u9879\u76ee", 'q"uote', "a\\b", "line\n", "\x07"]
        keys = ["title", "id", "path", "content", "pending", "misc", "k" * 30, ""]

        def value(depth):
            kind = rng.randrange(7 if depth else 4)
            if kind <= 1:
                return " ".join(rng.choices(words, k=rng.randrange(80)))
            if kind == 2:
                return rng.choice([None, True, -1.5, rng.randrange(10**12)])
            if kind == 3:
                return "".join(rng.choices(words, k=rng.randrange(60)))
            if kind == 4:
                return [value(depth - 1) for _ in range(rng.randrange(12))]
            return {
                rng.choice(keys) + rng.choice(["", "", str(i)]): value(depth - 1)
                for i in range(rng.randrange(8))
            }

        checked = 0
        while checked < 300:
            payload = {k: value(3) for k in rng.sample(keys, rng.randrange(1, 8))}
            text = json.dumps(payload, indent=rng.choice([None, 2]))
            max_chars = rng.choice([1, 30, 120, 360, 900])
            if len(text) > max_chars:
                self.excerpt(payload, "ledger \u9879\u76ee", max_chars, text)
                checked += 1


class PrioritizeTests(unittest.TestCase):
    def ids(self, items, admitted=(), lead=()):
        result = prioritize_admitted_items(items, set(admitted), frozenset(lead))
        return [item.get("id") for item in result]

    def test_three_stable_tiers(self):
        items = [
            {"id": i}
            for i in (
                "item-003",
                "item-001",
                "affect",
                "replied-share:7",
                "item-002",
                "current-intent",
                "item-004",
            )
        ]
        self.assertEqual(
            self.ids(items, {"item-002", "item-001"}, {"affect", "current-intent"}),
            [
                "affect",
                "replied-share:7",
                "current-intent",
                "item-001",
                "item-002",
                "item-003",
                "item-004",
            ],
        )

    def test_lead_wins_over_admitted(self):
        items = [{"id": "item-001"}, {"id": "affect"}, {"id": "replied-share:1"}]
        both = {"item-001", "affect", "replied-share:1"}
        self.assertEqual(
            self.ids(items, both, {"affect"}),
            ["affect", "replied-share:1", "item-001"],
        )

    def test_same_objects_in_a_new_list(self):
        items = [{"id": "b"}, {"id": "a"}, {"id": "a"}, {}, {"id": None}, {"id": 5}]
        before = copy.deepcopy(items)
        result = prioritize_admitted_items(items, {"a"}, set())
        self.assertIsNot(result, items)
        self.assertEqual(items, before)
        self.assertEqual(len(result), len(items))
        self.assertEqual({id(item) for item in result}, {id(item) for item in items})
        self.assertEqual(result, [items[i] for i in (1, 2, 0, 3, 4, 5)])

    def test_empty_inputs(self):
        self.assertEqual(self.ids([]), [])
        self.assertEqual(self.ids([{"id": "b"}, {"id": "a"}]), ["b", "a"])


class PipelineTests(unittest.TestCase):
    def test_excerpt_then_compact(self):
        text = FILLER * 40 + "needle " + FILLER * 40
        item = recalled_item(text=text)
        result = compact_budget_payload(excerpt_oversized_item(item, "needle"))
        self.assertEqual(set(result), {"id", "basis", "text", "at", "who"})
        self.assertIn("needle", result["text"])
        self.assertTrue(result["text"].endswith(NOTE))


if __name__ == "__main__":
    unittest.main()
