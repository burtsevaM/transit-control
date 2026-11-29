"""Cross-check a saved MATH delivery benchmark against its raw journals."""

import argparse
import json
from datetime import datetime
from hashlib import sha256
from pathlib import Path


def read_json(path):
    return json.loads(path.read_bytes())


def audit(root):
    replay = read_json(root / "replay.json")
    reports = {row["replay_id"]: row for row in read_json(root / "qa-report.json")["replays"]}
    timings = read_json(root / "timings.json")
    timing_rows = {row["replay_id"]: row["cuts"] for row in timings["replays"]}
    checked = []
    for run in replay["replays"]:
        name = run["replay_id"]

        def require(condition, detail):
            if not condition:
                raise ValueError(f"{name}: {detail}")

        files = {}
        for file_name, entry in run["input_files"].items():
            path = (root / entry["path"]).resolve()
            require(path.is_relative_to(root.resolve()), f"file outside package: {file_name}")
            files[file_name] = path.read_bytes()
            require(sha256(files[file_name]).hexdigest() == entry["sha256"], f"hash mismatch: {file_name}")
        plan = json.loads(files["plan.json"])
        packets = [json.loads(line) for line in files["telemetry.ndjson"].splitlines()]
        by_arrival = {}
        for packet in packets:
            at = datetime.fromisoformat(packet["received_at"])
            by_arrival.setdefault(at, []).append(packet["observation"])
        cuts = run["cuts"]
        expected_times = sorted({datetime.fromisoformat(run[key]) for key in ("model_start_at", "model_end_at")}
                                | by_arrival.keys())
        require([datetime.fromisoformat(cut["model_at"]) for cut in cuts] == expected_times,
                "model cuts differ from delivery timestamps")
        seen, arrivals = {}, {}
        cut_index = {}
        for cut, timing, at in zip(cuts, timing_rows[name], expected_times, strict=True):
            cut_index[at] = cut
            batch = by_arrival.get(at, [])
            require(len(cut["packets"]) == len(batch), f"wrong packet count at {at}")
            for point, record in zip(batch, cut["packets"], strict=True):
                fix_id = point["observation_id"]
                measured = datetime.fromisoformat(point["measured_at"])
                require(record["observation_id"] == fix_id and record["duplicate"] == (fix_id in seen)
                        and datetime.fromisoformat(record["measured_at"]) == measured
                        and record["transport_s"] == (at - measured).total_seconds(),
                        f"incorrect delivery for {fix_id} at {at}")
                seen.setdefault(fix_id, point)
                arrivals.setdefault(fix_id, at)
            raw = json.dumps({"plan": plan, "observations": list(seen.values())}, sort_keys=True).encode()
            require(cut["prefix_sha256"] == sha256(raw).hexdigest() and cut["observations"] == len(seen),
                    f"incorrect analyzer prefix at {at}")
            require(timing["model_at"] == cut["model_at"] and timing["observations"] == len(seen),
                    f"timing refers to a different prefix at {at}")
            for method in replay["settings"]["methods"]:
                result = cut["methods"][method]
                require(all(set(event["evidence_ids"]) <= seen.keys()
                            for event in result["events"] + result["pending"]),
                        f"{method} used evidence before delivery at {at}")
                require(all(timing["methods"][method][key] >= 0 for key in ("wall_ns", "cpu_ns")),
                        f"{method} has a negative compute duration")

        for method, report in reports[name]["methods"].items():
            for outcome in report["physical_events"]:
                first, final = outcome["first_detected"], outcome["final_confirmation"]
                expected_status = "confirmed" if final else "unconfirmed" if first else "undetected"
                require(outcome["status"] == expected_status, f"{method} inconsistent confirmation status")
                if outcome["reference"]["visibility"] == "hidden":
                    require(first is None and final is None, f"{method} assigned latency to hidden truth")
                start = datetime.fromisoformat(outcome["reference"]["physical"]["start_at"])
                for milestone, stage in ((first, outcome["first_detected_as"]), (final, "completed")):
                    if milestone is None:
                        continue
                    at = datetime.fromisoformat(milestone["model_at"])
                    event = milestone["event"]
                    result = cut_index[at]["methods"][method]
                    require(event in result["events" if stage == "completed" else "pending"],
                            f"{method} milestone absent from its cut")
                    ids = event["evidence_ids"]
                    measured = max(datetime.fromisoformat(seen[fix_id]["measured_at"]) for fix_id in ids)
                    received = max(arrivals[fix_id] for fix_id in ids)
                    require(received <= at and [
                        milestone["wait_for_gps_s"], milestone["wait_for_delivery_s"],
                        milestone["wait_after_evidence_s"], milestone["physical_to_model_s"],
                    ] == [(measured - start).total_seconds(), (received - measured).total_seconds(),
                          (at - received).total_seconds(), (at - start).total_seconds()],
                        f"{method} latency arithmetic differs at {at}")
        checked.append({"replay_id": name, "cuts": len(cuts), "deliveries": len(packets),
                        "observations": len(seen), "journal_sha256": sha256(files["telemetry.ndjson"]).hexdigest()})
    return {"replays": checked, "methods": replay["settings"]["methods"],
            "conditions": timings["conditions"]}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("package", type=Path)
    args = parser.parse_args()
    try:
        report = audit(args.package)
    except (OSError, ValueError, KeyError) as error:
        parser.exit(1, f"QA delivery latency: {error}\n")
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
