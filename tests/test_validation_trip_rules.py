import json
import subprocess
import sys
import unittest
from contextlib import redirect_stdout
from io import StringIO
from unittest.mock import patch

from validation import trip_rules


class TripRulesAcceptanceTest(unittest.TestCase):
    def test_command_reports_observations_boundaries_and_versioned_profiles(self):
        output = subprocess.check_output([sys.executable, "-m", "validation.trip_rules"])
        cases = {case["case_id"]: case for case in json.loads(output)}

        self.assertTrue(all(case["passed"] for case in cases.values()))
        stop = cases["pass-through-two-fixes"]["actual"]
        self.assertEqual(len(stop["center_evidence_ids"]), 2)
        self.assertEqual(stop["verdict"], "pass")
        loss = cases["gps-loss-at-required-stop"]["actual"]
        self.assertEqual((loss["center_status"], loss["data_quality"], loss["verdict"]), ("unknown", "partial", "fail"))
        boundary = cases["schedule-boundaries"]
        self.assertEqual(boundary["thresholds"], {"min_delta_s": -300, "max_delta_s": 900})
        half = cases["exactly-half"]
        self.assertEqual(half["actual"], {"numerator": 5, "denominator": 10, "minimum_percent": 50, "verdict": "pass"})
        self.assertEqual(half["profile"]["rules_revision"], "qa-stop-share-on-time-1")

    def test_mismatch_reports_both_values_and_returns_failure(self):
        read_json = trip_rules.read_json

        def change_expectation(path):
            data = read_json(path)
            if path.name == "trip-rules.json":
                data["cases"][0]["expected"]["verdict"] = "fail"
            return data

        output = StringIO()
        with patch.object(trip_rules, "read_json", side_effect=change_expectation), redirect_stdout(output):
            code = trip_rules.main()

        first = json.loads(output.getvalue())[0]
        self.assertEqual(code, 1)
        self.assertEqual(first["case_id"], "normal-trip")
        self.assertFalse(first["passed"])
        self.assertEqual(first["expected"]["verdict"], "fail")
        self.assertEqual(first["actual"]["verdict"], "pass")
