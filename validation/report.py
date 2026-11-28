"""Report repeatable MATH results and optional detector comparisons."""

import argparse
import json
import platform
from copy import deepcopy
from hashlib import sha256

from backend.analysis.deviations import detect_route_deviations
from backend.analysis.route_progress import analyze_route_progress
from backend.analysis.verdict import analyze_trip, assess_trip
from validation.offline import ROOT, SCENARIO
from validation.route_events import score_events


def _digest(value):
    raw = json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=True).encode()
    return sha256(raw).hexdigest()


def build_report(compare=False):
    suite = json.loads(SCENARIO.read_text(encoding="utf-8"))
    saved = json.loads((ROOT / suite["input"]).read_text(encoding="utf-8"))
    reference = json.loads((ROOT / "validation/scenarios/observed-detour.json").read_text(encoding="utf-8"))
    event = reference["event"]
    reports = []
    for case in suite["cases"]:
        request = {
            "plan": saved["plan"],
            "observations": [fix for fix in saved["observations"]
                             if fix["observation_id"] not in case["omit_observations"]],
        }
        expected = case["expected"]
        baseline = analyze_trip(deepcopy(request))
        methods = {"math-trip": (
            baseline["analysis"]["events"], baseline["route"],
            baseline["analysis"]["assessment"],
        )}
        if compare:
            for name, analyze in (("corridor", detect_route_deviations), ("progress", analyze_route_progress)):
                result = analyze(deepcopy(request))
                assessment = assess_trip(
                    request["plan"], baseline["schedule"], result["events"],
                    vehicle_id=baseline["analysis"]["assessment"]["vehicle_id"],
                    gps_quality=result["data_quality"],
                )
                methods[name] = (result["events"], result, assessment)
        for name, (events, details, assessment) in methods.items():
            metrics, match = score_events(
                events, event, observable=expected["unobservable_detours"] == 0,
            )
            actual = metrics | {
                "confirmed": len(events), "verdict": assessment["verdict"],
                "schedule_statuses": [stop["schedule_status"] for stop in baseline["schedule"]["stops"]],
            }
            wanted = {
                "matched": expected["confirmed_detours"], "confirmed": expected["confirmed_detours"],
                "false_positives": 0, "missed": expected["missed_detours"],
                "unobservable": expected["unobservable_detours"], "verdict": expected["verdict"],
                "schedule_statuses": expected["stop_schedule_statuses"],
            }
            differences = [
                {"field": key, "expected": value, "actual": actual[key]}
                for key, value in wanted.items() if actual[key] != value
            ]
            if match:
                for key, value in event.items():
                    actual_value = match.get(key)
                    if key == "max_distance_m":
                        equal = isinstance(actual_value, (int, float)) and abs(actual_value - value) <= reference["distance_tolerance_m"]
                    else:
                        equal = value == actual_value
                    if not equal:
                        differences.append({"field": key, "expected": value, "actual": actual_value})
            reports.append({
                "case_id": case["id"], "method": name,
                "input_sha256": _digest(request), "plan_revision": request["plan"]["revision"],
                "method_versions": {key: value for key, value in details.items() if key.endswith("revision")},
                "settings": details["settings"],
                "rules_revision": assessment["rules_revision"],
                "schedule_settings": baseline["schedule"]["settings"],
                "expected": wanted, "actual": actual, "passed": not differences,
                "differences": differences, "events": events,
            })
    return {
        "report_revision": "qa-quality-1",
        "python": platform.python_version(),
        "source": suite["input"], "source_sha256": _digest(saved),
        "expectations_sha256": _digest(suite), "event_expectation_sha256": _digest(reference),
        "comparison_scope": "detectors share baseline stop and schedule facts and baseline trip rule",
        "passed": all(row["passed"] for row in reports),
        "results": reports,
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--compare", action="store_true", help="Compare corridor and progress with MATH trip analysis")
    args = parser.parse_args()
    report = build_report(args.compare)
    print(json.dumps(report, indent=2))
    return 0 if report["passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
