import json
import subprocess
import sys
import unittest

from validation.route_events import score_events


class RouteEventsAcceptanceTest(unittest.TestCase):
    def test_offline_cases_report_distinct_route_and_gps_outcomes(self):
        raw = subprocess.check_output([sys.executable, "-m", "validation.route_events"])
        cases = {case["case_id"]: case for case in json.loads(raw)}

        self.assertEqual(len(cases), 9)
        self.assertTrue(all(case["passed"] for case in cases.values()))
        for kind in ("observed-detour", "observed-shortcut"):
            with self.subTest(kind=kind):
                self.assertEqual(cases[kind]["actual"]["matched"], 1)
                self.assertEqual(cases[kind]["actual"]["mismatches"], [])
                self.assertEqual(cases[f"{kind}-hidden"]["actual"]["unobservable"], 1)
                self.assertEqual(cases[f"{kind}-hidden"]["actual"]["missed"], 0)
        self.assertTrue(cases["gps_loss"]["actual"]["moving"])
        self.assertEqual(cases["gps_loss"]["actual"]["fixes"], 0)
        self.assertFalse(cases["breakdown"]["actual"]["moving"])
        self.assertEqual(cases["breakdown"]["actual"]["fixes"], 4)

    def test_wrong_event_counts_as_false_positive_and_leaves_visible_event_missed(self):
        reference = {"kind": "route_deviation", "start_at": "2026-11-28T08:00:10Z",
                     "end_at": "2026-11-28T08:00:30Z"}
        separate_event = reference | {"start_at": reference["end_at"], "end_at": "2026-11-28T08:00:45Z"}

        metrics, match = score_events([separate_event], reference, observable=True)

        self.assertIsNone(match)
        self.assertEqual(metrics, {"matched": 0, "false_positives": 1, "missed": 1, "unobservable": 0})
