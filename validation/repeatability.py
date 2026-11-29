"""Compare repeated public SIM calls and complete CLI exports."""

import argparse
import json
import subprocess
import sys
from copy import deepcopy
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory

from backend.simulation import simulate
from contracts.fixtures import analysis_input

ROOT = Path(__file__).resolve().parents[1]
INPUT = ROOT / "data/simulation/surgut-input.json"
ASSIGNMENT = Path(__file__).resolve().parent / "scenarios/trip-assignment.json"


def check_repeatability():
    raw = INPUT.read_bytes()
    request = json.loads(raw)
    original = deepcopy(request)
    first = simulate(request)
    second = simulate(request)
    checks = {
        "computed": first["mode"] == second["mode"] == "computed",
        "input_preserved": request == original,
        "deliveries_equal": first["deliveries"] == second["deliveries"],
        "truth_equal": first["ground_truth"] == second["ground_truth"],
        "trip_inputs_equal": all(
            analysis_input(plan, first["deliveries"]) == analysis_input(plan, second["deliveries"])
            for plan in original["plans"]
        ),
    }
    with TemporaryDirectory() as directory:
        outputs = []
        for index in range(2):
            output = Path(directory) / f"run-{index}"
            subprocess.run(
                [sys.executable, "-m", "backend.simulation", "--input", str(INPUT),
                 "--output-dir", str(output)],
                cwd=ROOT, check=True, capture_output=True,
            )
            outputs.append({str(path.relative_to(output)): path.read_bytes()
                            for path in output.rglob("*") if path.is_file()})
        first_files, second_files = outputs
        expected_files = {"simulation-input.json", "plans.json", "telemetry.ndjson"}
        for index in range(1, len(original["plans"]) + 1):
            expected_files.update({f"trip-{index:02d}/analysis-input.json", f"trip-{index:02d}/qa-ground-truth.json"})
        normalized = {name.replace("\\", "/") for name in first_files}
        checks["complete_export"] = normalized == expected_files
        checks["export_bytes_equal"] = first_files == second_files
        exported = Path(directory) / "run-0"
        checks["plans_equal"] = json.loads((exported / "plans.json").read_bytes()) == original["plans"]
        checks["settings_equal"] = json.loads((exported / "simulation-input.json").read_bytes()) == original
        packets = [json.loads(line) for line in (exported / "telemetry.ndjson").read_bytes().splitlines()]
        checks["export_deliveries_equal"] = packets == first["deliveries"]
        for index, plan in enumerate(original["plans"], 1):
            trip = exported / f"trip-{index:02d}"
            expected_truth = next(item for item in first["ground_truth"] if item["trip_id"] == plan["trip_id"])
            checks[f"trip-{index:02d}-analysis"] = (
                json.loads((trip / "analysis-input.json").read_bytes()) == analysis_input(plan, first["deliveries"])
            )
            checks[f"trip-{index:02d}-truth"] = (
                json.loads((trip / "qa-ground-truth.json").read_bytes()) == expected_truth
            )
    return {
        "case_id": "sim-repeatability",
        "passed": all(checks.values()),
        "input_sha256": sha256(raw).hexdigest(),
        "seed": original["config"]["seed"],
        "model_start_at": original["config"]["model_start_at"],
        "versions": original["config"]["inputs"],
        "checks": checks,
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--sim-only", action="store_true", help="Check available SIM behavior only")
    args = parser.parse_args()
    result = check_repeatability()
    assignment = json.loads(ASSIGNMENT.read_text(encoding="utf-8"))
    pending = [{"case_id": case["case_id"], "status": "pending-backend",
                "expected": case["expected"]} for case in assignment["cases"]]
    print(json.dumps({"simulation": result, "assignment": pending,
                      "complete": False, "backend_issue": assignment["backend_issue"]}, indent=2))
    if not result["passed"]:
        return 1
    return 0 if args.sim_only else 2


if __name__ == "__main__":
    raise SystemExit(main())
