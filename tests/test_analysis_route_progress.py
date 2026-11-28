import json
import unittest
from copy import deepcopy
from datetime import UTC, datetime, timedelta
from pathlib import Path

from pyproj import Geod

from backend.analysis.deviations import detect_route_deviations
from backend.analysis.route_metrics import measure_route
from backend.analysis.route_progress import analyze_route_progress
from tests.test_foundation import check_schema

ROOT = Path(__file__).resolve().parents[1]
GEOD = Geod(ellps="WGS84")
SHAPE = [(0, 0), (0, 200), (100, 200), (100, 0)]


def read(path):
    return json.loads((ROOT / path).read_text(encoding="utf-8"))


def at(seconds):
    return (datetime(2026, 11, 28, 8, tzinfo=UTC) + timedelta(seconds=seconds)).isoformat()


def position(x, y):
    lng, lat, _ = GEOD.fwd(0, 0, 90, x)
    return list(GEOD.fwd(lng, lat, 0, y)[:2])


def stop(stop_id, xy, time):
    return {
        "stop_id": stop_id, "name": stop_id, "position": position(*xy),
        "arrival_at": at(time), "departure_at": at(time),
    }


def trip(shape, samples, accuracy_m=1):
    plan = {
        "trip_id": "shortcut", "route_id": "shape", "city_id": "synthetic",
        "revision": "shape-1", "coordinates": [position(*xy) for xy in shape],
        "road_ids": [f"leg-{index}" for index in range(len(shape) - 1)],
        "stops": [stop("start", shape[0], 0), stop("end", shape[-1], 130)],
    }
    observations = [
        {
            "observation_id": f"gps-{time}", "trip_id": "shortcut", "vehicle_id": "bus-01",
            "measured_at": at(time), "position": position(x, y), "accuracy_m": accuracy_m,
            "speed_kmh": None, "heading_deg": None,
        }
        for time, x, y in samples
    ]
    return {"plan": plan, "observations": observations}


