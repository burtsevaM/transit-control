import json
import subprocess
import sys
import unittest
from collections import Counter
from datetime import datetime, timedelta
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory

from backend.analysis.verdict import analyze_trip
from backend.simulation import simulate
from tests.test_foundation import ROOT, check_schema


class SimCorpusTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        temporary = TemporaryDirectory()
        cls.addClassCleanup(temporary.cleanup)
        cls.outputs = [Path(temporary.name) / name for name in ("first", "second")]
        cls.exports = [
            subprocess.run([sys.executable, "-m", "backend.analysis.sim_corpus", "--output-dir", str(path)],
                           cwd=ROOT, check=True, capture_output=True, text=True)
            for path in cls.outputs
        ]
        cls.manifest = json.loads((cls.outputs[0] / "manifest.json").read_bytes())
        cls.runs = {(row["scenario_group"], row["variant"]): row for row in cls.manifest["runs"]}

    def load(self, row, key):
        return json.loads((self.outputs[0] / row["files"][key]["path"]).read_bytes())

    def deliveries(self, row):
        path = self.outputs[0] / row["files"]["deliveries"]["path"]
        return [json.loads(line) for line in path.read_bytes().splitlines()]

    def test_reproducible_exports_and_contracts(self):
        first, second = self.outputs
        self.assertEqual((first / "manifest.json").read_bytes(), (second / "manifest.json").read_bytes())
        self.assertEqual(self.exports[0].stdout, self.exports[1].stdout)
        self.assertIn("mode=computed independent_geometries=4 trips=27 events=", self.exports[0].stdout)
        self.assertEqual(self.manifest["mode"], "computed")
        self.assertEqual(len({row["trip_id"] for row in self.runs.values()}), 27)
        for source in self.manifest["sources"]:
            self.assertEqual(sha256((ROOT / source["path"]).read_bytes()).hexdigest(), source["sha256"])

        totals = Counter()
        for group_variant, row in self.runs.items():
            with self.subTest(run=group_variant):
                for file in row["files"].values():
                    for root in self.outputs:
                        self.assertEqual(sha256((root / file["path"]).read_bytes()).hexdigest(), file["sha256"])
                request = self.load(row, "simulation_input")
                analysis = self.load(row, "analysis_input")
                truth = self.load(row, "qa_ground_truth")
                deliveries = self.deliveries(row)
                for schema, data in (("SimulationInput", request), ("AnalysisInput", analysis), ("GroundTruth", truth)):
                    check_schema(schema, data)
                self.assertEqual(analysis, {"plan": request["plans"][0],
                                            "observations": [item["observation"] for item in deliveries]})
                self.assertEqual(self.load(row, "plans"), request["plans"])
                self.assertEqual(row["trip_id"], truth["trip_id"])
                self.assertEqual(row["trip_id"], analysis["plan"]["trip_id"])
                self.assertEqual(row["seed"], request["config"]["seed"])
                self.assertEqual(row["versions"], request["config"]["inputs"])
                self.assertEqual(row["plan_revision"], analysis["plan"]["revision"])
                self.assertEqual(row["model_start_at"], request["config"]["model_start_at"])
                self.assertEqual(row["model_end_at"], truth["positions"][-1]["model_at"])
                received = [datetime.fromisoformat(packet["received_at"]) for packet in deliveries]
                self.assertEqual(received, sorted(received))
                for received_at, packet in zip(received, deliveries):
                    self.assertLessEqual(datetime.fromisoformat(packet["observation"]["measured_at"]), received_at)
                counts = {"events": len(truth["executed_events"]), "deliveries": len(deliveries),
                          "observations": len({point["observation_id"] for point in analysis["observations"]})}
                self.assertEqual(row["counts"], counts)
                totals.update(counts)
        self.assertEqual(self.manifest["totals"], dict(totals, trips=27, independent_geometries=4))

        row = self.runs["surgut-outbound", "repeat"]
        replay = simulate(self.load(row, "simulation_input"))
        self.assertEqual(replay["deliveries"], self.deliveries(row))
        self.assertEqual(replay["ground_truth"], [self.load(row, "qa_ground_truth")])
        request = self.load(row, "simulation_input")
        original = json.loads((ROOT / "data/simulation/surgut-input.json").read_bytes())
        self.assertEqual(request["cartography"], original["cartography"])
        self.assertEqual(request["plans"][0] | {"trip_id": "surgut-01"}, original["plans"][0])

    def test_paired_coverage_and_separate_delivery_clock(self):
        groups = {row["scenario_group"] for row in self.manifest["groups"]}
        self.assertEqual(groups, {"surgut-outbound", "right-angle", "zigzag", "hairpin"})
        geometries = []
        for group in sorted(groups):
            with self.subTest(group=group):
                runs = {variant: row for (owner, variant), row in self.runs.items() if owner == group}
                kinds = {"normal": [], "noise": ["gps_noise"], "detour": ["route_deviation"],
                         "detour-partial": ["route_deviation", "gps_loss"],
                         "detour-hidden": ["route_deviation", "gps_loss"], "repeat": ["delivery_repeat", "delivery_delay"]}
                if group != "surgut-outbound":
                    kinds["shortcut"] = ["shortcut"]
                self.assertEqual(set(runs), set(kinds))
                truths = {variant: self.load(row, "qa_ground_truth") for variant, row in runs.items()}
                track = {variant: self.load(row, "analysis_input") for variant, row in runs.items()}
                geometries.append(track["normal"]["plan"]["coordinates"])
                for variant, expected in kinds.items():
                    self.assertCountEqual([row["kind"] for row in truths[variant]["executed_events"]], expected)
                    self.assertEqual(runs[variant]["unexecuted_scenario_indices"],
                                     [2] if variant == "detour-hidden" else [])
                self.assertEqual(truths["normal"]["positions"], truths["noise"]["positions"])
                self.assertEqual(truths["normal"]["positions"], truths["repeat"]["positions"])
                self.assertNotEqual([p["position"] for p in track["normal"]["observations"]],
                                    [p["position"] for p in track["noise"]["observations"]])
                self.assertTrue(all(p["accuracy_m"] is None for p in track["normal"]["observations"]))
                if "shortcut" in truths:
                    self.assertLess(truths["shortcut"]["positions"][-1]["model_at"],
                                    truths["normal"]["positions"][-1]["model_at"])

                clean = next(event for event in truths["detour"]["executed_events"] if event["kind"] == "route_deviation")
                start, end = (datetime.fromisoformat(clean[key]) for key in ("start_at", "end_at"))

                def measured(variant):
                    return {datetime.fromisoformat(p["measured_at"]): p["position"]
                            for p in track[variant]["observations"]}

                visible = {time for time in measured("detour") if start <= time < end}
                for variant in ("detour-partial", "detour-hidden"):
                    self.assertEqual(truths[variant]["positions"], truths["detour"]["positions"])
                    actual = next(event for event in truths[variant]["executed_events"]
                                  if event["kind"] == "route_deviation")
                    self.assertEqual((actual["start_at"], actual["end_at"]), (clean["start_at"], clean["end_at"]))
                    self.assertTrue(all(measured("detour")[t] == position for t, position in measured(variant).items()))
                    self.assertLess(min(measured(variant)), start)
                    self.assertGreater(max(measured(variant)), end)
                self.assertTrue(set() < (visible & measured("detour-partial").keys()) < visible)
                self.assertFalse(visible & measured("detour-hidden").keys())

                packets = self.deliveries(runs["repeat"])
                ids = Counter(row["observation"]["observation_id"] for row in packets)
                repeated_id, count = ids.most_common(1)[0]
                self.assertEqual(count, 2)
                self.assertEqual(sum(ids.values()) - len(ids), 1)
                first, repeat = [row for row in packets if row["observation"]["observation_id"] == repeated_id]
                self.assertEqual(first["observation"], repeat["observation"])
                self.assertEqual(datetime.fromisoformat(repeat["received_at"]) -
                                 datetime.fromisoformat(first["received_at"]), timedelta(seconds=3))
                measurement_order = [datetime.fromisoformat(row["observation"]["measured_at"]) for row in packets]
                self.assertNotEqual(measurement_order, sorted(measurement_order))
        self.assertEqual(len({tuple(map(tuple, plan)) for plan in geometries}), 4)

    def test_saved_inputs_work_with_existing_math(self):
        for group, variant in self.runs:
            with self.subTest(group=group, variant=variant):
                analysis = analyze_trip(self.load(self.runs[group, variant], "analysis_input"))["analysis"]
                check_schema("AnalysisResult", analysis)
                if variant in {"normal", "noise", "repeat", "detour-hidden"}:
                    self.assertEqual(analysis["events"], [])
                if variant in {"detour-hidden", "detour-partial"}:
                    self.assertIn("unknown", {point["quality"] for point in analysis["processed"]})
