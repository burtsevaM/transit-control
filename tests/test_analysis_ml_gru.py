import json
import math
import unittest
from datetime import datetime, timedelta
from importlib.util import find_spec
from pathlib import Path
from tempfile import TemporaryDirectory

from backend.analysis.ml_features import export_features
from backend.analysis.ml_random_forest import predict as predict_rf, train as train_rf
from backend.analysis.sim_corpus import build_corpus
from backend.analysis.sim_labels import DEFAULT_SPLITS, build_labels
from tests.test_foundation import ROOT

ML_AVAILABLE = find_spec("torch") is not None and find_spec("sklearn") is not None
if ML_AVAILABLE:
    import torch

    from backend.analysis.ml_gru import _batch, _masked_loss, predict, train


def load(path):
    return json.loads(path.read_bytes())


@unittest.skipUnless(ML_AVAILABLE, "Run with the separate MATH GRU requirements")
class GRUExperimentTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        temporary = TemporaryDirectory()
        cls.addClassCleanup(temporary.cleanup)
        cls.root = Path(temporary.name)
        cls.corpus, cls.labels, cls.features = (
            cls.root / name / "manifest.json" for name in ("corpus", "labels", "features")
        )
        cls.corpus_manifest = build_corpus(cls.corpus.parent)
        cls.label_manifest = build_labels(cls.corpus, DEFAULT_SPLITS, cls.labels.parent)
        cls.feature_manifest = export_features(cls.features.parent, corpus_path=cls.corpus, labels_path=cls.labels)
        cls.gru, cls.rf = cls.root / "gru", cls.root / "rf"
        cls.gru_metadata = train(cls.features, cls.labels, cls.gru)
        cls.rf_metadata = train_rf(cls.features, cls.labels, cls.rf)
        cls.qa = load(ROOT / "validation/scenarios/observed-detour.json")
        cls.input_path = ROOT / cls.qa["input"]
        cls.request = load(cls.input_path)

    def saved(self, name, observations):
        path = self.root / f"{name}.json"
        path.write_text(json.dumps(self.request | {"observations": observations}), encoding="utf-8")
        return path

    def test_shared_split_retraining_and_same_saved_qa_input(self):
        self.assertEqual(self.rf_metadata["supervision"], self.gru_metadata["supervision"])
        self.assertEqual(self.rf_metadata["label_counts"], self.gru_metadata["label_counts"])
        for manifest_path, manifest, field in (
            (self.features, self.feature_manifest, "features"), (self.labels, self.label_manifest, "labels"),
        ):
            for run in manifest["runs"]:
                if run["split"] == "test":
                    (manifest_path.parent / run[field]["path"]).unlink()

        repeat = self.root / "repeat"
        self.assertEqual(train(self.features, self.labels, repeat), self.gru_metadata)
        self.assertEqual((repeat / "weights.pt").read_bytes(), (self.gru / "weights.pt").read_bytes())
        gru, rf = predict(self.gru, self.input_path), predict_rf(self.rf, self.input_path)
        self.assertEqual(gru, predict(repeat, self.input_path))
        self.assertEqual(gru.keys(), rf.keys())
        self.assertEqual(gru["input_sha256"], rf["input_sha256"])
        for result in (gru, rf):
            event, = result["events"]
            for key, value in self.qa["event"].items():
                if key == "max_distance_m":
                    self.assertAlmostEqual(event[key], value, delta=self.qa["distance_tolerance_m"])
                else:
                    self.assertEqual(event[key], value)
        (repeat / "weights.pt").write_bytes(b"broken weights")
        with self.assertRaisesRegex(ValueError, "checksum mismatch"):
            predict(repeat, self.input_path)

    def test_heldout_package_passes_independent_qa_and_replays(self):
        from backend.analysis.ml_compare import compare
        from backend.analysis.ml_heldout import export_predictions

        first, second = self.root / "heldout", self.root / "heldout-repeat"
        export_predictions(self.corpus, self.rf, self.gru, first)
        export_predictions(self.corpus, self.rf, self.gru, second)
        for path in first.rglob("*.json"):
            self.assertEqual(path.read_bytes(), (second / path.relative_to(first)).read_bytes())
        report = compare(first / "predictions", first / "qa-inputs")
        baseline = report["summary"]["all"]["math"]
        self.assertEqual((baseline["trips"], baseline["physical_events"], baseline["tp"], baseline["fn"]), (9, 5, 2, 0))
        self.assertEqual((baseline["partial_matched"], baseline["partial_unmatched"], baseline["hidden"]), (1, 1, 1))
        self.assertEqual(report["summary"]["shortcut"]["math"]["tp"], 1)
        drift = next(row for row in report["trips"] if row["variant"] == "gps-drift")
        self.assertEqual(drift["methods"]["math"]["false_positives"], [])
        exported = load(first / "predictions/hairpin-detour/analysis-input.json")
        original = load(self.corpus.parent / "hairpin/detour/trip-01/analysis-input.json")
        self.assertEqual(exported, original)
        self.assertTrue(all(row["accuracy_m"] is None for row in exported["observations"]))

        path = first / "predictions/hairpin-detour/results.json"
        path.write_bytes(path.read_bytes() + b" ")
        with self.assertRaisesRegex(ValueError, "checksum mismatch"):
            compare(first / "predictions", first / "qa-inputs")

    def test_disputed_rows_and_padding_have_no_loss_or_target_gradient(self):
        from backend.analysis.ml_features import COLUMNS, FEATURE_REVISION

        features = {
            "feature_revision": FEATURE_REVISION, "columns": list(COLUMNS),
            "matrix": [[0] * len(COLUMNS)] * 4, "sequence_offsets": [0, 3, 4],
            "row_keys": [{"measured_at": f"2026-11-28T08:00:0{i}Z"} for i in range(4)],
        }
        _, targets = _batch([(features, [1, None, 0, 1])])
        self.assertEqual(targets.tolist(), [[1, -1, 0], [1, -1, -1]])
        logits = torch.tensor([[0.0, -100, 0], [0, 10, 100]], requires_grad=True)
        loss = _masked_loss(logits, targets)
        loss.backward()
        self.assertAlmostEqual(loss.item(), math.log(2), places=6)
        torch.testing.assert_close(logits.grad, torch.tensor([[-1 / 6, 0, 1 / 6], [-1 / 6, 0, 0]]))

    def test_prefix_filters_before_spike_detection(self):
        points = self.request["observations"]
        spike = points[1] | {"position": [0, 0.03]}
        next_fix = points[2] | {"position": [points[2]["position"][0], 0]}
        full_path = self.saved("with-spike-and-return", [points[0], spike, next_fix])
        full = predict(self.gru, full_path)
        self.assertEqual([row["observation_id"] for row in full["scores"]], ["entry", "out-2"])
        for size, point in enumerate((points[0], spike, next_fix), 1):
            with self.subTest(through=point["measured_at"]):
                result = predict(self.gru, full_path, through=point["measured_at"])
                manual = predict(self.gru, self.saved("available-prefix", [points[0], spike, next_fix][:size]))
                for key in ("scores", "events", "gaps"):
                    self.assertEqual(result[key], manual[key])
        prefix = predict(self.gru, full_path, through=spike["measured_at"])
        self.assertEqual([row["observation_id"] for row in prefix["scores"]], ["entry", "out-1"])
        self.assertEqual(prefix["events"], [])
        self.assertEqual(predict(self.gru, full_path, through="2026-11-28T07:59:59Z")["scores"], [])

    def test_two_completed_events_do_not_share_recurrent_state_across_a_gap(self):
        original = self.request["observations"]
        second = [
            point | {"observation_id": f"second-{point['observation_id']}", "measured_at": (
                datetime.fromisoformat(point["measured_at"]) + timedelta(minutes=2)
            ).isoformat()}
            for point in original
        ]
        pair = predict(self.gru, self.saved("two-detours", original + second))
        baseline = predict(self.gru, self.input_path)
        self.assertEqual([row["score"] for row in pair["scores"]], [row["score"] for row in baseline["scores"]] * 2)
        self.assertEqual([event["duration_s"] for event in pair["events"]], [20, 20])
        self.assertEqual([event["evidence_ids"][0] for event in pair["events"]], ["out-1", "second-out-1"])
        self.assertEqual([gap["reason"] for gap in pair["gaps"]], ["long_gap"])

    def test_short_visible_cut_and_missing_sensor_fields(self):
        qa_cut = load(ROOT / "validation/scenarios/observed-shortcut.json")
        cut_path = ROOT / qa_cut["input"]
        cut = predict(self.gru, cut_path)
        self.assertEqual([row["observation_id"] for row in cut["scores"]], qa_cut["event"]["evidence_ids"])
        # The 12-second cut has a shorter outside span and only one observed return.
        self.assertEqual(cut["events"], [])
        # A longer visible SIM shortcut does have the necessary GPS evidence.
        validation_group, = self.label_manifest["splits"]["validation"]
        sim_cut = next(run for run in self.corpus_manifest["runs"]
                       if run["scenario_group"] == validation_group and run["variant"] == "shortcut")
        sim_result = predict(self.gru, self.corpus.parent / sim_cut["files"]["analysis_input"]["path"],
                             nominal_sim_accuracy=True)
        self.assertEqual(len(sim_result["events"]), 1)

        no_accuracy = [point | {"accuracy_m": None, "speed_kmh": None, "heading_deg": None}
                       for point in self.request["observations"]]
        result = predict(self.gru, self.saved("missing-accuracy-heading-speed", no_accuracy))
        self.assertEqual(len(result["scores"]), len(no_accuracy))
        self.assertTrue(all(0 <= row["score"] <= 1 for row in result["scores"]))
        self.assertEqual(result["events"], [])

    def test_gps_drift_with_motion_along_the_plan(self):
        # The true path is the straight plan (latitude zero). Only selected GPS fixes drift.
        points = [
            point | {"position": [point["position"][0], 0.0004 if index in (1, 2) else 0.0],
                     "accuracy_m": 40 if index in (1, 2) else 5}
            for index, point in enumerate(self.request["observations"])
        ]
        source = self.saved("gps-drift", points)
        for model, infer in ((self.gru, predict), (self.rf, predict_rf)):
            result = infer(model, source)
            self.assertEqual(len(result["scores"]), len(points))
            self.assertEqual(result["events"], [])
