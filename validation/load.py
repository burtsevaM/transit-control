"""Offline stage measurements; no server throughput or capacity claim."""

import argparse
import hashlib
import importlib.metadata
import json
import os
import platform
import statistics
import subprocess
import sys
import tracemalloc
from pathlib import Path
from tempfile import TemporaryDirectory
from time import perf_counter

from backend.analysis.verdict import analyze_trip
from backend.simulation import simulate
from backend.simulation.__main__ import export
from contracts.fixtures import analysis_input

ROOT = Path(__file__).resolve().parents[1]


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False).encode()).hexdigest()


def measure(operation):
    tracemalloc.start()
    try:
        start = perf_counter()
        result = operation()
        seconds = perf_counter() - start
        _, peak = tracemalloc.get_traced_memory()
        return result, {"seconds": seconds, "peak_python_bytes": peak}
    finally:
        tracemalloc.stop()


def benchmark(path, repeats):
    if repeats < 1:
        raise ValueError("repeats must be positive")
    raw = path.read_bytes()
    request = json.loads(raw)
    original = digest(request)
    samples = []
    for index in range(repeats):
        result, sim_stats = measure(lambda: simulate(request))
        if result["mode"] != "computed":
            raise ValueError("Load measurements require computed SIM, not fixture")

        def analyze():
            return [analyze_trip(
                analysis_input(plan, result["deliveries"]),
                vehicle_id=f"bus-{i % request['config']['vehicle_count'] + 1:02d}",
            ) for i, plan in enumerate(request["plans"])]

        analyses, math_stats = measure(analyze)
        with TemporaryDirectory() as workspace:
            output = Path(workspace) / "run"
            _, export_stats = measure(lambda: export(output, request, result))
            files = sorted(p for p in output.rglob("*") if p.is_file())
            manifest = {p.relative_to(output).as_posix(): hashlib.sha256(p.read_bytes()).hexdigest()
                        for p in files}
            saved_deliveries = [json.loads(line) for line in
                                (output / "telemetry.ndjson").read_text(encoding="utf-8").splitlines()]
            if saved_deliveries != result["deliveries"]:
                raise ValueError("Exported deliveries differ from SIM")
            saved_plans = json.loads((output / "plans.json").read_text(encoding="utf-8"))
            if saved_plans != request["plans"]:
                raise ValueError("Exported plans differ from input")
            counts = {
                "requested_vehicles": request["config"]["vehicle_count"],
                "delivered_vehicles": len({d["observation"]["vehicle_id"] for d in saved_deliveries}),
                "plans": len(saved_plans),
                "delivered_trips": len({d["observation"]["trip_id"] for d in saved_deliveries}),
                "deliveries": len(saved_deliveries),
                "unique_observations": len({d["observation"]["observation_id"] for d in saved_deliveries}),
                "files": len(files), "export_bytes": sum(p.stat().st_size for p in files),
            }
        if digest(request) != original:
            raise ValueError("Measured operation mutated the saved input")
        samples.append({
            "call": index + 1, "stages": {"simulate": sim_stats, "analyze": math_stats, "export": export_stats},
            "counts": counts, "simulation_sha256": digest(result),
            "analysis_sha256": digest(analyses), "export_manifest_sha256": digest(manifest),
        })
    stable = all(all(row[key] == samples[0][key] for key in (
        "counts", "simulation_sha256", "analysis_sha256", "export_manifest_sha256",
    )) for row in samples)
    summary = {}
    for stage in ("simulate", "analyze", "export"):
        durations = [row["stages"][stage]["seconds"] for row in samples]
        summary[stage] = {"median_seconds": statistics.median(durations),
                          "min_seconds": min(durations), "max_seconds": max(durations),
                          "max_peak_python_bytes": max(row["stages"][stage]["peak_python_bytes"] for row in samples)}
    return {
        "report_revision": "qa-load-1", "scope": "offline SIM + MATH + SIM file export",
        "environment": {"python": sys.version, "platform": platform.platform(),
                        "processor": platform.processor(), "logical_cpus": os.cpu_count(),
                        "jsonschema": importlib.metadata.version("jsonschema"),
                        "git_head": subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip()},
        "source_sha256": {p.relative_to(ROOT).as_posix(): hashlib.sha256(p.read_bytes()).hexdigest()
                          for p in [Path(__file__), ROOT / "contracts/foundation-v1.schema.json",
                                    *sorted((ROOT / "backend").rglob("*.py")), ROOT / "contracts/fixtures.py"]},
        "input": {"path": str(path), "bytes": len(raw), "sha256": hashlib.sha256(raw).hexdigest(),
                  "config": request["config"], "plan_revisions": [p["revision"] for p in request["plans"]]},
        "math": {"route": analyses[0]["route"], "rules_revision": analyses[0]["analysis"]["assessment"]["rules_revision"]},
        "measurement": "perf_counter wall time with tracemalloc enabled; per-stage additional Python allocations, not process RSS; imports/input read excluded; call 1 then same-process repeats; export includes filesystem writes, not durable fsync",
        "repeatable_outputs": stable, "samples": samples, "summary": summary,
        "pending": ["mass configurations/results from SIM #51", "live BACK/WEB and network consumers", "full CLI process time and OS peak memory"],
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input", type=Path, default=Path("data/simulation/surgut-input.json"))
    parser.add_argument("--repeats", type=int, default=3)
    parser.add_argument("--output", type=Path, help="New JSON report path")
    args = parser.parse_args()
    if args.repeats < 1:
        parser.error("--repeats must be positive")
    if args.output and args.output.exists():
        parser.error("Choose a new report path")
    report = benchmark(args.input, args.repeats)
    encoded = json.dumps(report, ensure_ascii=False, indent=2) + "\n"
    if args.output:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        with args.output.open("x", encoding="utf-8") as stream:
            stream.write(encoded)
    else:
        print(encoded, end="")
    return 0 if report["repeatable_outputs"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
