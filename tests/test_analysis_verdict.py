import json
import subprocess
import sys
import unittest
from copy import deepcopy
from pathlib import Path

from jsonschema import ValidationError

from backend.analysis.schedule import assess_schedule
from backend.analysis.verdict import analyze_trip, assess_trip


ROOT = Path(__file__).resolve().parents[1]
EXAMPLES = ROOT / "backend/analysis/examples"
QA = ROOT / "validation/scenarios"


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


class VerdictTest(unittest.TestCase):
    def setUp(self):
        self.expectations = read_json(QA / "baseline-verdict.json")

    def assert_verdict(self, run, expected):
        analysis = run["analysis"]
        report = analysis["assessment"]
        stops = report["stops"]
        self.assertEqual(analysis["mode"], "computed")
        self.assertEqual(report["rules_revision"], self.expectations["rules_revision"])
        self.assertEqual(report["verdict"], expected["verdict"])
        self.assertEqual(report["data_quality"], expected["data_quality"])
        self.assertEqual(report["stop_coverage"], expected["confirmed_count"] / len(stops))
        self.assertEqual([row["status"] for row in stops], expected["statuses"])
        self.assertEqual([row["delta_s"] for row in run["schedule"]["stops"]], expected["deltas_s"])
        self.assertTrue(all(row["actual_at"] is None for row in stops if row["status"] != "visited"))
        self.assertEqual(len(analysis["events"]), expected["event_count"])
        self.assertEqual(report["event_ids"], [event["event_id"] for event in analysis["events"]])
        if "reason" in expected:
            self.assertTrue(any(expected["reason"] in reason for reason in report["reasons"]))

    def test_saved_inputs_match_manual_qa_expectations(self):
        detour = read_json(QA / "observed-detour.json")
        for case in self.expectations["cases"]:
            with self.subTest(input=case["input"], radius=case["radius_m"]):
                request = read_json(EXAMPLES / case["input"])
                before = deepcopy(request)
                run = analyze_trip(request, stop_radius_m=case["radius_m"])
                self.assert_verdict(run, case)
                self.assertEqual(request, before)
                if case["input"] == "verdict-detour.json":
                    stops = run["schedule"]["stops"]
                    expected_stops = self.expectations["detour_stops"]
                    self.assertEqual([row["actual_at"] for row in stops], expected_stops["actual_at"])
                    self.assertEqual([row["evidence_ids"] for row in stops], expected_stops["evidence_ids"])
                if case["event_count"]:
                    event = run["analysis"]["events"][0]
                    wanted = detour["event"]
                    for key in wanted.keys() - {"max_distance_m"}:
                        self.assertEqual(event[key], wanted[key], key)
                    self.assertAlmostEqual(
                        event["max_distance_m"], wanted["max_distance_m"], delta=detour["distance_tolerance_m"],
                    )

    def test_repeated_final_measurement_is_unknown_and_keeps_the_detour(self):
        request = read_json(EXAMPLES / "verdict-detour.json")
        expected = self.expectations["repeated_final_fix"]
        for radius in (50, 100):
            with self.subTest(radius=radius):
                complete = analyze_trip(request, stop_radius_m=radius)
                observations = [
                    obs for obs in request["observations"]
                    if obs["observation_id"] != expected["drop_observation_id"]
                ]
                repeated = next(
                    obs for obs in observations if obs["observation_id"] == expected["repeat_observation_id"]
                )
                truncated = request | {"observations": observations + [deepcopy(repeated)]}
                run = analyze_trip(truncated, stop_radius_m=radius)
                self.assert_verdict(run, expected)
                self.assertEqual(run["analysis"]["events"], complete["analysis"]["events"])

    def test_schedule_boundaries_and_repeated_stop_id(self):
        case = read_json(QA / "schedule.json")
        plan = read_json(EXAMPLES / case["plan"])
        visits = read_json(EXAMPLES / case["visits"])
        plan["stops"][-1]["stop_id"] = plan["stops"][0]["stop_id"]
        visits["stops"][-1]["stop_id"] = visits["stops"][0]["stop_id"]
        schedule = assess_schedule(plan, visits)
        report = assess_trip(plan, schedule, [], vehicle_id="bus", gps_quality="sufficient")
        self.assertEqual(report["verdict"], "fail")
        self.assertEqual(report["stop_coverage"], 6 / 8)
        self.assertEqual(report["stops"][0]["stop_id"], report["stops"][-1]["stop_id"])
        self.assertNotEqual(report["stops"][0]["actual_at"], report["stops"][-1]["actual_at"])
        self.assertEqual(report["reasons"], [
            "Подтверждены 6 из 8 плановых посещений.",
            "Остановка 1 (before) — посещение раньше допустимого времени.",
            "Остановка 5 (after) — посещение позже допустимого времени.",
            "Остановка 6 (bypass) — подтверждён пропуск остановки.",
            "Остановка 7 (gap) — недостаточно данных GPS для подтверждения посещения.",
        ])

    def test_saved_visit_versions_preserve_their_schedule_interpretation(self):
        case = read_json(QA / "schedule.json")
        plan = read_json(EXAMPLES / case["plan"])
        visits = read_json(EXAMPLES / case["visits"])
        plan["stops"] = plan["stops"][:2]
        visits["stops"] = visits["stops"][:2]
        for source, revision, planned_field, delta, verdict in (
            ("manual-stop-facts-2", "stop-schedule-2", "departure_at", -301, "fail"),
            ("stop-visits-1", "stop-schedule-1", "arrival_at", -271, "pass"),
            ("manual-stop-facts-1", "stop-schedule-1", "arrival_at", -271, "pass"),
        ):
            with self.subTest(source=source):
                schedule = assess_schedule(plan, visits | {"method_revision": source})
                report = assess_trip(plan, schedule, [], vehicle_id="bus", gps_quality="sufficient")
                self.assertEqual(schedule["method_revision"], revision)
                self.assertEqual(schedule["stops"][0]["delta_s"], delta)
                self.assertEqual(report["stops"][0]["planned_at"], plan["stops"][0][planned_field])
                self.assertEqual(report["verdict"], verdict)
                self.assertEqual(report["stop_coverage"], 1)

    def test_empty_track_with_known_vehicle_and_invalid_inputs(self):
        request = read_json(EXAMPLES / "stop-visits-forward.json")
        with self.assertRaisesRegex(ValueError, "does not match"):
            analyze_trip(request, vehicle_id="other-vehicle")
        with self.assertRaises(ValidationError):
            analyze_trip(request | {"ground_truth": {}})

        empty = request | {"observations": []}
        run = analyze_trip(empty, vehicle_id="bus")
        self.assert_verdict(run, {
            "verdict": "fail", "data_quality": "insufficient", "confirmed_count": 0,
            "statuses": ["unknown"] * 3, "deltas_s": [None] * 3, "event_count": 0,
        })
        self.assertEqual(run["analysis"]["assessment"]["vehicle_id"], "bus")
        processed = run["analysis"]["processed"]
        self.assertEqual(len(processed), 1)
        self.assertEqual(processed[0]["quality"], "unknown")
        self.assertIsNone(processed[0]["observation_id"])
        with self.assertRaisesRegex(ValueError, "vehicle ID"):
            analyze_trip(empty)

    def test_rejects_facts_from_other_plans_trips_and_stop_positions(self):
        request = read_json(EXAMPLES / "verdict-detour.json")
        run = analyze_trip(request)
        plan, schedule, events = request["plan"], run["schedule"], run["analysis"]["events"]

        with self.assertRaisesRegex(ValueError, "revisions must match"):
            assess_trip(plan | {"revision": "other"}, schedule, events, vehicle_id="bus", gps_quality="sufficient")
        wrong_stops = [schedule["stops"][1], schedule["stops"][0]]
        with self.assertRaisesRegex(ValueError, "does not match the planned stop"):
            assess_trip(plan, schedule | {"stops": wrong_stops}, events, vehicle_id="bus", gps_quality="sufficient")
        with self.assertRaisesRegex(ValueError, "belong to the planned trip"):
            other_events = [events[0] | {"trip_id": "other-trip"}]
            assess_trip(plan, schedule, other_events, vehicle_id="bus", gps_quality="sufficient")

    def test_interpolation_and_gap_are_visible_without_visits(self):
        request = read_json(EXAMPLES / "stop-visits-forward.json")
        first = request["observations"][0]
        request["observations"] = [
            first,
            first | {"observation_id": "at-20", "measured_at": "2026-11-28T08:00:20Z"},
            first | {"observation_id": "at-60", "measured_at": "2026-11-28T08:01:00Z"},
        ]
        analysis = analyze_trip(request)["analysis"]
        self.assertEqual([row["quality"] for row in analysis["processed"]],
                         ["observed", "estimated", "observed", "unknown", "observed"])
        self.assertEqual(analysis["assessment"]["stop_coverage"], 0)
        self.assertEqual(analysis["assessment"]["data_quality"], "partial")
        self.assertEqual(analysis["assessment"]["verdict"], "fail")

    def test_local_cli_outputs_v1_and_optional_replay_facts(self):
        path = EXAMPLES / "verdict-detour.json"
        args = [sys.executable, "-m", "backend.analysis", "--analyze-trip", str(path)]
        report = json.loads(subprocess.check_output(args, cwd=ROOT))
        with_details = args + ["--stop-radius-m", "100", "--verdict-details"]
        run = json.loads(subprocess.check_output(with_details, cwd=ROOT))
        self.assertEqual(run, json.loads(subprocess.check_output(with_details, cwd=ROOT)))
        self.assertEqual(run["analysis"], report)
        self.assertEqual(run["schedule"]["visit_method_revision"], "stop-visits-2")
        self.assertEqual(run["schedule"]["method_revision"], "stop-schedule-2")
        self.assertEqual(run["schedule"]["visit_settings"]["stop_radius_m"], 100)
        self.assertEqual(run["schedule"]["plan_revision"], read_json(path)["plan"]["revision"])
        self.assertEqual(run["route"]["method_revision"], "route-progress-1")
        self.assertEqual(run["route"]["settings"]["deviation_settings"]["exit_distance_m"], 150)
