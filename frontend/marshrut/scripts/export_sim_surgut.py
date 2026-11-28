#!/usr/bin/env python3
"""Export real SIM v2 Surgut runs + MATH analysis + OSM cartography into compact WEB JSON bundles."""

from __future__ import annotations

import hashlib
import json
import math
import sys
import time
from collections import defaultdict
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[3]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from backend.analysis.deviations import detect_route_deviations  # noqa: E402
from backend.analysis.verdict import analyze_trip  # noqa: E402
from backend.simulation import simulate  # noqa: E402
from backend.simulation.fleet import (  # noqa: E402
    SURGUT_META,
    generate_surgut_fleet,
    generate_surgut_showcase,
)

CARTOGRAPHY_SRC = REPO_ROOT / "data/simulation/surgut-cartography.json"
OUT_DIR = REPO_ROOT / "frontend/marshrut/public/sim-data"

# Observable telemetry flags bitmask (shared with frontend/marshrut/lib/sim-adapter.ts).
# Derived strictly from observed delivery timestamps, observation_id repeats, and MATH outputs.
FLAG_DELAYED = 1
FLAG_REPEAT = 2
FLAG_OUTLIER = 4
FLAG_DEVIATION = 8

ROUTE_STYLE: dict[str, tuple[str, str, str]] = {
    "surgut-10-forward": ("Маршрут 10 · п. Финский → Университет", "№ 10", "#007AFF"),
    "surgut-10-return": ("Маршрут 10 · Университет → п. Финский", "№ 10 обр.", "#0EA5E9"),
    "surgut-demo-loop": ("Маршрут 2 · Кольцо 32 мкр.", "№ 2", "#34C759"),
}

SURGUT_CAMERA_CENTER: list[float] = [73.4384, 61.2545]
SURGUT_ENU_CENTER: list[float] = [73.4398, 61.2523]


def parse_iso(value: str) -> datetime:
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def rel_s(value: str, start_dt: datetime, digits: int = 2) -> float:
    return round((parse_iso(value) - start_dt).total_seconds(), digits)


def round_coord(coord: list[float], digits: int) -> list[float]:
    return [round(float(coord[0]), digits), round(float(coord[1]), digits)]


def bearing_deg(a: list[float], b: list[float]) -> float:
    lon1, lat1 = a
    lon2, lat2 = b
    east = (lon2 - lon1) * math.cos(math.radians((lat1 + lat2) * 0.5))
    north = lat2 - lat1
    if abs(east) < 1e-12 and abs(north) < 1e-12:
        return 0.0
    return round((math.degrees(math.atan2(east, north)) + 360.0) % 360.0, 1)


def merge_road_polylines(road_ids: list[str], roads_by_id: dict[str, dict[str, Any]], digits: int) -> list[list[list[float]]]:
    """Merge contiguous directed road segments into smooth polylines."""
    polylines: list[list[list[float]]] = []
    current: list[list[float]] = []
    for rid in road_ids:
        road = roads_by_id.get(rid)
        if not road:
            continue
        coords = [round_coord(pt, digits) for pt in road["coordinates"]]
        if not coords:
            continue
        if current and current[-1] == coords[0]:
            current.extend(coords[1:])
        else:
            if current:
                polylines.append(current)
            current = list(coords)
    if current:
        polylines.append(current)
    return polylines


def build_routes(plans: list[dict[str, Any]], coord_digits: int = 5) -> list[dict[str, Any]]:
    seen: dict[str, dict[str, Any]] = {}
    for plan in plans:
        rid = plan["route_id"]
        if rid in seen:
            continue
        label, _, color = ROUTE_STYLE.get(rid, (rid, rid, "#007AFF"))
        seen[rid] = {
            "route_id": rid,
            "label": label,
            "color": color,
            "coordinates": [round_coord(pt, coord_digits) for pt in plan["coordinates"]],
            "stops": [
                {
                    "stop_id": s["stop_id"],
                    "name": s["name"],
                    "position": round_coord(s["position"], coord_digits),
                    "planned_at": s["arrival_at"],
                }
                for s in plan["stops"]
            ],
        }
    return list(seen.values())


def extract_jam_windows(scenario: list[dict[str, Any]], start_dt: datetime) -> list[list[float]]:
    windows: list[list[float]] = []
    for ev in scenario:
        if ev["kind"] == "traffic":
            windows.append([rel_s(ev["start_at"], start_dt, 1), rel_s(ev["end_at"], start_dt, 1)])
    return windows


