"""Import RNIS Case 2 routes into Transit Control SimulationInput with stop-to-road audit."""

import argparse
import json
from datetime import datetime, timedelta, timezone
from pathlib import Path
from zipfile import ZipFile

from contracts.fixtures import JsonObject

from .engine import ENGINE_V2
from .geometry import STOP_SNAP_M, Path as SimPath, project, road_index, road_path, vector, vertices

TZ_PLUS_5 = timezone(timedelta(hours=5))
SERVICE_DATE = "2026-11-28"
RNIS_ATTRIBUTION = "RNIS Case 2 anonymized route archive (data/routes.json); road audit against OSM © OpenStreetMap contributors, ODbL 1.0"
MEGION_TURNAROUND_ROAD_ID = "rnis:megion-hospital-turnaround"
HOSPITAL_START_POS = [76.100644, 61.032793]
HOSPITAL_END_POS = [76.100697, 61.032771]
DEFAULT_IMPORT_SNAP_LIMIT_M = 100.0


def load_rnis_routes(case_path: Path) -> dict:
    """Load data/routes.json from case2-data.zip or an extracted JSON file."""
    if case_path.suffix == ".json":
        return json.loads(case_path.read_text(encoding="utf-8"))
    with ZipFile(case_path) as archive:
        return json.loads(archive.read("data/routes.json").decode("utf-8"))


def _variant_nodes(route_number: str, variant: JsonObject) -> tuple[str, str]:
    vid = variant["route_variant_id"]
    if route_number == "2":
        if variant["direction"] == "forward":
            return "priobie:railway", "priobie:river"
        return "priobie:river", "priobie:railway"
    if vid == "8a359e30-3171-11f0-bca2-02205ac455c4":
        return "megion:college:start", "megion:hospital:end"
    return "megion:hospital:start", "megion:hospital:end"


def _project_stops_monotonic(path: SimPath, stops: list[JsonObject], road_id: str, limit_m: float) -> list[JsonObject]:
    """Find best monotonically ordered stop projections along the RNIS shape within limit_m."""
    candidates: list[list[tuple[float, float]]] = []
    for idx, stop in enumerate(stops):
        pos = stop["position"]
        if idx == 0:
            err = (sum(c * c for c in vector(path.points[0], pos))) ** 0.5
            if err > limit_m:
                raise ValueError(f"First stop {stop['stop_id']} is {err:.2f} m from route start (> {limit_m} m)")
            candidates.append([(err, 0.0)])
            continue
        if idx == len(stops) - 1:
            err = (sum(c * c for c in vector(path.points[-1], pos))) ** 0.5
            if err > limit_m:
                raise ValueError(f"Last stop {stop['stop_id']} is {err:.2f} m from route end (> {limit_m} m)")
            candidates.append([(err, path.length)])
            continue
        matches = []
        for seg_idx, (a, b) in enumerate(zip(path.points, path.points[1:])):
            fraction, err = project(pos, a, b)
            d0, d1 = path.distances[seg_idx], path.distances[seg_idx + 1]
            dist = d1 if fraction == 1 else d0 + fraction * (d1 - d0)
            if 0 < dist < path.length and err <= limit_m:
                matches.append((err, dist))
        candidates.append(matches)

    limits = [path.length + 1e-6]
    for idx in range(len(stops) - 1, -1, -1):
        latest = max((d for _, d in candidates[idx] if d < limits[-1]), default=None)
        if latest is None:
            raise ValueError(f"Stop {stops[idx]['stop_id']} could not be ordered within {limit_m} m")
        limits.append(latest)

    rows = []
    prev = -1e-6
    for idx, (stop, matches, limit) in enumerate(zip(stops, candidates, reversed(limits[1:]))):
        ordered = sorted((e, d) for e, d in matches if prev < d <= limit)
        err, dist = ordered[0]
        # Flag similarly close but distinct passages for review on loops/parallel streets.
        alternatives = [round(d, 2) for e, d in ordered[1:] if e - err <= 2 and abs(d - dist) > STOP_SNAP_M]
        prev = dist
        snapped, _ = path.at(dist)
        rows.append({
            "stop_index": idx,
            "stop_id": stop["stop_id"],
            "name": stop["name"],
            "published_position": list(stop["position"]),
            "road_id": road_id,
            "along_road_m": round(dist, 3),
            "along_route_m": round(dist, 3),
            "road_position": [round(v, 8) for v in snapped],
            "offset_m": round(err, 2),
            "needs_placement": err > STOP_SNAP_M,
            "ambiguous": bool(alternatives),
            "alternate_along_route_m": sorted(set(alternatives)),
        })
    return rows


