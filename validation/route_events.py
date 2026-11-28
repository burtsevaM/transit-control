"""Check route detections against independent single-event and GPS scenarios."""

import json
from datetime import datetime, timedelta
from math import isclose
from pathlib import Path

from backend.analysis.deviations import detect_route_deviations
from backend.analysis.route_progress import analyze_route_progress
from backend.simulation import simulate
from contracts.fixtures import analysis_input

ROOT = Path(__file__).resolve().parents[1]
SCENARIOS = ROOT / "validation/scenarios"


def _read(path):
    return json.loads(path.read_text(encoding="utf-8"))


def _time(value):
    return datetime.fromisoformat(value)


def _overlap(left, right):
    return (
        _time(left["start_at"]) < _time(right["end_at"])
        and _time(right["start_at"]) < _time(left["end_at"])
    )


def score_events(events, expected_event, *, observable):
    """Pair at most one detection with the independently labelled event."""
    match = None
    if expected_event is not None and observable:
        match = next((
            event for event in events
            if event["kind"] == expected_event["kind"] and _overlap(event, expected_event)
        ), None)
    return {
        "matched": int(match is not None),
        "false_positives": len(events) - int(match is not None),
        "missed": int(expected_event is not None and observable and match is None),
        "unobservable": int(expected_event is not None and not observable),
    }, match


def _report(case_id, expected, actual, **details):
    return {"case_id": case_id, "passed": actual == expected, "expected": expected, "actual": actual, **details}


def _saved_cases():
    for case_id, analyze in (("observed-detour", detect_route_deviations),
                             ("observed-shortcut", analyze_route_progress)):
        case = _read(SCENARIOS / f"{case_id}.json")
        request = _read(ROOT / case["input"])
        expected_event = case["event"]
        result = analyze(request, **case["settings"])
        score, match = score_events(result["events"], expected_event, observable=True)
        mismatches = []
        if match:
            for field, expected in expected_event.items():
                actual = match.get(field)
                if field == "max_distance_m" and actual is not None:
                    equal = isclose(expected, actual, rel_tol=0, abs_tol=case["distance_tolerance_m"])
                else:
                    equal = expected == actual
                if not equal:
                    mismatches.append({"field": field, "expected": expected, "actual": actual})
        yield _report(
            case_id,
            {"matched": 1, "false_positives": 0, "missed": 0, "unobservable": 0, "mismatches": []},
            score | {"mismatches": mismatches},
            reference_event=expected_event,
            events=result["events"],
        )

        hidden = case["hidden_case"]
        observations = [fix for fix in request["observations"] if fix["observation_id"] in hidden["visible_ids"]]
        if "elapsed_s" in hidden:
            end = _time(observations[0]["measured_at"]) + timedelta(seconds=hidden["elapsed_s"])
            observations[-1] = observations[-1] | {"measured_at": end.isoformat()}
        result = analyze(request | {"observations": observations}, **case["settings"])
        score, _ = score_events(result["events"], expected_event, observable=False)
        covered = any(
            gap["quality"] == "unknown"
            and _time(gap["start_at"]) <= _time(expected_event["start_at"])
            and _time(expected_event["end_at"]) <= _time(gap["end_at"])
            for gap in result["gaps"]
        )
        yield _report(
            f"{case_id}-hidden",
            {"matched": 0, "false_positives": 0, "missed": 0,
             "unobservable": hidden["unobservable_event_count"], "covered_by_unknown_gap": True},
            score | {"covered_by_unknown_gap": covered},
            reference_event=expected_event,
            events=result["events"],
            gaps=result["gaps"],
        )


def _sim_cases():
    suite = _read(SCENARIOS / "gps-and-breakdown.json")
    source = _read(ROOT / suite["input"])
    trip_id = suite["trip_id"]
    plan = next(plan for plan in source["plans"] if plan["trip_id"] == trip_id)
    window = suite["window"]
    start, end = _time(window["start_at"]), _time(window["end_at"])

    def run_sim(effects):
        simulation = simulate(source | {"config": source["config"] | {"scenario": effects}})
        truth = next(trip for trip in simulation["ground_truth"] if trip["trip_id"] == trip_id)
        return analysis_input(plan, simulation["deliveries"]), truth

    baseline, baseline_truth = run_sim([])
    baseline_positions = {_time(fix["measured_at"]): fix["position"] for fix in baseline["observations"]}
    for case in suite["cases"]:
        kind = case["kind"]
        effect = window | {"kind": kind}
        if "parameters" in case:
            effect["parameters"] = case["parameters"]
        request, truth = run_sim([effect])
        result = analyze_route_progress(request)
        score, _ = score_events(result["events"], None, observable=True)
        positions = {tuple(point["position"]) for point in truth["positions"] if start <= _time(point["model_at"]) < end}
        fixes = [fix for fix in request["observations"] if start <= _time(fix["measured_at"]) < end]
        expected = case["expected"]
        actual = {
            "executed": [event["kind"] for event in truth["executed_events"]],
            "moving": len(positions) > 1,
            "same_trajectory": truth["positions"] == baseline_truth["positions"],
            "fixes": len(fixes),
            "moving_fixes": sum(fix["speed_kmh"] > 0 for fix in fixes),
            "unknown_gaps": sum(gap["quality"] == "unknown" for gap in result["gaps"]),
        }
        shifted = [fix for fix in fixes if fix["position"] != baseline_positions.get(_time(fix["measured_at"]))]
        if "shifted_fixes" in expected:
            actual["shifted_fixes"] = len(shifted)
        for key, reasons in (("excluded", result["excluded"]), ("uncertain", result["diagnostics"]["uncertain_points"])):
            if key in expected:
                actual[key] = sorted({reasons.get(fix["observation_id"], "none") for fix in shifted})
        yield _report(
            kind,
            expected | {"executed": [kind], "matched": 0, "false_positives": 0, "missed": 0, "unobservable": 0},
            actual | score,
            effect=effect,
            events=result["events"],
        )


def main():
    results = [*_saved_cases(), *_sim_cases()]
    print(json.dumps(results, indent=2))
    return 0 if all(result["passed"] for result in results) else 1


if __name__ == "__main__":
    raise SystemExit(main())
