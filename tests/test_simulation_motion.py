import json
import unittest
from copy import deepcopy
from datetime import datetime, timedelta
from math import sqrt
from tempfile import TemporaryDirectory
from pathlib import Path as FsPath

from backend.simulation import simulate
from backend.simulation.engine import (
    ENGINE_V2,
    REVISION,
    Motion,
    MotionProfile,
    drive_smooth,
)
from backend.simulation.geometry import METERS_PER_DEGREE, Path
from backend.simulation.rnis import build_rnis_input
from contracts.fixtures import analysis_input, simulation_input
from tests.test_foundation import ROOT, check_schema
from tests.test_simulation_rnis_surgut import _synthetic_routes_json

SURGUT_V1 = ROOT / "data/simulation/surgut-input.json"
SURGUT_DEMO = ROOT / "data/simulation/surgut-demo-input.json"
ORIGIN = datetime.fromisoformat("2026-11-28T08:00:00Z")


def stamp(seconds: float, origin: datetime = ORIGIN) -> str:
    return (origin + timedelta(seconds=seconds)).isoformat().replace("+00:00", "Z" if origin.tzinfo is None or origin.utcoffset() == timedelta(0) else "")


def straight_request(
    *,
    length_m: float = 1000.0,
    allotted_s: float = 120.0,
    dwell_start_s: float = 0.0,
    dwell_end_s: float = 0.0,
    sample_interval_s: float = 1.0,
    simulator: str = ENGINE_V2,
) -> dict:
    req = simulation_input()
    req["config"]["inputs"]["simulator"] = simulator
    req["config"]["model_start_at"] = stamp(0)
    req["config"]["sample_interval_s"] = sample_interval_s
    req["config"]["vehicle_count"] = 1
    req["config"]["scenario"] = []

    p0 = [73.40, 61.25]
    p1 = [73.40 + length_m / (METERS_PER_DEGREE * 0.4809887), 61.25]
    req["cartography"]["roads"] = [
        {"road_id": "r-main", "from_node": "N0", "to_node": "N1", "coordinates": [p0, p1]}
    ]
    req["plans"] = [
        {
            "trip_id": "trip-motion-1",
            "route_id": "route-motion",
            "city_id": req["cartography"]["city_id"],
            "revision": "rev-1",
            "road_ids": ["r-main"],
            "coordinates": [p0, p1],
            "stops": [
                {
                    "stop_id": "S0",
                    "name": "Start",
                    "position": p0,
                    "arrival_at": stamp(0),
                    "departure_at": stamp(dwell_start_s),
                },
                {
                    "stop_id": "S1",
                    "name": "End",
                    "position": p1,
                    "arrival_at": stamp(dwell_start_s + allotted_s),
                    "departure_at": stamp(dwell_start_s + allotted_s + dwell_end_s),
                },
            ],
        }
    ]
    return req


