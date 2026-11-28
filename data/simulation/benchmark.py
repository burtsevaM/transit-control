"""Reproducible SIM benchmark and 3-city acceptance runner (#51)."""

import argparse
import copy
import hashlib
import json
import os
import platform
import resource
import statistics
import subprocess
import sys
import time
import tracemalloc
from datetime import datetime, timedelta
from pathlib import Path

from backend.analysis.deviations import detect_route_deviations
from backend.analysis.verdict import analyze_trip
from backend.simulation import simulate
from backend.simulation.engine import run as engine_run
from backend.simulation.fleet import generate_rnis_fleet, generate_surgut_fleet, generate_surgut_showcase
from backend.simulation.geometry import Path as SimPath, road_index, road_path
from backend.simulation.rnis import build_rnis_input, load_rnis_routes
from contracts.fixtures import analysis_input


def _make_legacy_scaled_input(vehicles: int, trips: int, step_s: float) -> dict:
    req = json.loads(Path("data/simulation/surgut-input.json").read_text(encoding="utf-8"))
    outwards, back = req["plans"][0], req["plans"][2]
    epoch = datetime.fromisoformat(outwards["stops"][0]["arrival_at"])
    staged = []
    for index in range(trips):
        turn, vehicle = divmod(index, vehicles)
        plan = copy.deepcopy((outwards, back)[turn % 2])
        original = datetime.fromisoformat(plan["stops"][0]["arrival_at"])
        shift = epoch + timedelta(minutes=5 * turn, seconds=2 * vehicle) - original
        plan["trip_id"] = f"baseline-{index + 1:05d}"
        for stop in plan["stops"]:
            for key in ("arrival_at", "departure_at"):
                stop[key] = (datetime.fromisoformat(stop[key]) + shift).isoformat().replace("+00:00", "Z")
        staged.append(plan)
    req["plans"] = staged
    req["config"]["vehicle_count"] = vehicles
    req["config"]["sample_interval_s"] = step_s
    req["config"]["scenario"] = []
    return req


def _bench_cli_file(input_path: Path, out_dir: Path) -> tuple[float, int]:
    code = f"""
import resource, sys, time
from backend.simulation import __main__ as cli
t0 = time.perf_counter()
sys.argv = ["backend.simulation", "--input", {str(input_path)!r}, "--output-dir", {str(out_dir)!r}]
cli.main()
dt = time.perf_counter() - t0
rss = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
print(f"BENCH {{dt:.6f}} {{rss}}")
"""
    proc = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, check=True)
    for line in proc.stdout.splitlines():
        if line.startswith("BENCH "):
            _, dt_s, rss_s = line.split()
            return float(dt_s), int(rss_s)
    raise RuntimeError(f"Missing BENCH line in output: {proc.stdout}")


def _rss_mb(raw_rss: int) -> float:
    divisor = (1024 * 1024) if sys.platform == "darwin" else 1024
    return round(raw_rss / divisor, 2)