def run_math_for_trip(
    plan: dict[str, Any],
    trip_deliveries: list[dict[str, Any]],
    start_dt: datetime,
    coord_digits: int = 5,
) -> tuple[dict[str, Any], set[str], set[str]]:
    """Run real MATH verdict + route deviation detector strictly on observed deliveries (no ground truth)."""
    observations = [d["observation"] for d in trip_deliveries]
    analysis_req = {"plan": plan, "observations": observations}

    verdict_run = analyze_trip(analysis_req)
    dev_run = detect_route_deviations(analysis_req)

    assessment = verdict_run["analysis"]["assessment"]
    stop_meta = {s["stop_id"]: s for s in plan["stops"]}

    math_stops = []
    for row in assessment["stops"]:
        meta = stop_meta.get(row["stop_id"], {})
        math_stops.append(
            {
                "stop_id": row["stop_id"],
                "name": meta.get("name", row["stop_id"]),
                "position": round_coord(meta.get("position", [0.0, 0.0]), coord_digits),
                "planned_at": row["planned_at"],
                "actual_at": row["actual_at"],
                "status": row["status"],
            }
        )

    obs_by_id: dict[str, dict[str, Any]] = {}
    for obs in observations:
        obs_by_id.setdefault(obs["observation_id"], obs)

    deviation_obs_ids: set[str] = set()
    math_deviations = []
    for ev in dev_run["events"]:
        ev_ids = ev.get("evidence_ids", [])
        deviation_obs_ids.update(ev_ids)
        track = [
            round_coord(obs_by_id[oid]["position"], coord_digits)
            for oid in ev_ids
            if oid in obs_by_id
        ]
        math_deviations.append(
            {
                "start_s": rel_s(ev["start_at"], start_dt, 1),
                "end_s": rel_s(ev["end_at"], start_dt, 1),
                "max_distance_m": round(float(ev["max_distance_m"]), 1),
                "track": track,
            }
        )

    outlier_obs_ids = {
        oid
        for oid, reason in dev_run.get("excluded", {}).items()
        if reason == "isolated_jump"
    }

    math_payload = {
        "verdict": assessment["verdict"],
        "stop_coverage": round(float(assessment["stop_coverage"]), 4),
        "reasons": list(assessment["reasons"]),
        "deviations": math_deviations,
        "stops": math_stops,
    }
    return math_payload, outlier_obs_ids, deviation_obs_ids


def pack_deliveries(
    deliveries: list[dict[str, Any]],
    start_dt: datetime,
    *,
    coord_digits: int,
    fallback_heading: float,
    outlier_ids: set[str] | None = None,
    deviation_ids: set[str] | None = None,
) -> dict[str, list[Any]]:
    """Pack a vehicle's delivery stream sorted by rx into parallel compact arrays."""
    ordered = sorted(deliveries, key=lambda d: (d["received_at"], d["observation"]["measured_at"]))
    outlier_ids = outlier_ids or set()
    deviation_ids = deviation_ids or set()

    # Pre-scan for first non-null heading so stationary starts point down the street.
    initial_hdg = fallback_heading
    for d in ordered:
        h = d["observation"].get("heading_deg")
        if h is not None:
            initial_hdg = float(h)
            break

    rx_arr: list[float] = []
    mx_arr: list[float] = []
    lon_arr: list[float] = []
    lat_arr: list[float] = []
    spd_arr: list[float] = []
    hdg_arr: list[float] = []
    acc_arr: list[float] = []
    flg_arr: list[int] = []

    seen_obs_ids: set[str] = set()
    last_hdg = initial_hdg

    for d in ordered:
        obs = d["observation"]
        oid = obs["observation_id"]
        rx_val = rel_s(d["received_at"], start_dt, 1)
        mx_val = rel_s(obs["measured_at"], start_dt, 1)

        hdg_raw = obs.get("heading_deg")
        if hdg_raw is not None:
            last_hdg = float(hdg_raw) % 360.0

        acc_raw = obs.get("accuracy_m")
        acc_val = -1.0 if acc_raw is None else round(float(acc_raw), 1)

        flags = 0
        if rx_val > mx_val + 0.05:
            flags |= FLAG_DELAYED
        if oid in seen_obs_ids:
            flags |= FLAG_REPEAT
        else:
            seen_obs_ids.add(oid)
        if oid in outlier_ids:
            flags |= FLAG_OUTLIER
        if oid in deviation_ids:
            flags |= FLAG_DEVIATION

        rx_arr.append(rx_val)
        mx_arr.append(mx_val)
        lon_arr.append(round(float(obs["position"][0]), coord_digits))
        lat_arr.append(round(float(obs["position"][1]), coord_digits))
        spd_arr.append(round(float(obs["speed_kmh"]), 1))
        hdg_arr.append(round(last_hdg, 1))
        acc_arr.append(acc_val)
        flg_arr.append(flags)

    return {
        "rx": rx_arr,
        "mx": mx_arr,
        "lon": lon_arr,
        "lat": lat_arr,
        "spd": spd_arr,
        "hdg": hdg_arr,
        "acc": acc_arr,
        "flg": flg_arr,
    }


