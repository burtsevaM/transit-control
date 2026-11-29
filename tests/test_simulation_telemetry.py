import json
import subprocess
import sys
import unittest
from copy import deepcopy
from datetime import datetime, timedelta
from math import hypot
from pathlib import Path
from tempfile import TemporaryDirectory

from backend.analysis.deviations import detect_route_deviations
from backend.analysis.stop_visits import analyze_stop_visits
from backend.analysis.verdict import analyze_trip
from backend.simulation import simulate
from backend.simulation.engine import ENGINE_V2, REVISION
from backend.simulation.geometry import METERS_PER_DEGREE
from backend.simulation.rnis import build_rnis_input
from contracts.fixtures import analysis_input, simulation_input
from tests.test_foundation import ROOT, check_schema
from tests.test_simulation_rnis_surgut import _synthetic_routes_json

ORIGIN = datetime.fromisoformat("2026-11-28T08:00:00Z")
SURGUT_DEMO = ROOT / "data/simulation/surgut-demo-input.json"
CASE2_ZIP_CANDIDATES = (
    ROOT / "data/generated/sim-surgut-pack/data/case2-data.zip",
)


def _stamp(seconds: float) -> str:
    return (ORIGIN + timedelta(seconds=seconds)).isoformat().replace("+00:00", "Z")


def _straight_request(*, simulator: str = ENGINE_V2, sample_interval_s: float = 10, dwell_s: float = 10) -> dict:
    """Create a minimal 3-stop straight eastbound SimulationInput starting at ORIGIN."""
    req = simulation_input()
    config, plan = req["config"], req["plans"][0]
    config["model_start_at"] = _stamp(0)
    config["sample_interval_s"] = sample_interval_s
    config["inputs"]["simulator"] = simulator
    config["scenario"] = []

    p0 = [73.400, 61.250]
    p1 = [73.400 + 400 / (METERS_PER_DEGREE * 0.480988), 61.250]
    p2 = [73.400 + 800 / (METERS_PER_DEGREE * 0.480988), 61.250]
    req["cartography"]["roads"] = [
        {"road_id": "r1", "from_node": "A", "to_node": "B", "coordinates": [p0, p1]},
        {"road_id": "r2", "from_node": "B", "to_node": "C", "coordinates": [p1, p2]},
    ]
    plan["road_ids"] = ["r1", "r2"]
    plan["coordinates"] = [p0, p1, p2]
    plan["stops"] = [
        {"stop_id": "S0", "name": "Start", "position": p0, "arrival_at": _stamp(0), "departure_at": _stamp(dwell_s)},
        {"stop_id": "S1", "name": "Mid", "position": p1, "arrival_at": _stamp(dwell_s + 50), "departure_at": _stamp(dwell_s * 2 + 50)},
        {"stop_id": "S2", "name": "End", "position": p2, "arrival_at": _stamp(dwell_s * 2 + 100), "departure_at": _stamp(dwell_s * 3 + 100)},
    ]
    return req


def _event(kind: str, start: float, end: float, *, vehicle_id: str = "bus-01", **parameters) -> dict:
    return {
        "kind": kind,
        "vehicle_id": vehicle_id,
        "start_at": _stamp(start),
        "end_at": _stamp(end),
        "parameters": parameters,
    }


def _by_measured(deliveries: list[dict], trip_id: str = "trip-01") -> dict[str, dict]:
    return {
        row["observation"]["measured_at"]: row["observation"]
        for row in deliveries
        if row["observation"]["trip_id"] == trip_id
    }


def _run_analysis_cli(*args: str) -> dict:
    out = subprocess.check_output([sys.executable, "-m", "backend.analysis", *args], cwd=ROOT)
    return json.loads(out)


