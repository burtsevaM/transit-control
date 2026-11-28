"""Run the first QA acceptance cases against computed MATH results."""

import json
from datetime import datetime
from pathlib import Path

from backend.analysis.verdict import analyze_trip

ROOT = Path(__file__).resolve().parents[1]
SCENARIO = Path(__file__).resolve().parent / "scenarios" / "offline-detour.json"


def _interval(event):
    return datetime.fromisoformat(event["start_at"]), datetime.fromisoformat(event["end_at"])


def main() -> int:
    suite = json.loads(SCENARIO.read_text(encoding="utf-8"))
    saved = json.loads((ROOT / suite["input"]).read_text(encoding="utf-8"))
    truth = suite["ground_truth"]
    if truth["trip_id"] != saved["plan"]["trip_id"]:
        raise ValueError("The QA ground truth and the saved plan must describe the same trip")
    physical = [_interval(event) for event in truth["executed_events"] if event["kind"] == "route_deviation"]

    report = []
    for case in suite["cases"]:
        omitted = set(case["omit_observations"])
        observations = [fix for fix in saved["observations"] if fix["observation_id"] not in omitted]
        run = analyze_trip({"plan": saved["plan"], "observations": observations})
        analysis = run["analysis"]
        confirmed = [_interval(event) for event in analysis["events"] if event["kind"] == "route_deviation"]
        gaps = [_interval(gap) for gap in run["route"]["gaps"] if gap["quality"] == "unknown"]
        unobservable = missed = 0
        for start, end in physical:
            if any(gap_start <= start and end <= gap_end for gap_start, gap_end in gaps):
                unobservable += 1
            elif not any(start < detected_end and detected_start < end for detected_start, detected_end in confirmed):
                missed += 1

        actual = {
            "mode": analysis["mode"],
            "confirmed_detours": len(confirmed),
            "physical_detours": len(physical),
            "unobservable_detours": unobservable,
            "missed_detours": missed,
            "stop_schedule_statuses": [stop["schedule_status"] for stop in run["schedule"]["stops"]],
            "verdict": analysis["assessment"]["verdict"],
        }
        expected = case["expected"]
        report.append({"case_id": case["id"], "passed": expected == actual, "expected": expected, "actual": actual})

    print(json.dumps(report, indent=2))
    return 0 if all(case["passed"] for case in report) else 1
