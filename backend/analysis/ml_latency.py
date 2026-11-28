"""Measure CPU analyzers on saved SIM deliveries and score their times with separate QA truth."""

import argparse
import json
import os
import platform
from hashlib import sha256
from itertools import groupby
from pathlib import Path
from statistics import median, quantiles
from subprocess import DEVNULL, CalledProcessError, check_output
from tempfile import TemporaryDirectory
from time import perf_counter_ns, process_time_ns

from jsonschema import ValidationError

from backend.analysis.gps_quality import _INPUT, _SCHEMA
from backend.analysis.ml_compare import MATCH_POLICY, REFERENCE, _expectations, _matches
from backend.analysis.ml_heldout import GRU_MODEL, MATH_OPTIONS, RF_MODEL, _controls, _entry, _reference_settings
from backend.analysis.sim_corpus import DEFAULT_OUTPUT as CORPUS, stamp
from backend.analysis.sim_labels import assign_groups, checked_file, instant, interval
from backend.analysis.verdict import analyze_trip
from backend.simulation.__main__ import write_json

DEFAULT_OUTPUT = Path("data/generated/math-delivery-latency")
REVISION = "delivery-prefix-latency-1"
DETECTORS = ("math", "rf", "gru", "hybrid")
_DELIVERY = _INPUT.evolve(schema=_SCHEMA | {"$ref": "#/$defs/Delivery"})


def _peak_rss_bytes():
    try:
        import resource
    except ImportError:
        return None
    peak = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    return peak if platform.system() == "Darwin" else peak * 1024


def _deliveries(raw):
    rows = []
    for index, line in enumerate(raw.splitlines(), 1):
        try:
            packet = json.loads(line)
            _DELIVERY.validate(packet)
            received, measured = instant(packet["received_at"]), instant(packet["observation"]["measured_at"])
            if received < measured:
                raise ValueError("received_at precedes measured_at")
        except (ValueError, ValidationError) as error:
            raise ValueError(f"NDJSON line {index}: {error}") from error
        rows.append((received, measured, packet["observation"]))
    return sorted(rows, key=lambda row: row[0])


def _prefixes(plan, deliveries, start, end, vehicle_id):
    observations = {}
    newest_measurement = None
    by_time = {at: list(rows) for at, rows in groupby(deliveries, key=lambda row: row[0])}
    if start > end or any(at < start for at in by_time):
        raise ValueError("Invalid model window for the delivery journal")
    for at in sorted({start, end, *by_time}):
        packets = []
        latest = newest_measurement
        for _, measured, fix in by_time.get(at, []):
            if fix["trip_id"] != plan["trip_id"] or fix["vehicle_id"] != vehicle_id:
                raise ValueError("Expected deliveries for the saved trip and vehicle")
            fix_id = fix["observation_id"]
            duplicate = fix_id in observations
            if duplicate and observations[fix_id] != fix:
                raise ValueError(f"Conflicting payloads for observation {fix_id}")
            if not duplicate:
                observations[fix_id] = fix
                latest = max(latest, measured) if latest else measured
            packets.append({
                "observation_id": fix_id, "measured_at": fix["measured_at"], "duplicate": duplicate,
                "out_of_order": not duplicate and newest_measurement is not None and measured < newest_measurement,
                "transport_s": (at - measured).total_seconds(),
            })
        newest_measurement = latest
        yield {"model_at": stamp(at), "packets": packets, "observations": len(observations),
               "latest_measured_at": stamp(latest) if latest else None}, {
                   "plan": plan, "observations": list(observations.values()),
               }


def _measured(function, *args, **kwargs):
    start_cpu, start_wall = process_time_ns(), perf_counter_ns()
    result = function(*args, **kwargs)
    return result, {"wall_ns": perf_counter_ns() - start_wall, "cpu_ns": process_time_ns() - start_cpu}


