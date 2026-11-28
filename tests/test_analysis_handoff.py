import json
import unittest
from pathlib import Path
from shutil import copytree, rmtree
from tempfile import TemporaryDirectory

from backend.analysis.handoff import build_handoff, replay_handoff
from backend.analysis.sim_corpus import build_corpus
from backend.simulation import simulate
from tests.test_foundation import check_schema


class MathHandoffTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        temporary = TemporaryDirectory()
        cls.addClassCleanup(temporary.cleanup)
        root = Path(temporary.name)
        cls.corpus = root / "corpus" / "manifest.json"
        build_corpus(cls.corpus.parent)
        cls.bundle = root / "bundle"
        cls.manifest = build_handoff(cls.corpus, cls.bundle)

    def test_saved_cases_and_independent_expectations(self):
        results = replay_handoff(self.bundle)
        for run in self.manifest["runs"]:
            with self.subTest(variant=run["variant"]):
                case = self.bundle / run["variant"]
                qa = self.bundle / "qa-inputs" / run["variant"]
                simulation = json.loads((case / "simulation-input.json").read_bytes())
                request = json.loads((case / "analysis-input.json").read_bytes())
                truth = json.loads((qa / "ground-truth.json").read_bytes())
                labels = json.loads((qa / "labels.json").read_bytes())
                result = results[run["variant"]]
                for schema, data in (("AnalysisInput", request), ("AnalysisResult", result), ("GroundTruth", truth)):
                    check_schema(schema, data)
                simulated = simulate(simulation)
                packets = [json.loads(line) for line in (case / "telemetry.ndjson").read_bytes().splitlines()]
                self.assertEqual(simulated["mode"], "computed")
                self.assertEqual(simulated["deliveries"], packets)
                self.assertEqual(simulated["ground_truth"], [truth])
                self.assertEqual(result["assessment"]["rules_revision"], "baseline-all-stops-1")
                self.assertEqual(labels["label_revision"], "sim-labels-1")
                (episode,) = labels["events"]
                if run["variant"] == "detour":
                    self.assertEqual(episode["visibility"], "observed")
                    (event,) = result["events"]
                    self.assertEqual(
                        (event["kind"], event["start_at"], event["end_at"], event["route_part_id"]),
                        ("route_deviation", "2026-11-28T08:00:40+00:00", "2026-11-28T08:02:50+00:00", "hairpin:a-b"),
                    )
                    self.assertEqual(event["duration_s"], 130)
                    self.assertAlmostEqual(event["max_distance_m"], 437.47, delta=0.02)
                    self.assertEqual(result["assessment"]["verdict"], "pass")
                    self.assertEqual(result["assessment"]["stop_coverage"], 1)
                else:
                    self.assertEqual(episode["visibility"], "hidden")
                    self.assertEqual(result["events"], [])
                    self.assertEqual(result["assessment"]["verdict"], "fail")
                    self.assertEqual(result["assessment"]["stops"][0]["status"], "unknown")
                    self.assertEqual(result["assessment"]["data_quality"], "partial")
                    (gap,) = [point for point in result["processed"] if point["quality"] == "unknown"]
                    self.assertIsNone(gap["observation_id"])
                    self.assertEqual(gap["model_at"], "2026-11-28T08:01:35+00:00")

    def test_package_is_repeatable_without_qa_and_rejects_a_changed_log(self):
        with TemporaryDirectory() as temporary:
            copy = Path(temporary) / "repeat"
            build_handoff(self.corpus, copy)
            self.assertEqual(
                {path.relative_to(self.bundle): path.read_bytes() for path in self.bundle.rglob("*") if path.is_file()},
                {path.relative_to(copy): path.read_bytes() for path in copy.rglob("*") if path.is_file()},
            )
            rmtree(copy / "qa-inputs")
            self.assertEqual(replay_handoff(copy), replay_handoff(self.bundle))
            log = copy / "detour" / "telemetry.ndjson"
            log.write_bytes(log.read_bytes() + b"\n")
            with self.assertRaisesRegex(ValueError, "checksum mismatch"):
                replay_handoff(copy)

    def test_corrupt_source_does_not_publish_a_partial_bundle(self):
        with TemporaryDirectory() as temporary:
            root = Path(temporary)
            corpus = copytree(self.corpus.parent, root / "corpus")
            log = corpus / "hairpin" / "detour-hidden" / "telemetry.ndjson"
            log.write_bytes(b"")
            with self.assertRaisesRegex(ValueError, "checksum mismatch"):
                build_handoff(corpus / "manifest.json", root / "output")
            self.assertFalse((root / "output").exists())
