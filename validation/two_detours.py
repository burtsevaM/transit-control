"""Check two separately observed SIM detours and repeat with one hidden by GPS loss."""

import argparse
import json
from datetime import datetime
from math import isclose
from pathlib import Path

from backend.analysis.verdict import analyze_trip
from backend.simulation import simulate
from contracts.fixtures import analysis_input


SCENARIOS = Path(__file__).resolve().parent / "scenarios"


def write_json(path, value):
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def check_case(request, truth, references):
    origin = datetime.fromisoformat(request["plan"]["stops"][0]["departure_at"])
    result = analyze_trip(request)
    events = result["analysis"]["events"]
    gps_times = {row["observation_id"]: row["measured_at"] for row in request["observations"]}
    physical = [event for event in truth["executed_events"] if event["kind"] == "route_deviation"]

    def elapsed(at):
        return (datetime.fromisoformat(at) - origin).total_seconds()

    def interval(event):
        return elapsed(event["start_at"]), elapsed(event["end_at"])

    gaps = [interval(gap) for gap in result["route"]["gaps"] if gap["quality"] == "unknown"]
    assigned = {ref["id"]: [] for ref in references}
    for event in events:
        start, end = interval(event)
        owners = [
            ref["id"] for ref in references
            if start < ref["physical_end_window_s"][1] and ref["physical_start_window_s"][0] < end
        ]
        if event["kind"] == "route_deviation" and len(owners) == 1:
            assigned[owners[0]].append(event)

    matched = missed = unobservable = 0
    details = []
    for index, ref in enumerate(references):
        start_window, end_window = ref["physical_start_window_s"], ref["physical_end_window_s"]
        actual_physical = interval(physical[index]) if index < len(physical) else None
        physical_ok = actual_physical is not None and (
            start_window[0] <= actual_physical[0] <= start_window[1]
            and end_window[0] <= actual_physical[1] <= end_window[1]
        )
        hidden = actual_physical is not None and any(
            start <= actual_physical[0] and actual_physical[1] <= end for start, end in gaps
        )
        detections = assigned[ref["id"]]
        event = detections[0] if detections and not hidden else None
        observed_event = None
        expected_event = ref["event"]
        if event:
            start, end = interval(event)
            observed_event = {
                "start_s": start, "end_s": end, "duration_s": event["duration_s"],
                "route_part_id": event["route_part_id"], "max_distance_m": event["max_distance_m"],
                "evidence_s": [elapsed(gps_times[oid]) if oid in gps_times else None for oid in event["evidence_ids"]],
            }
            matched += 1
        elif hidden:
            unobservable += 1
        else:
            missed += 1

        event_ok = hidden or (
            observed_event is not None
            and all(observed_event[field] == expected_event[field]
                    for field in ("start_s", "end_s", "duration_s", "route_part_id"))
            and isclose(observed_event["max_distance_m"], expected_event["max_distance_m"], rel_tol=0, abs_tol=0.05)
            and observed_event["evidence_s"] == list(range(*expected_event["evidence_range_s"]))
        )
        details.append({
            "episode": ref["id"], "physical_s": actual_physical, "physical_ok": physical_ok,
            "status": "unobservable" if hidden else "matched" if event else "missed",
            "event_ok": event_ok, "expected_event": expected_event,
            "observed_event": observed_event, "detections": detections,
        })

    scores = {"matched": matched, "unobservable": unobservable, "missed": missed,
              "false_positives": len(events) - matched}
    return {
        "scores": scores, "episodes": details, "gaps_s": gaps,
        "physical_count": len(physical), "model_settings": result["route"]["settings"],
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output-dir", type=Path, help="Save each MATH input, SIM truth and the QA report")
    args = parser.parse_args()
    source = json.loads((SCENARIOS / "two-detours-input.json").read_text(encoding="utf-8"))
    control = json.loads((SCENARIOS / "two-detours-expected.json").read_text(encoding="utf-8"))
    plan, = source["plans"]
    original_truth = None
    reports = []
    if args.output_dir:
        args.output_dir.mkdir(parents=True, exist_ok=True)

    for case in control["cases"]:
        config = source["config"]
        extra = [control["gps_loss"]] if case.get("gps_loss") else []
        simulation = simulate(source | {"config": config | {"scenario": config["scenario"] + extra}})
        truth, = simulation["ground_truth"]
        physical = {
            "positions": truth["positions"],
            "detours": [event for event in truth["executed_events"] if event["kind"] == "route_deviation"],
        }
        if original_truth is None:
            original_truth = physical
        same_trajectory = physical == original_truth
        request = analysis_input(plan, simulation["deliveries"])
        report = check_case(request, truth, control["episodes"])
        report.update(case_id=case["id"], same_trajectory=same_trajectory, expected_scores=case["scores"])
        report["passed"] = (
            simulation["mode"] == "computed" and same_trajectory
            and report["physical_count"] == len(control["episodes"])
            and report["scores"] == case["scores"]
            and [episode["status"] for episode in report["episodes"]] == case["status"]
            and all(episode["physical_ok"] and episode["event_ok"] for episode in report["episodes"])
            and report["gaps_s"] == [tuple(gap) for gap in case["gaps_s"]]
        )
        reports.append(report)
        if args.output_dir:
            write_json(args.output_dir / f"{case['id']}-math-input.json", request)
            write_json(args.output_dir / f"{case['id']}-sim-truth.json", truth)

    if args.output_dir:
        write_json(args.output_dir / "report.json", reports)
    print(json.dumps(reports, ensure_ascii=False, indent=2))
    return 0 if all(report["passed"] for report in reports) else 1


if __name__ == "__main__":
    raise SystemExit(main())