def pack_qa_truth(
    gt_entries: list[dict[str, Any]],
    start_dt: datetime,
    *,
    coord_digits: int,
    min_step_s: float = 0.0,
) -> dict[str, Any]:
    """Pack QA ground truth positions and executed_events into compact arrays."""
    t_arr: list[float] = []
    lon_arr: list[float] = []
    lat_arr: list[float] = []
    events: list[dict[str, Any]] = []

    for gt in gt_entries:
        positions = gt.get("positions", [])
        last_kept_t = float("-inf")
        last_idx = len(positions) - 1
        for idx, pt in enumerate(positions):
            t_val = rel_s(pt["model_at"], start_dt, 2)
            if min_step_s > 0 and idx != 0 and idx != last_idx and (t_val - last_kept_t) < min_step_s:
                continue
            t_arr.append(t_val)
            lon_arr.append(round(float(pt["position"][0]), coord_digits))
            lat_arr.append(round(float(pt["position"][1]), coord_digits))
            last_kept_t = t_val

        for ev in gt.get("executed_events", []):
            events.append(
                {
                    "kind": ev["kind"],
                    "start_s": rel_s(ev["start_at"], start_dt, 1),
                    "end_s": rel_s(ev["end_at"], start_dt, 1),
                }
            )

    return {
        "t": t_arr,
        "lon": lon_arr,
        "lat": lat_arr,
        "events": events,
    }


def compute_peak_active_s(buses: list[dict[str, Any]], duration_s: float) -> float:
    spans = [
        (bus["rx"][0], bus["rx"][-1])
        for bus in buses
        if bus["rx"]
    ]
    best_t = 0.0
    best_n = -1
    step = 10
    for sec in range(0, int(duration_s) + 1, step):
        active = sum(1 for lo, hi in spans if lo <= sec <= hi)
        if active > best_n:
            best_n = active
            best_t = float(sec)
    return best_t