def replay_trip(plan, raw, start, end, vehicle_id, rf_predict, gru_predict, combine_hybrid):
    """Replay one trip with model time advancing on delivery batches and saved boundaries."""
    frames, timings = [], []
    settings = None
    for frame, prefix in _prefixes(plan, _deliveries(raw), instant(start), instant(end), vehicle_id):
        prefix_hash = sha256(json.dumps(prefix, sort_keys=True, allow_nan=False).encode()).hexdigest()
        base, math_time = _measured(analyze_trip, prefix, vehicle_id=vehicle_id, **MATH_OPTIONS)
        rf, rf_time = _measured(rf_predict, prefix, prefix_hash)
        gru, gru_time = _measured(gru_predict, prefix, prefix_hash)
        hybrid, merge_time = _measured(combine_hybrid, prefix, base, rf)
        route = base["route"]
        math_pending = [
            candidate for candidate in route["diagnostics"]["candidates"]
            if candidate["reason"] == "return_unobserved" and candidate["entry_observed"]
            and candidate["outside_confirmed"]
        ]
        if rf["gaps"] != route["gaps"] or gru["gaps"] != route["gaps"]:
            raise ValueError("Detectors disagree on GPS preparation for the same prefix")

        frames.append(frame | {
            "prefix_sha256": prefix_hash, "gaps": route["gaps"], "math_diagnostics": route["diagnostics"],
            "methods": {
                "math": {"events": base["analysis"]["events"], "pending": math_pending},
                "rf": {"events": rf["events"], "pending": rf["pending"]},
                "gru": {"events": gru["events"], "pending": gru["pending"]},
                "hybrid": {"events": hybrid["analysis"]["events"], "pending": [
                    candidate | {"source": name}
                    for name, candidates in (("math", math_pending), ("rf", rf["pending"]))
                    for candidate in candidates
                ]},
            },
        })
        timings.append({"model_at": frame["model_at"], "observations": frame["observations"], "methods": {
            "math": math_time, "rf": rf_time, "gru": gru_time,
            "hybrid_merge": merge_time, "hybrid": {key: math_time[key] + rf_time[key] + merge_time[key]
                                                   for key in merge_time},
        }})
        current_settings = _reference_settings(base)
        if settings is not None and current_settings != settings:
            raise ValueError("MATH settings changed during replay")
        settings = current_settings
    return frames, timings, settings


def _pending_overlap(support, candidate):
    start, end = interval(candidate)
    left, right = interval(support)
    return max(0, (min(end, right) - max(start, left)).total_seconds()) / (end - start).total_seconds()


def _pending_pairs(expected, pending, confirmed_indices):
    candidates = [row | {"end_at": row["last_outside_at"], "event_id": index}
                  for index, row in enumerate(pending)]
    available = [row if index not in confirmed_indices else {"visibility": "hidden"}
                 for index, row in enumerate(expected)]
    return _matches(available, candidates, overlap=_pending_overlap)


def _milestone(index, event, frames, packets, physical_start):
    if index is None:
        return None
    evidence = [packets[fix_id] for fix_id in event["evidence_ids"]]
    measured = max(instant(row["measured_at"]) for row in evidence)
    received = max(row["received_at"] for row in evidence)
    at = instant(frames[index]["model_at"])
    return {
        "model_at": stamp(at), "event": event,
        "latest_evidence_measured_at": stamp(measured), "all_evidence_received_at": stamp(received),
        "physical_to_model_s": (at - physical_start).total_seconds(),
        "wait_for_gps_s": (measured - physical_start).total_seconds(),
        "wait_for_delivery_s": (received - measured).total_seconds(),
        "wait_after_evidence_s": (at - received).total_seconds(),
    }


