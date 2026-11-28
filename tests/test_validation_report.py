import json
import subprocess
import sys
import unittest
from contextlib import redirect_stdout
from io import StringIO
from unittest.mock import patch

from validation import report


class QualityReportTest(unittest.TestCase):
    def test_comparison_reuses_inputs_and_rules_and_repeats_exactly(self):
        first = report.build_report(compare=True)
        self.assertEqual(first, report.build_report(compare=True))
        self.assertTrue(first["passed"])
        self.assertEqual(len(first["results"]), 6)
        for case_id in ("visible-detour", "detour-inside-gps-gap"):
            rows = [row for row in first["results"] if row["case_id"] == case_id]
            self.assertEqual(len({row["input_sha256"] for row in rows}), 1)
            self.assertEqual(len({row["rules_revision"] for row in rows}), 1)
            self.assertTrue(all(row["method_versions"] and row["settings"] for row in rows))

    def test_missing_event_leaves_reproducible_example_of_error(self):
        detector = report.detect_route_deviations

        def miss_event(request):
            return detector(request) | {"events": []}

        with patch.object(report, "detect_route_deviations", side_effect=miss_event):
            result = report.build_report(compare=True)
        self.assertFalse(result["passed"])
        [failed] = [row for row in result["results"] if not row["passed"]]
        self.assertEqual((failed["case_id"], failed["method"]), ("visible-detour", "corridor"))
        self.assertEqual(failed["actual"]["missed"], 1)
        self.assertTrue(failed["differences"])
        with patch.object(report, "build_report", return_value=result), patch.object(sys, "argv", ["report"]), redirect_stdout(StringIO()):
            self.assertEqual(report.main(), 1)

    def test_default_command_reports_both_math_cases(self):
        process = subprocess.run([sys.executable, "-m", "validation.report"], capture_output=True)
        self.assertEqual(process.returncode, 0, process.stderr)
        result = json.loads(process.stdout)
        self.assertEqual(len(result["results"]), 2)
        self.assertEqual({row["method"] for row in result["results"]}, {"math-trip"})
