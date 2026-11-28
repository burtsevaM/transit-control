import json
import unittest
from collections import Counter
from importlib.util import find_spec
from pathlib import Path
from shutil import copytree
from tempfile import TemporaryDirectory
from unittest.mock import patch

from shapely.geometry import LineString

from backend.analysis import ml_features
from backend.analysis.sim_corpus import build_corpus
from backend.analysis.sim_labels import DEFAULT_SPLITS, build_labels


def read(path):
    return json.loads(path.read_bytes())


class MlLeakageAcceptanceTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        workspace = TemporaryDirectory()
        cls.addClassCleanup(workspace.cleanup)
        cls.root = Path(workspace.name)
        cls.corpus_path = cls.root / "corpus" / "manifest.json"
        cls.labels_path = cls.root / "labels" / "manifest.json"
        cls.features_path = cls.root / "features" / "manifest.json"
        cls.corpus = build_corpus(cls.corpus_path.parent)
        cls.labels = build_labels(cls.corpus_path, DEFAULT_SPLITS, cls.labels_path.parent)
        cls.features = ml_features.export_features(
            cls.features_path.parent, corpus_path=cls.corpus_path, labels_path=cls.labels_path,
        )

    def test_pilot_split_keeps_every_geometry_with_its_variants(self):
        expected = {"surgut-outbound": "train", "right-angle": "train",
                    "zigzag": "validation", "hairpin": "test"}
        self.assertEqual(Counter(row["split"] for row in self.labels["runs"]),
                         {"train": 13, "validation": 7, "test": 7})
        index = {row["trip_id"]: row for row in self.labels["runs"]}
        representatives = {}
        for row in self.corpus["runs"]:
            trip_id, group = row["trip_id"], row["scenario_group"]
            self.assertEqual(index[trip_id]["split"], expected[group])
            request = read(self.corpus_path.parent / row["files"]["analysis_input"]["path"])
            line = LineString(request["plan"]["coordinates"])
            self.assertTrue(line.equals(representatives.setdefault(group, line)), trip_id)
        for group, line in representatives.items():
            for other, other_line in representatives.items():
                if expected[group] != expected[other]:
                    self.assertFalse(line.equals(other_line), (group, other))

        overlapping = self.root / "overlapping-splits.json"
        config = read(DEFAULT_SPLITS)
        config["train"].append("hairpin")
        overlapping.write_text(json.dumps(config), encoding="utf-8")
        output = self.root / "rejected-labels"
        with self.assertRaises(ValueError):
            build_labels(self.corpus_path, overlapping, output)
        self.assertFalse(output.exists())

    def test_labels_distinguish_no_maneuver_visible_partial_and_hidden(self):
        for row in self.labels["runs"]:
            with self.subTest(trip=row["trip_id"]):
                labels = read(self.labels_path.parent / row["labels"]["path"])
                observations = labels["observations"]
                self.assertEqual(len({point["observation_id"] for point in observations}), len(observations))
                for point in observations:
                    self.assertEqual(point["mask"], point["label"] is None)
                variant = row["variant"]
                if variant in {"normal", "noise", "repeat"}:
                    self.assertEqual(labels["events"], [])
                    self.assertFalse(any(point["label"] == 1 for point in observations))
                elif variant in {"detour", "detour-partial", "detour-hidden"}:
                    event, = labels["events"]
                    wanted = {"detour": "observed", "detour-partial": "partial", "detour-hidden": "hidden"}
                    self.assertEqual(event["visibility"], wanted[variant])
                    if variant == "detour-hidden":
                        self.assertEqual(event["positive"], 0)
                        self.assertTrue(event["missing_sample_times"])
                        measured = {point["measured_at"] for point in observations}
                        self.assertTrue(measured.isdisjoint(event["missing_sample_times"]))
                        self.assertFalse(any(point["label"] == 1 for point in observations))

    def test_feature_files_independent_of_labels_truth_and_math_baseline(self):
        # Keep the manifest intact and replace the per-trip artifacts in a scratch copy.
        labels = self.root / "feature-isolation-labels"
        corpus = self.root / "feature-isolation-corpus"
        copytree(self.labels_path.parent, labels)
        copytree(self.corpus_path.parent, corpus)
        for row in self.labels["runs"]:
            (labels / row["labels"]["path"]).write_bytes(b"invalid labels")
        for row in self.corpus["runs"]:
            (corpus / row["files"]["qa_ground_truth"]["path"]).write_bytes(b"invalid ground truth")
        output = self.root / "feature-isolation"
        with patch.object(ml_features, "analyze_trip", return_value={"qa_sentinel": "different MATH output"}):
            changed = ml_features.export_features(
                output, corpus_path=corpus / "manifest.json", labels_path=labels / "manifest.json",
            )
        for original, alternate in zip(self.features["runs"], changed["runs"], strict=True):
            self.assertEqual(original["features"], alternate["features"])
            self.assertNotEqual(original["baseline"]["sha256"], alternate["baseline"]["sha256"])
            exported = read(output / alternate["features"]["path"])
            self.assertEqual(exported["columns"], [
                "distance_to_route_m", "progress_m", "accuracy_m", "accuracy_available",
                "elapsed_s", "displacement_m", "speed_mps", "step_available",
                "course_sin", "course_cos", "course_available",
            ])

    def test_training_and_threshold_selection_work_with_unreadable_test_artifacts(self):
        from backend.analysis import ml_random_forest

        trainers = []
        if find_spec("sklearn"):
            trainers.append(ml_random_forest)
        if find_spec("torch") and find_spec("sklearn"):
            from backend.analysis import ml_gru
            trainers.append(ml_gru)
        if not trainers:
            self.skipTest("Install the separate MATH ML or GRU requirements")

        features = self.root / "training-features"
        labels = self.root / "training-labels"
        copytree(self.features_path.parent, features)
        copytree(self.labels_path.parent, labels)
        for row in self.features["runs"]:
            (features / row["baseline"]["path"]).write_bytes(b"invalid MATH baseline")
            if row["split"] == "test":
                (features / row["features"]["path"]).write_bytes(b"invalid test features")
        targets = {row["trip_id"]: row for row in self.labels["runs"]}
        expected_validation = []
        for row in self.features["runs"]:
            target = targets[row["trip_id"]]
            path = labels / target["labels"]["path"]
            if row["split"] == "test":
                path.write_bytes(b"invalid test labels")
            elif row["split"] == "validation":
                by_id = {point["observation_id"]: point for point in read(path)["observations"]}
                for key in read(features / row["features"]["path"])["row_keys"]:
                    point = by_id[key["observation_id"]]
                    if not point["mask"]:
                        expected_validation.append(point["label"])

        for trainer in trainers:
            with self.subTest(trainer=trainer.__name__):
                with patch.object(trainer, "threshold_report", wraps=trainer.threshold_report) as threshold:
                    metadata = trainer.train(features / "manifest.json", labels / "manifest.json",
                                             self.root / trainer.__name__)
                threshold.assert_called_once()
                self.assertEqual(list(threshold.call_args.args[0]), expected_validation)
                self.assertEqual(set(metadata["label_counts"]), {"train", "validation"})