def score_replay(frames, expected):
    """Join model output to physical truth after replay. Confirmations may be revised by late GPS."""
    packets = {
        row["observation_id"]: row | {"received_at": instant(frame["model_at"])}
        for frame in frames for row in frame["packets"] if not row["duplicate"]
    }
    results = {}
    for method in DETECTORS:
        completed = [
            {ref: events[pos] for pos, ref in _matches(expected, events).items()}
            for events in (frame["methods"][method]["events"] for frame in frames)
        ]
        pending = [
            {ref: frame["methods"][method]["pending"][pos] for pos, ref in
             _pending_pairs(expected, frame["methods"][method]["pending"], paired).items()}
            for frame, paired in zip(frames, completed, strict=True)
        ]
        outcomes = []
        for ref, reference in enumerate(expected):
            start = instant(reference["physical"]["start_at"])
            first = next((index for index, (closed, open_) in enumerate(zip(completed, pending, strict=True))
                          if ref in closed or ref in open_), None)
            initial_event = None if first is None else completed[first].get(ref, pending[first].get(ref))
            # Confirmation starts at the first cut in the uninterrupted suffix matching this reference.
            stable = next((index + 1 for index in range(len(completed) - 1, -1, -1)
                           if ref not in completed[index]), 0)
            confirmed = stable < len(completed)
            outcomes.append({
                "reference": reference,
                "status": "confirmed" if confirmed else "unconfirmed" if first is not None else "undetected",
                "first_detected": _milestone(first, initial_event, frames, packets, start),
                "first_detected_as": None if first is None else "completed" if ref in completed[first] else "pending",
                "final_confirmation": _milestone(stable, completed[stable][ref], frames, packets, start)
                if confirmed else None,
            })
        final = frames[-1]["methods"][method]
        results[method] = {
            "physical_events": outcomes, "final_pending": final["pending"],
            "unmatched_final_events": [event for pos, event in enumerate(final["events"])
                                       if pos not in _matches(expected, final["events"])],
        }
    return results


def _read_log(root, entry):
    path = (root / entry["path"]).resolve()
    if not path.is_relative_to(root):
        raise ValueError(f"Delivery journal path outside its root: {entry['path']}")
    raw = path.read_bytes()
    if sha256(raw).hexdigest() != entry["sha256"]:
        raise ValueError(f"Delivery journal checksum mismatch: {entry['path']}")
    return raw


def _with_delayed_returns(raw):
    """A transport-only variant of the saved hairpin detour, with original GPS payloads."""
    packets = [json.loads(line) for line in raw.splitlines()]
    times = {"2026-11-28T08:03:10Z": "2026-11-28T08:03:35Z", "2026-11-28T08:03:20Z": "2026-11-28T08:03:45Z"}
    selected = {
        packet["observation"]["measured_at"]: packet for packet in packets
        if packet["observation"]["measured_at"] in times
    }
    if selected.keys() != times.keys():
        raise ValueError("Expected both saved GPS return witnesses for the transport stress case")
    for measured, packet in selected.items():
        packet["received_at"] = times[measured]
    packets.append(selected["2026-11-28T08:03:20Z"] | {"received_at": "2026-11-28T08:03:46Z"})
    packets.sort(key=lambda packet: instant(packet["received_at"]))
    return "".join(json.dumps(packet, ensure_ascii=False, allow_nan=False) + "\n" for packet in packets).encode()


def _timing_summary(trips):
    summary = {}
    for method in (*DETECTORS, "hybrid_merge"):
        summary[method] = {}
        for key in ("wall_ns", "cpu_ns"):
            values = [row["methods"][method][key] for trip in trips for row in trip["cuts"]]
            summary[method][key] = {"n": len(values), "total": sum(values), "p50": median(values),
                                    "p95": quantiles(values, n=100, method="inclusive")[94], "max": max(values)}
    return summary


def _hardware():
    name = platform.processor() or platform.machine()
    frequency = None
    if platform.system() == "Darwin":
        for key in ("machdep.cpu.brand_string", "hw.cpufrequency"):
            try:
                value = check_output(["sysctl", "-n", key], text=True, stderr=DEVNULL).strip()
            except (OSError, CalledProcessError):
                continue
            if key == "machdep.cpu.brand_string":
                name = value
            elif value.isdecimal():
                frequency = int(value)
    elif Path("/proc/cpuinfo").is_file():
        for line in Path("/proc/cpuinfo").read_text().splitlines():
            key, _, value = line.partition(":")
            if key.strip() in {"model name", "Hardware"}:
                name = value.strip()
                break
    return {"device": "cpu", "name": name, "logical_cpus": os.cpu_count(), "nominal_cpu_hz": frequency,
            "platform": platform.platform(), "machine": platform.machine()}


