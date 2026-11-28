import json
import subprocess
import sys
import unittest
from copy import deepcopy
from datetime import datetime, timedelta
from pathlib import Path

from backend.analysis.profiles import evaluate_profiles
from backend.analysis.schedule import assess_schedule
from backend.analysis.verdict import analyze_trip, assess_trip


ROOT = Path(__file__).resolve().parents[1]
EXAMPLES = ROOT / "backend/analysis/examples"


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def manual_run(statuses, *, visit_revision="manual-stop-facts-2"):
    """Construct saved visit facts without using the verdict or GPS algorithms."""
    plan = read_json(EXAMPLES / "schedule-plan.json")
    plan["stops"] = [
        plan["stops"][0] | {"stop_id": "repeat" if i in (0, 6) else f"stop-{i}"}
        for i in range(len(statuses))
    ]
    visits = read_json(EXAMPLES / "schedule-visits.json")
    visits["method_revision"] = visit_revision
    visits["stops"] = []
    for index, (stop, status) in enumerate(zip(plan["stops"], statuses, strict=True)):
        actual = None
        if status in ("on_time", "early", "late"):
            planned = datetime.fromisoformat(stop["departure_at"] if index == 0 else stop["arrival_at"])
            actual = (planned + timedelta(seconds={"on_time": 0, "early": -301, "late": 901}[status])).isoformat()
        visits["stops"].append({
            "trip_id": plan["trip_id"], "stop_index": index, "stop_id": stop["stop_id"],
            "status": "visited" if actual else status,
            "actual_at": actual, "evidence_ids": [f"fix-{index}"] if actual or status == "missed" else [],
            "reason": "insufficient_observed_coverage" if status == "unknown" else None,
        })
    schedule = assess_schedule(plan, visits)
    assessment = assess_trip(plan, schedule, [], vehicle_id="bus", gps_quality="sufficient")
    return {"analysis": {"mode": "fixture", "assessment": assessment, "events": []}, "schedule": schedule}