def export_showcase(meta: dict[str, Any]) -> dict[str, Any]:
    req = generate_surgut_showcase(seed=42, sample_interval_s=10.0)
    res = simulate(req)

    start_iso = req["config"]["model_start_at"]
    start_dt = parse_iso(start_iso)
    roads_by_id = {r["road_id"]: r for r in req["cartography"]["roads"]}

    deliveries_by_trip: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for d in res["deliveries"]:
        deliveries_by_trip[d["observation"]["trip_id"]].append(d)

    gt_by_trip = {gt["trip_id"]: gt for gt in res["ground_truth"]}
    routes = build_routes(req["plans"], coord_digits=5)

    buses: list[dict[str, Any]] = []
    max_rx = 0.0
    for plan in req["plans"]:
        tid = plan["trip_id"]
        rid = plan["route_id"]
        trip_deliveries = deliveries_by_trip[tid]
        vid = trip_deliveries[0]["observation"]["vehicle_id"]
        _, short_label, _ = ROUTE_STYLE.get(rid, (rid, rid, "#007AFF"))

        math_payload, outlier_ids, deviation_ids = run_math_for_trip(
            plan, trip_deliveries, start_dt, coord_digits=5
        )
        fallback_hdg = (
            bearing_deg(plan["coordinates"][0], plan["coordinates"][1])
            if len(plan["coordinates"]) >= 2
            else 0.0
        )
        packed = pack_deliveries(
            trip_deliveries,
            start_dt,
            coord_digits=5,
            fallback_heading=fallback_hdg,
            outlier_ids=outlier_ids,
            deviation_ids=deviation_ids,
        )
        if packed["rx"]:
            max_rx = max(max_rx, packed["rx"][-1])

        qa_truth = pack_qa_truth([gt_by_trip[tid]], start_dt, coord_digits=5, min_step_s=0.0)
        buses.append(
            {
                "vehicle_id": vid,
                "trip_id": tid,
                "route_id": rid,
                "route_label": short_label,
                **packed,
                "math": math_payload,
                "qa_truth": qa_truth,
            }
        )

    jam_windows = extract_jam_windows(req["config"]["scenario"], start_dt)
    jam_coords = merge_road_polylines(meta["shared_jam_road_ids"], roads_by_id, digits=5)
    duration_s = math.ceil(max_rx)
    first_event_s = jam_windows[0][0] if jam_windows else compute_peak_active_s(buses, duration_s)
    peak_at_s = compute_peak_active_s(buses, duration_s)

    return {
        "schema": "marshrut-sim-v1",
        "id": "surgut-showcase",
        "title": "Сургут · Демо 4 автобуса (SIM v2 + MATH)",
        "meta": {
            "city_id": "surgut",
            "vehicles": len(buses),
            "trips": len(req["plans"]),
            "deliveries": len(res["deliveries"]),
            "start_at": start_iso,
            "duration_s": duration_s,
            "peak_at_s": peak_at_s,
            "first_event_s": first_event_s,
            "sample_interval_s": 10.0,
            "seed": 42,
            "synthetic": False,
        },
        "center": SURGUT_CAMERA_CENTER,
        "routes": routes,
        "jam_corridor": {
            "coordinates": jam_coords,
            "windows": jam_windows,
        },
        "buses": buses,
    }


