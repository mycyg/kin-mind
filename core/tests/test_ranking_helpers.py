"""Unit tests for ranking_helpers."""

import threading
import time
import unittest

from eventmem.core.ranking_helpers import (
    device_lock_pair,
    format_rerank_document,
    recency_rrf_boost,
    serialized_inference,
)

NOW = "2026-06-15T12:00:00Z"
WEEK_AGO = "2026-06-08T12:00:00Z"
MAX_BOOST = 0.0020
JOIN_TIMEOUT = 10.0


class DeviceLockPairTests(unittest.TestCase):
    def assert_shared(self, embed_device, rerank_device):
        embed_lock, rerank_lock = device_lock_pair(embed_device, rerank_device)
        self.assertIs(embed_lock, rerank_lock)

    def assert_distinct(self, embed_device, rerank_device):
        embed_lock, rerank_lock = device_lock_pair(embed_device, rerank_device)
        self.assertIsNot(embed_lock, rerank_lock)

    def test_shared_when_either_device_is_mps(self):
        for pair in (("mps", "mps"), ("mps", "cpu"), ("cpu", "mps")):
            with self.subTest(pair=pair):
                self.assert_shared(*pair)

    def test_shared_for_indexed_mps_device(self):
        for pair in (("mps:0", "cpu"), ("cuda:0", "mps:1"), ("mps:0", "mps:1")):
            with self.subTest(pair=pair):
                self.assert_shared(*pair)

    def test_device_names_are_normalized(self):
        for pair in ((" MPS ", "cpu"), ("cpu", "\tMps:0\n")):
            with self.subTest(pair=pair):
                self.assert_shared(*pair)

    def test_distinct_for_non_mps_devices(self):
        for pair in (("cpu", "cpu"), ("cuda", "cuda"), ("cuda:0", "cpu")):
            with self.subTest(pair=pair):
                self.assert_distinct(*pair)

    def test_distinct_for_empty_or_none_devices(self):
        for pair in (("", ""), (None, None), (None, "cpu")):
            with self.subTest(pair=pair):
                self.assert_distinct(*pair)

    def test_mps_lookalikes_are_not_shared(self):
        for name in ("mpsx", "mps0", "xmps", "cuda:mps"):
            with self.subTest(name=name):
                self.assert_distinct(name, "cpu")

    def test_locks_are_unlocked_plain_locks(self):
        for pair in (("mps", "cpu"), ("cpu", "cpu")):
            with self.subTest(pair=pair):
                locks = device_lock_pair(*pair)
                self.assertEqual(len(locks), 2)
                for lock in locks:
                    self.assertIsInstance(lock, type(threading.Lock()))
                    self.assertFalse(lock.locked())

    def test_each_call_returns_new_locks(self):
        first, _ = device_lock_pair("mps", "mps")
        second, _ = device_lock_pair("mps", "mps")
        self.assertIsNot(first, second)


class SerializedInferenceTests(unittest.TestCase):
    def setUp(self):
        self.lock = threading.Lock()

    def test_lock_is_held_in_body_and_released_after(self):
        with serialized_inference(self.lock) as value:
            self.assertIsNone(value)
            self.assertTrue(self.lock.locked())
        self.assertFalse(self.lock.locked())

    def test_sync_fn_runs_once_after_body_while_lock_is_held(self):
        events = []

        def sync_fn():
            events.append(("sync", self.lock.locked()))

        with serialized_inference(self.lock, sync_fn=sync_fn):
            events.append(("body", self.lock.locked()))
        self.assertEqual(events, [("body", True), ("sync", True)])
        self.assertFalse(self.lock.locked())

    def test_sync_fn_runs_when_body_raises(self):
        events = []

        def sync_fn():
            events.append(self.lock.locked())

        with self.assertRaisesRegex(RuntimeError, "inference failed"):
            with serialized_inference(self.lock, sync_fn=sync_fn):
                raise RuntimeError("inference failed")
        self.assertEqual(events, [True])
        self.assertFalse(self.lock.locked())

    def test_sync_fn_error_does_not_break_success(self):
        calls = []

        def sync_fn():
            calls.append("sync")
            raise ValueError("sync failed")

        def infer():
            with serialized_inference(self.lock, sync_fn=sync_fn):
                return "result"

        self.assertEqual(infer(), "result")
        self.assertEqual(calls, ["sync"])
        self.assertFalse(self.lock.locked())

    def test_sync_fn_error_does_not_mask_body_error(self):
        original = RuntimeError("inference failed")

        def sync_fn():
            raise ValueError("sync failed")

        with self.assertRaises(RuntimeError) as caught:
            with serialized_inference(self.lock, sync_fn=sync_fn):
                raise original
        self.assertIs(caught.exception, original)
        self.assertFalse(self.lock.locked())

    def test_non_callable_sync_fn_is_ignored(self):
        with serialized_inference(self.lock, sync_fn="not callable"):
            pass
        self.assertFalse(self.lock.locked())

    def test_lock_is_reusable_after_failure(self):
        with self.assertRaises(RuntimeError):
            with serialized_inference(self.lock):
                raise RuntimeError("inference failed")
        with serialized_inference(self.lock):
            self.assertTrue(self.lock.locked())


