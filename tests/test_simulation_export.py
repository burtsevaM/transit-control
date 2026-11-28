import json
import subprocess
import sys
import unittest
from copy import deepcopy
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from backend.analysis.deviations import detect_route_deviations
from backend.simulation import _input_validator, simulate
from backend.simulation.__main__ import export
from backend.simulation.fleet import generate_surgut_showcase
from contracts.fixtures import analysis_input, simulation_input
from tests.test_foundation import ROOT, check_schema

SURGUT_V1 = ROOT / "data/simulation/surgut-input.json"
EXAMPLE_DIR = ROOT / "data/simulation/example"


class SimulationExportTest(unittest.TestCase):
    def test_validator_cache_reuses_compiled_instance_and_rejects_invalid_input(self):
        schema_path = ROOT / "contracts/foundation-v1.schema.json"
        v1 = _input_validator(schema_path)
        v2 = _input_validator(schema_path)
        self.assertIs(v1, v2)

        bad = deepcopy(json.loads(SURGUT_V1.read_text(encoding="utf-8")))
        bad["config"]["vehicle_count"] = 0
        with self.assertRaisesRegex(ValueError, "Invalid SimulationInput"):
            simulate(bad)

    def test_export_byte_identical_to_saved_example_and_single_pass_grouping(self):
        req = json.loads(SURGUT_V1.read_text(encoding="utf-8"))
        res = simulate(req)

        class Once(list):
            def __iter__(self):
                if getattr(self, "consumed", False):
                    raise AssertionError("Export scanned the deliveries twice")
                self.consumed = True
                return super().__iter__()

        with TemporaryDirectory() as tmp:
            out = Path(tmp) / "run"
            export(out, req, res | {"deliveries": Once(res["deliveries"])})
            for name in ("analysis-input.json", "qa-ground-truth.json"):
                self.assertEqual(
                    json.loads((out / "trip-01" / name).read_text(encoding="utf-8")),
                    json.loads((EXAMPLE_DIR / name).read_text(encoding="utf-8")),
                )
            # Duplicate deliveries and order preserved across trip_id routing.
            ai = json.loads((out / "trip-01/analysis-input.json").read_text(encoding="utf-8"))
            self.assertEqual(ai, analysis_input(req["plans"][0], res["deliveries"]))
            obs_ids = [o["observation_id"] for o in ai["observations"]]
            self.assertGreater(len(obs_ids), len(set(obs_ids)))

            # Refusal to overwrite existing output directory.
            with self.assertRaises(FileExistsError):
                export(out, req, res)

    def test_benchmarks_preserve_existing_work_directory(self):
        from data.simulation.benchmark import run_acceptance, run_benchmark

        with TemporaryDirectory() as folder:
            root = Path(folder)
            existing = root / "keep.txt"
            existing.write_text("original")
            for function, args in ((run_benchmark, (root,)), (run_acceptance, (root / "case.zip", root))):
                with self.assertRaises(FileExistsError):
                    function(*args)
                self.assertEqual(existing.read_text(), "original")

    def test_single_bus_empty_telemetry_fixture_cli_and_no_partial_write_on_error(self):
        req = json.loads(SURGUT_V1.read_text(encoding="utf-8"))
        req["plans"] = [req["plans"][0]]
        req["config"]["vehicle_count"] = 1
        req["config"]["scenario"] = [
            {
                "vehicle_id": "bus-01",
                "kind": "gps_loss",
                "start_at": "2026-11-28T07:50:00Z",
                "end_at": "2026-11-28T08:30:00Z",
                "parameters": {"trip_id": "surgut-01"},
            }
        ]
        res = simulate(req)
        self.assertEqual(res["deliveries"], [])
        with TemporaryDirectory() as tmp:
            out_empty = Path(tmp) / "empty-run"
            export(out_empty, req, res)
            self.assertEqual((out_empty / "telemetry.ndjson").read_text(encoding="utf-8"), "")
            self.assertEqual(json.loads((out_empty / "trip-01/analysis-input.json").read_text(encoding="utf-8"))["observations"], [])

            # Fixture CLI run without --input.
            out_fix = Path(tmp) / "fixture-run"
            proc = subprocess.run(
                [sys.executable, "-m", "backend.simulation", "--output-dir", str(out_fix)],
                cwd=ROOT, capture_output=True, text=True, check=True,
            )
            self.assertIn("mode=fixture", proc.stdout)
            self.assertTrue((out_fix / "trip-01/analysis-input.json").exists())

            # No partial directory left behind on write error during export.
            bad_out = Path(tmp) / "partial-check"
            bad_res = deepcopy(res)
            bad_res["ground_truth"] = []  # triggers KeyError inside TemporaryDirectory before rename
            with self.assertRaises(KeyError):
                export(bad_out, req, bad_res)
            self.assertFalse(bad_out.exists())

    def test_surgut_showcase_runs_jam_camera_detour_and_math_confirmation(self):
        req = generate_surgut_showcase()
        check_schema("SimulationInput", req)
        res = simulate(req)
        check_schema("SimulationResult", res)
        self.assertEqual(res["mode"], "computed")

        gt_by_trip = {g["trip_id"]: g for g in res["ground_truth"]}
        self.assertIn("traffic", [e["kind"] for e in gt_by_trip["surgut-demo-10-01"]["executed_events"]])
        b2_kinds = {e["kind"] for e in gt_by_trip["surgut-showcase-loop-cam"]["executed_events"]}
        self.assertTrue({"traffic", "gps_drift", "gps_outlier", "gps_loss", "delivery_outage", "delivery_repeat"} <= b2_kinds)
        self.assertEqual(gt_by_trip["surgut-showcase-ctrl"]["executed_events"], [])

        # MATH confirms 1 detour on bus-03 and 0 on bus-04 control.
        det_res = detect_route_deviations(analysis_input(req["plans"][2], res["deliveries"]))
        self.assertEqual(len(det_res["events"]), 1)
        ctrl_res = detect_route_deviations(analysis_input(req["plans"][3], res["deliveries"]))
        self.assertEqual(ctrl_res["events"], [])