def export_fleet_100(meta: dict[str, Any]) -> dict[str, Any]:
    req = generate_surgut_fleet(
        vehicles=100,
        trips=200,
        headway_s=5.0,
        sample_interval_s=10.0,
        seed=42,
    )
    start_iso = req["config"]["model_start_at"]
    start_dt = parse_iso(start_iso)
    latest_dt = max(parse_iso(p["stops"][-1]["departure_at"]) for p in req["plans"]) + timedelta(minutes=5)

    # Overlap window: Route 10 first turns (bus-01..bus-99) and Route 2 second turns (bus-02..bus-100)
    # stream through shared_jam_road_ids simultaneously around +1260s..+1560s (08:19..08:24 Surgut).
    jam_start_s = 1260.0
    jam_end_s = 1560.0

    extra_events: list[dict[str, Any]] = [
        {
            "vehicle_id": "*",
            "kind": "telemetry_profile",
            "start_at": start_iso,
            "end_at": latest_dt.isoformat(),
            "parameters": {"default_accuracy_m": 5.0},
        },
        {
            "vehicle_id": "*",
            "kind": "traffic",
            "start_at": (start_dt + timedelta(seconds=jam_start_s)).isoformat(),
            "end_at": (start_dt + timedelta(seconds=jam_end_s)).isoformat(),
            "parameters": {"speed_factor": 0.35, "road_ids": meta["shared_jam_road_ids"]},
        },
        # Compact sample of telemetry & delivery impairments across fleet vehicles.
        {
            "vehicle_id": "bus-02",
            "kind": "gps_drift",
            "start_at": (start_dt + timedelta(seconds=1300)).isoformat(),
            "end_at": (start_dt + timedelta(seconds=1420)).isoformat(),
            "parameters": {"sigma_m": 8.0, "tau_s": 30.0},
        },
        {
            "vehicle_id": "bus-05",
            "kind": "delivery_outage",
            "start_at": (start_dt + timedelta(seconds=1320)).isoformat(),
            "end_at": (start_dt + timedelta(seconds=1365)).isoformat(),
            "parameters": {"flush_step_s": 1.0},
        },
        {
            "vehicle_id": "bus-11",
            "kind": "gps_loss",
            "start_at": (start_dt + timedelta(seconds=1340)).isoformat(),
            "end_at": (start_dt + timedelta(seconds=1380)).isoformat(),
            "parameters": {},
        },
        {
            "vehicle_id": "bus-18",
            "kind": "gps_drift",
            "start_at": (start_dt + timedelta(seconds=1380)).isoformat(),
            "end_at": (start_dt + timedelta(seconds=1500)).isoformat(),
            "parameters": {"sigma_m": 7.0, "tau_s": 25.0},
        },
        {
            "vehicle_id": "bus-24",
            "kind": "delivery_outage",
            "start_at": (start_dt + timedelta(seconds=1400)).isoformat(),
            "end_at": (start_dt + timedelta(seconds=1445)).isoformat(),
            "parameters": {"flush_step_s": 1.0},
        },
        {
            "vehicle_id": "bus-33",
            "kind": "gps_loss",
            "start_at": (start_dt + timedelta(seconds=1420)).isoformat(),
            "end_at": (start_dt + timedelta(seconds=1460)).isoformat(),
            "parameters": {},
        },
    ]
    req["config"]["scenario"].extend(extra_events)

    res = simulate(req)

    roads_by_id = {r["road_id"]: r for r in req["cartography"]["roads"]}
    routes = build_routes(req["plans"], coord_digits=5)

    deliveries_by_vehicle: dict[str, list[dict[str, Any]]] = defaultdict(list)
    trips_by_vehicle: dict[str, list[str]] = defaultdict(list)
    for d in res["deliveries"]:
        obs = d["observation"]
        vid = obs["vehicle_id"]
        deliveries_by_vehicle[vid].append(d)
        tid = obs["trip_id"]
        if not trips_by_vehicle[vid] or trips_by_vehicle[vid][-1] != tid:
            if tid not in trips_by_vehicle[vid]:
                trips_by_vehicle[vid].append(tid)

    plan_by_trip = {p["trip_id"]: p for p in req["plans"]}
    gt_by_trip = {gt["trip_id"]: gt for gt in res["ground_truth"]}

    vehicle_ids = sorted(
        deliveries_by_vehicle.keys(),
        key=lambda v: int(v.split("-")[1]) if "-" in v and v.split("-")[1].isdigit() else 9999,
    )

    buses: list[dict[str, Any]] = []
    max_rx = 0.0
    for vid in vehicle_ids:
        tids = trips_by_vehicle[vid]
        first_plan = plan_by_trip[tids[0]]
        rid = first_plan["route_id"]
        _, short_label, _ = ROUTE_STYLE.get(rid, (rid, rid, "#007AFF"))
        fallback_hdg = (
            bearing_deg(first_plan["coordinates"][0], first_plan["coordinates"][1])
            if len(first_plan["coordinates"]) >= 2
            else 0.0
        )

        packed = pack_deliveries(
            deliveries_by_vehicle[vid],
            start_dt,
            coord_digits=5,
            fallback_heading=fallback_hdg,
        )
        if packed["rx"]:
            max_rx = max(max_rx, packed["rx"][-1])

        # Downsample qa_truth to ~10s steps in surgut-100 so total JSON stays compact (~2-3 MB).
        gt_entries = [gt_by_trip[tid] for tid in tids if tid in gt_by_trip]
        qa_truth = pack_qa_truth(gt_entries, start_dt, coord_digits=5, min_step_s=10.0)

        buses.append(
            {
                "vehicle_id": vid,
                "trip_id": tids[0] if len(tids) == 1 else f"{tids[0]}..{tids[-1].split('-')[-1]}",
                "route_id": rid,
                "route_label": short_label,
                **packed,
                "qa_truth": qa_truth,
            }
        )

    jam_windows = extract_jam_windows(req["config"]["scenario"], start_dt)
    jam_coords = merge_road_polylines(meta["shared_jam_road_ids"], roads_by_id, digits=5)
    duration_s = math.ceil(max_rx)
    peak_at_s = compute_peak_active_s(buses, duration_s)

    return {
        "schema": "marshrut-sim-v1",
        "id": "surgut-100",
        "title": "Сургут · 100 автобусов / 200 рейсов (SIM v2)",
        "meta": {
            "city_id": "surgut",
            "vehicles": len(buses),
            "trips": len(req["plans"]),
            "deliveries": len(res["deliveries"]),
            "start_at": start_iso,
            "duration_s": duration_s,
            "peak_at_s": peak_at_s,
            "first_event_s": jam_start_s,
            "sample_interval_s": 10.0,
            "seed": 42,
            "synthetic": True,
        },
        "center": SURGUT_CAMERA_CENTER,
        "routes": routes,
        "jam_corridor": {
            "coordinates": jam_coords,
            "windows": jam_windows,
        },
        "buses": buses,
    }