class ConcurrencyTests(unittest.TestCase):
    def run_threads(self, targets):
        """Run targets concurrently and re-raise any worker failure."""
        errors = []

        def guarded(target):
            try:
                target()
            except BaseException as exc:
                errors.append(exc)

        threads = [
            threading.Thread(target=guarded, args=(target,), daemon=True)
            for target in targets
        ]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(JOIN_TIMEOUT)
        self.assertFalse(any(thread.is_alive() for thread in threads), "deadlock")
        if errors:
            raise errors[0]

    def test_shared_lock_never_overlaps_embed_and_rerank(self):
        embed_lock, rerank_lock = device_lock_pair("mps", "cpu")
        self.assertIs(embed_lock, rerank_lock)
        threads_per_role, iterations = 4, 10
        start = threading.Barrier(2 * threads_per_role)
        active = []
        overlaps = []
        body_runs = []
        sync_runs = []

        def worker(role, lock, fails):
            def sync_fn():
                # The section only ends here, so a lock released before
                # sync_fn would show up as an overlap.
                time.sleep(0.0005)
                sync_runs.append(role)
                active.remove(role)

            def infer():
                with serialized_inference(lock, sync_fn=sync_fn):
                    active.append(role)
                    snapshot = list(active)
                    if len(snapshot) != 1:
                        overlaps.append(snapshot)
                    time.sleep(0.0005)
                    body_runs.append(role)
                    if fails:
                        raise RuntimeError("inference failed")

            start.wait(JOIN_TIMEOUT)
            for _ in range(iterations):
                if fails:
                    with self.assertRaisesRegex(RuntimeError, "inference failed"):
                        infer()
                else:
                    infer()

        self.run_threads(
            [
                lambda role=role, lock=lock, fails=(index == 0): worker(role, lock, fails)
                for role, lock in (("embed", embed_lock), ("rerank", rerank_lock))
                for index in range(threads_per_role)
            ]
        )

        self.assertEqual(overlaps, [])
        self.assertEqual(active, [])
        for runs in (body_runs, sync_runs):
            self.assertEqual(runs.count("embed"), threads_per_role * iterations)
            self.assertEqual(runs.count("rerank"), threads_per_role * iterations)
        self.assertFalse(embed_lock.locked())

    def test_shared_lock_blocks_rerank_until_embed_sync_finishes(self):
        embed_lock, rerank_lock = device_lock_pair("mps", "mps")
        embed_entered = threading.Event()
        rerank_attempting = threading.Event()
        events = []

        def embed_sync():
            time.sleep(0.05)
            events.append("embed_sync")

        def embed():
            with self.assertRaises(RuntimeError):
                with serialized_inference(embed_lock, sync_fn=embed_sync):
                    embed_entered.set()
                    self.assertTrue(rerank_attempting.wait(JOIN_TIMEOUT))
                    time.sleep(0.05)
                    events.append("embed_body")
                    raise RuntimeError("inference failed")

        def rerank():
            self.assertTrue(embed_entered.wait(JOIN_TIMEOUT))
            rerank_attempting.set()
            with serialized_inference(rerank_lock):
                events.append("rerank_body")

        self.run_threads([embed, rerank])
        self.assertEqual(events, ["embed_body", "embed_sync", "rerank_body"])

    def test_distinct_locks_allow_overlap(self):
        # Control: both bodies must be inside at once for the barrier to open.
        embed_lock, rerank_lock = device_lock_pair("cuda:0", "cpu")
        both_inside = threading.Barrier(2)

        def infer(lock):
            with serialized_inference(lock):
                both_inside.wait(JOIN_TIMEOUT)

        self.run_threads([lambda: infer(embed_lock), lambda: infer(rerank_lock)])
        self.assertFalse(both_inside.broken)


