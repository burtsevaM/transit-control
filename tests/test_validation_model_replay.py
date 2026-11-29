import json
import unittest
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory

from validation.model_replay import CASES, METHODS, verify_cases


def save(root, relative, payload):
    data = json.dumps(payload).encode()
    (root / relative).write_bytes(data)
    return {"path": relative, "sha256": sha256(data).hexdigest()}


class ModelReplayAcceptanceTest(unittest.TestCase):
    def test_valid_checksum_does_not_hide_a_different_saved_verdict(self):
        with TemporaryDirectory() as workspace:
            saved, replayed = [Path(workspace) / name for name in ("saved", "replayed")]
            for root in (saved, replayed):
                root.mkdir()
                model = {"method_revision": "fixture", "model_sha256": "fixture", "threshold": 0.5,
                         "runtime": {}, "window": {"columns": ["x"]}}
                settings = save(root, "settings.json", {"math": {}, "models": {"rf": model}})
                trips = []
                for trip, (count, verdict) in CASES.items():
                    source = save(root, f"{trip}-input.json", {"trip": trip})
                    result = {"events": [{}] * count, "assessment": {"verdict": verdict}}
                    results = save(root, f"{trip}-result.json", {
                        "input_sha256": source["sha256"], "results": dict.fromkeys(METHODS, result),
                    })
                    trips.append({"trip_id": trip, "analysis_input": source, "results": results})
                manifest = {"settings": settings, "trips": trips}
                save(root, "manifest.json", manifest)
            self.assertEqual(len(verify_cases(saved, replayed)["cases"]), 2)

            row = manifest["trips"][0]
            path = row["results"]["path"]
            changed = json.loads((replayed / path).read_bytes())
            changed["results"]["hybrid"]["assessment"]["verdict"] = "fail"
            row["results"] = save(replayed, path, changed)
            save(replayed, "manifest.json", manifest)
            with self.assertRaisesRegex(ValueError, "saved and replayed results differ"):
                verify_cases(saved, replayed)