def _osm_audit_for_stops(stops: list[JsonObject], pbf_path: Path) -> dict[int, JsonObject]:
    """Lazily audit stop positions against drivable OSM ways in a source PBF."""
    import osmium as osm

    nodes: dict[int, list[float]] = {}
    ways: list[tuple[int, dict[str, str], list[int]]] = []
    for obj in osm.FileProcessor(pbf_path):
        typ = obj.type_str()
        if typ == "n":
            nodes[obj.id] = [obj.location.lon, obj.location.lat]
        elif typ == "w":
            hw = obj.tags.get("highway")
            if hw and hw not in {"construction", "footway", "path", "cycleway", "steps", "pedestrian", "track"}:
                ways.append((obj.id, dict(obj.tags), [n.ref for n in obj.nodes]))

    out: dict[int, JsonObject] = {}
    for row in stops:
        pos = row["published_position"]
        candidates = []
        for wid, tags, refs in ways:
            closest = None
            for u, v in zip(refs, refs[1:]):
                a, b = nodes.get(u), nodes.get(v)
                if a is None or b is None or a == b:
                    continue
                _, err = project(pos, a, b)
                if closest is None or err < closest[0]:
                    east, north = vector(a, b)
                    pe, pn = vector(a, pos)
                    closest = err, "left" if east * pn - north * pe > 0 else "right"
            if closest is not None:
                candidates.append((closest[0], wid, tags.get("name", ""), tags["highway"], closest[1]))
        roads = sorted([c for c in candidates if c[3] != "service"] or candidates)
        if roads:
            distance, way_id, name, highway, side = roads[0]
            alternatives = [wid for err, wid, *_ in roads[1:] if err <= distance + 2]
            out[row["stop_index"]] = {
                "osm_way_id": way_id, "osm_name": name, "osm_highway": highway,
                "osm_distance_m": round(distance, 2), "osm_side_of_way": side,
                "ambiguous": bool(alternatives), "alternative_way_ids": alternatives,
            }
    return out


def _format_ts(dt: datetime) -> str:
    return dt.isoformat()


def _make_trip_plan(
    city_id: str,
    revision: str,
    trip_id: str,
    route_id: str,
    road_id: str,
    coordinates: list[list[float]],
    raw_stops: list[JsonObject],
    departure_dt: datetime,
) -> JsonObject:
    stops = []
    for stop in raw_stops:
        t = _format_ts(departure_dt + timedelta(minutes=int(stop["offset_min"])))
        stops.append({
            "stop_id": stop["stop_id"],
            "name": stop["stop_name"],
            "position": [stop["lon"], stop["lat"]],
            "arrival_at": t,
            "departure_at": t,
        })
    return {
        "trip_id": trip_id,
        "route_id": route_id,
        "city_id": city_id,
        "revision": revision,
        "road_ids": [road_id],
        "coordinates": coordinates,
        "stops": stops,
    }