def deterministic_building_height(building_id: str, height_m: float | None) -> float:
    """Use OSM height when valid (>= 3m), otherwise deterministic 9m..27m in 3m floor steps."""
    if height_m is not None and height_m >= 3.0:
        return round(float(height_m), 1)
    digest = hashlib.sha256(building_id.encode("utf-8")).digest()
    # 7 realistic Surgut floor tiers: 9, 12, 15, 18, 21, 24, 27 meters (3 to 9 floors).
    step_idx = digest[0] % 7
    return float(9 + step_idx * 3)


def export_cartography() -> dict[str, Any]:
    raw = json.loads(CARTOGRAPHY_SRC.read_text(encoding="utf-8"))
    roads = [
        [round_coord(pt, 6) for pt in road["coordinates"]]
        for road in raw["roads"]
        if len(road.get("coordinates", [])) >= 2
    ]
    buildings = [
        {
            "height_m": deterministic_building_height(
                str(b.get("building_id", f"b-{idx}")),
                b.get("height_m"),
            ),
            "outline": [round_coord(pt, 6) for pt in b["outline"]],
        }
        for idx, b in enumerate(raw["buildings"])
        if len(b.get("outline", [])) >= 3
    ]
    return {
        "revision": raw["revision"],
        "center": SURGUT_ENU_CENTER,
        "roads": roads,
        "buildings": buildings,
    }


def write_compact_json(path: Path, payload: dict[str, Any]) -> int:
    path.parent.mkdir(parents=True, exist_ok=True)
    text = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    path.write_text(text, encoding="utf-8")
    return path.stat().st_size


def main() -> None:
    t0 = time.perf_counter()
    meta = json.loads(SURGUT_META.read_text(encoding="utf-8"))

    showcase = export_showcase(meta)
    showcase_path = OUT_DIR / "surgut-showcase.json"
    showcase_bytes = write_compact_json(showcase_path, showcase)

    fleet100 = export_fleet_100(meta)
    fleet100_path = OUT_DIR / "surgut-100.json"
    fleet100_bytes = write_compact_json(fleet100_path, fleet100)

    cartography = export_cartography()
    cart_path = OUT_DIR / "surgut-cartography.json"
    cart_bytes = write_compact_json(cart_path, cartography)

    elapsed = time.perf_counter() - t0
    print(f"Exported Surgut SIM v2 bundles in {elapsed:.2f}s:")
    print(
        f"  {showcase_path.relative_to(REPO_ROOT)}: {showcase_bytes / 1024:.1f} KB | "
        f"vehicles={showcase['meta']['vehicles']} trips={showcase['meta']['trips']} "
        f"deliveries={showcase['meta']['deliveries']} duration={showcase['meta']['duration_s']}s "
        f"first_event={showcase['meta']['first_event_s']}s peak={showcase['meta']['peak_at_s']}s"
    )
    for b in showcase["buses"]:
        m = b["math"]
        print(
            f"    {b['vehicle_id']} ({b['trip_id']}, {b['route_label']}): "
            f"pts={len(b['rx'])} verdict={m['verdict']} cov={m['stop_coverage']:.2f} "
            f"devs={len(m['deviations'])} max_dev={m['deviations'][0]['max_distance_m'] if m['deviations'] else 0}m"
        )
    print(
        f"  {fleet100_path.relative_to(REPO_ROOT)}: {fleet100_bytes / (1024 * 1024):.2f} MB | "
        f"vehicles={fleet100['meta']['vehicles']} trips={fleet100['meta']['trips']} "
        f"deliveries={fleet100['meta']['deliveries']} duration={fleet100['meta']['duration_s']}s "
        f"first_event={fleet100['meta']['first_event_s']}s peak={fleet100['meta']['peak_at_s']}s"
    )
    print(
        f"  {cart_path.relative_to(REPO_ROOT)}: {cart_bytes / 1024:.1f} KB | "
        f"roads={len(cartography['roads'])} buildings={len(cartography['buildings'])}"
    )


if __name__ == "__main__":
    main()
