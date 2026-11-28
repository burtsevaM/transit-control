"""Generate multi-vehicle, multi-trip SimulationInput bundles with separate vehicle and trip counts."""

import argparse
import copy
import json
from datetime import datetime, timedelta
from pathlib import Path
from random import Random

from contracts.fixtures import JsonObject

from .engine import ENGINE_V2
from .rnis import MEGION_TURNAROUND_ROAD_ID, SERVICE_DATE, build_rnis_input

SURGUT_DEMO = Path(__file__).resolve().parents[2] / "data/simulation/surgut-demo-input.json"
SURGUT_META = Path(__file__).resolve().parents[2] / "data/simulation/surgut-demo-meta.json"
SURGUT_RETURN = Path(__file__).resolve().parents[2] / "data/simulation/surgut-return-template.json"


def generate_surgut_showcase(
    *,
    seed: int = 42,
    sample_interval_s: float = 10.0,
    demo_path: Path = SURGUT_DEMO,
    meta_path: Path = SURGUT_META,
) -> JsonObject:
    """Build the 4-bus Surgut showcase: shared jam, camera GPS impairments + GOST flush, detour, and clean control."""
    demo = json.loads(demo_path.read_text(encoding="utf-8"))
    meta = json.loads(meta_path.read_text(encoding="utf-8"))
    by_trip = _extract_placements_by_trip(demo)

    p1 = copy.deepcopy(demo["plans"][0])  # bus-01: Route 10 forward (shared jam)
    p2 = copy.deepcopy(demo["plans"][1])  # bus-02: Route 2 loop (shared jam + camera GPS/outage)
    p3 = copy.deepcopy(demo["plans"][2])  # bus-03: Route 10 forward (observable >500m detour)
    p4 = copy.deepcopy(demo["plans"][1])  # bus-04: Route 2 loop control (outside jam window)
    p4["trip_id"] = "surgut-showcase-ctrl"

    # Shift bus-02 so it crosses the shared 30 let Pobedy jam corridor in the same window as bus-01.
    # Shift bus-03 +6 min so it passes after the jam ends and cleanly executes the observable detour.
    jam_enter_p1 = datetime.fromisoformat(p1["stops"][7]["departure_at"])
    p2_shift = jam_enter_p1 - datetime.fromisoformat(p2["stops"][0]["departure_at"])
    p2 = _shift_plan(p2, "surgut-showcase-loop-cam", datetime.fromisoformat(p2["stops"][0]["arrival_at"]) + p2_shift)
    p3 = _shift_plan(p3, "surgut-demo-10-02", datetime.fromisoformat(p3["stops"][0]["arrival_at"]) + timedelta(minutes=6))
    p4 = _shift_plan(p4, "surgut-showcase-ctrl", datetime.fromisoformat(p2["stops"][0]["arrival_at"]) + timedelta(minutes=25))

    placements = (
        _clone_placements(by_trip, p1["trip_id"], p1["trip_id"])
        + _clone_placements(by_trip, demo["plans"][1]["trip_id"], p2["trip_id"])
        + _clone_placements(by_trip, p3["trip_id"], p3["trip_id"])
        + _clone_placements(by_trip, demo["plans"][1]["trip_id"], p4["trip_id"])
    )

    model_start = demo["config"]["model_start_at"]
    latest = (datetime.fromisoformat(p4["stops"][-1]["departure_at"]) + timedelta(minutes=5)).isoformat()
    jam_start = (jam_enter_p1 + timedelta(seconds=10)).isoformat()
    jam_end = (jam_enter_p1 + timedelta(minutes=3, seconds=30)).isoformat()

    cam_t = datetime.fromisoformat(p2["stops"][4]["departure_at"])
    detour_t = datetime.fromisoformat(p3["stops"][10]["departure_at"])

    scenario = [
        {
            "vehicle_id": "*",
            "kind": "stop_placement",
            "start_at": model_start,
            "end_at": latest,
            "parameters": {"placements": placements},
        },
        {
            "vehicle_id": "*",
            "kind": "telemetry_profile",
            "start_at": model_start,
            "end_at": latest,
            "parameters": {"default_accuracy_m": 5.0},
        },
        {
            "vehicle_id": "*",
            "kind": "traffic",
            "start_at": jam_start,
            "end_at": jam_end,
            "parameters": {"speed_factor": 0.3, "road_ids": meta["shared_jam_road_ids"]},
        },
        {
            "vehicle_id": "bus-02",
            "kind": "gps_drift",
            "start_at": (cam_t - timedelta(seconds=30)).isoformat(),
            "end_at": (cam_t + timedelta(seconds=90)).isoformat(),
            "parameters": {"trip_id": p2["trip_id"], "sigma_m": 6.0, "tau_s": 30.0},
        },
        {
            "vehicle_id": "bus-02",
            "kind": "gps_outlier",
            "start_at": (cam_t + timedelta(seconds=15)).isoformat(),
            "end_at": (cam_t + timedelta(seconds=35)).isoformat(),
            "parameters": {"trip_id": p2["trip_id"], "east_m": 120.0, "north_m": 90.0},
        },
        {
            "vehicle_id": "bus-02",
            "kind": "gps_loss",
            "start_at": (cam_t + timedelta(seconds=40)).isoformat(),
            "end_at": (cam_t + timedelta(seconds=70)).isoformat(),
            "parameters": {"trip_id": p2["trip_id"]},
        },
        {
            "vehicle_id": "bus-02",
            "kind": "delivery_outage",
            "start_at": (cam_t + timedelta(seconds=80)).isoformat(),
            "end_at": (cam_t + timedelta(seconds=120)).isoformat(),
            "parameters": {"trip_id": p2["trip_id"], "flush_step_s": 1.0},
        },
        {
            "vehicle_id": "bus-02",
            "kind": "delivery_repeat",
            "start_at": (cam_t + timedelta(seconds=125)).isoformat(),
            "end_at": (cam_t + timedelta(seconds=140)).isoformat(),
            "parameters": {"trip_id": p2["trip_id"], "seconds": 12},
        },
        {
            "vehicle_id": "bus-03",
            "kind": "route_deviation",
            "start_at": (detour_t - timedelta(seconds=15)).isoformat(),
            "end_at": (detour_t + timedelta(seconds=20)).isoformat(),
            "parameters": {"trip_id": p3["trip_id"], "leg_index": 10, "road_ids": meta["detour_leg10_road_ids"]},
        },
    ]

    return {
        "cartography": demo["cartography"],
        "plans": [p1, p2, p3, p4],
        "config": {
            "seed": seed,
            "vehicle_count": 4,
            "model_start_at": model_start,
            "sample_interval_s": sample_interval_s,
            "inputs": dict(demo["config"]["inputs"]),
            "scenario": scenario,
        },
    }


