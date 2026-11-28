import json
import subprocess
import sys
import unittest
from copy import deepcopy
from pathlib import Path

from jsonschema import ValidationError

from backend.analysis.schedule import assess_schedule
from backend.analysis.stop_visits import analyze_stop_visits


ROOT = Path(__file__).resolve().parents[1]
EXAMPLES = ROOT / "backend/analysis/examples"
EXPECTATIONS = ROOT / "validation/scenarios/schedule.json"


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


class ScheduleTest(unittest.TestCase):
    def setUp(self):
        self.cases = read_json(EXPECTATIONS)
        self.plan = read_json(EXAMPLES / self.cases["plan"])
        self.visits = read_json(EXAMPLES / self.cases["visits"])

    def test_saved_facts_match_independent_expectations_and_preserve_evidence(self):
        original = deepcopy((self.plan, self.visits))
        result = assess_schedule(self.plan, self.visits)
        self.assertEqual(result["mode"], "computed")
        self.assertEqual(result["visit_mode"], "fixture")
        self.assertEqual(result["plan_revision"], self.plan["revision"])
        self.assertEqual(result["visit_method_revision"], self.visits["method_revision"])
        self.assertEqual(result["settings"], {"min_delta_s": -300, "max_delta_s": 900})
        self.assertEqual((self.plan, self.visits), original)

        self.assert_schedule_rows(result, self.cases["expected"])
        for index, (planned, visit, assessed) in enumerate(
            zip(self.plan["stops"], self.visits["stops"], result["stops"], strict=True),
        ):
            expected_field = "departure_at" if index == 0 else "arrival_at"
            self.assertEqual(assessed["planned_at"], planned[expected_field])
            for key, value in visit.items():
                self.assertEqual(assessed[key], value)

    def test_legacy_visit_facts_keep_their_original_arrival_comparison(self):
        legacy = self.visits | {"method_revision": "stop-visits-1"}
        result = assess_schedule(self.plan, legacy)
        first = result["stops"][0]
        self.assertEqual(result["method_revision"], "stop-schedule-1")
        self.assertEqual(first["planned_at"], self.plan["stops"][0]["arrival_at"])
        self.assertEqual(first["delta_s"], -271)

    def test_equivalent_offsets_and_midnight(self):
        self.visits["stops"][1]["actual_at"] = "2026-11-28T08:35:00+05:00"
        visit = assess_schedule(self.plan, self.visits)["stops"][1]
        self.assertEqual(visit["delta_s"], -300)
        self.assertEqual(visit["schedule_status"], "on_time")
        self.assertEqual(visit["actual_at"], "2026-11-28T08:35:00+05:00")

        self.plan["stops"][-1]["arrival_at"] = "2026-11-29T00:01:00+05:00"
        self.visits["stops"][-1]["actual_at"] = "2026-11-28T19:00:00Z"
        visit = assess_schedule(self.plan, self.visits)["stops"][-1]
        self.assertEqual(visit["delta_s"], -60)

    def test_fractional_seconds_are_classified_before_rounding(self):
        for index, actual, delta, status in (
            (1, "2026-11-28T03:34:59.999999Z", -300.000001, "early"),
            (1, "2026-11-28T03:34:59.9999999Z", -300.0000001, "early"),
            (1, "2026-11-28T03:35:00.000001Z", -299.999999, "on_time"),
            (3, "2026-11-28T03:54:59.999999Z", 899.999999, "on_time"),
            (3, "2026-11-28T03:55:00.000001Z", 900.000001, "late"),
            (3, "2026-11-28T03:55:00.0000001Z", 900.0000001, "late"),
        ):
            with self.subTest(actual_at=actual):
                self.visits["stops"][index]["actual_at"] = actual
                visit = assess_schedule(self.plan, self.visits)["stops"][index]
                self.assertEqual(visit["delta_s"], delta)
                self.assertEqual(visit["schedule_status"], status)

        self.plan["stops"][3]["arrival_at"] = "2026-11-28T08:40:00.0000001+05:00"
        visit = assess_schedule(self.plan, self.visits)["stops"][3]
        self.assertEqual(visit["delta_s"], 900)
        self.assertEqual(visit["schedule_status"], "on_time")

    def test_repeat_stop_id_uses_each_occurrence_and_its_plan(self):
        self.plan["stops"][-1]["stop_id"] = self.plan["stops"][0]["stop_id"]
        self.visits["stops"][-1]["stop_id"] = self.visits["stops"][0]["stop_id"]
        stops = assess_schedule(self.plan, self.visits)["stops"]
        self.assertEqual(stops[0]["stop_id"], stops[-1]["stop_id"])
        self.assertEqual((stops[0]["stop_index"], stops[-1]["stop_index"]), (0, 7))
        self.assertEqual((stops[0]["delta_s"], stops[-1]["delta_s"]), (-301, 90))

    def test_rejects_a_different_plan_or_inconsistent_visit_fact(self):
        with self.assertRaisesRegex(ValueError, "revisions"):
            assess_schedule(self.plan, self.visits | {"plan_revision": "another-revision"})
        with self.assertRaisesRegex(ValueError, "one visit fact"):
            assess_schedule(self.plan, self.visits | {"stops": self.visits["stops"][1:]})

        for index, change, message in (
            (0, {"trip_id": "other-trip"}, "planned stop"),
            (1, {"stop_index": True}, "planned stop"),
            (4, {"evidence_ids": []}, "measured time and evidence"),
            (4, {"actual_at": None}, "measured time and evidence"),
            (5, {"actual_at": "2026-11-28T09:00:00+05:00"}, "null actual_at"),
        ):
            with self.subTest(change=change), self.assertRaisesRegex(ValueError, message):
                bad = deepcopy(self.visits)
                bad["stops"][index].update(change)
                assess_schedule(self.plan, bad)

    def test_missing_timezone_is_rejected_for_both_times(self):
        bad = deepcopy(self.visits)
        bad["stops"][1]["actual_at"] = "2026-11-28T08:35:00"
        with self.assertRaises(ValidationError):
            assess_schedule(self.plan, bad)
        self.plan["stops"][1]["arrival_at"] = "2026-11-28T08:40:00"
        with self.assertRaises(ValidationError):
            assess_schedule(self.plan, self.visits)

    def test_saved_facts_cli_and_public_fixture(self):
        plan_file = EXAMPLES / self.cases["plan"]
        visit_file = EXAMPLES / self.cases["visits"]
        output = self.run_analysis("--schedule-facts", plan_file, visit_file)
        self.assertEqual(json.loads(output), assess_schedule(self.plan, self.visits))
        self.assertEqual(json.loads(self.run_analysis())["mode"], "fixture")

    def test_gps_to_schedule_uses_the_4_1_output(self):
        for case in self.cases["gps_examples"]:
            with self.subTest(input=case["input"]):
                path = EXAMPLES / case["input"]
                visits = json.loads(self.run_analysis("--analyze-stops", path))
                result = json.loads(self.run_analysis("--analyze-schedule", path))
                self.assertEqual(result["visit_mode"], "computed")
                self.assert_schedule_rows(result, case["expected"])
                self.assertEqual(result, assess_schedule(read_json(path)["plan"], visits))

    def test_two_visits_with_observations_before_and_after_a_detour(self):
        request = read_json(EXAMPLES / "observed-detour.json")
        observations = request["observations"]
        observations.append(observations[0] | {
            "observation_id": "start-previous", "measured_at": "2026-11-28T07:59:59Z",
        })
        endpoint = request["plan"]["coordinates"][-1][0]
        for metres, measured_at in (
            (360, "08:00:50"), (480, "08:01:00"), (560, "08:01:10"), (600, "08:01:15"),
        ):
            observations.append(observations[0] | {
                "observation_id": f"follow-{metres}", "position": [endpoint * metres / 600, 0],
                "measured_at": f"2026-11-28T{measured_at}Z",
            })

        result = assess_schedule(request["plan"], analyze_stop_visits(request))
        self.assertEqual([row["status"] for row in result["stops"]], ["visited", "visited"])
        self.assertEqual([row["delta_s"] for row in result["stops"]], [0, 20])

    def assert_schedule_rows(self, result, expected):
        self.assertEqual(len(result["stops"]), len(expected))
        for row, wanted in zip(result["stops"], expected, strict=True):
            self.assertEqual({key: row[key] for key in wanted}, wanted)

    @staticmethod
    def run_analysis(*args):
        return subprocess.check_output(
            [sys.executable, "-m", "backend.analysis", *map(str, args)], cwd=ROOT,
        )
