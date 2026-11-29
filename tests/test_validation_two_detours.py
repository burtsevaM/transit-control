import json
import unittest
from unittest.mock import patch

from backend.analysis.verdict import analyze_trip
from backend.simulation import simulate
from contracts.fixtures import analysis_input
from validation.two_detours import SCENARIOS, check_case


class TwoDetoursTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        source = json.loads((SCENARIOS / "two-detours-input.json").read_text(encoding="utf-8"))
        cls.references = json.loads(
            (SCENARIOS / "two-detours-expected.json").read_text(encoding="utf-8")
        )["episodes"]
        simulation = simulate(source)
        cls.truth, = simulation["ground_truth"]
        cls.request = analysis_input(source["plans"][0], simulation["deliveries"])
        cls.result = analyze_trip(cls.request)

    def test_duplicate_detection_counts_as_one_false_positive(self):
        first, second = self.result["analysis"]["events"]
        self.assertEqual(self.score([first, second, first]), {
            "matched": 2, "unobservable": 0, "missed": 0, "false_positives": 1,
        })

    def test_event_spanning_both_detours_does_not_match_either(self):
        first, second = self.result["analysis"]["events"]
        merged = first | {"end_at": second["end_at"]}
        self.assertEqual(self.score([merged]), {
            "matched": 0, "unobservable": 0, "missed": 2, "false_positives": 1,
        })

    def score(self, events):
        result = self.result | {"analysis": self.result["analysis"] | {"events": events}}
        with patch("validation.two_detours.analyze_trip", return_value=result):
            return check_case(self.request, self.truth, self.references)["scores"]