def _shift_plan(template: JsonObject, trip_id: str, start_at: datetime) -> JsonObject:
    plan = copy.deepcopy(template)
    plan["trip_id"] = trip_id
    orig_start = datetime.fromisoformat(plan["stops"][0]["arrival_at"])
    delta = start_at - orig_start
    for stop in plan["stops"]:
        for key in ("arrival_at", "departure_at"):
            stop[key] = (datetime.fromisoformat(stop[key]) + delta).isoformat()
    return plan


def _clone_placements(placements_by_trip: dict[str, list[JsonObject]], src_trip_id: str, dst_trip_id: str) -> list[JsonObject]:
    return [{**item, "trip_id": dst_trip_id} for item in placements_by_trip.get(src_trip_id, [])]


def _build_from_templates(
    *,
    city_id: str,
    cartography: JsonObject,
    inputs: JsonObject,
    chains: list[tuple[list[JsonObject], dict[str, list[JsonObject]]]],
    vehicles: int,
    trips: int,
    headway_s: float,
    seed: int,
    sample_interval_s: float,
    layover_s: float = 120.0,
    extra_scenario: list[JsonObject] | None = None,
    base_epoch: datetime | None = None,
) -> JsonObject:
    """Build a valid SimulationInput for independent `vehicles` and `trips` counts across variant chains.

    Each element of `chains` is `(ordered_turn_plans, placements_by_template_trip_id)`:
    - A loop chain has `[loop_plan]` (start_node == end_node).
    - A shuttle chain has `[fwd_plan, rev_plan]` (alternating terminals).
    - A feeder+loop chain (e.g. Megion Var 2 -> Var 1 -> Var 1) advances along its prefix then repeats its loop tail.
    """
    if vehicles < 1:
        raise ValueError("vehicles must be at least 1")
    if trips < vehicles:
        raise ValueError(f"trips ({trips}) must be >= vehicles ({vehicles}) so every active bus has at least one trip")
    if headway_s <= 0:
        raise ValueError("headway_s must be > 0")

    rng = Random(seed)
    epoch = base_epoch or min(
        datetime.fromisoformat(tpl["stops"][0]["arrival_at"])
        for seq, _ in chains
        for tpl in seq
    )

    vehicle_next_free: list[datetime] = [epoch + timedelta(seconds=i * headway_s) for i in range(vehicles)]
    # Distribute chains across vehicles cleanly while guaranteeing every chain is covered across the fleet.
    vehicle_chain: list[int] = [i % len(chains) for i in range(vehicles)]
    vehicle_turns: list[int] = [0] * vehicles

    plans: list[JsonObject] = []
    placements: list[JsonObject] = []

    # Round-robin across vehicles keeps `bus-{index % vehicle_count + 1:02d}` mapping exact!
    for index in range(trips):
        v_idx = index % vehicles
        chain_idx = vehicle_chain[v_idx]
        seq, tpl_places = chains[chain_idx]
        turn = vehicle_turns[v_idx]
        vehicle_turns[v_idx] += 1

        # Select template for this turn: if len(seq) == 2 and nodes alternate, turn % 2;
        # if len(seq) == 2 and feeder->loop (Megion Var 2 -> Var 1), turn == 0 uses seq[0], turn >= 1 uses seq[1].
        if len(seq) == 1:
            tpl = seq[0]
        elif len(seq) == 2 and seq[0]["road_ids"][0] != seq[1]["road_ids"][0]:
            # Check if seq[1] is self-connected (loop) vs shuttle back to seq[0]
            roads_map = {r["road_id"]: r for r in cartography["roads"]}
            r0_start = roads_map[seq[0]["road_ids"][0]]["from_node"]
            r1_end = roads_map[seq[1]["road_ids"][-1]]["to_node"]
            if r1_end == r0_start:
                tpl = seq[turn % 2]
            else:
                tpl = seq[0] if turn == 0 else seq[1]
        else:
            tpl = seq[turn % len(seq)]

        start_at = vehicle_next_free[v_idx]
        if turn > 0:
            # Deterministic small schedule slack seeded per bus/turn.
            start_at += timedelta(seconds=rng.randint(0, 15))
        duration = datetime.fromisoformat(tpl["stops"][-1]["departure_at"]) - datetime.fromisoformat(tpl["stops"][0]["arrival_at"])
        trip_id = f"{city_id}-v{vehicles}-t{trips}-{index + 1:04d}"
        plans.append(_shift_plan(tpl, trip_id, start_at))
        placements.extend(_clone_placements(tpl_places, tpl["trip_id"], trip_id))
        vehicle_next_free[v_idx] = start_at + duration + timedelta(seconds=layover_s)

    model_start = epoch - timedelta(minutes=2)
    latest = max(datetime.fromisoformat(p["stops"][-1]["departure_at"]) for p in plans) + timedelta(minutes=5)
    scenario: list[JsonObject] = []
    if placements:
        scenario.append({
            "vehicle_id": "*",
            "kind": "stop_placement",
            "start_at": model_start.isoformat(),
            "end_at": latest.isoformat(),
            "parameters": {"placements": placements},
        })
    if extra_scenario:
        scenario.extend(extra_scenario)

    return {
        "cartography": copy.deepcopy(cartography),
        "plans": plans,
        "config": {
            "seed": seed,
            "vehicle_count": vehicles,
            "model_start_at": model_start.isoformat(),
            "sample_interval_s": sample_interval_s,
            "inputs": dict(inputs),
            "scenario": scenario,
        },
    }


