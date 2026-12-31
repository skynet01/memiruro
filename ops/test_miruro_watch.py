"""Unit tests for ops/miruro_watch.py: python3 -I ops/test_miruro_watch.py"""

import importlib.util
import sys
import unittest
from datetime import datetime, timezone
from pathlib import Path

spec = importlib.util.spec_from_file_location("miruro_watch", Path(__file__).with_name("miruro_watch.py"))
watch = importlib.util.module_from_spec(spec)
spec.loader.exec_module(watch)

LOGS = """[2026-12-06T04:00:00.000Z] [INFO] Playback stats {
  selections: 3
}
[2026-12-06T04:01:00.000Z] [WARN] ALERT api-contract: 5 decode failures on 2 endpoints in 10 min, see https://x.example/play/abc { endpoints: [] }
[2026-12-06T04:02:00.000Z] [WARN] Repeated selection failures for one title {
[2026-12-06T04:03:00.000Z] [INFO] NOTICE provider-change: kickassanime promoted after 6 healthy checks
[2026-12-06T04:04:00.000Z] [INFO] RECOVERED api-contract: decoded calls succeed again
"""


class ParseTests(unittest.TestCase):
    def test_parses_only_contract_lines_and_strips_urls(self):
        events = watch.parse_lines(LOGS)
        self.assertEqual([(e["type"], e["kind"]) for e in events],
                         [("ALERT", "api-contract"), ("NOTICE", "provider-change"), ("RECOVERED", "api-contract")])
        self.assertNotIn("http", events[0]["summary"])
        self.assertTrue(events[0]["summary"].endswith("see <url>"))


class EventTests(unittest.TestCase):
    def test_catalog_notice_hides_internal_label(self):
        summary = "Weekly catalog check flagged 2 of 29 titles. Search Miruro's own catalog."
        events = watch.parse_lines(f"[2026-12-17T06:12:13.723Z] [INFO] NOTICE id-audit: {summary}")
        active, messages = watch.evaluate_events({}, events, 100, False)
        self.assertEqual(messages, ["Miruro\n" + summary])
        self.assertEqual(active, {})

    def test_catalog_notice_puts_each_result_on_its_own_line(self):
        parts = ["Scan finished. " + "a" * 150, "Possible bug: " + "b" * 150, "Not found: " + "c" * 150]
        events = watch.parse_lines(f"[2026-12-17T06:12:13.723Z] [INFO] NOTICE id-audit: {' | '.join(parts)}")
        _, messages = watch.evaluate_events({}, events, 100, False)
        self.assertEqual(messages, ["Miruro\n" + "\n\n".join(parts)])

    def test_alert_once_then_recover(self):
        active, msgs = watch.evaluate_events({}, [{"type": "ALERT", "kind": "a", "summary": "s"}], 100, False)
        self.assertEqual(len(msgs), 1)
        active, msgs = watch.evaluate_events(active, [{"type": "ALERT", "kind": "a", "summary": "s2"}], 200, False)
        self.assertEqual(msgs, [])
        active, msgs = watch.evaluate_events(active, [], 100 + watch.REMINDER_SECONDS, False)
        self.assertEqual(len(msgs), 1)
        self.assertIn("reminder", msgs[0])
        active, msgs = watch.evaluate_events(active, [{"type": "RECOVERED", "kind": "a", "summary": "ok"}], 300, False)
        self.assertEqual(active, {})
        self.assertIn("recovered", msgs[0])

    def test_restart_clears_active_alerts(self):
        active, _ = watch.evaluate_events({}, [{"type": "ALERT", "kind": "a", "summary": "s"}], 100, False)
        active, msgs = watch.evaluate_events(active, [], 200, True)
        self.assertEqual(active, {})
        self.assertIn("restart", msgs[0])
        self.assertIn("unconfirmed", msgs[0])

    def test_source_notice_is_plain_and_actionable(self):
        summary = "Example, episode 5. No sources. Retry later."
        _, msgs = watch.evaluate_events({}, [{"type": "NOTICE", "kind": "no-sources", "summary": summary}], 100, False)
        self.assertEqual(msgs, ["Miruro\n" + summary])

    def test_recovered_without_alert_is_silent(self):
        _, msgs = watch.evaluate_events({}, [{"type": "RECOVERED", "kind": "a", "summary": "s"}], 100, False)
        self.assertEqual(msgs, [])


def at(hour, day=6):
    return datetime(2026, 12, day, hour, 0, tzinfo=timezone.utc).timestamp()


class SmokeTests(unittest.TestCase):
    def test_different_failed_checks_are_not_reported_as_the_same_failure(self):
        smoke, _ = watch.evaluate_smoke({}, False, ["poster"], at(14))
        _, msgs = watch.evaluate_smoke(smoke, False, ["stream"], at(15))
        self.assertIn("two end-to-end test runs", msgs[0].lower())
        self.assertNotIn("failed twice", msgs[0])
    def test_daily_schedule(self):
        self.assertFalse(watch.smoke_due({}, at(10)))
        self.assertTrue(watch.smoke_due({}, at(14)))
        self.assertFalse(watch.smoke_due({"status": "ok", "last_run_at": at(14)}, at(20)))
        self.assertTrue(watch.smoke_due({"status": "ok", "last_run_at": at(14)}, at(14, 7)))

    def test_failure_needs_confirmation_then_recovers(self):
        smoke, msgs = watch.evaluate_smoke({}, False, ["x"], at(14))
        self.assertEqual((smoke["status"], msgs), ("suspect", []))
        self.assertFalse(watch.smoke_due(smoke, at(14) + 60))
        self.assertTrue(watch.smoke_due(smoke, at(14) + watch.SMOKE_CONFIRM_SECONDS))
        smoke, msgs = watch.evaluate_smoke(smoke, False, ["x"], at(15))
        self.assertEqual(smoke["status"], "failing")
        self.assertIn("alert", msgs[0])
        smoke, msgs = watch.evaluate_smoke(smoke, False, ["x"], at(16))
        self.assertEqual(msgs, [])
        smoke, msgs = watch.evaluate_smoke(smoke, True, [], at(17))
        self.assertEqual(smoke["status"], "ok")
        self.assertIn("recovered", msgs[0])

    def test_flaky_single_failure_is_silent(self):
        smoke, _ = watch.evaluate_smoke({}, False, ["x"], at(14))
        smoke, msgs = watch.evaluate_smoke(smoke, True, [], at(15))
        self.assertEqual((smoke["status"], msgs), ("ok", []))


if __name__ == "__main__":
    sys.exit(unittest.main())
