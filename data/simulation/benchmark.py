"""Reproducible SIM benchmark and 3-city acceptance runner (#51)."""

import argparse
import copy
import filecmp
from collections import Counter, defaultdict
import hashlib
import json
import os
import platform
import statistics
import subprocess
import sys
import time
import tracemalloc
from datetime import datetime, timedelta
from itertools import groupby
from math import cos, radians, sin
from pathlib import Path

from backend.analysis.deviations import detect_route_deviations
from backend.analysis.verdict import analyze_trip
from backend.simulation import simulate
from backend.simulation.engine import run as engine_run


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
    code = """
import resource, runpy
runpy.run_module("backend.simulation", run_name="__main__", alter_sys=True)
print("PEAK_RSS", resource.getrusage(resource.RUSAGE_SELF).ru_maxrss)
"""
    started = time.perf_counter()
    result = subprocess.run([sys.executable, "-c", code, "--input", str(input_path), "--output-dir", str(out_dir)],
                            capture_output=True, text=True)
    elapsed = time.perf_counter() - started
    if result.returncode:
        raise RuntimeError(f"SIM CLI failed for {input_path.name}: {result.stderr}")
    marker, peak = result.stdout.splitlines()[-1].split()
    if marker != "PEAK_RSS":
        raise ValueError("Missing child process memory measurement")
    return elapsed, int(peak)


def _rss_mb(raw_rss: int) -> float:
    divisor = (1024 * 1024) if sys.platform == "darwin" else 1024
    return round(raw_rss / divisor, 2)


def run_benchmark(work_dir: Path, baseline_path: Path | None = None) -> dict:
    work_dir.mkdir(parents=True, exist_ok=False)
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

        # Time the first validation with a cold schema cache for each input size.
        from backend import simulation
        if hasattr(simulation, "_input_validator"):
            simulation._input_validator.cache_clear()
        t0 = time.perf_counter()
        simulate(req)
        sim_first = time.perf_counter() - t0
        tracemalloc.start()
        simulate(req)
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
        if prev and prev["input_sha256"] != input_sha:
            raise ValueError("Baseline inputs differ for this benchmark case")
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
    if plans != req["plans"] or len({p["trip_id"] for p in plans}) != len(plans):
        raise ValueError(f"{label}: the export changed the supplied plans")
    plan_trips = {p["trip_id"] for p in plans}
    routes = sorted({p["route_id"] for p in plans})
    obs_vehicles, obs_trips = set(), set()
    rows = 0
    per_trip = defaultdict(hashlib.sha256)
    first_at = last_at = previous_delivery = None
    originals = {}
    sha1 = hashlib.sha256()
    with (out1 / "telemetry.ndjson").open("rb") as f:
        for line in f:
            sha1.update(line)
            packet = json.loads(line)
            rec = packet["observation"]
            observed = datetime.fromisoformat(rec["measured_at"])
            received = datetime.fromisoformat(packet["received_at"])
            if received < observed or (previous_delivery is not None and received < previous_delivery):
                raise ValueError(f"{label}: invalid delivery order")
            previous_delivery = received
            encoded = json.dumps(rec, sort_keys=True).encode()
            identity = hashlib.sha256(encoded).digest()
            if originals.setdefault(rec["observation_id"], identity) != identity or set(packet) != {"received_at", "observation"}:
                raise ValueError(f"{label}: conflicting observation ID or unexpected envelope")

            first_at = min(first_at, observed) if first_at else observed
            last_at = max(last_at, observed) if last_at else observed
            per_trip[rec["trip_id"]].update(encoded)
            obs_vehicles.add(rec["vehicle_id"])
            obs_trips.add(rec["trip_id"])
            rows += 1
    files = [p for p in out1.rglob("*") if p.is_file()]
    expected_files = {p.relative_to(out1) for p in files}
    if expected_files != {p.relative_to(out2) for p in out2.rglob("*") if p.is_file()} or any(
        not filecmp.cmp(out1 / name, out2 / name, shallow=False) for name in expected_files
    ):
        raise ValueError(f"{label}: repeated exports differ")
    if plan_trips != obs_trips or len(obs_vehicles) != req["config"]["vehicle_count"]:
        raise ValueError(f"{label}: unexpected vehicles or trips in the telemetry")
    for index, plan in enumerate(plans, 1):
        trip = out1 / f"trip-{index:02d}"
        truth = json.loads((trip / "qa-ground-truth.json").read_text())
        analysis = json.loads((trip / "analysis-input.json").read_text())
        digest = hashlib.sha256()
        for obs in analysis["observations"]:
            digest.update(json.dumps(obs, sort_keys=True).encode())
        if (truth["trip_id"] != plan["trip_id"] or set(analysis) != {"observations", "plan"}
                or analysis["plan"] != plan or digest.digest() != per_trip[plan["trip_id"]].digest()):
            raise ValueError(f"{label}: bad export for {plan['trip_id']}")
    return {
        "label": label,
        "city_id": req["cartography"]["city_id"],
        "input_bytes": inp.stat().st_size,
        "sample_interval_s": req["config"]["sample_interval_s"],
        "vehicles": len(obs_vehicles),
        "trips": len(plan_trips),
        "routes": routes,
        "trips_by_route": dict(Counter(p["route_id"] for p in plans)),
        "model_span_s": (last_at - first_at).total_seconds() if first_at is not None else 0,
        "input_sha256": hashlib.sha256(inp.read_bytes()).hexdigest(),
        "deliveries": rows,
        "cli_wall_s": round(dt1, 3),
        "cli_repeat_wall_s": round(dt2, 3),
        "cli_peak_rss_mb": _rss_mb(rss1),
        "output_files": len(files),
        "output_bytes": sum(p.stat().st_size for p in files),
        "telemetry_sha256": sha1.hexdigest(),
        "repeatable": True,
    }