class RecencyRrfBoostTests(unittest.TestCase):
    def test_missing_timestamps_return_zero(self):
        for item_ts, now_ts in ((None, NOW), ("", NOW), (NOW, None), (NOW, "")):
            with self.subTest(item_ts=item_ts, now_ts=now_ts):
                self.assertEqual(recency_rrf_boost(item_ts, now_ts), 0.0)

    def test_non_positive_parameters_return_zero(self):
        for kwargs in (
            {"max_boost": 0.0},
            {"max_boost": -0.001},
            {"half_life_days": 0.0},
            {"half_life_days": -7.0},
        ):
            with self.subTest(kwargs=kwargs):
                self.assertEqual(recency_rrf_boost(NOW, NOW, **kwargs), 0.0)

    def test_non_finite_parameters_return_zero(self):
        for name in ("max_boost", "half_life_days"):
            for value in (float("nan"), float("inf"), float("-inf")):
                with self.subTest(name=name, value=value):
                    for item_ts in (WEEK_AGO, NOW):
                        self.assertEqual(recency_rrf_boost(item_ts, NOW, **{name: value}), 0.0)

    def test_invalid_timestamps_return_zero(self):
        for bad in (
            "not-a-date",
            "   ",
            "Z",
            "2026-13-01T00:00:00Z",
            "2026-02-30T00:00:00Z",
            "202606-15",
            "2026-0615",
            "2026-06-15T1200:00",
            "2026-06-15T12:0000",
            "2026-06-15T25:00:00Z",
            "2026-06-15T12:00:00+99:00",
            "2026-06-15T12:00:00+05:99",
            "2026-06-15T12:00:00ZZ",
            "2026-06-15T12:00:00Z+00:00",
            "2026-06-15T12:00:00Z trailing",
            "2026-06-15x12:00:00Z",
            "2026-06-15+05:00",
            "2026-06-15T",
            "1781524800",
        ):
            with self.subTest(bad=bad):
                self.assertEqual(recency_rrf_boost(bad, NOW), 0.0)
                self.assertEqual(recency_rrf_boost(NOW, bad), 0.0)

    def test_same_instant_returns_max_boost(self):
        self.assertEqual(recency_rrf_boost(NOW, NOW), MAX_BOOST)

    def test_future_item_returns_max_boost(self):
        self.assertEqual(recency_rrf_boost("2026-06-16T12:00:00Z", NOW), MAX_BOOST)

    def test_half_life_decay(self):
        self.assertAlmostEqual(recency_rrf_boost(WEEK_AGO, NOW), 0.0010, places=12)
        self.assertAlmostEqual(
            recency_rrf_boost("2026-06-01T12:00:00Z", NOW), 0.0005, places=12
        )

    def test_custom_half_life_and_max_boost(self):
        boost = recency_rrf_boost(
            "2026-06-14T12:00:00Z", NOW, half_life_days=1.0, max_boost=0.5
        )
        self.assertAlmostEqual(boost, 0.25, places=12)

    def test_sub_day_age_uses_fractional_days(self):
        boost = recency_rrf_boost("2026-06-15T00:00:00Z", NOW, half_life_days=0.5)
        self.assertAlmostEqual(boost, 0.0010, places=12)

    def test_result_is_always_float(self):
        for item_ts in (None, NOW, WEEK_AGO):
            with self.subTest(item_ts=item_ts):
                self.assertIsInstance(recency_rrf_boost(item_ts, NOW, max_boost=1), float)

    def test_equivalent_timestamp_forms(self):
        expected = recency_rrf_boost(WEEK_AGO, NOW)
        for item_ts in (
            "2026-06-08T12:00:00",
            "2026-06-08 12:00:00",
            "2026-06-08T12:00",
            "2026-06-08T12",
            "20260608T120000Z",
            "2026-06-08T12:00:00z",
            "  2026-06-08T12:00:00Z  ",
            "2026-06-08T12:00:00+00:00",
            "2026-06-08T12:00:00+0000",
            "2026-06-08 12:00:00+00",
            "2026-06-08T17:30:00+05:30",
            "2026-06-08T07:00:00-0500",
            "2026-06-08T07:00:00-05",
            "2026-06-08T12:00:00.0Z",
            "2026-06-08T12:00:00.000Z",
            "2026-06-08T12:00:00.000000000Z",
        ):
            with self.subTest(item_ts=item_ts):
                self.assertEqual(recency_rrf_boost(item_ts, NOW), expected)

    def test_fractional_seconds_keep_their_value(self):
        expected = recency_rrf_boost("2026-06-08T12:00:00.500000Z", NOW)
        self.assertNotEqual(expected, recency_rrf_boost(WEEK_AGO, NOW))
        for fraction in (".5", ",5", ".50", ".500", ".500000000"):
            with self.subTest(fraction=fraction):
                item_ts = f"2026-06-08T12:00:00{fraction}Z"
                self.assertEqual(recency_rrf_boost(item_ts, NOW), expected)

    def test_date_only_is_utc_midnight(self):
        self.assertEqual(
            recency_rrf_boost("2026-06-08", NOW),
            recency_rrf_boost("2026-06-08T00:00:00Z", NOW),
        )

    def test_offset_decides_past_versus_future(self):
        # 13:00+02:00 is 11:00Z (past); 11:00-02:00 is 13:00Z (future).
        self.assertLess(recency_rrf_boost("2026-06-15T13:00:00+02:00", NOW), MAX_BOOST)
        self.assertEqual(recency_rrf_boost("2026-06-15T11:00:00-02:00", NOW), MAX_BOOST)

    def test_strictly_decreasing_and_bounded(self):
        newest_first = [
            NOW,
            "2026-06-15T11:59:59Z",
            "2026-06-15T11:00:00Z",
            "2026-06-14T12:00:00Z",
            WEEK_AGO,
            "2026-05-15T12:00:00Z",
            "2025-06-15T12:00:00Z",
            "2016-06-15T12:00:00Z",
        ]
        boosts = [recency_rrf_boost(item_ts, NOW) for item_ts in newest_first]
        for newer, older in zip(boosts, boosts[1:]):
            self.assertGreater(newer, older)
        for boost in boosts:
            self.assertGreaterEqual(boost, 0.0)
            self.assertLessEqual(boost, MAX_BOOST)

    def test_extreme_age_stays_bounded(self):
        boost = recency_rrf_boost("0001-01-01T00:00:00+14:00", "9999-12-31T23:59:59-12:00")
        self.assertGreaterEqual(boost, 0.0)
        self.assertLess(boost, MAX_BOOST)

    def test_offsets_crossing_the_calendar_limits(self):
        for item_ts, now_ts in (
            ("0001-01-01T00:00:00+14:00", "0001-01-01T10:00:00"),
            ("9999-12-31T11:00:00", "9999-12-31T23:00:00-12:00"),
        ):
            with self.subTest(item_ts=item_ts):
                self.assertEqual(recency_rrf_boost(item_ts, now_ts, half_life_days=1), 0.001)


