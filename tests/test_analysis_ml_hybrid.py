import json
import unittest
from copy import deepcopy
from datetime import UTC, datetime, timedelta
from hashlib import sha256
from importlib.util import find_spec
from pathlib import Path
from tempfile import TemporaryDirectory

from backend.analysis.deviations import route_event
from backend.analysis.ml_features import export_features
from backend.analysis.ml_hybrid import _merge_predictions, run_hybrid
from backend.analysis.ml_random_forest import train
from backend.analysis.sim_corpus import build_corpus
from backend.analysis.sim_labels import DEFAULT_SPLITS, build_labels
from backend.analysis.verdict import analyze_trip
from tests.test_foundation import ROOT, check_schema


def load(path):
    return json.loads(path.read_bytes())


class HybridMergeTest(unittest.TestCase):
    plan = {"trip_id": "two-episodes", "revision": "plan-1"}
    origin = datetime(2026, 11, 28, 8, tzinfo=UTC)

    def stamp(self, seconds):
        return (self.origin + timedelta(seconds=seconds)).isoformat()

    def event(self, start, end, part="leg-a"):
        return route_event(self.plan, self.stamp(start), self.stamp(end), 180, part, [str(start), str(end)])

    def merge(self, baseline, candidates):
        ids = {fix_id for event in baseline + candidates for fix_id in event["evidence_ids"]}
        processed = [{"observation_id": name, "model_at": self.stamp(int(name)), "quality": "observed"}
                     for name in ids]
        return _merge_predictions(
            self.plan, baseline, {"events": candidates,
                                 "scores": [{"observation_id": name, "score": 0.9} for name in ids]},
            processed,
        )

    def test_union_preserves_witness_ids_and_touching_episode(self):
        base = self.event(10, 30)
        candidate = self.event(20, 40)
        next_episode = self.event(40, 60)
        events, diagnostic = self.merge([base], [candidate, next_episode])
        first, second = events
        self.assertEqual(first["start_at"], self.stamp(10))
        self.assertEqual(first["end_at"], self.stamp(40))
        self.assertEqual(first["duration_s"], 30)
        self.assertEqual(first["evidence_ids"], ["10", "20", "30", "40"])
        self.assertEqual(second, next_episode)
        self.assertEqual([row["reason"] for row in diagnostic], ["merged_with_math", "additional_gps_confirmed"])
        self.assertEqual([row["result_event_id"] for row in diagnostic], [first["event_id"], second["event_id"]])

    def test_one_candidate_cannot_join_two_math_episodes(self):
        baseline = [self.event(10, 30), self.event(50, 70)]
        events, (diagnostic,) = self.merge(baseline, [self.event(20, 60)])
        self.assertEqual(events, baseline)
        self.assertEqual(diagnostic["reason"], "overlaps_multiple_math_events")
        self.assertEqual(diagnostic["math_event_ids"], [event["event_id"] for event in baseline])
        self.assertIsNone(diagnostic["result_event_id"])

    def test_temporal_overlap_on_a_different_leg_is_ambiguous(self):
        baseline = [self.event(10, 30)]
        events, (diagnostic,) = self.merge(baseline, [self.event(20, 40, "leg-b")])
        self.assertEqual(events, baseline)
        self.assertEqual(diagnostic["reason"], "overlap_on_different_route_part")
        self.assertEqual(diagnostic["peak_score"], 0.9)