def run_benchmark(work_dir: Path, baseline_path: Path | None = None) -> dict:
    work_dir.mkdir(parents=True, exist_ok=True)
    baseline = json.loads(baseline_path.read_text(encoding="utf-8")) if baseline_path and baseline_path.exists() else {}
    base_by_key = {(c["vehicles"], c["trips"], c["sample_interval_s"]): c for c in baseline.get("cases", [])}

    cases = []
    for idx, (vehicles, trips, step_s) in enumerate([(10, 20, 10), (10, 20, 1), (100, 200, 10), (100, 200, 1)]):
        req = _make_legacy_scaled_input(vehicles, trips, step_s)
        raw = json.dumps(req, ensure_ascii=False)
        input_sha = hashlib.sha256(raw.encode("utf-8")).hexdigest()

        eng_times = []
        for _ in range(3):
            t0 = time.perf_counter()
            res = engine_run(req)
            eng_times.append(time.perf_counter() - t0)

        tracemalloc.start()
        t0 = time.perf_counter()
        simulate(req)
        sim_first = time.perf_counter() - t0
        _, peak_tm = tracemalloc.get_traced_memory()
        tracemalloc.stop()

        sim_repeat = []
        for _ in range(3):
            t0 = time.perf_counter()
            simulate(req)
            sim_repeat.append(time.perf_counter() - t0)

        inp = work_dir / f"bench-{vehicles}-{trips}-s{step_s}.json"
        inp.write_text(raw, encoding="utf-8")
        cli_times, cli_rss = [], []
        out_bytes, out_files = 0, 0
        for rep in range(3):
            out = work_dir / f"run-{idx}-{rep}"
            if out.exists():
                import shutil
                shutil.rmtree(out)
            dt, rss = _bench_cli_file(inp, out)
            cli_times.append(dt)
            cli_rss.append(rss)
            if rep == 0:
                files = [p for p in out.rglob("*") if p.is_file()]
                out_files = len(files)
                out_bytes = sum(p.stat().st_size for p in files)

        row = {
            "vehicles": vehicles,
            "trips": trips,
            "sample_interval_s": step_s,
            "deliveries": len(res["deliveries"]),
            "input_sha256": input_sha,
            "engine_median_s": round(statistics.median(eng_times), 4),
            "simulate_first_s": round(sim_first, 4),
            "simulate_repeat_median_s": round(statistics.median(sim_repeat), 4),
            "simulate_tracemalloc_peak_mb": round(peak_tm / (1024 * 1024), 2),
            "cli_median_s": round(statistics.median(cli_times), 4),
            "cli_range_s": [round(min(cli_times), 4), round(max(cli_times), 4)],
            "cli_peak_rss_mb": _rss_mb(max(cli_rss)),
            "output_files": out_files,
            "output_bytes": out_bytes,
        }
        prev = base_by_key.get((vehicles, trips, step_s))
        if prev:
            row["baseline_cli_median_s"] = prev["cli_median_s"]
            row["cli_speedup_x"] = round(prev["cli_median_s"] / row["cli_median_s"], 2)
            row["baseline_sim_repeat_s"] = prev["simulate_repeat_median_s"]
            row["sim_repeat_speedup_x"] = round(prev["simulate_repeat_median_s"] / row["simulate_repeat_median_s"], 2)
        cases.append(row)

    return {
        "machine": {
            "platform": platform.platform(),
            "python": sys.version.split()[0],
            "cpu_count": os.cpu_count(),
        },
        "checkout": subprocess.check_output(["git", "rev-parse", "--short", "HEAD"], text=True).strip(),
        "cases": cases,
    }


def _verify_cli_export(label: str, req: dict, work_dir: Path) -> dict:
    inp = work_dir / f"{label}-input.json"
    inp.write_text(json.dumps(req, ensure_ascii=False) + "\n", encoding="utf-8")
    out1 = work_dir / f"{label}-run1"
    out2 = work_dir / f"{label}-run2"
    dt1, rss1 = _bench_cli_file(inp, out1)
    dt2, _ = _bench_cli_file(inp, out2)

    plans = json.loads((out1 / "plans.json").read_text(encoding="utf-8"))
    plan_trips = {p["trip_id"] for p in plans}
    routes = sorted({p["route_id"] for p in plans})
    obs_vehicles, obs_trips = set(), set()
    rows = 0
    sha1 = hashlib.sha256()
    with (out1 / "telemetry.ndjson").open("rb") as f:
        for line in f:
            sha1.update(line)
            rec = json.loads(line)["observation"]
            obs_vehicles.add(rec["vehicle_id"])
            obs_trips.add(rec["trip_id"])
            rows += 1
    sha2 = hashlib.sha256((out2 / "telemetry.ndjson").read_bytes()).hexdigest()
    truth_trips = {json.loads(p.read_text(encoding="utf-8"))["trip_id"] for p in out1.glob("trip-*/qa-ground-truth.json")}

    assert sha1.hexdigest() == sha2, f"{label}: non-deterministic CLI output!"
    assert plan_trips == obs_trips == truth_trips, f"{label}: trip mismatch!"
    assert len(obs_vehicles) == req["config"]["vehicle_count"], f"{label}: vehicle count mismatch!"
    files = [p for p in out1.rglob("*") if p.is_file()]
    return {
        "label": label,
        "city_id": req["cartography"]["city_id"],
        "input_bytes": inp.stat().st_size,
        "sample_interval_s": req["config"]["sample_interval_s"],
        "vehicles": len(obs_vehicles),
        "trips": len(plan_trips),
        "routes": routes,
        "deliveries": rows,
        "cli_wall_s": round(dt1, 3),
        "cli_repeat_wall_s": round(dt2, 3),
        "cli_peak_rss_mb": _rss_mb(rss1),
        "output_files": len(files),
        "output_bytes": sum(p.stat().st_size for p in files),
        "telemetry_sha256": sha1.hexdigest(),
        "repeatable": True,
    }


