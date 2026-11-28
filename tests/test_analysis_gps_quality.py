import unittest
from copy import deepcopy
from datetime import UTC, datetime, timedelta

from jsonschema import ValidationError

from backend.analysis.geometry import normalize_shape
from backend.analysis.gps_quality import prepare_observations
from contracts.fixtures import analysis_input, example
from tests.test_foundation import check_schema


def at(seconds):
    return (datetime(2026, 11, 28, 8, tzinfo=UTC) + timedelta(seconds=seconds)).isoformat()


def point(observation_id, seconds, lon, lat=0, accuracy_m=5):
    return {
        "observation_id": observation_id,
        "vehicle_id": "bus-01",
        "trip_id": "trip-01",
        "measured_at": at(seconds),
        "position": [lon, lat],
        "speed_kmh": None,
        "heading_deg": None,
        "accuracy_m": accuracy_m,
    }


def request(*observations):
    plan = example("trip-plan")
    plan["coordinates"] = normalize_shape([[0, 0], [0, 0.02]])
    return {"plan": plan, "observations": list(observations)}


class GpsQualityTest(unittest.TestCase):
    def test_orders_actual_times_and_deduplicates_delivery_without_mutating_input(self):
        first = point("first", 0, 0, accuracy_m=None) | {"measured_at": "2026-11-28T13:00:00+05:00"}
        last = point("last", 10, 0.001)
        deliveries = [
            {"received_at": at(11), "observation": last},
            {"received_at": at(12), "observation": first},
            {"received_at": at(13), "observation": first},
        ]
        input_data = analysis_input(request()["plan"], deliveries)
        original = deepcopy(input_data)
        result = prepare_observations(input_data)
        self.assertEqual(result, prepare_observations(request(first, last)))
        self.assertEqual(result["usable"], [first, last])
        self.assertEqual(input_data, original)
        self.assertEqual([row["model_at"] for row in result["processed"]], [at(0), at(10)])
        self.assertEqual(result["data_quality"], "sufficient")

    def test_uses_stable_ties_and_excludes_conflicting_identifiers_or_positions(self):
        points = [
            point("b", 0, 0),
            point("a", 0, 0),
            point("same-id", 5, 0),
            point("same-id", 5, 0.001),
            point("c", 8, 0),
            point("d", 8, 0.001),
            point("last", 10, 0.001),
        ]
        result = prepare_observations(request(*points))
        self.assertEqual(result, prepare_observations(request(*reversed(points))))
        self.assertEqual([row["observation_id"] for row in result["usable"]], ["a", "b", "last"])
        self.assertEqual(result["excluded"], {
            "same-id": "conflicting_observation_id",
            "c": "conflicting_simultaneous_positions",
            "d": "conflicting_simultaneous_positions",
        })

    def test_excludes_isolated_jump_and_interpolates_between_its_neighbours(self):
        first = point("first", 0, 0)
        jump = point("jump", 10, 0.001, 0.02)
        last = point("last", 20, 0.002)
        input_data = request(first, jump, last)
        snapshot = deepcopy(input_data)
        result = prepare_observations(input_data)
        self.assertEqual(result["excluded"], {"jump": "isolated_jump"})
        self.assertEqual(result["usable"], [first, last])
        self.assertEqual(input_data, snapshot)
        self.assertEqual(result["gaps"], [{
            "start_at": at(0), "end_at": at(20), "quality": "estimated", "reason": "short_gap",
        }])
        estimate = result["processed"][1]
        self.assertEqual((estimate["model_at"], estimate["quality"]), (at(10), "estimated"))
        self.assertIsNone(estimate["observation_id"])
        self.assertAlmostEqual(estimate["position"][0], 0.001, delta=1e-10)
        self.assertAlmostEqual(estimate["position"][1], 0, delta=1e-10)

    def test_preserves_sustained_displacement_and_marks_implausible_transitions(self):
        points = [
            point("first", 0, 0), point("shift-1", 10, 0.001, 0.005),
            point("shift-2", 20, 0.002, 0.005), point("last", 30, 0.003),
        ]
        result = prepare_observations(request(*points))
        self.assertEqual(result["usable"], points)
        self.assertEqual(result["excluded"], {})
        self.assertEqual(result["uncertain"], dict.fromkeys(
            ["shift-1", "shift-2"], "off_route_cause_undetermined",
        ))
        self.assertEqual(
            [(gap["start_at"], gap["end_at"], gap["quality"], gap["reason"])
             for gap in result["gaps"]],
            [(at(0), at(10), "unknown", "implausible_transition"),
             (at(20), at(30), "unknown", "implausible_transition")],
        )

    def test_preserves_plausible_detour_and_leaves_its_cause_open(self):
        points = [
            point("first", 0, 0), point("off-1", 10, 0.001, 0.001),
            point("off-2", 20, 0.002, 0.001), point("last", 30, 0.003),
        ]
        result = prepare_observations(request(*points))
        self.assertEqual(result["usable"], points)
        self.assertEqual(set(result["uncertain"]), {"off-1", "off-2"})
        self.assertEqual(result["gaps"], [])
        self.assertEqual(result["excluded"], {})
        # 0.001 degrees of latitude at the equator is 110.574 m on WGS84.
        self.assertAlmostEqual(result["processed"][1]["distance_to_route_m"], 110.574, delta=0.01)

    def test_gap_boundaries_use_configured_seconds_and_match_schema(self):
        for duration, quality in [(12, None), (13, "estimated"), (24, "estimated"), (25, "unknown")]:
            with self.subTest(duration=duration):
                result = prepare_observations(
                    request(point("first", 0, 0), point("last", duration, 0.001)),
                    gap_after_s=12, max_interpolation_s=24,
                )
                self.assertEqual([gap["quality"] for gap in result["gaps"]], [quality] if quality else [])
                self.assertEqual(result["settings"]["max_interpolation_s"], 24)
                if quality:
                    interval = result["gaps"][0]
                    self.assertEqual((interval["start_at"], interval["end_at"]), (at(0), at(duration)))
                    self.assertEqual(result["processed"][1]["model_at"], at(duration / 2))
                    self.assertIsNone(result["processed"][1]["observation_id"])
                if quality == "unknown":
                    self.assertIsNone(result["processed"][1]["position"])
                    self.assertIsNone(result["processed"][1]["distance_to_route_m"])
                for row in result["processed"]:
                    check_schema("ProcessedObservation", row)

    def test_marks_planned_window_unknown_without_usable_observations(self):
        for points in [(), (point("same", 10, 0), point("same", 10, 0.001))]:
            with self.subTest(points=points):
                result = prepare_observations(request(*points))
                self.assertEqual(result["usable"], [])
                self.assertEqual(result["data_quality"], "insufficient")
                self.assertEqual(result["gaps"], [{
                    "start_at": at(0), "end_at": at(40), "quality": "unknown",
                    "reason": "no_usable_observations",
                }])
                self.assertEqual(result["processed"], [{
                    "observation_id": None, "model_at": at(20), "position": None,
                    "quality": "unknown", "distance_to_route_m": None,
                }])

    def test_validates_trip_time_and_ground_truth_boundary(self):
        with self.assertRaises(ValidationError):
            prepare_observations(request() | {"ground_truth": example("ground-truth")})
        with self.assertRaises(ValidationError):
            prepare_observations(request(point("naive", 0, 0) | {"measured_at": "2026-11-28T08:00:00"}))
        with self.assertRaises(ValueError):
            prepare_observations(request(point("other", 0, 0) | {"trip_id": "other-trip"}))


if __name__ == "__main__":
    unittest.main()
