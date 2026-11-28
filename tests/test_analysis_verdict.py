import json
import subprocess
import sys
import unittest
from copy import deepcopy
from datetime import datetime, timedelta
from pathlib import Path

from jsonschema import ValidationError

from backend.analysis import analyze
from backend.analysis.profiles import evaluate_profiles
from backend.analysis.schedule import assess_schedule
from backend.analysis.verdict import analyze_trip, assess_trip
from backend.simulation import simulate
from contracts.fixtures import analysis_input


ROOT = Path(__file__).resolve().parents[1]
EXAMPLES = ROOT / "backend/analysis/examples"
QA = ROOT / "validation/scenarios"
SIM = ROOT / "data/simulation"


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


class VerdictTest(unittest.TestCase):
    def setUp(self):
        self.expectations = read_json(QA / "baseline-verdict.json")
        self.report_expectations = read_json(QA / "verdict-report.json")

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
                    reasons = run["analysis"]["assessment"]["reasons"]
                    self.assertTrue(set(reasons).isdisjoint(self.report_expectations["route_reasons"].values()))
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

    def test_unknown_stop_reasons_in_baseline_and_saved_checkpoint(self):
        request = read_json(EXAMPLES / "verdict-detour.json")
        case = self.report_expectations["off_plan_stop"]
        request["plan"]["stops"][1]["position"][1] += case["latitude_offset_deg"]
        checkpoint = {
            "rules_revision": "qa-end-checkpoint-1", "mode": "fixture",
            "stop_rule": "checkpoints", "checkpoints": [1],
        }
        run = analyze_trip(request, profiles=[checkpoint])
        self.assert_verdict(run, case)
        stop = run["schedule"]["stops"][1]
        self.assertEqual(stop["reason"], "stop_zone_off_plan")
        point = run["profile_results"][0]["criteria"]["checkpoints"]["points"][0]
        self.assertEqual(point["reason"], case["reason"])
        self.assertEqual(run["profile_results"][0]["assessment"]["verdict"], "fail")
        self.assertEqual(run["profile_results"], evaluate_profiles(json.loads(json.dumps(run)), [checkpoint]))

        for code, reason in self.report_expectations["saved_stop_reasons"].items():
            with self.subTest(code=code):
                saved = deepcopy(run)
                saved_stop = saved["schedule"]["stops"][1]
                if code == "reason_omitted":
                    del saved_stop["reason"]
                else:
                    saved_stop["reason"] = code
                assessment = assess_trip(
                    request["plan"], saved["schedule"], saved["analysis"]["events"],
                    vehicle_id="bus-01", gps_quality="sufficient",
                )
                self.assertEqual(assessment["verdict"], "fail")
                self.assertIn(f"Остановка 2 (end) — {reason}.", assessment["reasons"])
                saved["analysis"]["assessment"] = assessment
                [profile] = evaluate_profiles(saved, [checkpoint])
                self.assertEqual(profile["criteria"]["checkpoints"]["points"][0]["reason"], reason)

    def test_reports_confirmed_detour_and_gap_in_the_same_trip(self):
        case = self.report_expectations["detour_with_later_gap"]
        request = read_json(EXAMPLES / "verdict-detour.json")
        complete = analyze_trip(request)
        request["observations"] = [
            fix for fix in request["observations"] if fix["observation_id"] not in case["removed_observation_ids"]
        ]
        delay = timedelta(seconds=case["terminal_delay_s"])
        for fix in request["observations"][-2:]:
            fix["measured_at"] = (datetime.fromisoformat(fix["measured_at"]) + delay).isoformat()
        run = analyze_trip(request)
        self.assert_verdict(run, case)
        self.assertEqual(run["analysis"]["events"], complete["analysis"]["events"])
        self.assertEqual(run["route"]["gaps"], [case["gap"]])

    def test_reports_accuracy_overlapping_the_corridor_boundary(self):
        request = read_json(EXAMPLES / "verdict-detour.json")
        for fix in request["observations"][2:4]:
            fix["accuracy_m"] = 40
        run = analyze_trip(request)
        self.assertEqual(run["route"]["gaps"], [])
        self.assertEqual(set(run["route"]["diagnostics"]["uncertain_points"].values()), {"accuracy_overlaps_corridor"})
        self.assertEqual(run["analysis"]["events"], [])
        self.assertIn(
            self.report_expectations["route_reasons"]["accuracy_overlaps_corridor"],
            run["analysis"]["assessment"]["reasons"],
        )

    def test_surgut_report_matches_separate_sim_expectations(self):
        qa = self.report_expectations["surgut"]
        base = read_json(SIM / "surgut-input.json")
        self.assertEqual(base["config"]["seed"], qa["seed"])
        self.assertEqual(base["config"]["model_start_at"], qa["model_start_at"])
        plan = next(plan for plan in base["plans"] if plan["trip_id"] == qa["trip_id"])
        physical_detours = []
        for case in qa["cases"]:
            with self.subTest(case=case["id"]):
                variant = deepcopy(base)
                variant["config"]["scenario"] = [
                    effect for effect in base["config"]["scenario"] if effect["kind"] not in case["removed_effects"]
                ]
                if case["known_accuracy"]:
                    variant["config"]["scenario"].append(qa["known_accuracy_effect"])
                simulation = simulate(variant)
                truth = next(trip for trip in simulation["ground_truth"] if trip["trip_id"] == qa["trip_id"])
                physical = [event for event in truth["executed_events"] if event["kind"] == "route_deviation"]
                self.assertEqual(len(physical), case["physical_event_count"])
                if physical:
                    physical_detours.append(physical)
                request = analysis_input(plan, simulation["deliveries"])
                if case["id"] == "saved":
                    self.assertEqual(request, read_json(SIM / "example/analysis-input.json"))
                expected_accuracy = 0 if case["known_accuracy"] else None
                self.assertTrue(all(fix["accuracy_m"] == expected_accuracy for fix in request["observations"]))
                original = deepcopy(request)
                run = analyze_trip(request)
                self.assert_verdict(run, qa["expected_assessment"] | case)
                self.assertEqual(request, original)
                self.assertEqual(run["route"]["gaps"], [qa["gap"]] if case["has_gap"] else [])
                report_reasons = run["analysis"]["assessment"]["reasons"]
                route_reasons = self.report_expectations["route_reasons"]
                self.assertEqual(
                    [reason for reason in report_reasons if reason in route_reasons.values()],
                    [route_reasons[code] for code in case["route_limits"]],
                )
        self.assertEqual(len(physical_detours), 4)
        self.assertTrue(all(detour == physical_detours[0] for detour in physical_detours))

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
        self.assertIn(
            self.report_expectations["route_reasons"]["no_usable_observations"],
            run["analysis"]["assessment"]["reasons"],
        )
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

    def test_implausible_transition_explains_missing_route_evidence(self):
        request = read_json(EXAMPLES / "verdict-detour.json")
        first, last = request["observations"][0], request["observations"][-1]
        request["observations"] = [first, last | {"measured_at": "2026-11-28T08:00:00Z"}]
        run = analyze_trip(request)
        [gap] = run["route"]["gaps"]
        self.assertEqual((gap["quality"], gap["reason"]), ("unknown", "implausible_transition"))
        self.assertIn(
            self.report_expectations["route_reasons"]["implausible_transition"],
            run["analysis"]["assessment"]["reasons"],
        )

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

    def test_public_port_and_cli_apply_corridor_settings_to_trip_report(self):
        path = EXAMPLES / "verdict-detour.json"
        request = read_json(path)
        expected = read_json(QA / "observed-detour.json")
        computed = analyze(request)
        self.assertEqual(computed["mode"], "computed")
        self.assertEqual(len(computed["events"]), expected["event_count"])
        self.assertEqual(computed["events"][0]["evidence_ids"], expected["event"]["evidence_ids"])

        settings = {"exit_distance_m": 250, "return_distance_m": 140}
        details = json.loads(subprocess.check_output([
            sys.executable, "-m", "backend.analysis", "--analyze-trip", str(path),
            "--exit-distance-m", "250", "--return-distance-m", "140", "--verdict-details",
        ], cwd=ROOT))
        report = analyze(request, deviation_settings=settings)
        self.assertEqual(details["analysis"], report)
        self.assertEqual(report["events"], [])
        self.assertEqual(report["assessment"]["event_ids"], [])
        self.assertEqual(report["assessment"]["verdict"], "pass")
        recorded = details["route"]["settings"]["deviation_settings"]
        self.assertEqual({name: recorded[name] for name in settings}, settings)

    def test_corridor_settings_require_a_detection_mode(self):
        command = [sys.executable, "-m", "backend.analysis"]
        result = subprocess.run(
            command + ["--exit-distance-m", "250"], cwd=ROOT, capture_output=True, text=True,
        )
        self.assertEqual(result.returncode, 2)
        self.assertIn("Route deviation settings require", result.stderr)
        self.assertEqual(json.loads(subprocess.check_output(command, cwd=ROOT))["mode"], "fixture")
