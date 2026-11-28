import json
import subprocess
import sys
import unittest
from collections import Counter
from datetime import datetime, timedelta
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory

from backend.analysis.sim_corpus import build_corpus
from backend.analysis.sim_labels import DEFAULT_SPLITS, assign_groups, build_labels, label_trip
from tests.test_foundation import ROOT


def load(path):
    return json.loads(path.read_bytes())


def qa_case(name, kind):
    spec = load(ROOT / "validation/scenarios" / f"{name}.json")
    request = load(ROOT / spec["input"])
    event = {key: spec["event"][key] for key in ("start_at", "end_at")}
    truth = {
        "trip_id": request["plan"]["trip_id"], "positions": [],
        "executed_events": [event | {"kind": kind, "vehicle_id": "bus-01"}],
    }
    return spec, request, truth


class SimLabelPolicyTest(unittest.TestCase):
    def test_visible_detour_uses_half_open_interval_and_original_ids(self):
        _, request, truth = qa_case("observed-detour", "route_deviation")
        duplicate = request["observations"][1] | {"measured_at": "2026-11-28T13:00:10+05:00"}
        request["observations"] = [duplicate, *reversed(request["observations"])]
        result = label_trip(request, truth)
        self.assertEqual([(row["observation_id"], row["label"], row["mask"]) for row in result["observations"]],
                         [("entry", 0, False), ("out-1", 1, False), ("out-2", 1, False),
                          ("return-1", 0, False), ("return-2", 0, False)])
        self.assertEqual(result["events"][0]["visibility"], "observed")

    def test_shortcut_near_the_line_is_positive_but_ambiguous_start_is_masked(self):
        _, request, truth = qa_case("observed-shortcut", "shortcut")
        result = label_trip(request, truth)
        self.assertEqual({row["observation_id"]: row["label"] for row in result["observations"]},
                         {"gps-0": None, "gps-3": 1, "gps-6": 1, "gps-9": 1, "gps-12": 0})
        self.assertEqual(result["observations"][0]["reason"],
                         "ambiguous_event_position")

    def test_hidden_detour_and_short_gap_never_produce_labels_for_missing_fixes(self):
        spec, request, truth = qa_case("observed-detour", "route_deviation")
        clock = datetime.fromisoformat("2026-11-28T08:00:00Z"), timedelta(seconds=10)
        hidden = set(spec["hidden_case"]["visible_ids"])
        partial = hidden | {"out-1", "return-1"}
        for retained, visibility, expected, missing in (
            (hidden, "hidden", {"entry": 0, "return-2": 0}, ["08:00:10", "08:00:20"]),
            (partial, "partial", {"entry": 0, "out-1": 1, "return-1": 0, "return-2": 0}, ["08:00:20"]),
        ):
            with self.subTest(visibility=visibility):
                trimmed = request | {"observations": [row for row in request["observations"]
                                                      if row["observation_id"] in retained]}
                result = label_trip(trimmed, truth, clock=clock)
                self.assertEqual({row["observation_id"]: row["label"] for row in result["observations"]}, expected)
                event, = result["events"]
                self.assertEqual(event["visibility"], visibility)
                self.assertEqual(event["start_at"], truth["executed_events"][0]["start_at"])
                self.assertEqual(event["end_at"], truth["executed_events"][0]["end_at"])
                self.assertEqual([time[11:19] for time in event["missing_sample_times"]], missing)
                self.assertEqual(result["gaps"][0]["quality"], "unknown" if visibility == "hidden" else "estimated")

    def test_unreliable_fixes_are_masked_and_event_type_comes_from_truth(self):
        _, request, truth = qa_case("observed-detour", "route_deviation")
        out1, out2 = request["observations"][1:3]
        out1["accuracy_m"] = 40
        request["observations"].append(out2 | {"position": [0.0, 0.0]})
        result = label_trip(request, truth)
        by_id = {row["observation_id"]: row for row in result["observations"]}
        self.assertEqual(by_id["out-1"]["reason"], "ambiguous_event_position")
        self.assertEqual(by_id["out-2"]["reason"], "conflicting_observation_id")
        self.assertTrue(all(by_id[key]["mask"] and by_id[key]["label"] is None for key in ("out-1", "out-2")))
        self.assertEqual(result["events"][0]["visibility"], "ambiguous")
        with self.assertRaisesRegex(ValueError, "same trip_id"):
            label_trip(request, truth | {"trip_id": "another-trip"})


class SimLabelCorpusTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        temporary = TemporaryDirectory()
        cls.addClassCleanup(temporary.cleanup)
        cls.directory = Path(temporary.name)
        cls.corpus = cls.directory / "corpus"
        build_corpus(cls.corpus)

    def test_cli_repeatability_and_split_report(self):
        first, second = (self.directory / name for name in ("labels-first", "labels-second"))
        reports = [
            subprocess.run([sys.executable, "-m", "backend.analysis.sim_labels",
                            "--corpus-manifest", str(self.corpus / "manifest.json"), "--output-dir", str(output)],
                           cwd=ROOT, check=True, capture_output=True, text=True).stdout
            for output in (first, second)
        ]
        self.assertEqual(reports[0], reports[1])
        manifest = load(first / "manifest.json")
        self.assertEqual((first / "manifest.json").read_bytes(), (second / "manifest.json").read_bytes())
        self.assertEqual(manifest["splits"], {"train": ["right-angle", "surgut-outbound"],
                                             "validation": ["zigzag"], "test": ["hairpin"]})
        self.assertEqual(manifest["corpus_manifest_sha256"], sha256((self.corpus / "manifest.json").read_bytes()).hexdigest())
        self.assertEqual(len(manifest["runs"]), 27)

        counts = Counter()
        for run in manifest["runs"]:
            with self.subTest(trip=run["trip_id"]):
                split = run["split"]
                self.assertIn(run["scenario_group"], manifest["splits"][split])
                path = run["labels"]["path"]
                raw = (first / path).read_bytes()
                self.assertEqual(raw, (second / path).read_bytes())
                self.assertEqual(sha256(raw).hexdigest(), run["labels"]["sha256"])
                data = json.loads(raw)
                request = load(self.corpus / run["analysis_input"]["path"])
                self.assertEqual(set(request), {"plan", "observations"})
                self.assertEqual(data["trip_id"], run["trip_id"])
                ids = [row["observation_id"] for row in data["observations"]]
                self.assertCountEqual(ids, {row["observation_id"] for row in request["observations"]})
                counts.update(row["label"] for row in data["observations"])
                variant = run["variant"]
                if variant in {"normal", "noise", "repeat"}:
                    self.assertFalse(data["events"])
                    self.assertEqual({row["label"] for row in data["observations"]}, {0})
                if variant == "detour-hidden":
                    self.assertEqual({row["label"] for row in data["observations"]}, {0})
                    event, = data["events"]
                    self.assertEqual(event["visibility"], "hidden")
                    self.assertGreater(len(event["missing_sample_times"]), 0)
        self.assertEqual(counts, {1: 106, 0: 422, None: 39})
        self.assertEqual([row["hidden_events"] for row in manifest["counts"].values()], [2, 1, 1])
        self.assertEqual([row["events"] for row in manifest["counts"].values()], [7, 4, 4])

    def test_duplicate_groups_cross_split_and_geometry_alias_are_rejected(self):
        config = load(DEFAULT_SPLITS)
        groups = set(config["train"] + config["validation"] + config["test"])
        with self.assertRaisesRegex(ValueError, "Repeated scenario group.*train and test"):
            assign_groups(config | {"test": ["hairpin", "surgut-outbound"]}, groups)

        manifest = load(self.corpus / "manifest.json")
        manifest["runs"][1]["scenario_group"] = "hairpin"
        path = self.corpus / "bad-groups.json"
        path.write_text(json.dumps(manifest), encoding="utf-8")
        output = self.directory / "bad-split"
        with self.assertRaisesRegex(ValueError, "One road geometry appears in groups"):
            build_labels(path, DEFAULT_SPLITS, output)
        self.assertFalse(output.exists())

    def test_same_road_with_an_extra_vertex_cannot_cross_splits(self):
        manifest = load(self.corpus / "manifest.json")
        run = next(row for row in manifest["runs"]
                   if row["scenario_group"] == "right-angle" and row["variant"] == "normal")
        run["scenario_group"] = "hairpin"
        entries = run["files"]
        analysis = load(self.corpus / entries["analysis_input"]["path"])
        simulation = load(self.corpus / entries["simulation_input"]["path"])
        plan = analysis["plan"]
        start, end = plan["coordinates"][:2]
        middle = [(start[0] + end[0]) / 2, start[1]]
        plan["coordinates"].insert(1, middle)
        simulation["plans"] = [plan]
        road = next(row for row in simulation["cartography"]["roads"] if row["road_id"] == plan["road_ids"][0])
        road["coordinates"].insert(1, middle)
        for key, data in (("analysis_input", analysis), ("simulation_input", simulation)):
            raw = json.dumps(data).encode()
            filename = f"resampled-{key}.json"
            (self.corpus / filename).write_bytes(raw)
            entries[key] = {"path": filename, "sha256": sha256(raw).hexdigest()}
        path = self.corpus / "resampled-groups.json"
        path.write_text(json.dumps(manifest), encoding="utf-8")
        output = self.directory / "resampled-split"
        with self.assertRaisesRegex(ValueError, "One road geometry appears in groups"):
            build_labels(path, DEFAULT_SPLITS, output)
        self.assertFalse(output.exists())

    def test_changed_input_hash_is_rejected_without_partial_output(self):
        manifest = load(self.corpus / "manifest.json")
        manifest["runs"][0]["files"]["qa_ground_truth"]["sha256"] = "0" * 64
        path = self.corpus / "bad-checksum.json"
        path.write_text(json.dumps(manifest), encoding="utf-8")
        output = self.directory / "bad-hash"
        with self.assertRaisesRegex(ValueError, "Corpus checksum mismatch"):
            build_labels(path, DEFAULT_SPLITS, output)
        self.assertFalse(output.exists())
