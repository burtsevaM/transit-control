import json
import unittest
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory

from backend.analysis.gps_quality import prepare_observations
from backend.analysis.ml_latency import replay_trip, score_replay
from backend.simulation.__main__ import write_json
from validation.delivery_latency import audit, read_json

ROOT = Path(__file__).resolve().parents[1]
START = "2026-11-28T08:00:00Z"
END = "2026-11-28T08:00:50Z"


class DeliveryLatencyAcceptanceTest(unittest.TestCase):
    def test_future_deliveries_do_not_rewrite_prior_cuts_and_audit_detects_future_evidence(self):
        case = read_json(ROOT / "validation/scenarios/observed-detour.json")
        request = read_json(ROOT / case["input"])
        event = case["event"]
        reference = {"visibility": "observed", "physical": event, "support": event}
        rows = [{"received_at": point["measured_at"], "observation": point}
                for point in request["observations"]]
        rows[3]["received_at"] = "2026-11-28T08:00:45Z"
        rows.append(rows[3] | {"received_at": "2026-11-28T08:00:46Z"})

        def no_predictions(prefix, _hash):
            return {"events": [], "pending": [], "gaps": prepare_observations(prefix)["gaps"]}

        def replay(packets, end):
            journal = b"".join(json.dumps(packet).encode() + b"\n" for packet in packets)
            cuts, timings, _ = replay_trip(request["plan"], journal, START, end, "bus-01",
                                          no_predictions, no_predictions, lambda _, base, rf: base)
            return journal, cuts, timings

        journal, cuts, timings = replay(rows, END)
        _, earlier, _ = replay([*rows[:3], rows[4]], "2026-11-28T08:00:40Z")
        self.assertEqual(cuts[:len(earlier)], earlier)
        summary = score_replay(cuts, [reference])
        first, final = (summary["math"]["physical_events"][0][key]
                        for key in ("first_detected", "final_confirmation"))
        self.assertEqual(first["physical_to_model_s"], 10)
        self.assertEqual([final[key] for key in ("wait_for_gps_s", "wait_for_delivery_s",
                                               "wait_after_evidence_s", "physical_to_model_s")],
                         [30, 5, 0, 35])
        self.assertEqual(cuts[-3]["prefix_sha256"], cuts[-2]["prefix_sha256"])
        self.assertEqual(cuts[-3]["methods"], cuts[-2]["methods"])

        with TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "telemetry.ndjson").write_bytes(journal)
            write_json(root / "plan.json", request["plan"])
            files = {name: {"path": name, "sha256": sha256((root / name).read_bytes()).hexdigest()}
                     for name in ("plan.json", "telemetry.ndjson")}
            package = {"settings": {"methods": list(summary)}, "replays": [{
                "replay_id": "qa-detour", "input_files": files, "model_start_at": START,
                "model_end_at": END, "cuts": cuts,
            }]}
            write_json(root / "replay.json", package)
            write_json(root / "qa-report.json", {"replays": [{"replay_id": "qa-detour", "methods": summary}]})
            write_json(root / "timings.json", {"conditions": {}, "replays": [{
                "replay_id": "qa-detour", "cuts": timings,
            }]})
            self.assertEqual(audit(root)["replays"][0]["deliveries"], 6)
            cuts[0]["methods"]["math"]["events"] = [final["event"]]
            write_json(root / "replay.json", package)
            with self.assertRaisesRegex(ValueError, "used evidence before delivery"):
                audit(root)
