import json
import subprocess
import sys
import unittest
from copy import deepcopy
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory

from backend.analysis.ml_features import export_features, extract_features
from backend.analysis.sim_corpus import build_corpus
from backend.analysis.sim_labels import DEFAULT_SPLITS, build_labels
from tests.test_foundation import ROOT


def load(path):
    return json.loads(path.read_bytes())


class MlFeaturesTest(unittest.TestCase):
    def test_duplicate_delivery_missing_accuracy_and_motion_units(self):
        qa = load(ROOT / "validation/scenarios/observed-detour.json")
        request = load(ROOT / qa["input"])
        first, out1, out2, *_ = request["observations"]
        first["accuracy_m"] = None
        out2["accuracy_m"] = 0
        duplicate = out1 | {"measured_at": "2026-11-28T13:00:10+05:00"}
        request["observations"] = [duplicate, *reversed(request["observations"])]
        before = deepcopy(request)

        features = extract_features(request)

        self.assertEqual(request, before)
        self.assertEqual([row["observation_id"] for row in features["row_keys"]],
                         ["entry", "out-1", "out-2", "return-1", "return-2"])
        self.assertEqual(features["sequence_offsets"], [0, 5])
        self.assertEqual(features["columns"], [
            "distance_to_route_m", "progress_m", "accuracy_m", "accuracy_available",
            "elapsed_s", "displacement_m", "speed_mps", "step_available",
            "course_sin", "course_cos", "course_available",
        ])
        entry, first_out, second_out, *_ = features["matrix"]
        self.assertEqual(entry[2:], [0, 0, 0, 0, 0, 0, 0, 0, 0])
        self.assertEqual(second_out[2:4], [0, 1])
        self.assertEqual(second_out[4], 10)
        for column, expected in {0: 180, 1: 120, 5: 60, 6: 6, 8: 1, 9: 0}.items():
            self.assertAlmostEqual(second_out[column], expected, delta=0.001)
        self.assertEqual((first_out[7], second_out[7], second_out[10]), (1, 1, 1))

    def test_saved_control_and_loss_pair_match_independent_qa(self):
        qa = load(ROOT / "validation/scenarios/offline-detour.json")
        detail = load(ROOT / "validation/scenarios/observed-detour.json")
        saved = ROOT / qa["input"]
        request = load(saved)
        with TemporaryDirectory() as temporary:
            root = Path(temporary)
            for case in qa["cases"]:
                with self.subTest(case=case["id"]):
                    omitted = set(case["omit_observations"])
                    source = saved
                    if omitted:
                        source = root / "loss.json"
                        source.write_text(json.dumps(request | {"observations": [
                            row for row in request["observations"] if row["observation_id"] not in omitted
                        ]}), encoding="utf-8")
                    original = source.read_bytes()
                    output = root / case["id"]
                    subprocess.run(
                        [sys.executable, "-m", "backend.analysis.ml_features", "--input", str(source),
                         "--output-dir", str(output)],
                        cwd=ROOT, check=True, capture_output=True, text=True,
                    )
                    features = load(output / "trip-01-features.json")
                    baseline = load(output / "trip-01-baseline.json")
                    for artifact in (features, baseline):
                        self.assertEqual(artifact["input_sha256"], sha256(original).hexdigest())
                        self.assertEqual(artifact["plan_revision"], request["plan"]["revision"])
                        self.assertEqual(artifact["contract_revision"], "foundation-v1")
                    self.assertEqual(source.read_bytes(), original)
                    analysis = baseline["analysis"]
                    expected = case["expected"]
                    self.assertEqual(analysis["mode"], expected["mode"])
                    self.assertEqual(analysis["assessment"]["verdict"], expected["verdict"])
                    self.assertEqual(analysis["assessment"]["rules_revision"], "baseline-all-stops-1")
                    self.assertEqual([stop["schedule_status"] for stop in baseline["schedule"]["stops"]],
                                     expected["stop_schedule_statuses"])
                    self.assertEqual(len(analysis["events"]), expected["confirmed_detours"])
                    settings = baseline["route"]["settings"]["deviation_settings"]
                    self.assertEqual({key: settings[key] for key in detail["settings"]}, detail["settings"])
                    self.assertEqual(features["gps_settings"], settings["gps_settings"])
                    if not omitted:
                        event, = analysis["events"]
                        for key, value in detail["event"].items():
                            if key == "max_distance_m":
                                self.assertAlmostEqual(event[key], value, delta=detail["distance_tolerance_m"])
                            else:
                                self.assertEqual(event[key], value)
                        self.assertEqual(features["sequence_offsets"], [0, 10])
                        self.assertEqual(features["matrix"][1][5:11], [0, 0, 1, 0, 0, 0])
                        continue
                    start, end = detail["hidden_case"]["gap"]
                    self.assertIn({"start_at": start, "end_at": end, "quality": "unknown", "reason": "long_gap"},
                                  baseline["route"]["gaps"])
                    self.assertTrue(any(row["quality"] == "unknown" for row in analysis["processed"]))
                    self.assertEqual(features["sequence_offsets"], [0, 2, 7])
                    self.assertEqual(features["row_keys"][2]["observation_id"], "return-2")
                    self.assertEqual(features["matrix"][2][4:], [0, 0, 0, 0, 0, 0, 0])
                    self.assertTrue(all(row["observation_id"] not in omitted for row in features["row_keys"]))

    def test_short_gap_and_equal_instants_keep_only_real_fixes(self):
        qa = load(ROOT / "validation/scenarios/observed-detour.json")
        request = load(ROOT / qa["input"])
        entry, _, out2, *_ = request["observations"]
        request["observations"] = [entry, out2, out2 | {"observation_id": "out-2-extra"}]

        features = extract_features(request)

        self.assertEqual(features["gaps"][0]["quality"], "estimated")
        self.assertEqual(features["sequence_offsets"], [0, 3])
        self.assertEqual(features["matrix"][1], features["matrix"][2])
        self.assertEqual(features["matrix"][1][4], 20)
        empty = extract_features(request | {"observations": []})
        self.assertEqual((empty["matrix"], empty["row_keys"], empty["sequence_offsets"]), ([], [], [0]))

    def test_corpus_artifacts_repeat_and_join_labels_on_every_split(self):
        with TemporaryDirectory() as temporary:
            root = Path(temporary)
            corpus = root / "corpus" / "manifest.json"
            labels = root / "labels" / "manifest.json"
            build_corpus(corpus.parent)
            build_labels(corpus, DEFAULT_SPLITS, labels.parent)
            first, second = root / "first", root / "second"
            manifest = export_features(first, corpus_path=corpus, labels_path=labels)
            self.assertEqual(export_features(second, corpus_path=corpus, labels_path=labels), manifest)
            labeled = {row["trip_id"]: row for row in load(labels)["runs"]}
            self.assertEqual(len(manifest["runs"]), 27)
            self.assertEqual({row["split"] for row in manifest["runs"]}, {"train", "validation", "test"})
            self.assertEqual(manifest["labels_manifest_sha256"], sha256(labels.read_bytes()).hexdigest())
            for run in manifest["runs"]:
                with self.subTest(trip=run["trip_id"]):
                    target = labeled[run["trip_id"]]
                    self.assertEqual((run["split"], run["analysis_input"]), (target["split"], target["analysis_input"]))
                    for name in ("features", "baseline"):
                        entry = run[name]
                        raw = (first / entry["path"]).read_bytes()
                        self.assertEqual(raw, (second / entry["path"]).read_bytes())
                        self.assertEqual(sha256(raw).hexdigest(), entry["sha256"])
                        self.assertEqual(json.loads(raw)["input_sha256"], target["analysis_input"]["sha256"])
                    features = load(first / run["features"]["path"])
                    expected = load(labels.parent / target["labels"]["path"])["observations"]
                    keys = {(row["observation_id"], row["measured_at"]) for row in expected}
                    rows = [(row["observation_id"], row["measured_at"]) for row in features["row_keys"]]
                    self.assertEqual(len(rows), len(set(rows)))
                    self.assertTrue(set(rows) <= keys)
                    self.assertEqual(len(rows), len(features["matrix"]))
                    self.assertEqual(features["sequence_offsets"][-1], len(rows))
                    if run["variant"] == "repeat":
                        source = load(corpus.parent / run["analysis_input"]["path"])
                        self.assertLess(len(rows), len(source["observations"]))
                    if run["variant"] in {"detour", "detour-hidden"}:
                        self.assertTrue(all(row[3] == 0 for row in features["matrix"]))
            mismatched = root / "mismatched.json"
            mismatched.write_text(json.dumps(load(labels) | {"corpus_manifest_sha256": "0" * 64}),
                                  encoding="utf-8")
            output = root / "mismatch-output"
            with self.assertRaisesRegex(ValueError, "same v1 SIM corpus"):
                export_features(output, corpus_path=corpus, labels_path=mismatched)
            self.assertFalse(output.exists())
