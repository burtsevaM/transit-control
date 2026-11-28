import json
import subprocess
import sys
import unittest
from contextlib import redirect_stdout
from io import StringIO
from unittest.mock import patch

from validation import sim_v2


class SimV2AcceptanceTest(unittest.TestCase):
    def test_missing_dependency_is_explicitly_pending(self):
        with patch.object(sim_v2, "available", return_value=False):
            report = sim_v2.check_cases()
        self.assertEqual(report["status"], "pending-sim-v2")
        self.assertFalse(report["passed"])
        self.assertEqual(report["results"], [])

    def test_command_returns_success_or_pending_according_to_engine(self):
        process = subprocess.run([sys.executable, "-m", "validation.sim_v2"], capture_output=True)
        self.assertEqual(process.returncode, 0 if sim_v2.available() else 2, process.stderr)
        report = json.loads(process.stdout)
        self.assertEqual(len(report["results"]), 4 if sim_v2.available() else 0)

    def test_failed_report_returns_error_exit_code(self):
        with patch.object(sim_v2, "check_cases", return_value={"status": "checked", "passed": False}), redirect_stdout(StringIO()):
            self.assertEqual(sim_v2.main(), 1)

    @unittest.skipUnless(sim_v2.available(), "SIM v2 is still in PR #93")
    def test_computed_cases_keep_truth_out_of_math(self):
        analyze = sim_v2.analyze_trip
        calls = []

        def math_port(request):
            self.assertEqual(set(request), {"plan", "observations"})
            self.assertNotIn("ground_truth", json.dumps(request))
            calls.append(request)
            return analyze(request)

        with patch.object(sim_v2, "analyze_trip", side_effect=math_port):
            report = sim_v2.check_cases()
        self.assertTrue(report["passed"], report)
        self.assertGreaterEqual(len(calls), 4)

    @unittest.skipUnless(sim_v2.available(), "SIM v2 is still in PR #93")
    def test_dropped_buffered_packet_fails_independent_expectation(self):
        simulate = sim_v2.simulate

        def drop_packet(request):
            result = simulate(request)
            if any(effect["kind"] == "delivery_outage" for effect in request["config"]["scenario"]):
                result["deliveries"] = [d for d in result["deliveries"]
                                        if d["observation"]["measured_at"] != "2026-11-28T08:00:40Z"]
            return result

        with patch.object(sim_v2, "simulate", side_effect=drop_packet):
            report = sim_v2.check_cases()
        self.assertFalse(report["passed"])
        [failed] = [row for row in report["results"] if not row["passed"]]
        self.assertEqual(failed["case_id"], "outage-buffer-repeat")
        self.assertIn("missing_observations", {item["field"] for item in failed["differences"]})
