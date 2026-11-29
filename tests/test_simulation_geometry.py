import json
import unittest
from copy import deepcopy
from datetime import datetime, timedelta
from math import isfinite
from pathlib import Path as FsPath

from pyproj import Geod

from backend.analysis.route_metrics import measure_route
from backend.simulation import simulate
from backend.simulation.geometry import Path, project, road_index, road_path
from contracts.fixtures import analysis_input
from tests.test_foundation import ROOT, check_schema

GEOD = Geod(ellps="WGS84")
SURGUT_DEMO = ROOT / "data/simulation/surgut-demo-input.json"
SURGUT_META = ROOT / "data/simulation/surgut-demo-meta.json"
SURGUT_V1 = ROOT / "data/simulation/surgut-input.json"


class SimulationGeometryTest(unittest.TestCase):
    def test_wgs84_geodesic_lengths_and_cross_check_with_math_up_to_40km(self):
        # Independent WGS84 baselines at Surgut latitude (61.25N): 10 km, 30 km, 40 km eastbound and diagonal.
        origin = [73.4005, 61.2523]
        for target_m, azimuth in ((10_000.0, 90.0), (30_000.0, 90.0), (40_000.0, 62.0)):
            lon2, lat2, _ = GEOD.fwd(origin[0], origin[1], azimuth, target_m)
            mid_lon, mid_lat, _ = GEOD.fwd(origin[0], origin[1], azimuth, target_m * 0.4)
            coords = [origin, [mid_lon, mid_lat], [lon2, lat2]]

            planar = Path(coords, geodesic=False)
            geod_path = Path(coords, geodesic=True)
            # Planar has ~37 m error per 10 km at 61.25N; geodesic matches WGS84 to < 0.05 m.
            self.assertGreater(abs(planar.length - target_m), 30.0)
            self.assertLess(abs(geod_path.length - target_m), 0.05)

            whole = Path([origin, [lon2, lat2]], geodesic=True)
            self.assertEqual(whole.off_plan(geod_path), [])
            self.assertEqual(geod_path.off_plan(whole), [])
            self.assertEqual(whole.between(500, target_m - 500).off_plan(whole), [])

            _, back_bearing, _ = GEOD.inv(*origin, mid_lon, mid_lat)
            probe_lon, probe_lat, _ = GEOD.fwd(mid_lon, mid_lat, back_bearing + 270.0, 120)
            probe = [probe_lon, probe_lat]
            fraction, distance = project(probe, origin, [lon2, lat2], geodesic=True)
            math_dist, math_prog = measure_route([origin, [lon2, lat2]], probe)
            self.assertAlmostEqual(distance, 120.0, delta=0.1)
            self.assertAlmostEqual(fraction * target_m, target_m * 0.4, delta=0.5)
            self.assertAlmostEqual(math_dist, distance, delta=0.5)
            self.assertAlmostEqual(math_prog, fraction * target_m, delta=1)

        # Verify Surgut v1 & demo routes against independent Geod.line_length.
        v1 = json.loads(SURGUT_V1.read_text(encoding="utf-8"))
        for plan in v1["plans"]:
            lons, lats = zip(*plan["coordinates"])
            wgs_len = GEOD.line_length(lons, lats)
            self.assertLess(abs(Path(plan["coordinates"], geodesic=True).length - wgs_len), 0.01)

    def test_degenerate_project_antimeridian_loops_and_invalid_inputs(self):
        # Degenerate zero-length segment no longer divides by zero.
        frac, err = project([73.401, 61.252], [73.400, 61.252], [73.400, 61.252], geodesic=False)
        self.assertEqual(frac, 0.0)
        self.assertGreater(err, 40.0)
        frac_g, err_g = project([73.401, 61.252], [73.400, 61.252], [73.400, 61.252], geodesic=True)
        self.assertEqual(frac_g, 0.0)
        self.assertAlmostEqual(err_g, err, delta=1.0)

        # 180th meridian crossing in both modes.
        anti = Path([[179.999, 0.0], [-179.999, 0.0]], geodesic=True)
        self.assertAlmostEqual(anti.length, GEOD.inv(179.999, 0.0, -179.999, 0.0)[2], delta=0.01)
        pos, hdg = anti.at(anti.length * 0.5)
        self.assertTrue(isfinite(pos[0]) and abs(abs(pos[0]) - 180.0) < 0.001)
        self.assertAlmostEqual(hdg, 90.0, delta=0.1)

        # Repeated vertices deduplicate, single vertex / NaN rejected.
        p = Path([[73.4, 61.25], [73.4, 61.25], [73.41, 61.25]], geodesic=True)
        self.assertEqual(len(p.points), 2)
        with self.assertRaises(ValueError):
            Path([[73.4, 61.25], [73.4, 61.25]], geodesic=True)
        with self.assertRaises(ValueError):
            Path([[73.4, 61.25], [float("nan"), 61.25]], geodesic=True)

        # Loop / fold + return to planned line.
        loop_plan = Path([[73.40, 61.25], [73.41, 61.25], [73.41, 61.252], [73.40, 61.252]], geodesic=True)
        actual_detour = Path([[73.40, 61.25], [73.405, 61.248], [73.41, 61.25], [73.41, 61.252], [73.40, 61.252]], geodesic=True)
        spans = actual_detour.off_plan(loop_plan)
        self.assertEqual(len(spans), 1)
        self.assertAlmostEqual(spans[0][0], 0.0, delta=0.01)
        self.assertLess(spans[0][1], actual_detour.length * 0.7)

    def test_off_plan_subdivision_partial_overlap_and_bbox_speedup(self):
        # Coincident, subdivided, and partially shared lines.
        planned = Path([[73.40, 61.25], [73.42, 61.25]], geodesic=True)
        subdivided = Path([[73.40, 61.25], [73.41, 61.25], [73.42, 61.25]], geodesic=False)
        self.assertEqual(subdivided.off_plan(Path(planned.points, geodesic=False)), [])

        # Sparse long track (200 segments) vs dense overlapping worst-case.
        pts = [[73.30 + i * 0.002, 61.25 + (0.001 if i % 2 else 0.0)] for i in range(201)]
        long_plan = Path(pts, geodesic=False)
        long_actual = Path(pts[:100] + [[73.50, 61.26]] + pts[101:], geodesic=False)
        stats: dict[str, int] = {}
        spans = long_actual.off_plan(long_plan, stats=stats)
        self.assertEqual(len(spans), 1)
        self.assertGreater(stats["total_pairs"], 30_000)
        self.assertLess(stats["pair_checks"], stats["total_pairs"] // 20)

        # Dense overlapping worst-case (all segments share bbox at same coordinates).
        dense_pts = [[73.40 + (i % 2) * 0.002, 61.25 + i * 1e-6] for i in range(60)]
        dense_plan = Path(dense_pts, geodesic=False)
        dense_stats: dict[str, int] = {}
        self.assertEqual(dense_plan.off_plan(dense_plan, stats=dense_stats), [])
        self.assertGreater(dense_stats["pair_checks"], 0)

    def test_surgut_abc_bypass_pass_through_gps_loss_and_control(self):
        # A (stop 11: ДК Строитель) -> B (stop 12: Газпром) -> C (stop 13: Университет) on Surgut Route 10.
        base = json.loads(SURGUT_DEMO.read_text(encoding="utf-8"))
        meta = json.loads(SURGUT_META.read_text(encoding="utf-8"))
        plan_template = deepcopy(base["plans"][0])
        b_stop = plan_template["stops"][12]
        self.assertIn("Газпром", b_stop["name"])

        # Build 3 copies of the same plan on 3 buses: bus-01 bypasses B via detour, bus-02 passes through B during gps_loss, bus-03 passes through B with working GPS.
        plans = []
        placements = [p for p in base["config"]["scenario"][0]["parameters"]["placements"] if p["trip_id"] == "surgut-demo-10-01"]
        all_placements = []
        for idx, tid in enumerate(["abc-bypass", "abc-loss", "abc-control"], 1):
            p = deepcopy(plan_template)
            p["trip_id"] = tid
            plans.append(p)
            for item in placements:
                all_placements.append({**item, "trip_id": tid})

        b_arr = b_stop["arrival_at"]
        b_dep = b_stop["departure_at"]
        dk_dep = plan_template["stops"][11]["departure_at"]
        b_dt = datetime.fromisoformat(b_arr)
        dk_dt = datetime.fromisoformat(dk_dep)

        req = deepcopy(base)
        req["plans"] = plans
        req["config"]["vehicle_count"] = 3
        req["config"]["sample_interval_s"] = 5
        req["config"]["scenario"] = [
            {
                "vehicle_id": "*",
                "kind": "stop_placement",
                "start_at": req["config"]["model_start_at"],
                "end_at": (b_dt + timedelta(minutes=20)).isoformat(),
                "parameters": {"placements": all_placements},
            },
            {
                "vehicle_id": "bus-01",
                "kind": "route_deviation",
                "start_at": (dk_dt - timedelta(seconds=10)).isoformat(),
                "end_at": (dk_dt + timedelta(seconds=20)).isoformat(),
                "parameters": {
                    "trip_id": "abc-bypass",
                    "leg_index": 11,
                    "end_leg_index": 12,
                    "road_ids": meta["bypass_gazprom_leg11_12_road_ids"],
                },
            },
            {
                "vehicle_id": "bus-02",
                "kind": "stop_pass_through",
                "start_at": (b_dt - timedelta(minutes=2)).isoformat(),
                "end_at": (b_dt + timedelta(minutes=2)).isoformat(),
                "parameters": {"trip_id": "abc-loss", "stop_index": 12},
            },
            {
                "vehicle_id": "bus-02",
                "kind": "gps_loss",
                "start_at": (b_dt - timedelta(seconds=25)).isoformat(),
                "end_at": (b_dt + timedelta(seconds=25)).isoformat(),
                "parameters": {"trip_id": "abc-loss"},
            },
            {
                "vehicle_id": "bus-03",
                "kind": "stop_pass_through",
                "start_at": (b_dt - timedelta(minutes=2)).isoformat(),
                "end_at": (b_dt + timedelta(minutes=2)).isoformat(),
                "parameters": {"trip_id": "abc-control", "stop_index": 12},
            },
        ]

        check_schema("SimulationInput", req)
        res = simulate(req)
        check_schema("SimulationResult", res)

        # 1. Bypass bus never gets within 150 m of B (Газпром), returns to C (Университет), B stays in plan["stops"].
        gt_bypass = next(g for g in res["ground_truth"] if g["trip_id"] == "abc-bypass")
        self.assertEqual(len(plans[0]["stops"]), 14)
        self.assertEqual([e["kind"] for e in gt_bypass["executed_events"]], ["route_deviation"])
        min_b_dist = min(GEOD.inv(*pt["position"], *b_stop["position"])[2] for pt in gt_bypass["positions"])
        self.assertGreater(min_b_dist, 200.0)
        end_dist = GEOD.inv(*gt_bypass["positions"][-1]["position"], *plans[0]["stops"][-1]["position"])[2]
        self.assertLess(end_dist, 20.0)

        # 2 & 3. Pass-through buses (bus-02 with gps_loss, bus-03 control) physically traverse B's road point with identical trajectory!
        gt_loss = next(g for g in res["ground_truth"] if g["trip_id"] == "abc-loss")
        gt_ctrl = next(g for g in res["ground_truth"] if g["trip_id"] == "abc-control")
        self.assertEqual(gt_loss["positions"], gt_ctrl["positions"])
        # Pass-through moves at speed > 0 near B (no dwell at B).
        obs_ctrl = analysis_input(plans[2], res["deliveries"])["observations"]
        near_b = [o for o in obs_ctrl if GEOD.inv(*o["position"], *b_stop["position"])[2] < 60.0]
        self.assertTrue(near_b and all(o["speed_kmh"] > 5.0 for o in near_b))
        # bus-02 has no observations within 100 m of B due to gps_loss.
        obs_loss = analysis_input(plans[1], res["deliveries"])["observations"]
        self.assertEqual([o for o in obs_loss if GEOD.inv(*o["position"], *b_stop["position"])[2] < 100.0], [])