class RouteProgressTest(unittest.TestCase):
    def test_saved_shortcut_in_corridor_with_independent_expectations(self):
        expected = read("validation/scenarios/observed-shortcut.json")
        request = read(expected["input"])
        original = deepcopy(request)
        result = analyze_route_progress(request, **expected["settings"])
        self.assertEqual(request, original)
        self.assertEqual(result["mode"], "computed")
        self.assertEqual(result, analyze_route_progress(request, **result["settings"]))
        self.assertEqual(detect_route_deviations(request)["events"], [])
        event, = result["events"]
        check_schema("DetectedEvent", event)
        for key, value in expected["event"].items():
            if key == "max_distance_m":
                self.assertAlmostEqual(event[key], value, delta=expected["distance_tolerance_m"])
            else:
                self.assertEqual(event[key], value)
        cut, = result["diagnostics"]["shortcuts"]
        self.assertEqual(cut["reason"], "observed_shortcut")
        self.assertEqual(cut["stop_ids"], ["start", "end"])
        self.assertFalse(cut["corridor_overlap"])
        self.assertLess(cut["max_reachable_m"], cut["planned_distance_m"])
        for key, value in expected["shortcut_metrics"].items():
            self.assertAlmostEqual(cut[key], value, delta=expected["distance_tolerance_m"])
        reordered = list(reversed(request["observations"])) + request["observations"][2:3]
        self.assertEqual(result, analyze_route_progress(request | {"observations": reordered}))
        faster = analyze_route_progress(request, deviation_settings={"gps_settings": {"max_speed_kmh": 200}})
        self.assertEqual(faster["events"], [])

        hidden = expected["hidden_case"]
        visible = [p for p in request["observations"] if p["observation_id"] in hidden["visible_ids"]]
        visible[-1] = visible[-1] | {"measured_at": at(hidden["elapsed_s"])}
        sparse = analyze_route_progress(request | {"observations": visible})
        self.assertEqual(sparse["events"], [])
        self.assertEqual(sparse["gaps"][0]["quality"], "unknown")

    def test_parallel_branches_follow_continuity_in_both_directions_and_with_repeats(self):
        shape = [(0, 0), (200, 0), (200, 8), (0, 8)]
        for reverse in (False, True):
            for repeats in (False, True):
                with self.subTest(reverse=reverse, repeats=repeats):
                    line = list(reversed(shape)) if reverse else shape
                    if repeats:
                        line = line[:2] + line[1:]
                    y, noisy_y = (8, 2) if reverse else (0, 6)
                    request = (
                        trip(line, [(0, 15, y), (3, 35, y), (6, 55, noisy_y), (9, 75, y), (12, 95, y)])
                        if reverse or repeats else read("backend/analysis/examples/parallel-branches.json")
                    )
                    noisy = request["observations"][2]["position"]
                    distance, nearest = measure_route(request["plan"]["coordinates"], noisy)
                    self.assertAlmostEqual(distance, 2, delta=0.01)
                    self.assertGreater(nearest, 300)

                    result = analyze_route_progress(request)
                    self.assertEqual(result["events"], [])
                    self.assertEqual(result["diagnostics"]["shortcuts"], [])
                    for row, expected in zip(result["progress"], [15, 35, 55, 75, 95], strict=True):
                        self.assertAlmostEqual(row["progress_m"], expected, delta=0.01)
                    self.assertAlmostEqual(result["progress"][2]["distance_to_route_m"], 2, delta=0.01)

    def test_equal_branches_and_gap_do_not_choose_a_progress_value(self):
        shape = [(0, 0), (200, 0), (200, 8), (0, 8)]
        request = trip(shape, [(0, 15, 0), (45, 55, 4)], accuracy_m=5)
        result = analyze_route_progress(request)
        ambiguous = result["progress"][-1]
        self.assertIsNone(ambiguous["progress_m"])
        self.assertIsNone(ambiguous["segment_index"])
        self.assertEqual(ambiguous["reason"], "ambiguous_branch")
        for actual, expected in zip(ambiguous["candidate_progress_m"], [55, 353], strict=True):
            self.assertAlmostEqual(actual, expected, delta=0.01)
        self.assertEqual(result["gaps"][0]["quality"], "unknown")
        self.assertEqual(result["events"], [])

    def test_reported_accuracy_can_make_distinct_branches_equally_plausible(self):
        shape = [(0, 0), (200, 0), (200, 30), (0, 30)]
        request = trip(shape, [(0, 55, 5)], accuracy_m=30)
        result = analyze_route_progress(request)
        row, = result["progress"]
        self.assertEqual(row["reason"], "ambiguous_branch")
        self.assertIsNone(row["progress_m"])
        self.assertEqual(result["events"], [])

    def test_planned_path_sparse_endpoints_and_interpolation(self):
        normal = trip(SHAPE, [
            (0, 0, 0), (5, 0, 100), (10, 0, 200), (15, 100, 200),
            (20, 100, 100), (25, 100, 0),
        ])
        result = analyze_route_progress(normal)
        self.assertEqual(result["events"], [])
        for row, expected in zip(result["progress"], range(0, 501, 100), strict=True):
            self.assertAlmostEqual(row["progress_m"], expected, delta=0.01)
        for elapsed, quality in [(12, None), (20, "estimated"), (45, "unknown")]:
            with self.subTest(quality=quality):
                sparse = analyze_route_progress(trip(SHAPE, [(0, 0, 0), (elapsed, 100, 0)]))
                self.assertEqual(sparse["events"], [])
                self.assertEqual(sparse["diagnostics"]["shortcuts"], [])
                self.assertEqual([item["quality"] for item in sparse["gaps"]], [quality] if quality else [])
                if elapsed == 12:
                    self.assertEqual(sparse["progress"][-1]["break_before"], "unreachable_plan_transition")

    def test_an_excluded_spike_or_an_unreliable_fix_cannot_supply_second_witness(self):
        request = trip(SHAPE, [(0, 0, 0), (3, 25, 0), (6, 50, 1200), (9, 100, 0)])
        result = analyze_route_progress(request)
        self.assertEqual(result["excluded"], {"gps-6": "isolated_jump"})
        self.assertEqual(result["events"], [])
        request = trip(SHAPE, [(0, 0, 0), (3, 25, 0), (6, 50, 0), (9, 100, 0)])
        for accuracy in (None, 100):
            request["observations"][2]["accuracy_m"] = accuracy
            self.assertEqual(analyze_route_progress(request)["events"], [])

    def test_intermediate_planned_stop_is_not_skipped_by_the_stop_match(self):
        request = trip(SHAPE, [(0, 0, 0), (3, 25, 0), (6, 50, 0), (9, 75, 0), (12, 100, 0)])
        request["plan"]["stops"].insert(1, stop("intermediate", (0, 200), 45))
        result = analyze_route_progress(request)
        self.assertEqual(result["events"], [])
        self.assertEqual(result["diagnostics"]["shortcuts"][0]["reason"], "stop_span_unresolved")

    def test_same_maneuver_is_emitted_once_and_ordinary_events_are_preserved(self):
        request = trip([(0, 0), (0, 900), (600, 900), (600, 0)],
                       [(time, time * 10, 0) for time in range(0, 61, 10)])
        ordinary, = detect_route_deviations(request)["events"]
        self.assertEqual((ordinary["start_at"], ordinary["end_at"]), (at(20), at(50)))
        result = analyze_route_progress(request)
        event, = result["events"]
        self.assertEqual((event["start_at"], event["end_at"]), (at(0), at(60)))
        self.assertEqual(event["evidence_ids"], [f"gps-{time}" for time in range(0, 61, 10)])
        self.assertAlmostEqual(event["max_distance_m"], 300, delta=0.01)
        self.assertEqual(event["route_part_id"], "leg-0")
        cut, = result["diagnostics"]["shortcuts"]
        self.assertTrue(cut["corridor_overlap"])
        check_schema("DetectedEvent", event)

        ordinary_trip = read("backend/analysis/examples/observed-detour.json")
        self.assertEqual(analyze_route_progress(ordinary_trip)["events"],
                         detect_route_deviations(ordinary_trip)["events"])

    def test_separate_shortcuts_remain_separate(self):
        shape = SHAPE + [(300, 0), (300, 200), (400, 200), (400, 0)]
        xs = [0, 25, 50, 75, 100, 150, 200, 250, 300, 325, 350, 375, 400]
        request = trip(shape, [(index * 3, x, 0) for index, x in enumerate(xs)])
        result = analyze_route_progress(request)
        self.assertEqual([(item["start_at"], item["end_at"]) for item in result["events"]],
                         [(at(0), at(12)), (at(24), at(36))])
        self.assertEqual([item["route_part_id"] for item in result["events"]], ["leg-0", "leg-4"])

    def test_shortcuts_touching_at_one_observed_anchor_are_distinct(self):
        shape = SHAPE + [(100, 200), (200, 200), (200, 0)]
        request = trip(shape, [(i * 3, i * 25, 0) for i in range(9)])
        first, second = analyze_route_progress(request)["events"]
        self.assertEqual((first["start_at"], first["end_at"]), (at(0), at(12)))
        self.assertEqual((second["start_at"], second["end_at"]), (at(12), at(24)))
        self.assertEqual(second["route_part_id"], "leg-3")
