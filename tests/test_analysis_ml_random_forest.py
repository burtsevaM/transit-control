import json
import unittest
from datetime import datetime, timedelta
from importlib.util import find_spec
from pathlib import Path
from tempfile import TemporaryDirectory

from backend.analysis.ml_events import assemble_scored_events
from backend.analysis.ml_features import export_features, extract_features
from backend.analysis.ml_random_forest import WINDOW_COLUMNS, predict, train, window_features
from backend.analysis.sim_corpus import build_corpus
from backend.analysis.sim_labels import DEFAULT_SPLITS, build_labels
from tests.test_foundation import ROOT


def load(path):
    return json.loads(path.read_bytes())


class ScoredEventsTest(unittest.TestCase):
    def setUp(self):
        self.qa = load(ROOT / "validation/scenarios/observed-detour.json")
        self.request = load(ROOT / self.qa["input"])
        self.scores = {"out-1": 0.9, "out-2": 0.8}

    def test_one_event_uses_qa_geometry_and_distinct_measured_witnesses(self):
        duplicate = self.request["observations"][1].copy()
        self.request["observations"].append(duplicate)
        event, = assemble_scored_events(self.request, self.scores, 0.8)
        for key, value in self.qa["event"].items():
            if key == "max_distance_m":
                self.assertAlmostEqual(event[key], value, delta=self.qa["distance_tolerance_m"])
            else:
                self.assertEqual(event[key], value)
        self.assertEqual(assemble_scored_events(self.request, self.scores, 0.81), [])

    def test_gap_and_unknown_accuracy_require_independent_evidence(self):
        points = self.request["observations"]
        keep = self.qa["hidden_case"]["visible_ids"]
        hidden = self.request | {"observations": [point for point in points if point["observation_id"] in keep]}
        self.assertEqual(assemble_scored_events(hidden, self.scores | dict.fromkeys(keep, 1), 0.8), [])

        late = datetime.fromisoformat(points[-1]["measured_at"]) + timedelta(seconds=40)
        points[-2]["measured_at"] = late.isoformat()
        points[-1]["measured_at"] = (late + timedelta(seconds=10)).isoformat()
        self.assertEqual(assemble_scored_events(self.request, self.scores, 0.8), [])

        unknown = load(ROOT / self.qa["input"])
        for point in unknown["observations"]:
            point["accuracy_m"] = None
        self.assertEqual(assemble_scored_events(unknown, self.scores, 0.8), [])
        self.assertEqual(len(assemble_scored_events(unknown, self.scores, 0.8, nominal_sim_accuracy=True)), 1)

    def test_same_scores_make_two_separate_events_when_both_returns_are_observed(self):
        original = self.request["observations"]
        second = [
            point | {"observation_id": f"second-{point['observation_id']}",
                     "measured_at": (datetime.fromisoformat(point["measured_at"]) + timedelta(minutes=2)).isoformat()}
            for point in original
        ]
        request = self.request | {"observations": original + second}
        events = assemble_scored_events(
            request, self.scores | {f"second-{key}": score for key, score in self.scores.items()}, 0.8,
        )
        self.assertEqual([event["duration_s"] for event in events], [20, 20])
        self.assertEqual([event["evidence_ids"][0] for event in events], ["out-1", "second-out-1"])

    def test_windows_use_trailing_elapsed_time_and_reset_after_a_gap(self):
        original = extract_features(self.request)
        context = dict(zip(WINDOW_COLUMNS, window_features(original)[2], strict=True))
        self.assertAlmostEqual(context["distance_mean_m"], 120, delta=0.01)
        self.assertAlmostEqual(context["distance_max_m"], 180, delta=0.01)
        self.assertAlmostEqual(context["progress_change_m"], 120, delta=0.01)
        self.assertEqual(context["duration_s"], 20)
        later = dict(zip(WINDOW_COLUMNS, window_features(original)[3], strict=True))
        self.assertEqual(later["duration_s"], 20)
        self.assertAlmostEqual(later["distance_change_m"], -180, delta=0.01)

        points = self.request["observations"]
        later_time = datetime.fromisoformat(points[-1]["measured_at"]) + timedelta(seconds=40)
        late = points[-1] | {"measured_at": later_time.isoformat(), "accuracy_m": None}
        after_gap = window_features(extract_features(self.request | {"observations": points[:3] + [late]}))[-1]
        context = dict(zip(WINDOW_COLUMNS, after_gap, strict=True))
        for key in ("duration_s", "progress_change_m", "step_available", "accuracy_available", "accuracy_reported_fraction"):
            self.assertEqual(context[key], 0)
        self.assertAlmostEqual(context["distance_max_m"], 0, delta=0.01)


@unittest.skipUnless(find_spec("sklearn"), "Run with the separate MATH ML requirements")
class RandomForestExperimentTest(unittest.TestCase):
    def test_retrain_without_test_files_and_predict_the_saved_qa_pair(self):
        qa = load(ROOT / "validation/scenarios/offline-detour.json")
        input_path = ROOT / qa["input"]
        request = load(input_path)
        with TemporaryDirectory() as temporary:
            root = Path(temporary)
            corpus, labels, features = (root / name / "manifest.json" for name in ("corpus", "labels", "features"))
            build_corpus(corpus.parent)
            label_manifest = build_labels(corpus, DEFAULT_SPLITS, labels.parent)
            feature_manifest = export_features(features.parent, corpus_path=corpus, labels_path=labels)
            first_dir, second_dir = root / "first", root / "second"
            metadata = train(features, labels, first_dir)
            self.assertEqual(metadata["supervision"]["trip_counts"], {"train": 13, "validation": 7, "test": 7})
            self.assertEqual(metadata["label_counts"], {
                "train": {"positive": 48, "negative": 200}, "validation": {"positive": 35, "negative": 111},
            })
            self.assertGreater(metadata["threshold"], 0)
            self.assertGreater(metadata["validation"]["f1"], 0)
            for manifest, root_path, key in ((label_manifest, labels.parent, "labels"),
                                             (feature_manifest, features.parent, "features")):
                for run in manifest["runs"]:
                    if run["split"] == "test":
                        (root_path / run[key]["path"]).unlink()
            self.assertEqual(train(features, labels, second_dir), metadata)

            for case in qa["cases"]:
                with self.subTest(case=case["id"]):
                    omitted = set(case["omit_observations"])
                    source = input_path
                    if omitted:
                        source = root / "loss.json"
                        source.write_text(json.dumps(request | {"observations": [
                            point for point in request["observations"] if point["observation_id"] not in omitted
                        ]}), encoding="utf-8")
                    first = predict(first_dir, source)
                    self.assertEqual(predict(second_dir, source), first)
                    self.assertEqual(len(first["events"]), case["expected"]["confirmed_detours"])
                    self.assertEqual(len(first["scores"]), len(request["observations"]) - len(omitted))
                    if omitted:
                        self.assertIn("long_gap", {gap["reason"] for gap in first["gaps"]})
                    else:
                        event, = first["events"]
                        expected = load(ROOT / "validation/scenarios/observed-detour.json")
                        self.assertEqual(event["evidence_ids"], expected["event"]["evidence_ids"])
                        self.assertAlmostEqual(event["max_distance_m"], 180, delta=expected["distance_tolerance_m"])