def run_acceptance(case_zip: Path, out_dir: Path) -> dict:
    import shutil
    if out_dir.exists():
        shutil.rmtree(out_dir)
    out_dir.mkdir(parents=True)

    # 1. Surgut showcase + MATH verification
    showcase_req = generate_surgut_showcase()
    showcase_summary = _verify_cli_export("surgut-showcase", showcase_req, out_dir)
    run_dir = out_dir / "surgut-showcase-run1"
    math_detour = detect_route_deviations(json.loads((run_dir / "trip-03/analysis-input.json").read_text()))
    math_ctrl = detect_route_deviations(json.loads((run_dir / "trip-04/analysis-input.json").read_text()))
    verdict_detour = analyze_trip(json.loads((run_dir / "trip-03/analysis-input.json").read_text()))["analysis"]["assessment"]

    # 2. Surgut scaling: 10/100, 10/120, 100/120, 120/240
    scale_reports = []
    for v, t in [(10, 100), (10, 120), (100, 120), (120, 240)]:
        req = generate_surgut_fleet(vehicles=v, trips=t)
        scale_reports.append(_verify_cli_export(f"surgut-{v}-{t}", req, out_dir))

    # 3. Priobie & Megion 120/240
    for city in ("priobie", "megion"):
        req = generate_rnis_fleet(case_zip, city=city, vehicles=120, trips=240)
        scale_reports.append(_verify_cli_export(f"{city}-120-240", req, out_dir))

    # 4. All 5 RNIS variants individually through public CLI
    rnis_variants = []
    data = load_rnis_routes(case_zip)
    for route in data["routes"]:
        rn = route["route_number"]
        for variant in route["variants"]:
            vid = variant["route_variant_id"]
            req, rep = build_rnis_input(case_zip, variant_id=vid)
            summary = _verify_cli_export(f"rnis-{rn}-{vid[:8]}", req, out_dir)
            ri = road_index(req["cartography"])
            geod_len = round(road_path(ri, req["plans"][0]["road_ids"], geodesic=True).length, 2)
            rnis_variants.append({
                **summary,
                "route_number": rn,
                "variant_id": vid,
                "direction": variant["direction"],
                "stops": len(variant["stops"]),
                "placements": rep["variants"][0]["placements_needed"],
                "wgs84_length_m": geod_len,
            })

    return {
        "machine": {
            "platform": platform.platform(),
            "python": sys.version.split()[0],
            "cpu_count": os.cpu_count(),
        },
        "checkout": subprocess.check_output(["git", "rev-parse", "--short", "HEAD"], text=True).strip(),
        "surgut_showcase": {
            **showcase_summary,
            "math_trip03_deviations": len(math_detour["events"]),
            "math_trip03_verdict": verdict_detour["verdict"],
            "math_trip04_deviations": len(math_ctrl["events"]),
        },
        "scale_runs": scale_reports,
        "rnis_five_variants": rnis_variants,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--work-dir", type=Path, default=Path("data/generated/bench-work"))
    parser.add_argument("--baseline", type=Path, default=Path("data/generated/baseline-perf.json"))
    parser.add_argument("--acceptance", action="store_true", help="Run full 3-city 120/240 + 5 RNIS + Surgut showcase acceptance")
    parser.add_argument("--case", type=Path, default=Path("data/generated/sim-surgut-pack/data/case2-data.zip"))
    parser.add_argument("--output", type=Path, help="Optional JSON report path")
    args = parser.parse_args()

    report = run_acceptance(args.case, args.work_dir) if args.acceptance else run_benchmark(args.work_dir, args.baseline)
    text = json.dumps(report, ensure_ascii=False, indent=2) + "\n"
    if args.output:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(text, encoding="utf-8")
    print(text)


if __name__ == "__main__":
    main()