def build_rnis_input(
    case_path: Path,
    *,
    city: str | None = None,
    variant_id: str | None = None,
    service_date: str = SERVICE_DATE,
    seed: int = 42,
    sample_interval_s: float = 10.0,
    vehicle_count: int | None = None,
    all_departures: bool = True,
    pbf_dir: Path | None = None,
) -> tuple[JsonObject, JsonObject]:
    """Build SimulationInput and per-stop import audit report for RNIS city or single variant."""
    data = load_rnis_routes(case_path)
    selected: list[tuple[str, JsonObject]] = []
    for route in data["routes"]:
        rn = route["route_number"]
        rcity = "priobie" if rn == "2" else "megion"
        for variant in route["variants"]:
            if variant_id and variant["route_variant_id"] != variant_id:
                continue
            if city and city != "all" and rcity != city:
                continue
            selected.append((rn, variant))
    if not selected:
        raise ValueError(f"No matching RNIS variants for city={city!r}, variant_id={variant_id!r}")

    cities = {"priobie" if rn == "2" else "megion" for rn, _ in selected}
    if len(cities) != 1:
        raise ValueError("Select either priobie, megion, or a single variant_id for a valid SimulationInput")
    city_id = next(iter(cities))
    cart_rev = f"rnis-{city_id}-20261128-1"
    plan_rev = f"rnis-{city_id}-schedule-1"

    roads: list[JsonObject] = []
    variant_geom: dict[str, tuple[str, list[list[float]], list[JsonObject]]] = {}
    pbf_file = (pbf_dir / f"{city_id}-source.osm.pbf") if pbf_dir else None
    if pbf_file is not None and not pbf_file.is_file():
        raise FileNotFoundError(f"Missing OSM extract for audit: {pbf_file}")

    for rn, variant in selected:
        vid = variant["route_variant_id"]
        road_id = f"rnis:{vid}"
        from_node, to_node = _variant_nodes(rn, variant)
        coords = vertices([[lon, lat] for lat, lon in variant["shape"]])
        roads.append({"road_id": road_id, "from_node": from_node, "to_node": to_node, "coordinates": coords})
        variant_geom[vid] = (road_id, coords, variant["stops"])

    if city_id == "megion":
        roads.append({
            "road_id": MEGION_TURNAROUND_ROAD_ID,
            "from_node": "megion:hospital:end",
            "to_node": "megion:hospital:start",
            "coordinates": [HOSPITAL_END_POS, HOSPITAL_START_POS],
        })

    cartography: JsonObject = {
        "city_id": city_id,
        "revision": cart_rev,
        "source": RNIS_ATTRIBUTION,
        "roads": roads,
        "buildings": [],
    }
    rindex = road_index(cartography)

    plans: list[JsonObject] = []
    placements: list[JsonObject] = []
    audit_variants: list[JsonObject] = []
    day = datetime.fromisoformat(f"{service_date}T00:00:00+05:00")

    raw_trips: list[tuple[datetime, str, JsonObject, list[JsonObject]]] = []
    for rn, variant in selected:
        vid = variant["route_variant_id"]
        road_id, coords, raw_stops = variant_geom[vid]
        rpath = road_path(rindex, [road_id])
        sample_stops = [
            {"stop_id": s["stop_id"], "name": s["stop_name"], "position": [s["lon"], s["lat"]]}
            for s in raw_stops
        ]
        stop_rows = _project_stops_monotonic(rpath, sample_stops, road_id, DEFAULT_IMPORT_SNAP_LIMIT_M)
        if pbf_file:
            osm_info = _osm_audit_for_stops(stop_rows, pbf_file)
            for row in stop_rows:
                if row["stop_index"] in osm_info:
                    row["osm_match"] = osm_info[row["stop_index"]]

        audit_variants.append({
            "route_number": rn,
            "route_variant_id": vid,
            "direction": variant["direction"],
            "road_id": road_id,
            "shape_vertices": len(coords),
            "route_length_sim_m": round(rpath.length, 2),
            "stops_count": len(stop_rows),
            "placements_needed": sum(1 for r in stop_rows if r["needs_placement"]),
            "stops": stop_rows,
        })

        deps = variant["departures"] if all_departures else variant["departures"][:1]
        for dep_str in deps:
            hh, mm = map(int, dep_str.split(":"))
            dep_dt = day.replace(hour=hh, minute=mm)
            raw_trips.append((dep_dt, rn, variant, stop_rows))

    raw_trips.sort(key=lambda item: (item[0], item[2]["route_variant_id"]))
    for idx, (dep_dt, rn, variant, stop_rows) in enumerate(raw_trips, 1):
        vid = variant["route_variant_id"]
        road_id, coords, raw_stops = variant_geom[vid]
        trip_id = f"rnis-{rn}-{vid[:8]}-{idx:03d}"
        plans.append(_make_trip_plan(city_id, plan_rev, trip_id, f"route-{rn}:{vid}", road_id, coords, raw_stops, dep_dt))
        for row in stop_rows:
            if row["needs_placement"]:
                placements.append({
                    "trip_id": trip_id,
                    "stop_index": row["stop_index"],
                    "stop_id": row["stop_id"],
                    "road_id": row["road_id"],
                    "road_position": row["road_position"],
                    "along_road_m": row["along_road_m"],
                    "offset_m": row["offset_m"],
                })

    earliest = min(datetime.fromisoformat(p["stops"][0]["arrival_at"]) for p in plans)
    model_start = earliest - timedelta(minutes=5)

    # Choose minimum valid vehicle_count when omitted.
    if vehicle_count is None:
        if city_id == "priobie" and len(selected) == 1:
            vehicle_count = len(plans)
        elif city_id == "megion" and any(v["route_variant_id"] == "8a359e30-3171-11f0-bca2-02205ac455c4" for _, v in selected):
            # Variant 2 starts at College, others start at Hospital.
            vehicle_count = max(1, min(len(plans), sum(1 for p in plans if "8a359e30" in p["route_id"]) + 1))
            # Check cyclic compatibility if mixed; safest minimum for unoptimized single-variant vs city:
            if len(selected) > 1:
                vehicle_count = len(plans)
        else:
            vehicle_count = 1
        # Verify cyclic terminus compatibility if < len(plans); fall back to len(plans) if needed.
        if vehicle_count < len(plans):
            ok = True
            last_end: dict[int, tuple[str, str]] = {}
            for idx, plan in enumerate(plans):
                v_idx = idx % vehicle_count
                road = rindex[plan["road_ids"][0]]
                if v_idx in last_end:
                    prev_end_node, prev_end_time = last_end[v_idx]
                    if plan["stops"][0]["arrival_at"] < prev_end_time:
                        ok = False
                        break
                    if prev_end_node != road["from_node"] and not (
                        city_id == "megion" and prev_end_node == "megion:hospital:end" and road["from_node"] == "megion:hospital:start"
                    ):
                        ok = False
                        break
                last_end[v_idx] = (road["to_node"], plan["stops"][-1]["departure_at"])
            if not ok:
                vehicle_count = len(plans)

    scenario: list[JsonObject] = []
    if placements:
        latest = max(datetime.fromisoformat(p["stops"][-1]["departure_at"]) for p in plans) + timedelta(minutes=5)
        scenario.append({
            "vehicle_id": "*",
            "kind": "stop_placement",
            "start_at": _format_ts(model_start),
            "end_at": _format_ts(latest),
            "parameters": {"placements": placements},
        })

    request: JsonObject = {
        "cartography": cartography,
        "plans": plans,
        "config": {
            "seed": seed,
            "vehicle_count": vehicle_count,
            "model_start_at": _format_ts(model_start),
            "sample_interval_s": sample_interval_s,
            "inputs": {
                "cartography": cart_rev,
                "trip_plan": plan_rev,
                "simulator": ENGINE_V2,
                "analyzer": "fixture-math-1",
                "assessment_rules": "fixture-rules-1",
            },
            "scenario": scenario,
        },
    }
    report: JsonObject = {
        "city_id": city_id,
        "source": str(case_path.name),
        "pbf_audited": bool(pbf_file and pbf_file.exists()),
        "trips_count": len(plans),
        "vehicle_count": vehicle_count,
        "variants": audit_variants,
    }
    return request, report


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--case", required=True, type=Path, help="Path to case2-data.zip or routes.json")
    parser.add_argument("--city", choices=["priobie", "megion", "all"], default="all")
    parser.add_argument("--variant", help="Single route_variant_id to export")
    parser.add_argument("--pbf-dir", type=Path, help="Directory with priobie-source.osm.pbf and megion-source.osm.pbf")
    parser.add_argument("--output-dir", required=True, type=Path, help="Output directory for SimulationInput and import-report.json")
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--vehicles", type=int, help="Override vehicle_count")
    parser.add_argument("--first-departure", action="store_true", help="Keep only the first scheduled departure per variant")
    args = parser.parse_args()

    args.output_dir.mkdir(parents=True, exist_ok=True)
    if args.variant:
        req, rep = build_rnis_input(
            args.case, variant_id=args.variant, seed=args.seed, vehicle_count=args.vehicles,
            all_departures=not args.first_departure, pbf_dir=args.pbf_dir,
        )
        (args.output_dir / "simulation-input.json").write_text(json.dumps(req, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        (args.output_dir / "import-report.json").write_text(json.dumps(rep, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        print(f"city={rep['city_id']} trips={rep['trips_count']} vehicles={rep['vehicle_count']}")
        return

    targets = ["priobie", "megion"] if args.city == "all" else [args.city]
    for target in targets:
        data = load_rnis_routes(args.case)
        for route in data["routes"]:
            rcity = "priobie" if route["route_number"] == "2" else "megion"
            if rcity != target:
                continue
            for variant in route["variants"]:
                vid = variant["route_variant_id"]
                vdir = args.output_dir / f"{target}-{route['route_number']}-{vid[:8]}"
                vdir.mkdir(parents=True, exist_ok=True)
                req, rep = build_rnis_input(
                    args.case, variant_id=vid, seed=args.seed, vehicle_count=args.vehicles,
                    all_departures=not args.first_departure, pbf_dir=args.pbf_dir,
                )
                (vdir / "simulation-input.json").write_text(json.dumps(req, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
                (vdir / "import-report.json").write_text(json.dumps(rep, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
                print(f"{target} route={route['route_number']} variant={vid} dir={variant['direction']} trips={rep['trips_count']} vehicles={rep['vehicle_count']}")


if __name__ == "__main__":
    main()
