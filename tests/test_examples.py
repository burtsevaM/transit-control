import json
import unittest
from datetime import datetime
from pathlib import Path


EXAMPLES = Path(__file__).resolve().parents[1] / "contracts" / "examples"


def load_example(name):
    return json.loads((EXAMPLES / name).read_text(encoding="utf-8"))


class ContractExamplesTest(unittest.TestCase):
    def test_route_and_report_refer_to_the_same_trip_and_stops(self):
        route = load_example("route.json")
        schedule = load_example("schedule.json")
        report = load_example("trip-report.json")

        self.assertEqual(route["route_id"], schedule["route_id"])
        self.assertEqual(route["route_id"], report["route_id"])
        self.assertEqual(schedule["trip_id"], report["trip_id"])
        self.assertEqual(
            [stop["stop_id"] for stop in route["stops"]],
            [stop["stop_id"] for stop in schedule["stops"]],
        )
        self.assertEqual(
            [(stop["stop_id"], stop["arrival_at"]) for stop in schedule["stops"]],
            [(stop["stop_id"], stop["planned_at"]) for stop in report["stop_times"]],
        )
        self.assertIn(report["verdict"], {"pass", "fail"})

    def test_telemetry_contains_only_observation_fields(self):
        telemetry = load_example("telemetry.json")
        report = load_example("trip-report.json")
        ground_truth = load_example("ground-truth.json")
        self.assertTrue(telemetry)
        self.assertTrue(ground_truth["true_track"])
        self.assertEqual(ground_truth["trip_id"], report["trip_id"])

        timestamps = []
        for point in telemetry:
            self.assertEqual(
                set(point),
                {"vehicle_id", "trip_id", "route_id", "timestamp",
                 "latitude", "longitude", "speed_kmh", "heading_deg"},
            )
            timestamp = datetime.fromisoformat(point["timestamp"])
            self.assertIsNotNone(timestamp.utcoffset())
            timestamps.append(timestamp)
            self.assertEqual(point["vehicle_id"], report["vehicle_id"])
            self.assertEqual(point["trip_id"], report["trip_id"])
            self.assertEqual(point["route_id"], report["route_id"])
            self.assertTrue(-90 <= point["latitude"] <= 90)
            self.assertTrue(-180 <= point["longitude"] <= 180)
        self.assertEqual(timestamps, sorted(set(timestamps)))

    def test_report_links_events_with_consistent_intervals(self):
        report = load_example("trip-report.json")
        events = load_example("detected-events.json")

        self.assertTrue(events)
        self.assertEqual(report["events"], [event["event_id"] for event in events])
        for event in events:
            self.assertEqual(event["trip_id"], report["trip_id"])
            start = datetime.fromisoformat(event["start_at"])
            end = datetime.fromisoformat(event["end_at"])
            self.assertLess(start, end)
            self.assertEqual(event["duration_sec"], (end - start).total_seconds())
            self.assertGreater(event["max_distance_m"], 0)
