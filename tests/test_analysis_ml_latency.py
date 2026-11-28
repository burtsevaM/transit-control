import json
import unittest

from backend.analysis.gps_quality import prepare_observations
from backend.analysis.ml_events import _scan_scored_events
from backend.analysis.ml_latency import DETECTORS, replay_trip, score_replay
from backend.analysis.sim_labels import instant
from tests.test_foundation import ROOT

START = "2026-11-28T08:00:00Z"
END = "2026-11-28T08:00:50Z"


def ndjson(rows):
    return "\n".join(json.dumps(row) for row in rows).encode()


class DeliveryLatencyTest(unittest.TestCase):
    def setUp(self):
        self.case = json.loads((ROOT / "validation/scenarios/observed-detour.json").read_bytes())
        self.request = json.loads((ROOT / self.case["input"]).read_bytes())
        self.rows = [{"received_at": row["measured_at"], "observation": row}
                     for row in self.request["observations"]]
        event = self.case["event"]
        self.reference = {"visibility": "observed", "support": event, "physical": event}
        self.seen = []

    def replay(self, rows):
        def predict(prefix, _prefix_hash):
            self.seen.append([row["observation_id"] for row in prefix["observations"]])
            scores = {"out-1": 0.9, "out-2": 0.8}
            events, pending = _scan_scored_events(prefix, scores, 0.8, nominal_sim_accuracy=True)
            return {"events": events, "pending": pending, "gaps": prepare_observations(prefix)["gaps"]}

        return replay_trip(self.request["plan"], ndjson(rows), START, END, "bus-01",
                           predict, predict, lambda request, base, rf: base)[0]

    def test_late_fix_changes_only_delivered_prefix_and_repeat_adds_no_evidence(self):
        delayed = self.rows[3] | {"received_at": "2026-11-28T08:00:45Z"}
        duplicate = delayed | {"received_at": "2026-11-28T08:00:46Z"}
        frames = self.replay([duplicate, *self.rows[:3], self.rows[4], delayed])
        self.assertEqual(frames, self.replay([*self.rows[:3], delayed, self.rows[4], duplicate]))
        before, late, repeat, end = frames[-4:]
        self.assertNotIn("return-1", [packet["observation_id"] for frame in frames[:-3] for packet in frame["packets"]])
        self.assertEqual(late["packets"], [{"observation_id": "return-1", "measured_at": "2026-11-28T08:00:30Z",
                                           "duplicate": False, "out_of_order": True, "transport_s": 15}])
        self.assertTrue(repeat["packets"][0]["duplicate"])
        self.assertEqual(repeat["prefix_sha256"], late["prefix_sha256"])
        self.assertEqual(repeat["methods"], late["methods"])
        self.assertEqual(end["methods"], late["methods"])
        self.assertEqual(before["methods"]["math"]["events"], [])
        self.assertEqual(late["methods"]["math"]["events"][0]["evidence_ids"], self.case["event"]["evidence_ids"])
        self.assertEqual(self.seen[::2], self.seen[1::2])

        normal = score_replay(self.replay(self.rows), [self.reference])
        results = score_replay(frames, [self.reference])
        for name in DETECTORS:
            outcome, = results[name]["physical_events"]
            control, = normal[name]["physical_events"]
            self.assertEqual(outcome["first_detected_as"], "pending")
            self.assertEqual(outcome["first_detected"]["physical_to_model_s"], 10)
            self.assertEqual(control["final_confirmation"]["physical_to_model_s"], 30)
            confirmation = outcome["final_confirmation"]
            self.assertEqual(confirmation["physical_to_model_s"], 35)
            self.assertEqual(confirmation["wait_for_gps_s"], 30)
            self.assertEqual(confirmation["wait_for_delivery_s"], 5)
            self.assertEqual(confirmation["event"]["end_at"], self.case["event"]["end_at"])

    def test_hidden_and_open_episodes_keep_null_confirmation(self):
        hidden = self.replay([self.rows[0], self.rows[-1]])
        self.assertEqual(hidden[-1]["gaps"][0]["quality"], "unknown")
        open_trip = self.replay(self.rows[:3])
        outcomes = (
            (hidden, self.reference | {"visibility": "hidden", "support": None}, "undetected"),
            (open_trip, self.reference, "unconfirmed"),
        )
        for frames, reference, status in outcomes:
            for name, result in score_replay(frames, [reference]).items():
                with self.subTest(status=status, method=name):
                    outcome, = result["physical_events"]
                    self.assertEqual(outcome["status"], status)
                    self.assertIsNone(outcome["final_confirmation"])

    def test_final_confirmation_excludes_revoked_early_event(self):
        rows = self.rows + [
            self.rows[-1] | {"received_at": "2026-11-28T08:00:45Z"},
        ]
        frames = self.replay(rows)
        frames[-2]["methods"]["math"] = {"events": [], "pending": []}
        result = score_replay(frames, [self.reference])
        outcome, = result["math"]["physical_events"]
        self.assertEqual(outcome["final_confirmation"]["model_at"], END)
        self.assertEqual(outcome["final_confirmation"]["wait_after_evidence_s"], 10)

    def test_atomic_arrival_batch_and_conflicting_reuse(self):
        same_time = self.rows[3] | {"received_at": self.rows[4]["received_at"]}
        frames = self.replay([*self.rows[:3], self.rows[4], same_time, same_time])
        batch = frames[-2]
        self.assertEqual(instant(batch["model_at"]), instant(self.rows[4]["received_at"]))
        self.assertEqual(batch["observations"], 5)
        self.assertEqual(sum(row["duplicate"] for row in batch["packets"]), 1)
        conflict = same_time | {"observation": same_time["observation"] | {"accuracy_m": 42}}
        with self.assertRaisesRegex(ValueError, "Conflicting payloads"):
            self.replay([*self.rows, conflict])
