import unittest
from datetime import UTC, datetime, timedelta

from backend.analysis.ml_compare import _summary, score_trip


def span(start, end):
    at = datetime(2026, 11, 28, tzinfo=UTC)
    return {"start_at": (at + timedelta(seconds=start)).isoformat(),
            "end_at": (at + timedelta(seconds=end)).isoformat(), "max_distance_m": 100}


def reference(start, end, visibility="observed"):
    extent = span(start, end)
    return {"visibility": visibility, "physical": extent,
            "support": extent if visibility != "hidden" else None,
            "observed": (extent | {"start_at": None} if visibility == "partial" else extent)}


def prediction(event_id, start, end, distance=100):
    return span(start, end) | {"event_id": event_id, "max_distance_m": distance}


class HeldoutScoringTest(unittest.TestCase):
    def test_one_to_one_preserves_both_matches_despite_conflicting_candidates(self):
        expected = [reference(10, 30), reference(17, 37)]
        events = [prediction("shared", 13, 33), prediction("first-only", 5, 25)]
        result = score_trip(expected, events)
        self.assertEqual([(match["prediction"]["event_id"], match["reference"]) for match in result["matches"]],
                         [("first-only", expected[0]), ("shared", expected[1])])
        self.assertEqual(result["false_positives"], [])
        self.assertEqual(result["missed"], [])

    def test_duplicates_and_hidden_partial_are_accounted_for_separately(self):
        expected = [reference(10, 30), reference(60, 80, "partial"), reference(100, 120, "hidden"),
                    reference(130, 150)]
        events = [prediction("a", 10, 30), prediction("b", 10, 30), prediction("c", 60, 80, 120),
                  prediction("d", 100, 120)]
        result = score_trip(expected, events)
        self.assertEqual([event["event_id"] for event in result["false_positives"]], ["b", "d"])
        self.assertEqual(result["missed"], [expected[-1]])
        metric = _summary([{"variant": "normal", "methods": {"math": result}}], "math")
        self.assertEqual(metric["precision"], {"numerator": 1, "denominator": 3, "value": 1 / 3})
        self.assertEqual(metric["recall"], {"numerator": 1, "denominator": 2, "value": 0.5})
        self.assertEqual(metric["f1"]["value"], 0.4)
        self.assertEqual(metric["false_events_per_100_normal_trips"]["value"], 200)
        self.assertEqual(metric["hidden"], 1)
        self.assertEqual(metric["partial_matched"], 1)
        self.assertEqual(metric["errors"]["physical"]["start_s"]["n"], 2)
        self.assertEqual(metric["errors"]["observed"]["start_s"]["n"], 1)
        self.assertEqual(metric["errors"]["observed"]["peak_distance_m"]["mae"], 10)

    def test_iou_boundary_and_undefined_metrics(self):
        result = score_trip([reference(10, 30)], [prediction("half", 10, 20)])
        self.assertEqual(len(result["matches"]), 1)
        misses = score_trip([reference(10, 30)], [prediction("touches", 30, 40)])
        self.assertEqual(len(misses["missed"]), 1)
        metric = _summary([{"variant": "gps-drift", "methods": {"math": score_trip([], [])}}], "math")
        for key in ("precision", "recall", "f1", "false_events_per_100_normal_trips"):
            self.assertIsNone(metric[key]["value"])