def _extract_placements_by_trip(request: JsonObject) -> dict[str, list[JsonObject]]:
    by_trip: dict[str, list[JsonObject]] = {}
    for ev in request["config"]["scenario"]:
        if ev["kind"] == "stop_placement":
            for item in ev["parameters"].get("placements", [ev["parameters"]]):
                by_trip.setdefault(item.get("trip_id", ""), []).append(item)
    return by_trip


def generate_surgut_fleet(
    *,
    vehicles: int,
    trips: int,
    headway_s: float = 120.0,
    seed: int = 42,
    sample_interval_s: float = 10.0,
    demo_path: Path = SURGUT_DEMO,
    return_path: Path = SURGUT_RETURN,
) -> JsonObject:
    """Generate a Surgut fleet SimulationInput covering both Route 10 (out+ret) and Route 2 loop."""
    demo = json.loads(demo_path.read_text(encoding="utf-8"))
    ret = json.loads(return_path.read_text(encoding="utf-8"))
    cart = copy.deepcopy(demo["cartography"])
    seen_roads = {r["road_id"] for r in cart["roads"]}
    for road in ret["roads"]:
        if road["road_id"] not in seen_roads:
            cart["roads"].append(road)
            seen_roads.add(road["road_id"])

    by_trip = _extract_placements_by_trip(demo)
    r10_fwd = demo["plans"][0]
    r10_ret = ret["plan"]
    r2_loop = demo["plans"][1]

    ret_places = {r10_ret["trip_id"]: [{"trip_id": r10_ret["trip_id"], **p} for p in ret["placements"]]}
    chains = [
        ([r10_fwd, r10_ret], {r10_fwd["trip_id"]: by_trip.get(r10_fwd["trip_id"], []), **ret_places}),
        ([r2_loop], {r2_loop["trip_id"]: by_trip.get(r2_loop["trip_id"], [])}),
    ]
    inputs = dict(demo["config"]["inputs"])
    inputs["simulator"] = ENGINE_V2
    inputs["trip_plan"] = f"{inputs['trip_plan']}+synthetic-v{vehicles}-t{trips}"
    return _build_from_templates(
        city_id="surgut",
        cartography=cart,
        inputs=inputs,
        chains=chains,
        vehicles=vehicles,
        trips=trips,
        headway_s=headway_s,
        seed=seed,
        sample_interval_s=sample_interval_s,
    )


