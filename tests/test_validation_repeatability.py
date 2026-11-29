import json
import subprocess
import sys
import unittest
from io import StringIO
from unittest.mock import patch

from validation import repeatability


class RepeatabilityAcceptanceTest(unittest.TestCase):
    def test_public_sim_only_command_checks_v2_and_skips_assignment(self):
        process = subprocess.run(
            [sys.executable, "-m", "validation.repeatability", "--sim-only"],
            capture_output=True,
        )
        self.assertEqual(process.returncode, 0, process.stderr)
        report = json.loads(process.stdout)
        self.assertTrue(report["simulation"]["passed"])
        self.assertEqual(report["simulation"]["versions"]["simulator"], "sim-engine-2")
        self.assertTrue(all(report["simulation"]["checks"].values()))
        self.assertFalse(report["complete"])
        self.assertEqual(report["assignment"], [])

    def test_public_command_fails_on_assignment_mismatch(self):
        with (
            patch.object(sys, "argv", ["validation.repeatability"]),
            patch.object(repeatability, "check_repeatability", return_value={"passed": True}),
            patch.object(repeatability, "check_assignment", return_value=[{"passed": False}]),
            patch("sys.stdout", new_callable=StringIO) as output,
        ):
            self.assertEqual(repeatability.main(), 1)
        self.assertFalse(json.loads(output.getvalue())["passed"])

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
