import json
import unittest
from copy import deepcopy
from datetime import datetime, timedelta
from pathlib import Path
from tempfile import TemporaryDirectory

from backend.simulation import simulate
from backend.simulation.fleet import generate_rnis_fleet, generate_surgut_fleet
from tests.test_foundation import ROOT, check_schema
from tests.test_simulation_rnis_surgut import _synthetic_routes_json

SURGUT_DEMO = ROOT / "data/simulation/surgut-demo-input.json"
SURGUT_META = ROOT / "data/simulation/surgut-demo-meta.json"


class SimulationFleetTest(unittest.TestCase):
    def test_surgut_separate_vehicles_and_trips_counts_and_invariants(self):
        for vehicles, trips in ((1, 1), (10, 100), (10, 120), (100, 120)):
            req = generate_surgut_fleet(vehicles=vehicles, trips=trips, seed=77)
            check_schema("SimulationInput", req)
            res = simulate(req)
            check_schema("SimulationResult", res)
            self.assertEqual(res, simulate(req))

            obs_vehicles = {pkt["observation"]["vehicle_id"] for pkt in res["deliveries"]}
            obs_trips = {pkt["observation"]["trip_id"] for pkt in res["deliveries"]}
            self.assertEqual(len(obs_vehicles), vehicles)
            self.assertEqual(len(obs_trips), trips)
            self.assertEqual(len(res["ground_truth"]), trips)
            if vehicles >= 2:
                self.assertEqual({p["route_id"] for p in req["plans"]}, {"surgut-10-forward", "surgut-10-return", "surgut-demo-loop"})

            # Verify no bus runs simultaneous trips and consecutive trips connect at termini.
            by_bus: dict[str, list[dict]] = {}
            roads = {r["road_id"]: r for r in req["cartography"]["roads"]}
            for idx, plan in enumerate(req["plans"]):
                by_bus.setdefault(f"bus-{idx % vehicles + 1:02d}", []).append(plan)
            for bus_id, bus_plans in by_bus.items():
                self.assertTrue(bus_plans, f"{bus_id} has no trips")
                for prev, nxt in zip(bus_plans, bus_plans[1:]):
                    self.assertGreaterEqual(
                        datetime.fromisoformat(nxt["stops"][0]["arrival_at"]),
                        datetime.fromisoformat(prev["stops"][-1]["departure_at"]),
                    )
                    self.assertEqual(roads[prev["road_ids"][-1]]["to_node"], roads[nxt["road_ids"][0]]["from_node"])

        with self.assertRaisesRegex(ValueError, "must be >= vehicles"):
            generate_surgut_fleet(vehicles=10, trips=5)

    def test_spatial_shared_road_jam_controls_boundaries_and_breakdown_overlap(self):
        demo = json.loads(SURGUT_DEMO.read_text(encoding="utf-8"))
        meta = json.loads(SURGUT_META.read_text(encoding="utf-8"))
        shared_jam_roads = meta["shared_jam_road_ids"]

        # Set up 4 buses:
        # - bus-01: surgut-10-forward (passes shared_jam_roads westbound)
        # - bus-02: surgut-demo-loop (passes shared_jam_roads westbound in the same time window)
        # - bus-03: surgut-demo-loop scheduled 30 min later (outside jam window -> control!)
        # - bus-04: opposite eastbound control on opposite_control_road_ids
        p10 = deepcopy(demo["plans"][0])
        p2 = deepcopy(demo["plans"][1])

        # Compute when p10 and p2 actually traverse shared_jam_roads in clean run.
        clean_req = deepcopy(demo)
        clean_req["plans"] = [deepcopy(p10), deepcopy(p2)]
        clean_req["config"]["vehicle_count"] = 2
        clean_req["config"]["sample_interval_s"] = 5
        clean_req["config"]["scenario"] = [
            {
                "vehicle_id": "*",
                "kind": "stop_placement",
                "start_at": clean_req["config"]["model_start_at"],
                "end_at": "2026-11-28T10:00:00+05:00",
                "parameters": {
                    "placements": [
                        item for item in demo["config"]["scenario"][0]["parameters"]["placements"]
                        if item["trip_id"] in {"surgut-demo-10-01", "surgut-demo-loop-01"}
                    ]
                },
            }
        ]
        # Shift p2 so its traversal of shared_jam_roads overlaps p10's traversal window!
        # In p10, stop 7 (Кооп. гаражи) -> stop 8 (33 мкр) covers shared_jam_roads (around +16 min from start).
        # In p2, stop 0 -> stop 1 (33 мкр) covers shared_jam_roads right at start (~1 min from start).
        p10_jam_approx = datetime.fromisoformat(p10["stops"][7]["departure_at"])
        p2_shift = p10_jam_approx - datetime.fromisoformat(p2["stops"][0]["departure_at"])
        for stop in p2["stops"]:
            for key in ("arrival_at", "departure_at"):
                stop[key] = (datetime.fromisoformat(stop[key]) + p2_shift).isoformat()

        p2_late = deepcopy(p2)
        p2_late["trip_id"] = "surgut-demo-loop-late"
        for stop in p2_late["stops"]:
            for key in ("arrival_at", "departure_at"):
                stop[key] = (datetime.fromisoformat(stop[key]) + timedelta(minutes=30)).isoformat()

        # Adjacent/opposite control plan running only on opposite_control_road_ids.
        opp_roads = meta["opposite_control_road_ids"]
        opp_coords = []
        rmap = {r["road_id"]: r for r in demo["cartography"]["roads"]}
        for i, rid in enumerate(opp_roads):
            pts = rmap[rid]["coordinates"]
            opp_coords.extend(pts if i == 0 else pts[1:])
        opp_start = p10_jam_approx
        opp_end = opp_start + timedelta(minutes=2)
        p_opp = {
            "trip_id": "surgut-opp-control",
            "route_id": "surgut-opp",
            "city_id": "surgut",
            "revision": p2["revision"],
            "road_ids": opp_roads,
            "coordinates": opp_coords,
            "stops": [
                {"stop_id": "opp-a", "name": "Opp A", "position": opp_coords[0], "arrival_at": opp_start.isoformat(), "departure_at": opp_start.isoformat()},
                {"stop_id": "opp-b", "name": "Opp B", "position": opp_coords[-1], "arrival_at": opp_end.isoformat(), "departure_at": opp_end.isoformat()},
            ],
        }

        jam_start = (p10_jam_approx + timedelta(seconds=10)).isoformat()
        jam_end = (p10_jam_approx + timedelta(minutes=4)).isoformat()

        placements = []
        for item in demo["config"]["scenario"][0]["parameters"]["placements"]:
            if item["trip_id"] == "surgut-demo-10-01":
                placements.append(item)
            elif item["trip_id"] == "surgut-demo-loop-01":
                placements.append(item)
                placements.append({**item, "trip_id": "surgut-demo-loop-late"})

        req = deepcopy(demo)
        req["plans"] = [p10, p2, p2_late, p_opp]
        req["config"]["vehicle_count"] = 4
        req["config"]["sample_interval_s"] = 5
        req["config"]["scenario"] = [
            {
                "vehicle_id": "*",
                "kind": "stop_placement",
                "start_at": req["config"]["model_start_at"],
                "end_at": "2026-11-28T11:00:00+05:00",
                "parameters": {"placements": placements},
            },
            {
                "vehicle_id": "*",
                "kind": "traffic",
                "start_at": jam_start,
                "end_at": jam_end,
                "parameters": {"speed_factor": 0.3, "road_ids": shared_jam_roads},
            },
            # Overlap with breakdown on bus-01 and GPS noise on bus-02 to check independence.
            {
                "vehicle_id": "bus-01",
                "kind": "breakdown",
                "start_at": (p10_jam_approx + timedelta(seconds=25)).isoformat(),
                "end_at": (p10_jam_approx + timedelta(seconds=45)).isoformat(),
                "parameters": {"trip_id": "surgut-demo-10-01"},
            },
            {
                "vehicle_id": "bus-02",
                "kind": "gps_noise",
                "start_at": jam_start,
                "end_at": jam_end,
                "parameters": {"trip_id": "surgut-demo-loop-01", "sigma_m": 6.0},
            },
        ]

        check_schema("SimulationInput", req)
        res = simulate(req)
        check_schema("SimulationResult", res)

        gt_by_trip = {g["trip_id"]: g for g in res["ground_truth"]}
        b1_traffic = [e for e in gt_by_trip["surgut-demo-10-01"]["executed_events"] if e["kind"] == "traffic"]
        b2_traffic = [e for e in gt_by_trip["surgut-demo-loop-01"]["executed_events"] if e["kind"] == "traffic"]
        self.assertTrue(b1_traffic and all(e["vehicle_id"] == "bus-01" for e in b1_traffic))
        self.assertTrue(b2_traffic and all(e["vehicle_id"] == "bus-02" for e in b2_traffic))
        # Both control buses (outside time window & opposite direction) have zero traffic events.
        self.assertEqual(gt_by_trip["surgut-demo-loop-late"]["executed_events"], [])
        self.assertEqual(gt_by_trip["surgut-opp-control"]["executed_events"], [])

        # Removing gps_noise preserves bus-02 physical positions and traffic intervals identically.
        no_gps = deepcopy(req)
        no_gps["config"]["scenario"] = no_gps["config"]["scenario"][:-1]
        gt_no_gps = {g["trip_id"]: g for g in simulate(no_gps)["ground_truth"]}
        self.assertEqual(gt_no_gps["surgut-demo-loop-01"]["positions"], gt_by_trip["surgut-demo-loop-01"]["positions"])
        self.assertEqual(
            [e for e in gt_no_gps["surgut-demo-loop-01"]["executed_events"] if e["kind"] == "traffic"],
            b2_traffic,
        )

    def test_unknown_road_id_and_parameter_typo_errors(self):
        demo = json.loads(SURGUT_DEMO.read_text(encoding="utf-8"))
        bad_road = deepcopy(demo)
        bad_road["config"]["scenario"].append({
            "vehicle_id": "*",
            "kind": "traffic",
            "start_at": demo["config"]["model_start_at"],
            "end_at": "2026-11-28T09:00:00+05:00",
            "parameters": {"speed_factor": 0.4, "road_ids": ["osm:nonexistent:1:2"]},
        })
        with self.assertRaisesRegex(ValueError, r"osm:nonexistent:1:2.*scenario\[3\]"):
            simulate(bad_road)

        typo_param = deepcopy(demo)
        typo_param["config"]["scenario"].append({
            "vehicle_id": "bus-01",
            "kind": "traffic",
            "start_at": demo["config"]["model_start_at"],
            "end_at": "2026-11-28T09:00:00+05:00",
            "parameters": {"speed_factor": 0.4, "bogus_flag": 1},
        })
        with self.assertRaisesRegex(ValueError, r"bogus_flag.*scenario\[3\]"):
            simulate(typo_param)

    def test_rnis_synthetic_fleet_expansion_and_provenance(self):
        with TemporaryDirectory() as tmp:
            routes_file = Path(tmp) / "routes.json"
            routes_file.write_text(json.dumps(_synthetic_routes_json()), encoding="utf-8")
            req = generate_rnis_fleet(routes_file, city="priobie", vehicles=4, trips=10, seed=11)
            check_schema("SimulationInput", req)
            self.assertIn("synthetic", req["config"]["inputs"]["trip_plan"])
            res = simulate(req)
            self.assertEqual(len({d["observation"]["vehicle_id"] for d in res["deliveries"]}), 4)
            self.assertEqual(len(res["ground_truth"]), 10)