class SimulationMotionTest(unittest.TestCase):
    def test_analytical_asymmetric_triangular_and_trapezoidal_motion_formulas(self):
        profile = MotionProfile(acceleration_m_s2=0.8, deceleration_m_s2=1.6, max_speed_m_s=15.0)
        a, d, v_max = profile.acceleration_m_s2, profile.deceleration_m_s2, profile.max_speed_m_s
        kappa = 0.5 * (1.0 / a + 1.0 / d)

        # 1. Short triangular leg (no cruise phase): 60 m in 10 s (impossible without exceeding peak, triangular min-time).
        short_path = Path([[0.0, 0.0], [60.0 / METERS_PER_DEGREE, 0.0]], geodesic=False)
        tri = Motion.for_leg(short_path, short_path, allotted_s=10.0, profile=profile)
        expected_v_peak = sqrt(short_path.length / kappa)
        expected_t1 = expected_v_peak / a
        expected_total = expected_t1 + expected_v_peak / d
        self.assertTrue(tri.is_triangular)
        self.assertAlmostEqual(tri.cruise, expected_v_peak, delta=1e-9)
        self.assertAlmostEqual(tri.accel_time, expected_t1, delta=1e-9)
        self.assertAlmostEqual(tri.decel_start, expected_t1, delta=1e-9)
        self.assertAlmostEqual(tri.duration, expected_total, delta=1e-9)

        for frac in (0.0, 0.25, 0.5, 0.75, 1.0):
            t = frac * expected_total
            dist, spd = tri.distance_speed(t)
            if t <= expected_t1:
                exp_s, exp_v = 0.5 * a * t * t, a * t
            else:
                rem = expected_total - t
                exp_s, exp_v = short_path.length - 0.5 * d * rem * rem, d * rem
            self.assertAlmostEqual(dist, exp_s, delta=1e-9)
            self.assertAlmostEqual(spd, exp_v, delta=1e-9)
            self.assertAlmostEqual(tri.reaches(dist), t, delta=1e-9)

        # Free-flow drive_smooth matches analytical triangular formulas.
        segs_tri = drive_smooth(5.0, tri, [], {})
        self.assertEqual(len(segs_tri), 2)
        self.assertAlmostEqual(segs_tri[0].acc, a, delta=1e-12)
        self.assertAlmostEqual(segs_tri[1].acc, -d, delta=1e-12)
        self.assertAlmostEqual(segs_tri[-1].end - 5.0, expected_total, delta=1e-9)

        # 2. Long trapezoidal leg with cruise: 1200 m in 120 s.
        long_path = Path([[0.0, 0.0], [1200.0 / METERS_PER_DEGREE, 0.0]], geodesic=False)
        trap = Motion.for_leg(long_path, long_path, allotted_s=120.0, profile=profile)
        expected_cruise = min(
            v_max,
            2.0 * long_path.length / (120.0 + sqrt(120.0 * 120.0 - 4.0 * kappa * long_path.length)),
        )
        t1 = expected_cruise / a
        t2 = t1 + (long_path.length - kappa * expected_cruise**2) / expected_cruise
        total_trap = t2 + expected_cruise / d
        self.assertFalse(trap.is_triangular)
        self.assertAlmostEqual(trap.cruise, expected_cruise, delta=1e-9)
        self.assertAlmostEqual(trap.accel_time, t1, delta=1e-9)
        self.assertAlmostEqual(trap.decel_start, t2, delta=1e-9)
        self.assertAlmostEqual(trap.duration, total_trap, delta=1e-9)
        self.assertAlmostEqual(total_trap, 120.0, delta=1e-9)

        for t in (0.0, 0.5 * t1, t1, 0.5 * (t1 + t2), t2, 0.5 * (t2 + total_trap), total_trap):
            dist, spd = trap.distance_speed(t)
            if t <= t1:
                exp_s, exp_v = 0.5 * a * t * t, a * t
            elif t <= t2:
                exp_s, exp_v = 0.5 * a * t1 * t1 + expected_cruise * (t - t1), expected_cruise
            else:
                rem = total_trap - t
                exp_s, exp_v = long_path.length - 0.5 * d * rem * rem, d * rem
            self.assertAlmostEqual(dist, exp_s, delta=1e-9)
            self.assertAlmostEqual(spd, exp_v, delta=1e-9)
            self.assertAlmostEqual(trap.reaches(dist), t, delta=1e-9)

        segs_trap = drive_smooth(0.0, trap, [], {})
        self.assertEqual(len(segs_trap), 3)
        self.assertAlmostEqual(segs_trap[0].end, t1, delta=1e-9)
        self.assertAlmostEqual(segs_trap[1].end, t2, delta=1e-9)
        self.assertAlmostEqual(segs_trap[2].end, total_trap, delta=1e-9)

        # 3. Tight schedule caps cruise at max_speed_m_s and yields observable lateness.
        tight = Motion.for_leg(long_path, long_path, allotted_s=50.0, profile=profile)
        self.assertAlmostEqual(tight.cruise, v_max, delta=1e-9)
        self.assertGreater(tight.duration, 50.0)
        self.assertAlmostEqual(tight.duration, long_path.length / v_max + kappa * v_max, delta=1e-9)

    def test_motion_profile_config_validation_hidden_from_truth_and_roundtrip(self):
        req = straight_request(length_m=600.0, allotted_s=45.0, sample_interval_s=1.0)
        req["config"]["scenario"] = [
            {
                "vehicle_id": "*",
                "kind": "motion_profile",
                "start_at": stamp(0),
                "end_at": stamp(1),
                "parameters": {"acceleration_m_s2": 0.5, "deceleration_m_s2": 2.0, "max_speed_m_s": 10.0},
            },
            {
                "vehicle_id": "bus-01",
                "kind": "motion_profile",
                "start_at": stamp(0),
                "end_at": stamp(1),
                "parameters": {"max_speed_m_s": 12.0},
            },
        ]
        check_schema("SimulationInput", req)
        res = simulate(req)
        check_schema("SimulationResult", res)

        # Config event must NOT appear in executed_events.
        self.assertEqual(res["ground_truth"][0]["executed_events"], [])

        obs = analysis_input(req["plans"][0], res["deliveries"])["observations"]
        speeds_kmh = [o["speed_kmh"] for o in obs]
        # accel=0.5 m/s^2 => +1.8 km/h per second at start.
        self.assertAlmostEqual(speeds_kmh[1], 1.8, delta=1e-5)
        self.assertAlmostEqual(speeds_kmh[2], 3.6, delta=1e-5)
        # Speed capped at bus-01 override 12 m/s = 43.2 km/h (tight 45s schedule causes lateness).
        self.assertLessEqual(max(speeds_kmh), 43.2 + 1e-6)
        self.assertGreater(max(speeds_kmh), 36.0)
        self.assertGreater(
            datetime.fromisoformat(res["ground_truth"][0]["positions"][-1]["model_at"]),
            datetime.fromisoformat(req["plans"][0]["stops"][-1]["arrival_at"]),
        )

        # Restored from serialized SimulationInput JSON yields identical result.
        restored = json.loads(json.dumps(req))
        self.assertEqual(simulate(restored), res)

        # Reject motion_profile in sim-engine-1.
        v1_req = deepcopy(req)
        v1_req["config"]["inputs"]["simulator"] = REVISION
        with self.assertRaises(ValueError):
            simulate(v1_req)

        # Reject invalid/non-positive values in both MotionProfile and scenario config.
        for bad in (0, -1.0, float("nan"), float("inf"), True, "2.0"):
            with self.assertRaises(ValueError):
                MotionProfile(acceleration_m_s2=bad)  # type: ignore[arg-type]
            bad_req = deepcopy(req)
            bad_req["config"]["scenario"][0]["parameters"]["deceleration_m_s2"] = bad
            with self.assertRaises(ValueError):
                simulate(bad_req)

        # Reject invalid traffic.stop_go values and stop_go on sim-engine-1.
        for bad_sg in (
            {"move_s": 0, "stop_s": 5},
            {"move_s": 5, "stop_s": -1},
            "invalid",
        ):
            bad_req = straight_request()
            bad_req["config"]["scenario"] = [
                {
                    "vehicle_id": "bus-01",
                    "kind": "traffic",
                    "start_at": stamp(10),
                    "end_at": stamp(30),
                    "parameters": {"trip_id": "trip-motion-1", "speed_factor": 0.5, "stop_go": bad_sg},
                }
            ]
            with self.assertRaises(ValueError):
                simulate(bad_req)
        v1_sg = straight_request(simulator=REVISION)
        v1_sg["config"]["scenario"] = [
            {
                "vehicle_id": "bus-01",
                "kind": "traffic",
                "start_at": stamp(10),
                "end_at": stamp(30),
                "parameters": {"trip_id": "trip-motion-1", "speed_factor": 0.5, "stop_go": {"move_s": 5, "stop_s": 5}},
            }
        ]
        with self.assertRaises(ValueError):
            simulate(v1_sg)

    def test_legacy_v1_vs_smooth_v2_on_surgut_input_jam_and_short_jam(self):
        base = json.loads(SURGUT_V1.read_text(encoding="utf-8"))
        plan = base["plans"][0]
        jam = {
            "kind": "traffic",
            "vehicle_id": "bus-01",
            "start_at": "2026-11-28T08:00:32Z",
            "end_at": "2026-11-28T08:00:42Z",
            "parameters": {"trip_id": "surgut-01", "speed_factor": 0.25},
        }

        # Legacy sim-engine-1: instantaneous drop 22.05 -> 5.51 km/h at 08:00:32 and jump back at 08:00:42.
        v1_req = deepcopy(base)
        v1_req["config"]["sample_interval_s"] = 1
        v1_req["config"]["scenario"] = [jam]
        v1_res = simulate(v1_req)
        v1_obs = {o["measured_at"]: o["speed_kmh"] for o in analysis_input(plan, v1_res["deliveries"])["observations"]}
        self.assertAlmostEqual(v1_obs["2026-11-28T08:00:31Z"], 22.05, delta=0.01)
        self.assertAlmostEqual(v1_obs["2026-11-28T08:00:32Z"], 5.51, delta=0.01)
        self.assertAlmostEqual(v1_obs["2026-11-28T08:00:41Z"], 5.51, delta=0.01)
        self.assertAlmostEqual(v1_obs["2026-11-28T08:00:42Z"], 22.05, delta=0.01)

        # sim-engine-2: smooth deceleration on entry, slow cruise, smooth acceleration on exit.
        v2_req = deepcopy(v1_req)
        v2_req["config"]["inputs"]["simulator"] = ENGINE_V2
        v2_res = simulate(v2_req)
        v2_obs = {o["measured_at"]: o["speed_kmh"] for o in analysis_input(plan, v2_res["deliveries"])["observations"]}
        cruise_kmh = v2_obs["2026-11-28T08:00:31Z"]
        self.assertAlmostEqual(v2_obs["2026-11-28T08:00:32Z"], cruise_kmh, delta=0.01)
        # Smooth -1 m/s^2 = -3.6 km/h per second for 08:00:33..08:00:36.
        for s in range(33, 37):
            prev = v2_obs[f"2026-11-28T08:00:{s - 1:02d}Z"]
            curr = v2_obs[f"2026-11-28T08:00:{s:02d}Z"]
            self.assertAlmostEqual(prev - curr, 3.6, delta=0.01)
        self.assertAlmostEqual(v2_obs["2026-11-28T08:00:40Z"], cruise_kmh * 0.25, delta=0.01)
        self.assertAlmostEqual(v2_obs["2026-11-28T08:00:42Z"], cruise_kmh * 0.25, delta=0.01)
        self.assertAlmostEqual(v2_obs["2026-11-28T08:00:43Z"], cruise_kmh * 0.25 + 3.6, delta=0.01)

        # Short jam (2 seconds: 08:00:32..08:00:34): partial deceleration then smooth turnaround without overshoot.
        short_req = deepcopy(v2_req)
        short_req["config"]["scenario"] = [jam | {"end_at": "2026-11-28T08:00:34Z"}]
        short_res = simulate(short_req)
        short_obs = {
            o["measured_at"]: o["speed_kmh"] for o in analysis_input(plan, short_res["deliveries"])["observations"]
        }
        self.assertAlmostEqual(short_obs["2026-11-28T08:00:33Z"], cruise_kmh - 3.6, delta=0.01)
        self.assertAlmostEqual(short_obs["2026-11-28T08:00:34Z"], cruise_kmh - 7.2, delta=0.01)
        self.assertGreater(short_obs["2026-11-28T08:00:34Z"], cruise_kmh * 0.25)
        self.assertAlmostEqual(short_obs["2026-11-28T08:00:35Z"], cruise_kmh - 3.6, delta=0.01)
        self.assertAlmostEqual(short_obs["2026-11-28T08:00:36Z"], cruise_kmh, delta=0.01)
        self.assertTrue(all(spd <= cruise_kmh + 1e-5 for spd in short_obs.values()))

    def test_surgut_demo_two_jam_profiles_plus_dwell_and_breakdown(self):
        base = json.loads(SURGUT_DEMO.read_text(encoding="utf-8"))
        plan = base["plans"][0]  # surgut-demo-10-01 on bus-01, leg 0: 08:00:10..08:06:26, stop 1 dwell 08:06:26..08:06:36

        # Profile A: smooth slow-cruise jam on leg 0 + breakdown later on leg 1.
        req_a = deepcopy(base)
        req_a["config"]["sample_interval_s"] = 1
        req_a["config"]["scenario"].extend(
            [
                {
                    "vehicle_id": "bus-01",
                    "kind": "traffic",
                    "start_at": "2026-11-28T08:01:00+05:00",
                    "end_at": "2026-11-28T08:02:00+05:00",
                    "parameters": {"trip_id": "surgut-demo-10-01", "speed_factor": 0.35},
                },
                {
                    "vehicle_id": "bus-01",
                    "kind": "breakdown",
                    "start_at": "2026-11-28T08:07:30+05:00",
                    "end_at": "2026-11-28T08:08:00+05:00",
                    "parameters": {"trip_id": "surgut-demo-10-01"},
                },
            ]
        )
        check_schema("SimulationInput", req_a)
        res_a = simulate(req_a)
        check_schema("SimulationResult", res_a)
        gt_a = next(g for g in res_a["ground_truth"] if g["trip_id"] == "surgut-demo-10-01")
        obs_a = {
            datetime.fromisoformat(o["measured_at"]): o
            for o in analysis_input(plan, res_a["deliveries"])["observations"]
        }

        # Verify smooth entry, steady 0.35 * cruise plateau, and smooth exit.
        t_enter = datetime.fromisoformat("2026-11-28T08:01:00+05:00")
        t_mid = datetime.fromisoformat("2026-11-28T08:01:30+05:00")
        t_exit = datetime.fromisoformat("2026-11-28T08:02:00+05:00")
        free_kmh = obs_a[t_enter]["speed_kmh"]
        self.assertGreater(free_kmh, 30.0)
        self.assertGreater(obs_a[t_enter + timedelta(seconds=2)]["speed_kmh"], obs_a[t_mid]["speed_kmh"])
        self.assertAlmostEqual(obs_a[t_mid]["speed_kmh"], free_kmh * 0.35, delta=0.02)
        self.assertAlmostEqual(obs_a[t_exit]["speed_kmh"], free_kmh * 0.35, delta=0.02)
        self.assertAlmostEqual(obs_a[t_exit + timedelta(seconds=2)]["speed_kmh"], free_kmh * 0.35 + 7.2, delta=0.05)

        # Verify stop 1 dwell (10s stationary at stop 1) is distinct from breakdown on leg 1.
        pos_a = {datetime.fromisoformat(p["model_at"]): p["position"] for p in gt_a["positions"]}
        dwell_times = sorted(
            ts for ts, o in obs_a.items()
            if datetime.fromisoformat("2026-11-28T08:06:26+05:00") <= ts < datetime.fromisoformat("2026-11-28T08:07:25+05:00")
            and o["speed_kmh"] == 0
        )
        self.assertGreaterEqual(len(dwell_times), 9)

        # Breakdown holds v = 0 with continuous position over [08:07:30, 08:08:00) and resumes smoothly at +1 m/s^2.
        bd_start = datetime.fromisoformat("2026-11-28T08:07:30+05:00")
        bd_end = datetime.fromisoformat("2026-11-28T08:08:00+05:00")
        bd_pos = pos_a[bd_start]
        self.assertEqual(pos_a[bd_end], bd_pos)
        for sec in range(0, 30):
            o = obs_a[bd_start + timedelta(seconds=sec)]
            self.assertEqual(o["speed_kmh"], 0)
            self.assertEqual(o["position"], bd_pos)
        self.assertAlmostEqual(obs_a[bd_end + timedelta(seconds=1)]["speed_kmh"], 3.6, delta=0.01)
        self.assertAlmostEqual(obs_a[bd_end + timedelta(seconds=2)]["speed_kmh"], 7.2, delta=0.01)
        self.assertEqual(
            [(e["kind"], datetime.fromisoformat(e["start_at"]), datetime.fromisoformat(e["end_at"])) for e in gt_a["executed_events"]],
            [
                ("traffic", datetime.fromisoformat("2026-11-28T08:01:00+05:00"), datetime.fromisoformat("2026-11-28T08:02:00+05:00")),
                ("breakdown", datetime.fromisoformat("2026-11-28T08:07:30+05:00"), datetime.fromisoformat("2026-11-28T08:08:00+05:00")),
            ],
        )

        # Profile B: stop-and-go jam on leg 0 with asymmetric profile.
        req_b = deepcopy(base)
        req_b["config"]["sample_interval_s"] = 1
        req_b["config"]["scenario"].extend(
            [
                {
                    "vehicle_id": "bus-01",
                    "kind": "motion_profile",
                    "start_at": req_b["config"]["model_start_at"],
                    "end_at": "2026-11-28T09:00:00+05:00",
                    "parameters": {"trip_id": "surgut-demo-10-01", "acceleration_m_s2": 0.8, "deceleration_m_s2": 1.2, "max_speed_m_s": 12.0},
                },
                {
                    "vehicle_id": "bus-01",
                    "kind": "traffic",
                    "start_at": "2026-11-28T08:01:00+05:00",
                    "end_at": "2026-11-28T08:02:30+05:00",
                    "parameters": {
                        "trip_id": "surgut-demo-10-01",
                        "speed_factor": 0.4,
                        "stop_go": {"move_s": 12.0, "stop_s": 10.0},
                    },
                },
            ]
        )
        check_schema("SimulationInput", req_b)
        res_b = simulate(req_b)
        check_schema("SimulationResult", res_b)
        gt_b = next(g for g in res_b["ground_truth"] if g["trip_id"] == "surgut-demo-10-01")
        self.assertEqual([e["kind"] for e in gt_b["executed_events"]], ["traffic"])

        obs_b = {
            datetime.fromisoformat(o["measured_at"]): o
            for o in analysis_input(plan, res_b["deliveries"])["observations"]
        }
        jam_start = datetime.fromisoformat("2026-11-28T08:01:00+05:00")
        jam_speeds = [obs_b[jam_start + timedelta(seconds=s)]["speed_kmh"] for s in range(91)]
        # Full stops (speed == 0) occur across multiple cycles, alternating with slow-move peaks <= 0.4 * free_cruise.
        zero_count = sum(1 for spd in jam_speeds if spd == 0.0)
        self.assertGreaterEqual(zero_count, 10)
        self.assertGreater(max(jam_speeds[15:]), 5.0)
        # Acceleration/deceleration limits respected everywhere across all 1s samples.
        sorted_obs = [obs_b[t] for t in sorted(obs_b)]
        for prev_o, curr_o in zip(sorted_obs, sorted_obs[1:]):
            dv = (curr_o["speed_kmh"] - prev_o["speed_kmh"]) / 3.6
            self.assertLessEqual(dv, 0.8 + 1e-5)
            self.assertGreaterEqual(dv, -1.2 - 1e-5)

    def test_overlapping_traffic_and_breakdown_across_leg_boundary(self):
        req = simulation_input()
        req["config"]["inputs"]["simulator"] = ENGINE_V2
        req["config"]["model_start_at"] = stamp(0)
        req["config"]["sample_interval_s"] = 1.0
        req["config"]["vehicle_count"] = 1
        p0 = [73.40, 61.25]
        p1 = [73.40 + 300.0 / (METERS_PER_DEGREE * 0.4809887), 61.25]
        p2 = [73.40 + 700.0 / (METERS_PER_DEGREE * 0.4809887), 61.25]
        req["cartography"]["roads"] = [
            {"road_id": "r1", "from_node": "A", "to_node": "B", "coordinates": [p0, p1]},
            {"road_id": "r2", "from_node": "B", "to_node": "C", "coordinates": [p1, p2]},
        ]
        req["plans"] = [
            {
                "trip_id": "trip-boundary",
                "route_id": "r-b",
                "city_id": req["cartography"]["city_id"],
                "revision": "rev-1",
                "road_ids": ["r1", "r2"],
                "coordinates": [p0, p1, p2],
                "stops": [
                    {"stop_id": "S0", "name": "S0", "position": p0, "arrival_at": stamp(0), "departure_at": stamp(0)},
                    {"stop_id": "S1", "name": "S1", "position": p1, "arrival_at": stamp(40), "departure_at": stamp(45)},
                    {"stop_id": "S2", "name": "S2", "position": p2, "arrival_at": stamp(90), "departure_at": stamp(90)},
                ],
            }
        ]
        # Traffic spans across leg 0 end, stop 1 dwell, and leg 1 start; breakdown overlaps leg 1 start.
        req["config"]["scenario"] = [
            {
                "vehicle_id": "bus-01",
                "kind": "traffic",
                "start_at": stamp(20),
                "end_at": stamp(75),
                "parameters": {"trip_id": "trip-boundary", "speed_factor": 0.4},
            },
            {
                "vehicle_id": "bus-01",
                "kind": "breakdown",
                "start_at": stamp(48),
                "end_at": stamp(62),
                "parameters": {"trip_id": "trip-boundary"},
            },
        ]
        res = simulate(req)
        gt = res["ground_truth"][0]
        obs = analysis_input(req["plans"][0], res["deliveries"])["observations"]
        # Zero position jumps across 1s samples (step distance <= v_max * 1s = 12 m).
        for o1, o2 in zip(obs, obs[1:]):
            dlon = (o2["position"][0] - o1["position"][0]) * METERS_PER_DEGREE * 0.4809887
            self.assertGreaterEqual(dlon, -1e-5)
            self.assertLessEqual(dlon, 12.0 + 1e-4)

        events = gt["executed_events"]
        # Traffic on leg 0 [20, leg0_end), breakdown on [48, 62) or from leg 1 start, then traffic [62, 75).
        kinds = [e["kind"] for e in events]
        self.assertIn("breakdown", kinds)
        self.assertGreaterEqual(kinds.count("traffic"), 2)
        bd = next(e for e in events if e["kind"] == "breakdown")
        self.assertEqual(bd["end_at"], stamp(62))
        for e1, e2 in zip(events, events[1:]):
            self.assertLessEqual(datetime.fromisoformat(e1["end_at"]), datetime.fromisoformat(e2["start_at"]))

    def test_tight_schedule_compliance_on_synthetic_rnis_and_sampling_invariance_and_consecutive_trips(self):
        # 1. Synthetic RNIS #2 and #5-scale tight schedule speed-limit compliance.
        with TemporaryDirectory() as tmp:
            routes_file = FsPath(tmp) / "routes.json"
            routes_file.write_text(json.dumps(_synthetic_routes_json()), encoding="utf-8")

            rnis2, _ = build_rnis_input(routes_file, city="priobie")
            # Make leg schedule impossibly tight (10s for ~300m leg) and cap speed at 9 m/s (32.4 km/h).
            rnis2_dep = datetime.fromisoformat(rnis2["plans"][0]["stops"][0]["departure_at"])
            rnis2["plans"][0]["stops"][1]["arrival_at"] = (rnis2_dep + timedelta(seconds=10)).isoformat()
            rnis2["plans"][0]["stops"][1]["departure_at"] = rnis2["plans"][0]["stops"][1]["arrival_at"]
            rnis2["config"]["sample_interval_s"] = 1
            rnis2["config"]["scenario"].append(
                {
                    "vehicle_id": "*",
                    "kind": "motion_profile",
                    "start_at": rnis2["config"]["model_start_at"],
                    "end_at": "2026-11-28T10:00:00+05:00",
                    "parameters": {"acceleration_m_s2": 1.2, "deceleration_m_s2": 1.5, "max_speed_m_s": 9.0},
                }
            )
            res2 = simulate(rnis2)
            obs2 = analysis_input(rnis2["plans"][0], res2["deliveries"])["observations"]
            self.assertLessEqual(max(o["speed_kmh"] for o in obs2), 9.0 * 3.6 + 1e-5)
            gt2 = next(g for g in res2["ground_truth"] if g["trip_id"] == rnis2["plans"][0]["trip_id"])
            self.assertGreater(
                datetime.fromisoformat(gt2["positions"][-1]["model_at"]),
                datetime.fromisoformat(rnis2["plans"][0]["stops"][1]["arrival_at"]),
            )

            # Long #5-scale trip with tight schedule + asymmetric profile.
            rnis5, _ = build_rnis_input(routes_file, city="megion")
            rnis5["config"]["sample_interval_s"] = 5
            rnis5["config"]["scenario"].append(
                {
                    "vehicle_id": "*",
                    "kind": "motion_profile",
                    "start_at": rnis5["config"]["model_start_at"],
                    "end_at": "2026-11-28T18:00:00+05:00",
                    "parameters": {"acceleration_m_s2": 0.9, "deceleration_m_s2": 1.4, "max_speed_m_s": 11.0},
                }
            )
            # Compress first leg of #5 to 30 seconds (impossible at 11 m/s).
            t0_dep = datetime.fromisoformat(rnis5["plans"][0]["stops"][0]["departure_at"])
            rnis5["plans"][0]["stops"][1]["arrival_at"] = (t0_dep + timedelta(seconds=30)).isoformat()
            rnis5["plans"][0]["stops"][1]["departure_at"] = (t0_dep + timedelta(seconds=30)).isoformat()
            res5 = simulate(rnis5)
            obs5 = analysis_input(rnis5["plans"][0], res5["deliveries"])["observations"]
            self.assertLessEqual(max(o["speed_kmh"] for o in obs5), 11.0 * 3.6 + 1e-5)

        # 2. GPS sampling interval invariance (1 s vs 5 s vs 10 s) + consecutive trip delay propagation.
        base = straight_request(length_m=1200.0, allotted_s=120.0, dwell_start_s=5.0, dwell_end_s=10.0)
        p0, p1 = base["cartography"]["roads"][0]["coordinates"]
        base["cartography"]["roads"].append({"road_id": "r-back", "from_node": "N1", "to_node": "N0", "coordinates": [p1, p0]})
        base["plans"].append(
            {
                "trip_id": "trip-motion-2",
                "route_id": "route-motion",
                "city_id": base["cartography"]["city_id"],
                "revision": "rev-1",
                "road_ids": ["r-back"],
                "coordinates": [p1, p0],
                "stops": [
                    {"stop_id": "S1", "name": "End", "position": p1, "arrival_at": stamp(200), "departure_at": stamp(210)},
                    {"stop_id": "S0", "name": "Start", "position": p0, "arrival_at": stamp(330), "departure_at": stamp(330)},
                ],
            }
        )
        base["config"]["scenario"] = [
            {
                "vehicle_id": "bus-01",
                "kind": "motion_profile",
                "start_at": stamp(0),
                "end_at": stamp(500),
                "parameters": {"acceleration_m_s2": 0.8, "deceleration_m_s2": 1.3, "max_speed_m_s": 11.0},
            },
            {
                "vehicle_id": "bus-01",
                "kind": "traffic",
                "start_at": stamp(20),
                "end_at": stamp(140),
                "parameters": {"trip_id": "trip-motion-1", "speed_factor": 0.4, "stop_go": {"move_s": 10.0, "stop_s": 8.0}},
            },
            {
                "vehicle_id": "bus-01",
                "kind": "breakdown",
                "start_at": stamp(90),
                "end_at": stamp(135),
                "parameters": {"trip_id": "trip-motion-1"},
            },
        ]

        runs = {}
        for interval in (1, 5, 10):
            r = deepcopy(base)
            r["config"]["sample_interval_s"] = interval
            runs[interval] = simulate(r)

        # Consecutive trip delay propagation: trip-1 finishes after 200s, pushing trip-2 arrival & departure.
        gt1 = next(g for g in runs[1]["ground_truth"] if g["trip_id"] == "trip-motion-1")
        gt2 = next(g for g in runs[1]["ground_truth"] if g["trip_id"] == "trip-motion-2")
        trip1_end = gt1["positions"][-1]["model_at"]
        self.assertGreater(datetime.fromisoformat(trip1_end), datetime.fromisoformat(stamp(200)))
        self.assertEqual(gt2["positions"][0]["model_at"], trip1_end)
        # Trip 2 has 10s dwell at its first stop, so actual departure = ready + 10s.
        gt2_times = [datetime.fromisoformat(p["model_at"]) for p in gt2["positions"]]
        ready_dt = datetime.fromisoformat(trip1_end)
        depart_dt = ready_dt + timedelta(seconds=10)
        self.assertIn(depart_dt, gt2_times)
        obs2_t1 = {
            datetime.fromisoformat(o["measured_at"]): o
            for o in analysis_input(base["plans"][1], runs[1]["deliveries"])["observations"]
        }
        dwell_obs = [o for ts, o in obs2_t1.items() if ready_dt <= ts <= depart_dt]
        moving_obs = [o for ts, o in obs2_t1.items() if ts > depart_dt]
        self.assertTrue(dwell_obs and all(o["speed_kmh"] == 0 for o in dwell_obs))
        self.assertTrue(moving_obs and moving_obs[0]["speed_kmh"] > 0)

        # GPS sampling invariance at common 10 s timestamps and identical executed_events.
        for interval in (5, 10):
            self.assertEqual(runs[interval]["ground_truth"][0]["executed_events"], gt1["executed_events"])
            self.assertEqual(runs[interval]["ground_truth"][1]["executed_events"], gt2["executed_events"])
        obs_by_interval = {
            interval: {
                (p["observation"]["trip_id"], p["observation"]["measured_at"]): (
                    p["observation"]["position"],
                    p["observation"]["speed_kmh"],
                    p["observation"]["heading_deg"],
                )
                for p in runs[interval]["deliveries"]
            }
            for interval in (1, 5, 10)
        }
        common_10 = set(obs_by_interval[10])
        self.assertTrue(common_10.issubset(obs_by_interval[5]))
        self.assertTrue(common_10.issubset(obs_by_interval[1]))
        for key in common_10:
            self.assertEqual(obs_by_interval[1][key], obs_by_interval[10][key])
            self.assertEqual(obs_by_interval[5][key], obs_by_interval[10][key])
