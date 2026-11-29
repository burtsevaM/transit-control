"""Independent QA checks for the optional SIM v2 integration."""

import json
from copy import deepcopy
from datetime import datetime
from hashlib import sha256
from pathlib import Path

from pyproj import Geod

from backend.analysis.verdict import analyze_trip
from backend.simulation import engine, simulate
from contracts.fixtures import analysis_input

SCENARIO = Path(__file__).resolve().parent / "scenarios/sim-v2.json"
GEOD = Geod(ellps="WGS84")


def available():
    return getattr(engine, "ENGINE_V2", None) == "sim-engine-2"


def check_cases():
    raw = SCENARIO.read_bytes()
    suite = json.loads(raw)
    report = {"revision": suite["revision"], "scenario_sha256": sha256(raw).hexdigest(), "results": []}
    if not available():
        return report | {"status": "pending-sim-v2", "dependency_pr": 93, "passed": False}
    for case in suite["cases"]:
        request = deepcopy(suite["request"])
        request["config"]["sample_interval_s"] = case.get("sample_interval_s", 5)
        baseline = simulate(deepcopy(request))
        request["config"]["scenario"] = case["effects"]
        original = deepcopy(request)
        result = simulate(request)
        if request != original:
            raise ValueError("SIM mutated the QA input")
        plan = request["plans"][0]
        math_input = analysis_input(plan, result["deliveries"])
        analysis = analyze_trip(math_input)
        observations = math_input["observations"]
        physical_same = result["ground_truth"][0]["positions"] == baseline["ground_truth"][0]["positions"]
        at = lambda stamp: (datetime.fromisoformat(stamp) - datetime.fromisoformat(request["config"]["model_start_at"])).total_seconds()
        case_id = case["id"]
        if case_id == "gps-drift":
            changed_fixes = [point for point in observations if 60 <= at(point["measured_at"]) < 120]
            actual = {
                "repeatable": simulate(deepcopy(request)) == result,
                "physical_trajectory_unchanged": physical_same,
                "gps_positions_changed": [point["position"] for point in observations] !=
                                         [d["observation"]["position"] for d in baseline["deliveries"]],
                "reported_accuracy_separate": bool(changed_fixes) and all(point["accuracy_m"] == 20 for point in changed_fixes),
                "false_events": len(analysis["analysis"]["events"]),
            }
        elif case_id == "outage-buffer-repeat":
            expected_obs = {d["observation"]["observation_id"]: d["observation"] for d in baseline["deliveries"]}
            by_id = {point["observation_id"]: point for point in observations}
            originals = {}
            for delivery in result["deliveries"]:
                originals.setdefault(delivery["observation"]["observation_id"], delivery)
            actual = {
                "physical_trajectory_unchanged": physical_same,
                "missing_observations": sorted(expected_obs.keys() - by_id.keys()),
                "raw_observations_preserved": all(point == expected_obs.get(point["observation_id"]) for point in observations),
                "original_fifo": list(originals) == list(expected_obs),
                "early_packets": sum(20 <= at(d["received_at"]) < 60 for d in result["deliveries"]),
                "extra_deliveries": len(observations) - len(expected_obs),
                "same_analysis": analysis["analysis"] == analyze_trip(analysis_input(plan, baseline["deliveries"]))["analysis"],
                "flush_seconds": [[at(d["observation"]["measured_at"]), at(d["received_at"])]
                                  for d in originals.values() if 20 <= at(d["observation"]["measured_at"]) <= 60],
            }
        elif case_id == "adaptive-sampling":
            baseline_positions = {point["model_at"]: point["position"] for point in baseline["ground_truth"][0]["positions"]}
            actual = {
                "same_positions_at_sampled_times": all(
                    point["position"] == baseline_positions.get(point["model_at"])
                    for point in result["ground_truth"][0]["positions"]),
                "prefix_seconds": [at(point["measured_at"]) for point in observations[:8]],
                "unique_measurements": len({point["measured_at"] for point in observations}) == len(observations),
                "false_events": len(analysis["analysis"]["events"]),
            }
        else:
            near = [point for point in observations if GEOD.inv(*point["position"], *plan["stops"][1]["position"])[2] <= 50]
            actual = {
                "enough_nearby_measurements": len({point["measured_at"] for point in near}) >= 2,
                "all_nearby_fixes_moving": bool(near) and all(point["speed_kmh"] > 0 for point in near),
                "middle_stop_status": analysis["analysis"]["assessment"]["stops"][1]["status"],
                "middle_schedule_status": analysis["schedule"]["stops"][1]["schedule_status"],
                "false_events": len(analysis["analysis"]["events"]),
                "verdict": analysis["analysis"]["assessment"]["verdict"],
            }
        differences = [{"field": key, "expected": value, "actual": actual.get(key)}
                       for key, value in case["expected"].items() if actual.get(key) != value]
        report["results"].append({"case_id": case_id, "expected": case["expected"], "actual": actual,
                                  "input_sha256": sha256(json.dumps(original, sort_keys=True).encode()).hexdigest(),
                                  "versions": original["config"]["inputs"], "seed": original["config"]["seed"],
                                  "passed": not differences, "differences": differences})
    return report | {"status": "checked", "passed": all(row["passed"] for row in report["results"])}


def main():
    report = check_cases()
    print(json.dumps(report, indent=2))
    return 2 if report["status"] == "pending-sim-v2" else int(not report["passed"])


if __name__ == "__main__":
    raise SystemExit(main())