@unittest.skipUnless(find_spec("sklearn"), "Run with the separate MATH ML requirements")
class HybridReplayTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        temporary = TemporaryDirectory()
        cls.addClassCleanup(temporary.cleanup)
        cls.root = Path(temporary.name)
        corpus, labels, features = (cls.root / name / "manifest.json" for name in ("corpus", "labels", "features"))
        cls.corpus = corpus
        cls.manifest = build_corpus(corpus.parent)
        cls.labels = build_labels(corpus, DEFAULT_SPLITS, labels.parent)
        export_features(features.parent, corpus_path=corpus, labels_path=labels)
        cls.model = cls.root / "rf"
        train(features, labels, cls.model)
        cls.suite = load(ROOT / "validation/scenarios/offline-detour.json")
        cls.path = ROOT / cls.suite["input"]
        cls.request = load(cls.path)

    def save(self, name, points):
        path = self.root / f"{name}.json"
        path.write_text(json.dumps(self.request | {"observations": points}), encoding="utf-8")
        return path

    def test_visible_and_hidden_qa_detour_follow_baseline_profile(self):
        expected_event = load(ROOT / "validation/scenarios/observed-detour.json")["event"]
        for case in self.suite["cases"]:
            with self.subTest(case=case["id"]):
                omitted = set(case["omit_observations"])
                path = (self.save(case["id"], [fix for fix in self.request["observations"]
                                               if fix["observation_id"] not in omitted]) if omitted else self.path)
                run = run_hybrid(path, self.model)
                analysis = run["analysis"]
                check_schema("AnalysisResult", analysis)
                self.assertEqual(analysis, analyze_trip(load(path))["analysis"])
                self.assertEqual(len(analysis["events"]), case["expected"]["confirmed_detours"])
                self.assertEqual(analysis["assessment"]["verdict"], case["expected"]["verdict"])
                self.assertEqual(analysis["assessment"]["rules_revision"], "baseline-all-stops-1")
                self.assertEqual([row["schedule_status"] for row in run["schedule"]["stops"]],
                                 case["expected"]["stop_schedule_statuses"])
                if omitted:
                    self.assertIn("unknown", {point["quality"] for point in analysis["processed"]})
                    self.assertEqual(analysis["assessment"]["data_quality"], "partial")
                    self.assertEqual(run["hybrid"]["candidates"], [])
                else:
                    event, = analysis["events"]
                    candidate, = run["hybrid"]["candidates"]
                    self.assertEqual(event["evidence_ids"], expected_event["evidence_ids"])
                    self.assertEqual(event["start_at"], expected_event["start_at"])
                    self.assertEqual(event["end_at"], expected_event["end_at"])
                    self.assertAlmostEqual(event["max_distance_m"], expected_event["max_distance_m"], delta=0.01)
                    self.assertEqual(candidate["reason"], "merged_with_math")
                    self.assertEqual(candidate["math_event_ids"], [event["event_id"]])
                    self.assertEqual(analysis["assessment"]["event_ids"], [event["event_id"]])

    def test_repeat_and_two_separate_observed_episodes(self):
        points = self.request["observations"]
        repeat = self.save("repeat", points + [points[2].copy(), points[3].copy()])
        original = run_hybrid(self.path, self.model)
        repeated = run_hybrid(repeat, self.model)
        self.assertEqual(repeated["analysis"], original["analysis"])
        self.assertEqual(repeated["hybrid"]["candidates"], original["hybrid"]["candidates"])
        self.assertNotEqual(repeated["hybrid"]["input_sha256"], original["hybrid"]["input_sha256"])

        second = [
            fix | {"observation_id": f"second-{fix['observation_id']}", "measured_at": (
                datetime.fromisoformat(fix["measured_at"]) + timedelta(minutes=3)
            ).isoformat()}
            for fix in points
        ]
        pair = run_hybrid(self.save("two-events", points + second), self.model)
        events = pair["analysis"]["events"]
        self.assertEqual([event["duration_s"] for event in events], [20, 20])
        self.assertEqual([event["evidence_ids"][0] for event in events], ["out-1", "second-out-1"])
        self.assertEqual([row["reason"] for row in pair["hybrid"]["candidates"]], ["merged_with_math"] * 2)

    def test_replay_checks_exact_input_and_persisted_metadata_and_result(self):
        run = run_hybrid(self.path, self.model)
        saved = json.loads(json.dumps(run))
        self.assertEqual(saved["hybrid"]["input_sha256"], sha256(self.path.read_bytes()).hexdigest())
        self.assertEqual(run_hybrid(self.path, self.model, replay=saved), run)
        changed = self.root / "same-observations-new-bytes.json"
        changed.write_bytes(self.path.read_bytes() + b"\n")
        with self.assertRaisesRegex(ValueError, "input checksum"):
            run_hybrid(changed, self.model, replay=saved)
        for key in ("method_revision", "rules_revision", "merge_policy"):
            with self.subTest(field=key):
                stale = deepcopy(saved)
                stale["hybrid"][key] = "changed"
                with self.assertRaisesRegex(ValueError, "versions, settings, profile or result"):
                    run_hybrid(self.path, self.model, replay=stale)
        stale = deepcopy(saved)
        stale["analysis"]["assessment"]["verdict"] = "fail"
        with self.assertRaisesRegex(ValueError, "versions, settings, profile or result"):
            run_hybrid(self.path, self.model, replay=stale)
        with self.assertRaisesRegex(ValueError, "versions, settings, profile or result"):
            run_hybrid(self.path, self.model, nominal_sim_accuracy=True, replay=saved)

    def test_validation_adds_observable_episodes_with_explicit_sim_accuracy(self):
        groups = self.labels["splits"]["validation"]
        expected = {"detour": [220], "shortcut": [80], "normal": [], "noise": [],
                    "repeat": [], "detour-partial": [], "detour-hidden": []}
        runs = {run["variant"]: run for run in self.manifest["runs"] if run["scenario_group"] in groups}
        self.assertEqual(runs.keys(), expected.keys())
        for variant, durations in expected.items():
            with self.subTest(variant=variant):
                path = self.corpus.parent / runs[variant]["files"]["analysis_input"]["path"]
                baseline = analyze_trip(load(path))
                run = run_hybrid(path, self.model, nominal_sim_accuracy=True)
                self.assertEqual(baseline["analysis"]["events"], [])
                self.assertEqual([event["duration_s"] for event in run["analysis"]["events"]], durations)
                self.assertEqual([row["reason"] for row in run["hybrid"]["candidates"]],
                                 ["additional_gps_confirmed"] * len(durations))
                self.assertEqual(run["schedule"], baseline["schedule"])
                self.assertEqual(run["analysis"]["assessment"]["verdict"], baseline["analysis"]["assessment"]["verdict"])
