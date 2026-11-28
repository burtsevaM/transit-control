import json
import subprocess
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from validation import comparison
from contracts.fixtures import analysis_input, example


class ComparisonAuditTest(unittest.TestCase):
    def test_hand_calculated_metrics_and_pairings(self):
        result = comparison.calibrate()
        self.assertTrue(result["passed"], result)
        self.assertEqual(len(result["results"]), 7)
        self.assertEqual(result, comparison.calibrate())

    def test_incorrect_counter_is_detected(self):
        summarize = comparison._summary

        def wrong_counter(*args):
            result = summarize(*args)
            return result | {"fn": result["fn"] + 1}

        with patch.object(comparison, "_summary", side_effect=wrong_counter):
            result = comparison.calibrate()
        self.assertFalse(result["passed"])
        self.assertTrue(all(any(item["field"] == "fn" for item in case["differences"])
                            for case in result["results"]))

    def test_command_explicitly_limits_calibration_scope(self):
        process = subprocess.run([sys.executable, "-m", "validation.comparison"], capture_output=True)
        self.assertEqual(process.returncode, 0, process.stderr)
        report = json.loads(process.stdout)
        self.assertEqual(report["scope"], "metric_calibration_only")
        self.assertTrue(report["passed"])

    def test_package_audit_rejects_evidence_outside_raw_gps_and_resolves_root(self):
        request = analysis_input(example("trip-plan"), example("telemetry"))
        analysis = example("analysis-result") | {"mode": "computed"}
        analysis["events"][0]["evidence_ids"] = ["not-a-raw-measurement"]
        outcome = comparison.score_trip([], analysis["events"])
        trip = {"trip_id": "trip-01", "variant": "normal", "slices": [],
                "analysis_input": "input", "results": "output", "methods": {"math": outcome}}
        saved = {"trips": [trip], "summary": {"all": {"math": comparison._summary([trip], "math")}},
                 "prediction_manifest_sha256": "example", "qa_reference_sha256": "example", "settings": {}}
        roots = []

        def read_checked(root, entry):
            roots.append(root)
            return request if entry == "input" else {"results": {"math": analysis}}

        with TemporaryDirectory() as workspace:
            reference = Path(workspace) / "reference.json"
            reference.write_text(json.dumps({"cases": {"trip-01": {"events": []}}}), encoding="utf-8")
            with patch.object(comparison, "compare", return_value=saved), patch.object(comparison, "REFERENCE", reference), patch.object(comparison, "checked_file", side_effect=read_checked):
                report = comparison.audit_package(Path("relative-predictions"), Path("relative-truth"))
        self.assertTrue(all(root.is_absolute() for root in roots))
        self.assertFalse(report["passed"])
        self.assertEqual([row["field"] for row in report["differences"]], ["trip-01/math/evidence_in_raw_input"])
