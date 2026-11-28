import json
import subprocess
import sys
import unittest
from copy import deepcopy
from datetime import datetime, timedelta
from pathlib import Path

from jsonschema import ValidationError

from backend.analysis.gps_quality import prepare_observations
from backend.analysis.stop_visits import analyze_stop_visits


ROOT = Path(__file__).resolve().parents[1]
EXAMPLES = ROOT / "backend/analysis/examples"
EXPECTATIONS = ROOT / "validation/scenarios/stop-visits.json"


def load_example(name):
    return json.loads((EXAMPLES / f"stop-visits-{name}.json").read_text(encoding="utf-8"))


class StopVisitsTest(unittest.TestCase):
    def test_saved_trips_match_independent_expectations(self):
        scenarios = json.loads(EXPECTATIONS.read_text(encoding="utf-8"))
        for case in scenarios["cases"]:
            with self.subTest(input=case["input"]):
                request = json.loads((EXAMPLES / case["input"]).read_text(encoding="utf-8"))
                original = deepcopy(request)
                result = analyze_stop_visits(request, **scenarios["settings"])

                self.assertEqual(request, original)
                self.assertEqual(result["mode"], "computed")
                self.assertEqual(result["plan_revision"], request["plan"]["revision"])
                self.assertEqual(result["settings"]["stop_radius_m"], 50)
                self.assertEqual(result, analyze_stop_visits(request))
                usable_ids = {row["observation_id"] for row in prepare_observations(request)["usable"]}
                expected_stops = [row | {"trip_id": request["plan"]["trip_id"]} for row in case["expected"]]
                self.assertEqual(result["stops"], expected_stops)
                self.assertTrue(all(set(row["evidence_ids"]) <= usable_ids for row in result["stops"]))

    def test_one_branch_does_not_credit_both_stops_and_tied_progress_stays_unknown(self):
        request = load_example("parallel")
        first_branch = request | {"observations": request["observations"][:6]}
        outbound, inbound = analyze_stop_visits(first_branch)["stops"][1:3]
        self.assertEqual(outbound["evidence_ids"], ["gps-3", "gps-6", "gps-9", "gps-12"])
        self.assertEqual(inbound["status"], "unknown")
        self.assertIsNone(inbound["actual_at"])

        stop = request["plan"]["stops"][1]
        longitude = stop["position"][0]
        latitude = request["plan"]["stops"][2]["position"][1] / 2
        point = request["observations"][3] | {"position": [longitude, latitude]}
        second = point | {"observation_id": "second-midpoint", "measured_at": _offset(point, 1)}
        tied = analyze_stop_visits(request | {"observations": [point, second]})["stops"][1:3]
        self.assertEqual([row["status"] for row in tied], ["unknown", "unknown"])
        self.assertEqual([row["reason"] for row in tied], ["ambiguous_stop_match", "ambiguous_stop_match"])

    def test_repeated_stop_id_and_position_keep_two_ordered_occurrences(self):
        request = load_example("parallel")
        plan = request["plan"]
        plan["stops"][-1].update(stop_id="start", position=plan["stops"][0]["position"].copy())
        first, _, _, last = analyze_stop_visits(request)["stops"]
        self.assertEqual((first["stop_index"], last["stop_index"]), (0, 3))
        self.assertEqual((first["stop_id"], last["stop_id"]), ("start", "start"))
        self.assertEqual((first["status"], last["status"]), ("visited", "visited"))
        self.assertEqual((first["evidence_ids"], last["evidence_ids"]), (["gps-start", "gps-0"], ["gps-32", "gps-34"]))

    def test_repeat_at_same_coordinate_after_a_full_lap(self):
        request = load_example("parallel")
        plan = request["plan"]
        first, last = plan["stops"][0], plan["stops"][-1]
        plan["coordinates"].append(plan["coordinates"][0])
        plan["road_ids"].append("lap-close")
        plan["stops"] = [first, last | {"stop_id": first["stop_id"], "position": first["position"]}]
        last_fix = request["observations"][-1]
        request["observations"].append(last_fix | {
            "observation_id": "gps-lap-close", "position": first["position"],
            "measured_at": _offset(last_fix, 1),
        })

        first_visit, second_visit = analyze_stop_visits(request)["stops"]
        self.assertEqual([first_visit["status"], second_visit["status"]], ["visited", "visited"])
        self.assertEqual(first_visit["evidence_ids"], ["gps-start", "gps-0", "gps-3"])
        self.assertEqual(second_visit["evidence_ids"], ["gps-32", "gps-34", "gps-lap-close"])

    def test_short_and_long_gaps_do_not_prove_a_skipped_stop(self):
        request = load_example("forward")
        first, before, *_, after, end = request["observations"]
        for gap_s, quality in [(20, "estimated"), (31, "unknown")]:
            with self.subTest(gap_s=gap_s):
                after = after | {"measured_at": _offset(before, gap_s)}
                end = end | {"measured_at": _offset(after, 2)}
                request["observations"] = [first, before, after, end]
                self.assertEqual(prepare_observations(request)["gaps"][0]["quality"], quality)

                visit = analyze_stop_visits(request)["stops"][1]
                self.assertEqual(visit["status"], "unknown")
                self.assertIsNone(visit["actual_at"])
                self.assertEqual(visit["evidence_ids"], [])
                self.assertEqual(analyze_stop_visits(request)["stops"][2]["status"], "visited")

    def test_sparse_even_without_a_marked_gap_cannot_prove_a_bypass(self):
        request = load_example("bypass")
        origin = request["observations"][0]
        for point, offset in zip(request["observations"], [0, 8, 18, 28, 38, 48, 53], strict=True):
            point["measured_at"] = _offset(origin, offset)
        self.assertEqual(prepare_observations(request)["gaps"], [])
        self.assertEqual(analyze_stop_visits(request)["stops"][1]["status"], "unknown")

    def test_conflicting_visit_order_across_gps_gap_stays_unknown(self):
        request = load_example("forward")
        start_pair = request["observations"][:2]
        end_pair = request["observations"][-2:]
        request["observations"] = end_pair + [
            fix | {"measured_at": _offset(fix, 60)} for fix in start_pair
        ]
        start, _, end = analyze_stop_visits(request)["stops"]
        for visit in (start, end):
            self.assertEqual((visit["status"], visit["reason"]), ("unknown", "conflicting_visit_order"))

    def test_empty_truncated_and_excluded_gps_do_not_confirm_visits(self):
        request = load_example("forward")
        empty = analyze_stop_visits(request | {"observations": []})
        self.assertEqual([row["reason"] for row in empty["stops"]], ["no_usable_observations"] * 3)
        self.assertTrue(all(row["actual_at"] is None for row in empty["stops"]))
        truncated = analyze_stop_visits(request | {"observations": request["observations"][:2]})
        self.assertEqual([row["status"] for row in truncated["stops"]], ["visited", "unknown", "unknown"])

        request = load_example("bypass")
        wrong = request["observations"][3] | {
            "observation_id": "spike",
            "position": request["plan"]["stops"][1]["position"],
            "measured_at": _offset(request["observations"][3], 0.1),
        }
        request["observations"].insert(4, wrong)
        self.assertEqual(prepare_observations(request)["excluded"]["spike"], "isolated_jump")
        middle = analyze_stop_visits(request)["stops"][1]
        self.assertEqual(middle["status"], "missed")
        self.assertNotIn("spike", middle["evidence_ids"])

    def test_repeat_delivery_and_simultaneous_ids_count_as_one_instant(self):
        request = load_example("forward")
        original = analyze_stop_visits(request)
        observations = request["observations"]
        repeated = list(reversed(observations + [observations[3].copy()]))
        self.assertEqual(analyze_stop_visits(request | {"observations": repeated}), original)

        fix = observations[3]
        duplicate = fix | {"observation_id": "duplicate-instant", "measured_at": "2026-11-28T13:00:05+05:00"}
        short = request | {"observations": [fix, duplicate, fix.copy()]}
        visit = analyze_stop_visits(short, min_visit_points=2)["stops"][1]
        self.assertEqual((visit["status"], visit["reason"]), ("unknown", "insufficient_visit_points"))
        self.assertIsNone(analyze_stop_visits(short)["stops"][1]["actual_at"])

    def test_minimum_visit_evidence_is_collected_in_one_run(self):
        request = load_example("forward")
        start, second = request["observations"][2:4]
        short = request | {"observations": [start, second]}
        visit = analyze_stop_visits(short, min_visit_points=2)["stops"][1]
        self.assertEqual(visit["actual_at"], start["measured_at"])
        self.assertEqual(visit["evidence_ids"], ["gps-2", "gps-3"])

        separated = short | {"observations": [start, second | {"measured_at": _offset(start, 31)}]}
        self.assertEqual(analyze_stop_visits(separated, min_visit_points=2)["stops"][1]["status"], "unknown")

    def test_accuracy_and_stop_radius_are_independent_of_route_match_radius(self):
        request = load_example("forward")
        fixes = [fix | {"accuracy_m": 60} for fix in request["observations"][2:4]]
        request["observations"] = fixes
        visit = analyze_stop_visits(request, match_radius_m=10)["stops"][1]
        self.assertEqual(visit["evidence_ids"], ["gps-2", "gps-3"])
        self.assertEqual(analyze_stop_visits(request, stop_radius_m=2)["stops"][1]["status"], "unknown")

    def test_unreported_accuracy_allows_unambiguous_visit_but_cannot_prove_a_bypass(self):
        request = load_example("forward")
        fixes = [fix | {"accuracy_m": None} for fix in request["observations"][2:4]]
        visit = analyze_stop_visits(request | {"observations": fixes})["stops"][1]
        self.assertEqual(visit["status"], "visited")
        self.assertEqual(visit["evidence_ids"], ["gps-2", "gps-3"])

        bypass = load_example("bypass")
        bypass["observations"][3]["accuracy_m"] = None
        self.assertEqual(analyze_stop_visits(bypass)["stops"][1]["status"], "unknown")

    def test_shared_radius_uses_actual_positions_and_supports_100_metres(self):
        request = load_example("forward")
        plan = request["plan"]
        longitude_per_100_m = plan["coordinates"][1][0]
        plan["coordinates"][1][0] = 3 * longitude_per_100_m
        plan["stops"] = plan["stops"][::2]
        plan["stops"][1]["position"][0] = plan["coordinates"][1][0]
        fixes = request["observations"][2:4]
        for fix, fraction in zip(fixes, (0.50, 0.49), strict=True):
            fix.update(position=[fraction * longitude_per_100_m, 0], accuracy_m=100)
        request["observations"] = fixes
        self.assertEqual(analyze_stop_visits(request)["stops"][0]["evidence_ids"], ["gps-2", "gps-3"])

        for fix, fraction in zip(fixes, (0.60, 0.70), strict=True):
            fix["position"][0] = fraction * longitude_per_100_m
        self.assertEqual(analyze_stop_visits(request)["stops"][0]["status"], "unknown")
        self.assertEqual(analyze_stop_visits(request, stop_radius_m=100)["stops"][0]["status"], "visited")

    def test_validates_settings_and_rejects_truth_from_analysis_input(self):
        request = load_example("forward")
        for settings in (
            {"stop_radius_m": 0}, {"stop_radius_m": float("nan")}, {"min_visit_points": 1},
            {"min_visit_points": True}, {"match_radius_m": -1},
        ):
            with self.subTest(settings=settings), self.assertRaises(ValueError):
                analyze_stop_visits(request, **settings)
        with self.assertRaises(ValidationError):
            analyze_stop_visits(request | {"ground_truth": {}})

    def test_cli_returns_computed_stops_and_default_keeps_fixture(self):
        def run(*args):
            return json.loads(subprocess.check_output([sys.executable, "-m", "backend.analysis", *args], cwd=ROOT))

        output = run("--analyze-stops", str(EXAMPLES / "stop-visits-forward.json"))
        self.assertEqual(output, analyze_stop_visits(load_example("forward")))
        alternate = run("--analyze-schedule", str(EXAMPLES / "stop-visits-forward.json"), "--stop-radius-m", "100")
        self.assertEqual(alternate["visit_settings"]["stop_radius_m"], 100)
        self.assertEqual(run()["mode"], "fixture")


def _offset(observation, seconds):
    first = datetime.fromisoformat(observation["measured_at"])
    return (first + timedelta(seconds=seconds)).isoformat()