class SimulationTelemetryTest(unittest.TestCase):
    def test_v1_legacy_behavior_and_rejects_v2_only_features(self):
        req = _straight_request(simulator=REVISION, sample_interval_s=10, dwell_s=10)
        req["config"]["scenario"] = [
            _event("gps_noise", 0, 70, trip_id="trip-01", sigma_m=5),
            _event("gps_loss", 20, 50, trip_id="trip-01"),
            _event("gps_spoof", 80, 81, trip_id="trip-01", position=[73.45, 61.26]),
        ]
        res = simulate(req)
        obs = _by_measured(res["deliveries"])
        # v1 bridges gps_loss into a single [first, last] executed span without observation_ids.
        noise_ev = next(e for e in res["ground_truth"][0]["executed_events"] if e["kind"] == "gps_noise")
        self.assertEqual((noise_ev["start_at"], noise_ev["end_at"]), (_stamp(0), _stamp(60)))
        self.assertNotIn("observation_ids", noise_ev["parameters"])
        # v1 keeps kinematic speed/heading on gps_spoof, and accuracy_m=null without gps_noise.
        self.assertGreater(obs[_stamp(80)]["speed_kmh"], 0.0)
        self.assertIsNotNone(obs[_stamp(80)]["heading_deg"])
        plain = simulate(_straight_request(simulator=REVISION))
        self.assertTrue(all(d["observation"]["accuracy_m"] is None for d in plain["deliveries"]))

        for bad_ev in (
            _event("telemetry_profile", 0, 100, vehicle_id="*", default_accuracy_m=5.0),
            _event("gps_drift", 0, 50, trip_id="trip-01", sigma_m=5, tau_s=30),
            _event("delivery_outage", 0, 30, trip_id="trip-01"),
            _event("gps_noise", 0, 20, trip_id="trip-01", sigma_m=5, reported_accuracy_m=8),
            _event("gps_spoof", 0, 20, trip_id="trip-01", position=[73.45, 61.26], speed_kmh=0.0),
            _event("gps_outlier", 0, 20, trip_id="trip-01", east_m=50, north_m=0, heading_deg=90),
        ):
            bad_req = _straight_request(simulator=REVISION)
            bad_req["config"]["scenario"] = [bad_ev]
            with self.subTest(kind=bad_ev["kind"]), self.assertRaises(ValueError):
                simulate(bad_req)

    def test_v2_telemetry_profile_not_emitted_and_adaptive_5s_30s_sampling(self):
        # 60s dwell at start [0, 60], moving [60, ~120], 60s breakdown [90, 150], ...
        req = _straight_request(simulator=ENGINE_V2, sample_interval_s=10, dwell_s=60)
        req["config"]["scenario"] = [
            _event("telemetry_profile", 0, 500, vehicle_id="*", moving_interval_s=5, stopped_interval_s=30, default_accuracy_m=5.0),
            _event("breakdown", 90, 150, trip_id="trip-01"),
        ]
        res = simulate(req)
        check_schema("SimulationResult", res)
        gt = res["ground_truth"][0]
        # telemetry_profile is config-only and never emitted to GroundTruth.executed_events.
        self.assertEqual([e["kind"] for e in gt["executed_events"]], ["breakdown"])

        times = [
            round((datetime.fromisoformat(d["observation"]["measured_at"]) - ORIGIN).total_seconds())
            for d in res["deliveries"]
        ]
        # Start dwell [0, 60): 30s intervals -> 0, 30; moving [60, 90): 5s intervals -> 60, 65, ..., 85;
        # breakdown [90, 150): 30s intervals -> 90, 120; resuming at 150: 5s intervals -> 150, 155, ...
        self.assertEqual(times[:2], [0, 30])
        self.assertEqual(times[2:8], [60, 65, 70, 75, 80, 85])
        self.assertEqual(times[8:10], [90, 120])
        self.assertEqual(times[10:12], [150, 155])

        # Multi-trip handoff on the same bus produces no duplicate (vehicle_id, measured_at).
        two_trips = _straight_request(simulator=ENGINE_V2, sample_interval_s=10, dwell_s=30)
        p2 = deepcopy(two_trips["plans"][0])
        p2["trip_id"] = "trip-02"
        offset_s = 190
        p2["road_ids"] = ["r1", "r2"]
        # Re-use closed loop return by extending cartography for a seamless second trip.
        c0, c1, c2 = two_trips["plans"][0]["coordinates"]
        two_trips["cartography"]["roads"].append({"road_id": "r_back", "from_node": "C", "to_node": "A", "coordinates": [c2, c0]})
        p2["road_ids"] = ["r_back"]
        p2["coordinates"] = [c2, c0]
        p2["stops"] = [
            {"stop_id": "S2", "name": "End", "position": c2, "arrival_at": _stamp(offset_s), "departure_at": _stamp(offset_s + 30)},
            {"stop_id": "S0", "name": "Start", "position": c0, "arrival_at": _stamp(offset_s + 100), "departure_at": _stamp(offset_s + 130)},
        ]
        two_trips["plans"].append(p2)
        two_trips["config"]["scenario"] = [
            _event("telemetry_profile", 0, 600, vehicle_id="bus-01", moving_interval_s=5, stopped_interval_s=30),
        ]
        res2 = simulate(two_trips)
        keys = [(d["observation"]["vehicle_id"], d["observation"]["measured_at"]) for d in res2["deliveries"]]
        self.assertEqual(len(keys), len(set(keys)))

        for bad_params in (
            {"moving_interval_s": 0},
            {"stopped_interval_s": -5},
            {"default_accuracy_m": -1},
        ):
            bad_req = _straight_request(simulator=ENGINE_V2)
            bad_req["config"]["scenario"] = [_event("telemetry_profile", 0, 100, vehicle_id="*", **bad_params)]
            with self.subTest(bad_params=bad_params), self.assertRaises(ValueError):
                simulate(bad_req)

    def test_v2_reported_accuracy_and_hypot_combination(self):
        req = _straight_request(simulator=ENGINE_V2, sample_interval_s=10, dwell_s=10)
        req["config"]["scenario"] = [
            _event("telemetry_profile", 0, 200, vehicle_id="*", default_accuracy_m=3.0),
            _event("gps_noise", 10, 21, trip_id="trip-01", sigma_m=0.0, reported_accuracy_m=4.0),
            _event("gps_drift", 20, 21, trip_id="trip-01", sigma_m=0.0, tau_s=30.0, reported_accuracy_m=12.0),
        ]
        obs = _by_measured(simulate(req)["deliveries"])
        self.assertEqual(obs[_stamp(0)]["accuracy_m"], 3.0)
        self.assertAlmostEqual(obs[_stamp(10)]["accuracy_m"], 5.0)
        self.assertAlmostEqual(obs[_stamp(20)]["accuracy_m"], 13.0)  # hypot(3, 4, 12) = 13

        # reported_accuracy_m on gps_noise is distinct from Gaussian sigma_m.
        req_distinct = _straight_request(simulator=ENGINE_V2)
        req_distinct["config"]["scenario"] = [
            _event("gps_noise", 0, 30, trip_id="trip-01", sigma_m=2.0, reported_accuracy_m=18.5),
        ]
        obs_distinct = _by_measured(simulate(req_distinct)["deliveries"])
        self.assertEqual(obs_distinct[_stamp(10)]["accuracy_m"], 18.5)

        del req_distinct["config"]["scenario"][0]["parameters"]["reported_accuracy_m"]
        req_distinct["config"]["scenario"].append(_event("gps_drift", 0, 30, trip_id="trip-01", sigma_m=6, tau_s=30))
        self.assertIsNone(_by_measured(simulate(req_distinct)["deliveries"])[_stamp(10)]["accuracy_m"])
        req_distinct["config"]["scenario"].append(_event("telemetry_profile", 0, 200, vehicle_id="*", default_accuracy_m=5))
        self.assertEqual(_by_measured(simulate(req_distinct)["deliveries"])[_stamp(10)]["accuracy_m"], 5)


    def test_v2_gps_drift_reproducible_autocorrelated_and_advances_across_loss(self):
        base = simulate(_straight_request(simulator=ENGINE_V2, sample_interval_s=5))
        req = _straight_request(simulator=ENGINE_V2, sample_interval_s=5)
        req["config"]["scenario"] = [
            _event("gps_drift", 10, 120, trip_id="trip-01", sigma_m=25.0, tau_s=60.0, reported_accuracy_m=30.0),
            _event("gps_loss", 35, 65, trip_id="trip-01"),
        ]
        res1 = simulate(req)
        res2 = simulate(req)
        self.assertEqual(res1, res2)

        req_diff_seed = deepcopy(req)
        req_diff_seed["config"]["seed"] = 99
        res_diff = simulate(req_diff_seed)
        self.assertNotEqual(res1["deliveries"], res_diff["deliveries"])

        # Disabled / zero-sigma gps_drift preserves baseline positions.
        req_zero = _straight_request(simulator=ENGINE_V2, sample_interval_s=5)
        req_zero["config"]["scenario"] = [_event("gps_drift", 10, 120, trip_id="trip-01", sigma_m=0.0, tau_s=60.0)]
        res_zero = simulate(req_zero)
        self.assertEqual(
            [d["observation"]["position"] for d in res_zero["deliveries"]],
            [d["observation"]["position"] for d in base["deliveries"]],
        )

        # Autocorrelation check: consecutive 5s steps with tau_s=60s move smoothly from previous error.
        base_obs = _by_measured(base["deliveries"])
        drift_obs = _by_measured(res1["deliveries"])
        self.assertEqual(drift_obs[_stamp(15)]["accuracy_m"], 30.0)
        # Across gps_loss [35, 65), observation at 65 is present and cleanly offset.
        self.assertNotIn(_stamp(40), drift_obs)
        self.assertIn(_stamp(65), drift_obs)

        def _vec_m(at_s: float) -> tuple[float, float]:
            p_b = base_obs[_stamp(at_s)]["position"]
            p_d = drift_obs[_stamp(at_s)]["position"]
            return (p_d[0] - p_b[0]) * METERS_PER_DEGREE * 0.480988, (p_d[1] - p_b[1]) * METERS_PER_DEGREE

        e10 = _vec_m(10)
        e15 = _vec_m(15)
        e65 = _vec_m(65)
        self.assertGreater(hypot(*e10), 0.0)
        self.assertGreater(hypot(*e15), 0.0)
        self.assertGreater(hypot(*e65), 0.0)
        # With tau_s=60s and dt=5s (phi ~= 0.92), step innovation is much smaller than stationary 2*sigma.
        self.assertLess(hypot(e15[0] - e10[0], e15[1] - e10[1]), 50.0)

        for bad in ({"sigma_m": -1, "tau_s": 10}, {"sigma_m": 5, "tau_s": 0}):
            bad_req = _straight_request(simulator=ENGINE_V2)
            bad_req["config"]["scenario"] = [_event("gps_drift", 0, 30, trip_id="trip-01", **bad)]
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                simulate(bad_req)

    def test_v2_spoof_and_outlier_speed_heading_defaults_and_overrides(self):
        base_obs = _by_measured(simulate(_straight_request(simulator=ENGINE_V2))["deliveries"])
        req = _straight_request(simulator=ENGINE_V2)
        req["config"]["scenario"] = [
            _event("gps_spoof", 20, 21, trip_id="trip-01", position=[73.45, 61.26]),
            _event("gps_spoof", 30, 31, trip_id="trip-01", position=[73.46, 61.27], speed_kmh=41.5, heading_deg=180.0),
            _event("gps_outlier", 40, 60, trip_id="trip-01", east_m=0, north_m=150),
            _event("gps_outlier", 50, 60, trip_id="trip-01", east_m=100, north_m=0, speed_kmh=0.0, heading_deg=None),
        ]
        obs = _by_measured(simulate(req)["deliveries"])
        self.assertEqual((obs[_stamp(20)]["speed_kmh"], obs[_stamp(20)]["heading_deg"]), (0.0, None))
        self.assertEqual((obs[_stamp(30)]["speed_kmh"], obs[_stamp(30)]["heading_deg"]), (41.5, 180.0))
        self.assertEqual(obs[_stamp(40)]["speed_kmh"], base_obs[_stamp(40)]["speed_kmh"])
        self.assertEqual(obs[_stamp(40)]["heading_deg"], base_obs[_stamp(40)]["heading_deg"])
        self.assertEqual((obs[_stamp(50)]["speed_kmh"], obs[_stamp(50)]["heading_deg"]), (0.0, None))

        for bad in ({"speed_kmh": -1}, {"heading_deg": 360}, {"heading_deg": -0.1}):
            bad_req = _straight_request(simulator=ENGINE_V2)
            bad_req["config"]["scenario"] = [_event("gps_spoof", 20, 21, trip_id="trip-01", position=[73.45, 61.26], **bad)]
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                simulate(bad_req)

    def test_v2_executed_events_contiguous_grid_splits_across_gps_loss_with_observation_ids(self):
        # Exact #49 case: 10s step, gps_noise [08:00:00, 08:01:10) + gps_loss [08:00:20, 08:00:50).
        req = _straight_request(simulator=ENGINE_V2, sample_interval_s=10)
        req["config"]["scenario"] = [
            _event("gps_noise", 0, 70, trip_id="trip-01", sigma_m=5.0),
            _event("gps_loss", 20, 50, trip_id="trip-01"),
        ]
        res = simulate(req)
        executed = res["ground_truth"][0]["executed_events"]
        obs_by_t = _by_measured(res["deliveries"])
        expected_ids = [obs_by_t[_stamp(t)]["observation_id"] for t in (0, 10, 50, 60)]
        self.assertEqual(
            [(e["kind"], e["start_at"], e["end_at"], e["parameters"]["observation_ids"]) for e in executed],
            [
                ("gps_noise", _stamp(0), _stamp(10), expected_ids[:2]),
                ("gps_loss", _stamp(20), _stamp(40), []),
                ("gps_noise", _stamp(50), _stamp(60), expected_ids[2:]),
            ],
        )

    def test_v2_delivery_outage_gost_fifo_flush_empty_repeat_and_loss(self):
        req = _straight_request(simulator=ENGINE_V2, sample_interval_s=10)
        req["config"]["scenario"] = [
            # Outage 1: [10, 40) -> buffers 10, 20, 30; flushes FIFO at 40 before new fix at 40.
            _event("delivery_outage", 10, 40, trip_id="trip-01"),
            # Repeat of buffered 20 -> arrives at 40 + 2 = 42 with same observation_id & measured_at.
            _event("delivery_repeat", 20, 21, trip_id="trip-01", seconds=2),
            # Empty-buffer outage wholly covered by gps_loss [50, 70).
            _event("gps_loss", 50, 70, trip_id="trip-01"),
            _event("delivery_outage", 50, 70, trip_id="trip-01"),
            # Permanent delivery_loss at 80 while gps_noise [70, 90) still records in QA truth.
            _event("gps_noise", 70, 90, trip_id="trip-01", sigma_m=5.0),
            _event("delivery_loss", 80, 81, trip_id="trip-01"),
            # Outage 2 with flush_step_s=2.0 on [90, 110) -> flushes 90 at 110, 100 at 112.
            _event("delivery_outage", 90, 110, trip_id="trip-01", flush_step_s=2.0),
        ]
        res = simulate(req)
        deliveries = res["deliveries"]
        at_40 = [
            (d["received_at"], d["observation"]["measured_at"], d["observation"]["observation_id"])
            for d in deliveries
            if d["received_at"] == _stamp(40)
        ]
        self.assertEqual(
            [(r, m) for r, m, _ in at_40],
            [(_stamp(40), _stamp(t)) for t in (10, 20, 30, 40)],
        )
        # Repeat of 20 arrives at 42 with identical observation_id & measured_at.
        repeat_pkt = next(d for d in deliveries if d["received_at"] == _stamp(42))
        self.assertEqual(repeat_pkt["observation"]["measured_at"], _stamp(20))
        self.assertEqual(repeat_pkt["observation"]["observation_id"], at_40[1][2])

        # Permanent delivery_loss drops 80 from deliveries, while QA executed_events retains gps_noise on 70 and 80.
        delivered_times = {d["observation"]["measured_at"] for d in deliveries}
        self.assertNotIn(_stamp(80), delivered_times)
        executed = res["ground_truth"][0]["executed_events"]
        noise_ev = next(e for e in executed if e["kind"] == "gps_noise")
        self.assertEqual((noise_ev["start_at"], noise_ev["end_at"]), (_stamp(70), _stamp(80)))
        self.assertEqual(len(noise_ev["parameters"]["observation_ids"]), 2)
        loss_ev = next(e for e in executed if e["kind"] == "delivery_loss")
        self.assertEqual(len(loss_ev["parameters"]["observation_ids"]), 1)

        # Empty-buffer outage [50, 70) emitted no delivery_outage executed_event; flush_step_s=2.0 flushed 90->110, 100->112.
        outage_evs = [e for e in executed if e["kind"] == "delivery_outage"]
        self.assertEqual(len(outage_evs), 2)
        flushed_step = [
            (d["received_at"], d["observation"]["measured_at"])
            for d in deliveries
            if d["observation"]["measured_at"] in (_stamp(90), _stamp(100))
        ]
        self.assertEqual(flushed_step, [(_stamp(110), _stamp(90)), (_stamp(112), _stamp(100))])
        recovery = next(p for p in deliveries if p["observation"]["measured_at"] == _stamp(110))
        self.assertEqual(recovery["received_at"], _stamp(114))


    def test_surgut_demo_math_deviations_and_verdict_python_and_cli(self):
        base = json.loads(SURGUT_DEMO.read_text(encoding="utf-8"))
        with_acc = deepcopy(base)
        end_at = "2026-11-28T09:00:00+05:00"
        with_acc["config"]["scenario"].append(
            {
                "vehicle_id": "*",
                "kind": "telemetry_profile",
                "start_at": with_acc["config"]["model_start_at"],
                "end_at": end_at,
                "parameters": {"default_accuracy_m": 5.0},
            }
        )
        res_obs = simulate(with_acc)

        # Normal Surgut trip -> 0 false deviations and pass verdict.
        normal_plan = with_acc["plans"][0]
        normal_ai = analysis_input(normal_plan, res_obs["deliveries"])
        self.assertEqual(detect_route_deviations(normal_ai)["events"], [])
        self.assertEqual(analyze_trip(normal_ai)["analysis"]["assessment"]["verdict"], "pass")

        # Observable detour on surgut-demo-10-02 -> MATH Python & CLI confirm 1 route_deviation.
        detour_plan = next(p for p in with_acc["plans"] if p["trip_id"] == "surgut-demo-10-02")
        detour_ai = analysis_input(detour_plan, res_obs["deliveries"])
        dev_py = detect_route_deviations(detour_ai)
        self.assertEqual(len(dev_py["events"]), 1)

        with TemporaryDirectory() as tmp:
            detour_file = Path(tmp) / "detour.json"
            detour_file.write_text(json.dumps(detour_ai), encoding="utf-8")
            dev_cli = _run_analysis_cli("--detect", str(detour_file))
            self.assertEqual(dev_cli["events"], dev_py["events"])

        # Same detour with gps_loss covering the off-route span -> 0 deviations, identical GroundTruth!
        hidden = deepcopy(with_acc)
        hidden["config"]["scenario"].append(
            {
                "vehicle_id": "bus-03",
                "kind": "gps_loss",
                "start_at": "2026-11-28T08:25:00+05:00",
                "end_at": "2026-11-28T08:28:30+05:00",
                "parameters": {"trip_id": "surgut-demo-10-02"},
            }
        )
        res_hidden = simulate(hidden)
        hidden_ai = analysis_input(detour_plan, res_hidden["deliveries"])
        self.assertEqual(detect_route_deviations(hidden_ai)["events"], [])

        gt_obs = next(g for g in res_obs["ground_truth"] if g["trip_id"] == "surgut-demo-10-02")
        gt_hid = next(g for g in res_hidden["ground_truth"] if g["trip_id"] == "surgut-demo-10-02")
        self.assertEqual(gt_hid["positions"], gt_obs["positions"])
        self.assertEqual(
            [e for e in gt_hid["executed_events"] if e["kind"] == "route_deviation"],
            [e for e in gt_obs["executed_events"] if e["kind"] == "route_deviation"],
        )

    def test_stop_visit_suite_56_via_sim_and_math_cli(self):
        def _run_case(sample_s: float = 10, dwell_s: float = 10, acc: float | None = 5.0, *events: dict) -> tuple[dict, dict]:
            req = _straight_request(simulator=ENGINE_V2, sample_interval_s=sample_s, dwell_s=dwell_s)
            scenario = list(events)
            if acc is not None:
                scenario.append(_event("telemetry_profile", 0, 400, vehicle_id="*", default_accuracy_m=acc))
            req["config"]["scenario"] = scenario
            res = simulate(req)
            return analysis_input(req["plans"][0], res["deliveries"]), res

        # S1 dwell is [60, 70] when dwell_s=10.
        # 1) 0 fixes in zone -> unknown
        ai_0, _ = _run_case(10, 10, 5.0, _event("gps_loss", 55, 75, trip_id="trip-01"))
        self.assertEqual(analyze_stop_visits(ai_0)["stops"][1]["status"], "unknown")

        # 2) 1 fix in zone -> unknown
        ai_1, _ = _run_case(10, 10, 5.0, _event("gps_loss", 65, 75, trip_id="trip-01"))
        self.assertEqual(analyze_stop_visits(ai_1)["stops"][1]["status"], "unknown")

        # 3) 2 fixes in zone -> visited
        ai_2, _ = _run_case(10, 10, 5.0)
        self.assertEqual(analyze_stop_visits(ai_2)["stops"][1]["status"], "visited")

        # 4) Repeated delivery of 1 fix in zone -> still unknown (deduplicated)
        ai_rep, _ = _run_case(
            10, 10, 5.0,
            _event("gps_loss", 65, 75, trip_id="trip-01"),
            _event("delivery_repeat", 60, 61, trip_id="trip-01", seconds=3),
        )
        self.assertEqual(len([o for o in ai_rep["observations"] if o["measured_at"] == _stamp(60)]), 2)
        self.assertEqual(analyze_stop_visits(ai_rep)["stops"][1]["status"], "unknown")

        # 5) Near 50 m / 100 m boundaries along route: 49 m -> visited at 50 m; 65 m -> unknown at 50 m, visited at 100 m (via CLI).
        ai_49, _ = _run_case(10, 10, 5.0, _event("gps_bias", 55, 75, trip_id="trip-01", east_m=49, north_m=0))
        self.assertEqual(analyze_stop_visits(ai_49)["stops"][1]["status"], "visited")
        ai_65, _ = _run_case(10, 10, 5.0, _event("gps_bias", 55, 75, trip_id="trip-01", east_m=65, north_m=0))
        self.assertEqual(analyze_stop_visits(ai_65)["stops"][1]["status"], "unknown")
        with TemporaryDirectory() as tmp:
            p65 = Path(tmp) / "stop65.json"
            p65.write_text(json.dumps(ai_65), encoding="utf-8")
            cli_50 = _run_analysis_cli("--analyze-stops", str(p65))
            cli_100 = _run_analysis_cli("--analyze-stops", str(p65), "--stop-radius-m", "100")
            self.assertEqual(cli_50["stops"][1]["status"], "unknown")
            self.assertEqual(cli_100["stops"][1]["status"], "visited")

        # 6) accuracy_m: null allows visit, but cannot prove bypass without dwell.
        ai_null_visit, _ = _run_case(10, 10, None)
        self.assertEqual(analyze_stop_visits(ai_null_visit)["stops"][1]["status"], "visited")

        # 7) Pass-through without dwell (stop_pass_through at 15s interval) does not dwell and is not visited.
        ai_pass, _ = _run_case(15, 10, 5.0, _event("stop_pass_through", 0, 200, trip_id="trip-01", stop_index=1))
        self.assertEqual(analyze_stop_visits(ai_pass)["stops"][1]["status"], "unknown")

        # 8) Bypass detour around S1: missed (observed_bypass) with accuracy_m=5.0, unknown with accuracy_m=null.
        def _run_bypass(acc: float | None) -> dict:
            req = _straight_request(simulator=ENGINE_V2, sample_interval_s=2, dwell_s=10)
            p0, p1, p2 = req["plans"][0]["coordinates"]
            north_detour = [p1[0], p1[1] + 200 / METERS_PER_DEGREE]
            req["cartography"]["roads"].append(
                {"road_id": "r_bypass", "from_node": "A", "to_node": "C", "coordinates": [p0, north_detour, p2]}
            )
            req["config"]["scenario"] = [
                _event("route_deviation", 0, 30, trip_id="trip-01", leg_index=0, end_leg_index=1, road_ids=["r_bypass"]),
            ]
            if acc is not None:
                req["config"]["scenario"].append(_event("telemetry_profile", 0, 400, vehicle_id="*", default_accuracy_m=acc))
            res = simulate(req)
            return analysis_input(req["plans"][0], res["deliveries"])

        bypass_stop = analyze_stop_visits(_run_bypass(5.0))["stops"][1]
        self.assertEqual((bypass_stop["status"], bypass_stop["reason"]), ("missed", "observed_bypass"))
        self.assertEqual(analyze_stop_visits(_run_bypass(None))["stops"][1]["status"], "unknown")

    def test_rnis_priobie_megion_telemetry_ids_timestamps_and_no_truth_leak(self):
        def _verify_rnis_request(req: dict) -> None:
            start_iso = req["config"]["model_start_at"]
            end_iso = (datetime.fromisoformat(req["plans"][-1]["stops"][-1]["departure_at"]) + timedelta(minutes=10)).isoformat()
            req["config"]["scenario"].extend([
                {
                    "vehicle_id": "*",
                    "kind": "telemetry_profile",
                    "start_at": start_iso,
                    "end_at": end_iso,
                    "parameters": {"moving_interval_s": 5, "stopped_interval_s": 30, "default_accuracy_m": 5.0},
                },
                {
                    "vehicle_id": "bus-01",
                    "kind": "delivery_outage",
                    "start_at": req["plans"][0]["stops"][0]["arrival_at"],
                    "end_at": (datetime.fromisoformat(req["plans"][0]["stops"][0]["arrival_at"]) + timedelta(seconds=60)).isoformat(),
                    "parameters": {"trip_id": req["plans"][0]["trip_id"], "flush_step_s": 1.0},
                },
            ])
            check_schema("SimulationInput", req)
            res = simulate(req)
            check_schema("SimulationResult", res)

            # Check non-decreasing received_at, received_at >= measured_at, unique observation_ids, and zero truth leaks.
            prev_rec = None
            obs_ids = []
            for pkt in res["deliveries"]:
                rec = datetime.fromisoformat(pkt["received_at"])
                meas = datetime.fromisoformat(pkt["observation"]["measured_at"])
                self.assertGreaterEqual(rec, meas)
                if prev_rec is not None:
                    self.assertGreaterEqual(rec, prev_rec)
                prev_rec = rec
                obs = pkt["observation"]
                obs_ids.append(obs["observation_id"])
                self.assertEqual(obs["accuracy_m"], 5.0)
                self.assertNotIn("executed_events", obs)
                self.assertNotIn("ground_truth", pkt)
            self.assertEqual(len(obs_ids), len(set(obs_ids)))
            for plan in req["plans"]:
                ai = analysis_input(plan, res["deliveries"])
                check_schema("AnalysisInput", ai)
                self.assertNotIn("ground_truth", ai)

        with TemporaryDirectory() as tmp:
            routes_file = Path(tmp) / "routes.json"
            routes_file.write_text(json.dumps(_synthetic_routes_json()), encoding="utf-8")
            for city in ("priobie", "megion"):
                req, _ = build_rnis_input(routes_file, city=city)
                _verify_rnis_request(req)

        case2_zip = next((p for p in CASE2_ZIP_CANDIDATES if p.exists()), None)
        if case2_zip is not None:
            for city in ("priobie", "megion"):
                req, _ = build_rnis_input(case2_zip, city=city, all_departures=False)
                _verify_rnis_request(req)