def generate_rnis_fleet(
    case_path: Path,
    *,
    city: str,
    vehicles: int,
    trips: int,
    headway_s: float = 120.0,
    seed: int = 42,
    sample_interval_s: float = 10.0,
    service_date: str = SERVICE_DATE,
) -> JsonObject:
    """Generate an RNIS Priobie or Megion fleet SimulationInput with explicit synthetic expansion provenance."""
    req, _ = build_rnis_input(
        case_path, city=city, service_date=service_date, seed=seed, sample_interval_s=sample_interval_s, all_departures=True
    )
    by_trip = _extract_placements_by_trip(req)
    first_by_variant: dict[str, JsonObject] = {}
    for plan in req["plans"]:
        vid = plan["road_ids"][0]
        if vid not in first_by_variant:
            first_by_variant[vid] = plan

    if city == "priobie":
        fwd = next(p for rid, p in first_by_variant.items() if "63c8eda0" in rid or len(p["stops"]) == 2 and p["road_ids"][0].endswith("111111111111") or p == req["plans"][0])
        # Pick forward then reverse by road from_node/to_node connectivity.
        rmap = {r["road_id"]: r for r in req["cartography"]["roads"]}
        fwd_list = list(first_by_variant.values())
        if len(fwd_list) == 2:
            p0, p1 = fwd_list[0], fwd_list[1]
            chains = [([p0, p1], {p0["trip_id"]: by_trip.get(p0["trip_id"], []), p1["trip_id"]: by_trip.get(p1["trip_id"], [])})]
        else:
            chains = [([p], {p["trip_id"]: by_trip.get(p["trip_id"], [])}) for p in fwd_list]
    elif city == "megion":
        rmap = {r["road_id"]: r for r in req["cartography"]["roads"]}
        loops = [p for rid, p in first_by_variant.items() if rmap[rid]["from_node"] == "megion:hospital:start"]
        feeders = [p for rid, p in first_by_variant.items() if rmap[rid]["from_node"] != "megion:hospital:start"]
        chains = [([p], {p["trip_id"]: by_trip.get(p["trip_id"], [])}) for p in loops]
        if feeders and loops:
            for idx, feeder in enumerate(feeders):
                tail = loops[idx % len(loops)]
                chains.append((
                    [feeder, tail],
                    {feeder["trip_id"]: by_trip.get(feeder["trip_id"], []), tail["trip_id"]: by_trip.get(tail["trip_id"], [])},
                ))
    else:
        raise ValueError(f"Unsupported RNIS city {city!r}")

    inputs = dict(req["config"]["inputs"])
    inputs["trip_plan"] = f"{inputs['trip_plan']}+synthetic-v{vehicles}-t{trips}"
    return _build_from_templates(
        city_id=city,
        cartography=req["cartography"],
        inputs=inputs,
        chains=chains,
        vehicles=vehicles,
        trips=trips,
        headway_s=headway_s,
        seed=seed,
        sample_interval_s=sample_interval_s,
    )


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--city", choices=["surgut", "priobie", "megion"], required=True)
    parser.add_argument("--vehicles", type=int)
    parser.add_argument("--trips", type=int)
    parser.add_argument("--showcase", action="store_true", help="Build the 4-bus Surgut demonstration scenario")
    parser.add_argument("--headway-s", type=float, default=120.0)
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--sample-interval-s", type=float, default=10.0)
    parser.add_argument("--case", type=Path, help="Path to case2-data.zip (required for priobie/megion)")
    parser.add_argument("--output", type=Path, required=True, help="Output SimulationInput JSON path")
    args = parser.parse_args()

    try:
        if args.showcase:
            if args.city != "surgut":
                parser.error("--showcase is only defined for --city surgut")
            req = generate_surgut_showcase(seed=args.seed, sample_interval_s=args.sample_interval_s)
        elif args.city == "surgut":
            if args.vehicles is None or args.trips is None:
                parser.error("--vehicles and --trips are required unless --showcase is set")
            req = generate_surgut_fleet(
                vehicles=args.vehicles,
                trips=args.trips,
                headway_s=args.headway_s,
                seed=args.seed,
                sample_interval_s=args.sample_interval_s,
            )
        else:
            if args.vehicles is None or args.trips is None:
                parser.error("--vehicles and --trips are required")
            if not args.case:
                parser.error("--case is required for priobie and megion")
            req = generate_rnis_fleet(
                args.case,
                city=args.city,
                vehicles=args.vehicles,
                trips=args.trips,
                headway_s=args.headway_s,
                seed=args.seed,
                sample_interval_s=args.sample_interval_s,
            )
    except (OSError, ValueError) as error:
        parser.exit(1, f"FLEET: {error}\n")

    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(req, ensure_ascii=False) + "\n", encoding="utf-8")
    routes = sorted({p["route_id"] for p in req["plans"]})
    print(f"city={args.city} vehicles={req['config']['vehicle_count']} trips={len(req['plans'])} routes={len(routes)}")


if __name__ == "__main__":
    main()
