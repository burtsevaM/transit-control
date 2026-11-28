import json
import unittest
from copy import deepcopy
from pathlib import Path
from tempfile import TemporaryDirectory

from backend.simulation import simulate
from backend.simulation.rnis import build_rnis_input
from contracts.fixtures import analysis_input
from tests.test_foundation import ROOT, check_schema

SURGUT_DEMO = ROOT / "data/simulation/surgut-demo-input.json"


def _synthetic_routes_json() -> dict:
    # Mimics RNIS Priobie 48.56m terminus offset + Megion ring duplicate stop names & turnaround gap.
    return {
        "meta": {"source": "synthetic-test"},
        "routes": [
            {
                "route_number": "2",
                "variants": [
                    {
                        "route_variant_id": "22222222-1111-1111-1111-111111111111",
                        "direction": "forward",
                        "planned_duration_min": 5,
                        "departures": ["08:40"],
                        "stops": [
                            {
                                "stop_id": "priobie-railway",
                                "stop_name": "Вокзал",
                                "lat": 62.53136339,
                                "lon": 65.60668305,
                                "offset_min": 0,
                            },
                            {
                                "stop_id": "priobie-river",
                                "stop_name": "Пристань",
                                "lat": 62.529513,
                                "lon": 65.610369,
                                "offset_min": 5,
                            },
                        ],
                        "shape": [[62.531637, 65.605949], [62.529512, 65.610368]],
                    },
                    {
                        "route_variant_id": "22222222-1111-1111-1111-222222222222",
                        "direction": "reverse",
                        "planned_duration_min": 5,
                        "departures": ["09:10"],
                        "stops": [
                            {
                                "stop_id": "priobie-river",
                                "stop_name": "Пристань",
                                "lat": 62.529513,
                                "lon": 65.610369,
                                "offset_min": 0,
                            },
                            {
                                "stop_id": "priobie-railway",
                                "stop_name": "Вокзал",
                                "lat": 62.53136339,
                                "lon": 65.60668305,
                                "offset_min": 5,
                            },
                        ],
                        "shape": [[62.529512, 65.610368], [62.531637, 65.605949]],
                    },
                ],
            },
            {
                "route_number": "5",
                "variants": [
                    {
                        "route_variant_id": "55555555-1111-1111-1111-111111111111",
                        "direction": "forward",
                        "planned_duration_min": 20,
                        "departures": ["08:15", "16:00"],
                        "stops": [
                            {"stop_id": "hosp-start", "stop_name": "Больница", "lat": 61.032722, "lon": 76.100518, "offset_min": 0},
                            {"stop_id": "banya-out", "stop_name": "Баня", "lat": 61.039744, "lon": 76.112900, "offset_min": 5},
                            {"stop_id": "banya-in", "stop_name": "Баня", "lat": 61.039657, "lon": 76.112133, "offset_min": 15},
                            {"stop_id": "hosp-end", "stop_name": "Больница", "lat": 61.032836, "lon": 76.100812, "offset_min": 20},
                        ],
                        "shape": [
                            [61.032793, 76.100644],
                            [61.039642, 76.112406],
                            [61.044400, 76.118000],
                            [61.039700, 76.112180],
                            [61.032771, 76.100697],
                        ],
                    }
                ],
            },
        ],
    }


class RnisAndSurgutTest(unittest.TestCase):
    def test_rnis_import_preserves_published_coords_and_rejects_bad_placement(self):
        with TemporaryDirectory() as tmp:
            routes_file = Path(tmp) / "routes.json"
            routes_file.write_text(json.dumps(_synthetic_routes_json()), encoding="utf-8")

            req, report = build_rnis_input(routes_file, city="priobie")
            check_schema("SimulationInput", req)
            result = simulate(req)
            check_schema("SimulationResult", result)
            self.assertEqual(result["mode"], "computed")
            self.assertEqual(simulate(req), result)
            self.assertEqual(len(req["plans"]), 2)
            # Published railway station coordinate is preserved unchanged.
            self.assertEqual(req["plans"][0]["stops"][0]["position"], [65.60668305, 62.53136339])
            self.assertEqual(req["plans"][1]["stops"][1]["position"], [65.60668305, 62.53136339])
            self.assertEqual(report["variants"][0]["stops"][0]["needs_placement"], True)

            # Without explicit stop_placement, 15m snap rule rejects the 48.56m stop.
            no_place = deepcopy(req)
            no_place["config"]["scenario"] = []
            with self.assertRaisesRegex(ValueError, "must be near the first route vertex"):
                simulate(no_place)

            # Wrong road_id in stop_placement is rejected.
            bad_road = deepcopy(req)
            bad_road["config"]["scenario"][0]["parameters"]["placements"][0]["road_id"] = "rnis:missing"
            with self.assertRaisesRegex(ValueError, "not on the route"):
                simulate(bad_road)

            # Out-of-range road_position is rejected.
            bad_pos = deepcopy(req)
            bad_pos["config"]["scenario"][0]["parameters"]["placements"][0]["road_position"] = [65.62, 62.54]
            with self.assertRaisesRegex(ValueError, "more than 15 m"):
                simulate(bad_pos)

    def test_rnis_megion_ring_duplicate_names_and_turnaround_reuse(self):
        with TemporaryDirectory() as tmp:
            routes_file = Path(tmp) / "routes.json"
            routes_file.write_text(json.dumps(_synthetic_routes_json()), encoding="utf-8")

            req, report = build_rnis_input(routes_file, city="megion")
            check_schema("SimulationInput", req)
            self.assertEqual(req["config"]["vehicle_count"], 1)
            self.assertEqual(len(req["plans"]), 2)
            stop_ids = [s["stop_id"] for s in req["plans"][0]["stops"]]
            self.assertEqual(stop_ids, ["hosp-start", "banya-out", "banya-in", "hosp-end"])
            self.assertEqual(report["variants"][0]["placements_needed"], 1)

            result = simulate(req)
            check_schema("SimulationResult", result)
            self.assertEqual(result["mode"], "computed")
            self.assertEqual(len(result["ground_truth"]), 2)

    def test_surgut_demo_input_runs_cleanly_and_preserves_qa_separation(self):
        req = json.loads(SURGUT_DEMO.read_text(encoding="utf-8"))
        check_schema("SimulationInput", req)
        result = simulate(req)
        check_schema("SimulationResult", result)
        self.assertEqual(result["mode"], "computed")
        self.assertEqual(simulate(req), result)
        self.assertEqual(len(req["plans"]), 3)
        for plan in req["plans"]:
            check_schema("AnalysisInput", analysis_input(plan, result["deliveries"]))
        truth_detour = next(gt for gt in result["ground_truth"] if gt["trip_id"] == "surgut-demo-10-02")
        self.assertEqual([e["kind"] for e in truth_detour["executed_events"]], ["route_deviation"])
        truth_loss = next(gt for gt in result["ground_truth"] if gt["trip_id"] == "surgut-demo-loop-01")
        self.assertEqual([e["kind"] for e in truth_loss["executed_events"]], ["gps_loss"])
        # Observations do not leak executed_events or ground truth.
        for packet in result["deliveries"]:
            self.assertNotIn("executed_events", packet["observation"])
            self.assertNotIn("ground_truth", packet)
