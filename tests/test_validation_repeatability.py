import json
import subprocess
import sys
import unittest
from unittest.mock import patch

from validation import repeatability


class RepeatabilityAcceptanceTest(unittest.TestCase):
    def test_public_command_reports_sim_success_and_pending_backend(self):
        for args, expected_code in (([], 2), (["--sim-only"], 0)):
            with self.subTest(args=args):
                process = subprocess.run(
                    [sys.executable, "-m", "validation.repeatability", *args],
                    capture_output=True,
                )
                self.assertEqual(process.returncode, expected_code, process.stderr)
                report = json.loads(process.stdout)
                self.assertTrue(report["simulation"]["passed"])
                self.assertTrue(all(report["simulation"]["checks"].values()))
                self.assertFalse(report["complete"])
                self.assertEqual(len(report["assignment"]), 3)
                self.assertTrue(all(case["status"] == "pending-backend" for case in report["assignment"]))

    def test_different_second_run_is_detected(self):
        original = repeatability.simulate
        calls = 0

        def changed_second_run(request):
            nonlocal calls
            result = original(request)
            calls += 1
            if calls == 2:
                result["deliveries"] = []
            return result

        with patch.object(repeatability, "simulate", side_effect=changed_second_run):
            result = repeatability.check_repeatability()

        self.assertFalse(result["passed"])
        self.assertFalse(result["checks"]["deliveries_equal"])