def _verify_source_route(directory: Path, variant: dict) -> tuple[float, float]:
    """Check the exported plans and driven path against the original RNIS publication."""
    from pyproj import Geod

    geod = Geod(ellps="WGS84")
    shape = [[lon, lat] for (lat, lon), _ in groupby(variant["shape"])]
    length = geod.line_length(*zip(*shape))
    source_stops = variant["stops"]
    plans = json.loads((directory / "plans.json").read_text())
    if len(plans) != len(variant["departures"]):
        raise ValueError("RNIS export changed the number of departures")
    worst_error = 0.0
    for index, (plan, departure) in enumerate(zip(plans, sorted(variant["departures"])), 1):
        stops = plan["stops"]
        if plan["coordinates"] != shape or len(stops) != len(source_stops):
            raise ValueError(f"{plan['trip_id']}: exported shape or stop count differs from RNIS")
        day = datetime.fromisoformat(stops[0]["arrival_at"]).date()
        start = datetime.fromisoformat(f"{day}T{departure}+05:00")
        for stop, source in zip(stops, source_stops):
            expected_at = start + timedelta(minutes=source["offset_min"])
            if (stop["stop_id"] != source["stop_id"] or stop["position"] != [source["lon"], source["lat"]]
                    or any(datetime.fromisoformat(stop[key]) != expected_at for key in ("arrival_at", "departure_at"))):
                raise ValueError(f"{plan['trip_id']}: stop differs from RNIS at {source['stop_id']}")

        truth = json.loads((directory / f"trip-{index:02d}" / "qa-ground-truth.json").read_text())
        positions = truth["positions"]
        if not positions or positions[0]["position"] != shape[0] or positions[-1]["position"] != shape[-1]:
            raise ValueError(f"{plan['trip_id']}: missing terminal in driven path")
        segment = 0
        for record in positions:
            point = record["position"]
            a, b = shape[segment:segment + 2]
            azimuth, _, span = geod.inv(*a, *b)
            bearing, _, distance = geod.inv(*a, *point)
            angle = radians(bearing - azimuth)
            along = distance * cos(angle)
            worst_error = max(worst_error, abs(distance * sin(angle)), -along, along - span)
            if segment < len(shape) - 2 and geod.inv(*b, *point)[2] < 0.01:
                segment += 1
        if segment != len(shape) - 2 or worst_error > 1.0:
            raise ValueError(f"{plan['trip_id']}: QA trajectory diverges from the directed RNIS line")
    return round(length, 2), round(worst_error, 3)


def run_acceptance(case_zip: Path, out_dir: Path) -> dict:
    from backend.simulation.fleet import generate_rnis_fleet, generate_surgut_fleet, generate_surgut_showcase
    from backend.simulation.rnis import build_rnis_input, load_rnis_routes

    out_dir.mkdir(parents=True, exist_ok=False)

    # 1. Surgut showcase + MATH verification
    showcase_req = generate_surgut_showcase()
    showcase_summary = _verify_cli_export("surgut-showcase", showcase_req, out_dir)
    run_dir = out_dir / "surgut-showcase-run1"
    math_detour = detect_route_deviations(json.loads((run_dir / "trip-03/analysis-input.json").read_text()))
    math_ctrl = detect_route_deviations(json.loads((run_dir / "trip-04/analysis-input.json").read_text()))
    verdict_detour = analyze_trip(json.loads((run_dir / "trip-03/analysis-input.json").read_text()))["analysis"]["assessment"]

    if len(math_detour["events"]) != 1 or math_ctrl["events"]:
        raise ValueError("Surgut showcase: expected one detour and a clean control")

    # 2. Surgut scaling: 10/100, 10/120, 100/120, 120/240
    scale_reports = []
    for v, t in [(10, 100), (10, 120), (100, 120), (120, 240)]:
        req = generate_surgut_fleet(vehicles=v, trips=t)
        scale_reports.append(_verify_cli_export(f"surgut-{v}-{t}", req, out_dir))

    # 3. Priobie & Megion 120/240
    for city in ("priobie", "megion"):
        req = generate_rnis_fleet(case_zip, city=city, vehicles=120, trips=240)
        scale_reports.append(_verify_cli_export(f"{city}-120-240", req, out_dir))

    for row in scale_reports:
        city = row["city_id"]
        expected_routes = {"surgut": 3, "priobie": 2, "megion": 3}[city]
        if len(row["trips_by_route"]) != expected_routes:
            raise ValueError(f"{row['label']}: missing route variants")

    # 4. All 5 RNIS variants individually through public CLI
    rnis_variants = []
    data = load_rnis_routes(case_zip)
    for route in data["routes"]:
        rn = route["route_number"]
        for variant in route["variants"]:
            vid = variant["route_variant_id"]
            req, rep = build_rnis_input(case_zip, variant_id=vid)
            label = f"rnis-{rn}-{vid[:8]}"
            summary = _verify_cli_export(label, req, out_dir)
            geod_len, path_error = _verify_source_route(out_dir / f"{label}-run1", variant)
            rnis_variants.append({
                **summary,
                "route_number": rn,
                "variant_id": vid,
                "direction": variant["direction"],
                "stops": len(variant["stops"]),
                "placements": rep["variants"][0]["placements_needed"],
                "wgs84_length_m": geod_len,
                "max_trajectory_error_m": path_error,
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