class FormatRerankDocumentTests(unittest.TestCase):
    def test_empty_text_returns_empty(self):
        for text in ("", "   \n", None):
            with self.subTest(text=text):
                self.assertEqual(
                    format_rerank_document(text, occurred_at=NOW, speaker="alice"), ""
                )

    def test_non_positive_max_chars_returns_empty(self):
        for max_chars in (0, -1):
            with self.subTest(max_chars=max_chars):
                self.assertEqual(format_rerank_document("hello", max_chars=max_chars), "")

    def test_header_variants(self):
        for kwargs, expected in (
            ({"occurred_at": NOW, "speaker": "alice"}, "[2026-06-15 | alice] hello"),
            ({"occurred_at": NOW}, "[2026-06-15] hello"),
            ({"speaker": "bob"}, "[bob] hello"),
            ({}, "hello"),
        ):
            with self.subTest(kwargs=kwargs):
                self.assertEqual(format_rerank_document("  hello\n", **kwargs), expected)

    def test_date_only_occurred_at(self):
        self.assertEqual(
            format_rerank_document("hello", occurred_at="2026-06-15"), "[2026-06-15] hello"
        )

    def test_invalid_dates_are_ignored(self):
        for occurred_at in (
            "",
            "yesterday",
            "2026-6-15",
            "2026/06/15",
            "on 2026-06-15",
            "2026-00-15",
            "2026-13-15",
            "2026-06-00",
            "2026-06-32",
            "2026-06-150",
            "0000-01-01",
            "2026-02-29",
            "2026-02-30T12:00:00Z",
            "2026-04-31",
        ):
            with self.subTest(occurred_at=occurred_at):
                self.assertEqual(
                    format_rerank_document("hello", occurred_at=occurred_at, speaker="bob"),
                    "[bob] hello",
                )

    def test_date_range_boundaries_are_accepted(self):
        for date in ("0001-01-01", "2024-02-29", "2026-01-01", "9999-12-31"):
            with self.subTest(date=date):
                self.assertEqual(
                    format_rerank_document("hello", occurred_at=date), f"[{date}] hello"
                )

    def test_speaker_whitespace_is_collapsed(self):
        self.assertEqual(
            format_rerank_document("hello", speaker="  alice \t\n  bob  "),
            "[alice bob] hello",
        )

    def test_blank_speaker_is_ignored(self):
        for speaker in ("", " \t\n", None):
            with self.subTest(speaker=speaker):
                self.assertEqual(
                    format_rerank_document("hello", occurred_at=NOW, speaker=speaker),
                    "[2026-06-15] hello",
                )

    def test_speaker_is_truncated_to_24_chars(self):
        for speaker, expected in (
            ("a" * 24, "a" * 24),
            ("a" * 25, "a" * 24),
            ("a" * 23 + " bob", "a" * 23),
        ):
            with self.subTest(speaker=speaker):
                self.assertEqual(
                    format_rerank_document("hello", speaker=speaker), f"[{expected}] hello"
                )

    def test_existing_date_header_is_not_duplicated(self):
        for text in (
            "[2026-06-15] hello",
            "[2026-06-15 | alice] hello",
            "[2026-06-15|alice] hello",
            "[2026-06-15 12:00] hello",
            "[2026-06-15T12:00:00Z] hello",
        ):
            with self.subTest(text=text):
                self.assertEqual(
                    format_rerank_document(text, occurred_at="2026-06-01", speaker="bob"),
                    text,
                )

    def test_existing_header_text_is_still_truncated(self):
        self.assertEqual(
            format_rerank_document("  [2026-06-15] hello", speaker="bob", max_chars=15),
            "[2026-06-15] he",
        )

    def test_other_brackets_still_get_a_header(self):
        for text in (
            "[todo] hello",
            "[2026-06-15x] hello",
            "2026-06-15 hello",
            "[2026-02-30] hello",
            "[2026-06-15 | hello",
        ):
            with self.subTest(text=text):
                self.assertEqual(
                    format_rerank_document(text, speaker="bob"), f"[bob] {text}"
                )

    def test_formatting_dated_output_again_is_a_no_op(self):
        once = format_rerank_document("hello", occurred_at=NOW, speaker="alice")
        twice = format_rerank_document(once, occurred_at=NOW, speaker="alice")
        self.assertEqual(once, twice)

    def test_default_max_chars_is_600(self):
        result = format_rerank_document("x" * 1000, occurred_at=NOW)
        self.assertEqual(result, "[2026-06-15] " + "x" * 587)
        self.assertEqual(len(result), 600)

    def test_max_chars_around_header_length(self):
        # "[bob] " is 6 characters; text "hello" brings the total to 11.
        for max_chars, expected in (
            (5, "hello"),
            (6, "hello"),
            (7, "[bob] h"),
            (10, "[bob] hell"),
            (11, "[bob] hello"),
            (12, "[bob] hello"),
        ):
            with self.subTest(max_chars=max_chars):
                self.assertEqual(
                    format_rerank_document("hello", speaker="bob", max_chars=max_chars),
                    expected,
                )

    def test_text_is_cut_when_header_does_not_fit(self):
        self.assertEqual(
            format_rerank_document("hello", occurred_at=NOW, speaker="alice", max_chars=3),
            "hel",
        )


if __name__ == "__main__":
    unittest.main()
