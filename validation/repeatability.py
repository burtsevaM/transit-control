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
INPUT = ROOT / "data/simulation/surgut-demo-input.json"
ASSIGNMENT = Path(__file__).resolve().parent / "scenarios/trip-assignment.json"


def check_repeatability():
    raw = INPUT.read_bytes()
    request = json.loads(raw)
    original = deepcopy(request)
    first = simulate(request)
    second = simulate(request)
    checks = {
        "sim_v2": original["config"]["inputs"]["simulator"] == "sim-engine-2",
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


def check_assignment():
    if not (ROOT / "backend/app/dist/track-import.service.js").is_file():
        raise RuntimeError("Build NestJS first: npm --prefix backend/app ci && npm --prefix backend/app run build")
    result = subprocess.run(
        ["node", str(ROOT / "validation/trip_assignment.cjs"), str(ASSIGNMENT)],
        cwd=ROOT, capture_output=True,
    )
    if result.returncode:
        raise RuntimeError(result.stderr.decode("utf-8", errors="replace"))
    return json.loads(result.stdout)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--sim-only", action="store_true", help="Skip the NestJS assignment scenarios")
    args = parser.parse_args()
    result = check_repeatability()
    assignment = [] if args.sim_only else check_assignment()
    passed = result["passed"] and all(case["passed"] for case in assignment)
    print(json.dumps({
        "simulation": result, "assignment": assignment, "complete": not args.sim_only, "passed": passed,
    }, indent=2))
    return 0 if passed else 1


if __name__ == "__main__":
    raise SystemExit(main())
