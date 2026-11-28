import json
import unittest
from pathlib import Path

from jsonschema import Draft202012Validator, ValidationError


CONTRACTS = Path(__file__).resolve().parents[1] / "contracts"
SCHEMA = json.loads((CONTRACTS / "schemas" / "v0.1.json").read_text(encoding="utf-8"))
EXAMPLES = {
    "route": "route.json",
    "schedule": "schedule.json",
    "telemetry": "telemetry.json",
    "scenario": "scenario.json",
    "processedTrack": "processed-track.json",
    "detectedEvents": "detected-events.json",
    "tripReport": "trip-report.json",
    "groundTruth": "ground-truth.json",
}


def example(kind):
    return json.loads((CONTRACTS / "examples" / EXAMPLES[kind]).read_text(encoding="utf-8"))


def validator(kind):
    schema = {**SCHEMA, "$ref": f"#/$defs/{kind}"}
    return Draft202012Validator(schema, format_checker=Draft202012Validator.FORMAT_CHECKER)


class ContractSchemaTest(unittest.TestCase):
    def test_examples_follow_the_published_schema(self):
        Draft202012Validator.check_schema(SCHEMA)
        for kind in EXAMPLES:
            with self.subTest(kind=kind):
                validator(kind).validate(example(kind))

    def test_telemetry_rejects_invalid_time_coordinates_and_ground_truth(self):
        point = example("telemetry")[0]
        for patch in (
            {"timestamp": "2026-02-30T06:00:00Z"},
            {"timestamp": "2026-11-28T06:00:00+05:00"},
            {"latitude": 91},
            {"heading_deg": 360},
            {"seed": 7},
            {"true_track": []},
        ):
            with self.subTest(patch=patch):
                with self.assertRaises(ValidationError):
                    validator("telemetryPoint").validate(point | patch)

    def test_unknown_position_and_deviation_path_are_explicit(self):
        track = example("processedTrack")
        track[1]["latitude"] = 61.25
        with self.assertRaises(ValidationError):
            validator("processedTrack").validate(track)

        scenario = example("scenario")
        del scenario["events"][0]["deviation_path_id"]
        with self.assertRaises(ValidationError):
            validator("scenario").validate(scenario)

    def test_scenario_and_processed_points_use_example_ids(self):
        scenario = example("scenario")
        points = example("processedTrack")
        telemetry = example("telemetry")
        schedule = example("schedule")
        self.assertEqual(scenario["route_id"], schedule["route_id"])
        self.assertEqual(scenario["events"][0]["vehicle_id"], telemetry[0]["vehicle_id"])
        self.assertEqual(scenario["seed"], example("groundTruth")["seed"])
        raw_keys = {(point["trip_id"], point["timestamp"]) for point in telemetry}
        for point in points:
            self.assertEqual(point["route_id"], schedule["route_id"])
            if "raw_timestamp" in point:
                self.assertIn((point["trip_id"], point["raw_timestamp"]), raw_keys)