class VerdictProfilesTest(unittest.TestCase):
    def setUp(self):
        entries = read_json(EXAMPLES / "verdict-profiles.json")
        self.profiles = {item["stop_rule"]: item for item in entries}
        self.share_profiles = {
            item["stop_share"]["basis"]: item for item in entries if item["stop_rule"] == "stop_share"
        }
        self.qa = read_json(ROOT / "validation/scenarios/verdict-profiles.json")

    def test_stop_share_keeps_coverage_and_counts_each_basis(self):
        run = manual_run(self.qa["stop_facts"])
        original = deepcopy(run)
        for entry in evaluate_profiles(run, list(self.share_profiles.values())):
            share = entry["criteria"]["stop_share"]
            wanted = self.qa["share"][share["basis"]]
            self.assertEqual(share["numerator"], wanted["numerator"])
            self.assertEqual(share["denominator"], wanted["denominator"])
            self.assertEqual(entry["assessment"]["stop_coverage"], self.qa["coverage"])
            self.assertEqual(entry["assessment"]["verdict"], wanted["verdict"])
            self.assertEqual(entry["assessment"]["data_quality"], "partial")
        self.assertEqual(run, original)

        exact = self.qa["exact_half"]
        [entry] = evaluate_profiles(manual_run(exact["stop_facts"]), [self.share_profiles["on_time"]])
        self.assertEqual(entry["criteria"]["stop_share"]["numerator"], exact["numerator"])
        self.assertEqual(entry["assessment"]["verdict"], exact["verdict"])

    def test_all_checkpoint_and_share_combinations(self):
        for wanted in self.qa["combinations"]:
            with self.subTest(wanted=wanted):
                facts = self.qa["stop_facts"].copy()
                if not wanted["checkpoint_passed"]:
                    facts[0] = "early"
                if wanted["share_passed"]:
                    facts[4:6] = ["on_time", "on_time"]
                run = manual_run(facts)
                profiles = [self.profiles[key] for key in ("and", "or")]
                for entry in evaluate_profiles(run, profiles):
                    mode = entry["profile"]["stop_rule"]
                    self.assertEqual(entry["criteria"]["checkpoints"]["passed"], wanted["checkpoint_passed"])
                    self.assertEqual(entry["criteria"]["stop_share"]["passed"], wanted["share_passed"])
                    self.assertEqual(entry["assessment"]["verdict"], wanted[mode])

    def test_checkpoints_use_every_selected_occurrence_with_specific_reasons(self):
        run = manual_run(self.qa["stop_facts"])
        profile = self.profiles["checkpoints"]
        [single] = evaluate_profiles(run, [profile])
        self.assertEqual(single["assessment"]["verdict"], "pass")

        [several] = evaluate_profiles(run, [profile | {"checkpoints": [0, 4, 5, 6, 7]}])
        self.assertEqual(several["assessment"]["verdict"], "fail")
        reasons = several["assessment"]["reasons"]
        for text in ("раньше", "позже", "недостаточно данных GPS", "подтверждён пропуск"):
            self.assertTrue(any(text in reason for reason in reasons))
        points = several["criteria"]["checkpoints"]["points"]
        self.assertEqual((points[0]["stop_id"], points[3]["stop_id"]), ("repeat", "repeat"))
        self.assertIsNone(points[0]["reason"])
        self.assertEqual(points[3]["status"], "unknown")

    def test_detour_comparison_changes_only_the_decision(self):
        request = read_json(EXAMPLES / "verdict-detour.json")
        profile = self.profiles["all_on_time"]
        run = analyze_trip(request, profiles=[profile])
        base = run["analysis"]["assessment"]
        [strict] = run["profile_results"]
        self.assertEqual(base["verdict"], "pass")
        self.assertEqual(strict["assessment"]["verdict"], "fail")
        self.assertNotEqual(strict["assessment"]["rules_revision"], base["rules_revision"])
        self.assertEqual(strict["criteria"]["strict_deviation"]["event_ids"], base["event_ids"])
        for key in ("stops", "event_ids", "stop_coverage", "data_quality"):
            self.assertEqual(strict["assessment"][key], base[key])
        baseline_run = analyze_trip(request)
        self.assertEqual(run["analysis"], baseline_run["analysis"])
        self.assertEqual(run["schedule"], baseline_run["schedule"])
        self.assertEqual(run["profile_results"], evaluate_profiles(json.loads(json.dumps(run)), [profile]))

        for wanted in self.qa["deviation_boundaries"]:
            with self.subTest(wanted=wanted):
                event = run["analysis"]["events"][0]
                end_at = datetime.fromisoformat(event["start_at"]) + timedelta(seconds=wanted["duration_s"])
                tested_event = event | {
                    "max_distance_m": wanted["distance_m"],
                    "duration_s": wanted["duration_s"],
                    "end_at": end_at.isoformat(),
                }
                facts = run | {"analysis": run["analysis"] | {"events": [tested_event]}}
                [entry] = evaluate_profiles(facts, [profile])
                self.assertEqual(entry["assessment"]["verdict"], wanted["verdict"])
                ids = [event["event_id"]] if wanted["verdict"] == "fail" else []
                self.assertEqual(entry["criteria"]["strict_deviation"]["event_ids"], ids)
                for event_id in ids:
                    self.assertTrue(any(event_id in reason for reason in entry["assessment"]["reasons"]))

    def test_repeated_gps_fix_cannot_confirm_a_checkpoint(self):
        request = read_json(EXAMPLES / "verdict-detour.json")
        request["observations"][-1] = deepcopy(request["observations"][-2])
        run = analyze_trip(request, profiles=[self.profiles["checkpoints"] | {"checkpoints": [1]}])
        [entry] = run["profile_results"]
        self.assertEqual(entry["assessment"]["verdict"], "fail")
        [point] = entry["criteria"]["checkpoints"]["points"]
        self.assertEqual(point["status"], "unknown")
        self.assertEqual(entry["assessment"]["stop_coverage"], 0.5)
        self.assertEqual(len(entry["assessment"]["event_ids"]), 1)

    def test_gps_gap_does_not_produce_a_strict_event(self):
        request = read_json(EXAMPLES / "observed-detour.json")
        request["observations"] = [request["observations"][0], request["observations"][-1]]
        run = analyze_trip(request, profiles=[self.profiles["all_on_time"]])
        self.assertTrue(any(row["quality"] == "unknown" for row in run["analysis"]["processed"]))
        [entry] = run["profile_results"]
        self.assertTrue(entry["criteria"]["strict_deviation"]["passed"])
        self.assertEqual(entry["criteria"]["strict_deviation"]["event_ids"], [])
        self.assertEqual(entry["assessment"]["verdict"], "fail")  # Stops remain unconfirmed.

    def test_replay_retains_legacy_schedule_interpretation(self):
        for visit_revision, schedule_revision, verdict in (
            ("manual-stop-facts-2", "stop-schedule-2", "fail"),
            ("stop-visits-1", "stop-schedule-1", "pass"),
            ("manual-stop-facts-1", "stop-schedule-1", "pass"),
        ):
            with self.subTest(visit_revision=visit_revision):
                run = manual_run(["early", "on_time"], visit_revision=visit_revision)
                before = deepcopy(run)
                [entry] = evaluate_profiles(run, [self.profiles["checkpoints"]])
                self.assertEqual(entry["assessment"]["verdict"], verdict)
                self.assertEqual(run["schedule"]["method_revision"], schedule_revision)
                self.assertEqual(run["schedule"]["visit_method_revision"], visit_revision)
                self.assertEqual(run, before)

    def test_invalid_details_are_rejected(self):
        run = manual_run(self.qa["stop_facts"])
        checkpoints = self.profiles["checkpoints"]
        for bad in ([], [0, 0], [-1], [10], [True], ["0"]):
            with self.subTest(bad=bad), self.assertRaisesRegex(ValueError, "indices"):
                evaluate_profiles(run, [checkpoints | {"checkpoints": bad}])
        for threshold in (-1, 101, True, float("nan"), float("inf")):
            with self.subTest(threshold=threshold), self.assertRaisesRegex(ValueError, "minimum_percent"):
                profile = self.share_profiles["on_time"] | {
                    "stop_share": {"basis": "on_time", "minimum_percent": threshold},
                }
                evaluate_profiles(run, [profile])
        with self.assertRaisesRegex(ValueError, "Duplicate rules_revision"):
            evaluate_profiles(run, [checkpoints, checkpoints])
        with self.assertRaisesRegex(ValueError, "mode: fixture"):
            evaluate_profiles(run, [checkpoints | {"mode": "computed"}])
        with self.assertRaisesRegex(ValueError, "distance_gt_m"):
            evaluate_profiles(run, [checkpoints | {"strict_deviation": {"distance_gt_m": 100, "duration_ge_s": -1}}])

    def test_cli_compares_profiles_and_retains_the_baseline_report(self):
        args = [sys.executable, "-m", "backend.analysis", "--analyze-trip", str(EXAMPLES / "verdict-detour.json")]
        run = json.loads(subprocess.check_output(args + ["--profiles", str(EXAMPLES / "verdict-profiles.json")], cwd=ROOT))
        self.assertEqual(run["analysis"], json.loads(subprocess.check_output(args, cwd=ROOT)))
        self.assertEqual(run["schedule"]["method_revision"], "stop-schedule-2")
        self.assertEqual(run["schedule"]["visit_method_revision"], "stop-visits-2")
        self.assertEqual(len(run["profile_results"]), 6)
        self.assertEqual(run["profile_results"][-1]["assessment"]["verdict"], "fail")