def benchmark(corpus_path, rf_dir, gru_dir, output):
    from functools import partial

    import torch
    from threadpoolctl import threadpool_limits

    from backend.analysis.ml_gru import load_model as load_gru, predict_request as predict_gru
    from backend.analysis.ml_hybrid import MERGE_POLICY, METHOD_REVISION, combine_hybrid
    from backend.analysis.ml_random_forest import load_model as load_rf, predict_request as predict_rf

    if output.exists():
        raise FileExistsError(f"Choose a new output directory: {output}")
    corpus_path = corpus_path.resolve()
    corpus_bytes = corpus_path.read_bytes()
    corpus = json.loads(corpus_bytes)
    corpus_hash = sha256(corpus_bytes).hexdigest()
    if corpus.get("version") != 1 or corpus.get("mode") != "computed":
        raise ValueError("Expected a computed v1 SIM corpus manifest")

    conditions = _hardware()
    torch.set_num_threads(1)
    rf_model, rf = load_rf(rf_dir)
    gru_model, gru = load_gru(gru_dir)
    supervision = rf["supervision"]
    if gru["supervision"] != supervision or supervision["corpus_manifest_sha256"] != corpus_hash:
        raise ValueError("RF and GRU must use the same frozen corpus and supervision")
    assignment = assign_groups({"version": 1, **supervision["splits"]},
                               {row["scenario_group"] for row in corpus["runs"]})
    runs = [row for row in corpus["runs"] if assignment[row["scenario_group"]] == "test"]
    refs_raw = REFERENCE.read_bytes()
    reference = json.loads(refs_raw)
    if reference["matching"] != MATCH_POLICY or len(runs) != supervision["trip_counts"]["test"]:
        raise ValueError("Expected the independent QA protocol and frozen test split")

    rf_predict = partial(predict_rf, rf_model, rf, nominal_sim_accuracy=True, include_pending=True)
    gru_predict = partial(predict_gru, gru_model, gru, nominal_sim_accuracy=True, include_pending=True)
    output.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=output.parent) as workspace:
        workspace = Path(workspace).resolve()
        stage = workspace / "benchmark"
        qa_inputs, inputs = stage / "qa-inputs", stage / "inputs"
        inputs.mkdir(parents=True)
        qa_inputs.mkdir()
        sources = [(corpus_path.parent, row) for row in runs] + list(_controls(workspace, corpus_path.parent, runs))
        trip_ids = {row["trip_id"] for _, row in sources}
        if len(sources) != len(trip_ids) or trip_ids != reference["cases"].keys():
            raise ValueError("Expected one delivery log for each independent held-out case")
        replay, timings, qa = [], [], []
        math = None
        with threadpool_limits(limits=1):
            for root, row in sources:
                trip_id = row["trip_id"]
                files = row["files"]
                plan, = checked_file(root, files["plans"])
                sim = checked_file(root, files["simulation_input"])
                if plan["trip_id"] != trip_id or sim["plans"] != [plan] or sim["config"]["vehicle_count"] != 1:
                    raise ValueError(f"{trip_id}: expected one saved plan and vehicle")
                raw = _read_log(root, files["deliveries"])
                variants = [(trip_id, raw)]
                if trip_id == "hairpin-detour":
                    variants.append((f"{trip_id}-delayed-repeat", _with_delayed_returns(raw)))
                for replay_id, journal in variants:
                    saved = inputs / replay_id
                    saved.mkdir()
                    write_json(saved / "plan.json", plan)
                    write_json(saved / "simulation-input.json", sim)
                    (saved / "telemetry.ndjson").write_bytes(journal)
                    frames, times, settings = replay_trip(
                        plan, journal, row["model_start_at"], row["model_end_at"], "bus-01",
                        rf_predict, gru_predict, combine_hybrid,
                    )
                    if math is not None and settings != math:
                        raise ValueError("MATH settings differ between replay cases")
                    math = settings
                    record = {
                        "replay_id": replay_id, "trip_id": trip_id, "variant": row["variant"],
                        "seed": row["seed"], "sim_input_versions": row["versions"], "plan_revision": plan["revision"],
                        "sample_interval_s": sim["config"]["sample_interval_s"],
                        "model_start_at": row["model_start_at"], "model_end_at": row["model_end_at"],
                        "input_files": {path.name: _entry(stage, path) for path in sorted(saved.iterdir())},
                        "packets": sum(len(frame["packets"]) for frame in frames),
                        "observations": frames[-1]["observations"],
                    }
                    replay.append(record | {"cuts": frames})
                    timings.append({"replay_id": replay_id, "cuts": times})
        # QA joins the output only after every analyzer has run.
        by_id = {row["trip_id"]: (root, row) for root, row in sources}
        for run in replay:
            root, row = by_id[run["trip_id"]]
            case = reference["cases"][run["trip_id"]]
            truth = checked_file(root, row["files"]["qa_ground_truth"])
            request = checked_file(root, row["files"]["analysis_input"])
            expected = _expectations(request, truth, case)
            truth_path = qa_inputs / f"{run['trip_id']}.json"
            write_json(truth_path, truth)
            qa.append({"replay_id": run["replay_id"], "trip_id": run["trip_id"], "slices": case["slices"],
                       "ground_truth": _entry(stage, truth_path), "methods": score_replay(run["cuts"], expected)})

        settings = {
            "revision": REVISION, "mode": "computed", "contract": "foundation-v1", "scope": "synthetic_sim",
            "corpus_sha256": corpus_hash, "corpus_trips": len(corpus["runs"]), "methods": list(DETECTORS),
            "models": {"rf": rf, "gru": gru}, "math": math,
            "hybrid": {"revision": METHOD_REVISION, "merge_policy": MERGE_POLICY},
            "counts": {"replays": len(replay), "trips": len(trip_ids), "vehicles_per_replay": 1,
                       "packets": sum(row["packets"] for row in replay),
                       "observations": sum(row["observations"] for row in replay),
                       "cuts": sum(len(row["cuts"]) for row in replay)},
        }
        write_json(stage / "replay.json", {"settings": settings, "replays": replay})
        write_json(stage / "qa-report.json", {"revision": REVISION, "matching": MATCH_POLICY,
                                               "qa_reference_sha256": sha256(refs_raw).hexdigest(), "replays": qa})
        write_json(stage / "timings.json", {
            "revision": REVISION, "conditions": conditions | {
                "compute_threads": 1, "peak_rss_bytes": _peak_rss_bytes(),
            },
            "counts": settings["counts"], "summary": _timing_summary(timings), "replays": timings,
        })
        stage.rename(output)
    return settings["counts"]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--corpus-manifest", type=Path, default=CORPUS / "manifest.json")
    parser.add_argument("--rf-model", type=Path, default=RF_MODEL)
    parser.add_argument("--gru-model", type=Path, default=GRU_MODEL)
    parser.add_argument("--output-dir", type=Path, default=DEFAULT_OUTPUT)
    args = parser.parse_args()
    try:
        counts = benchmark(args.corpus_manifest, args.rf_model, args.gru_model, args.output_dir)
    except (OSError, ValueError, KeyError, TypeError, ValidationError, ImportError) as error:
        parser.exit(1, f"MATH delivery latency: {error}\n")
    print(f"mode=computed replays={counts['replays']} cuts={counts['cuts']} output={args.output_dir}")


if __name__ == "__main__":
    main()
