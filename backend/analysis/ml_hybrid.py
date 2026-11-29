"""Combine computed MATH facts with GPS-confirmed Random Forest candidates."""

import argparse
import json
from collections import defaultdict
from hashlib import sha256
from pathlib import Path

from jsonschema import ValidationError

from backend.analysis.deviations import route_event
from backend.analysis.gps_quality import _instant
from backend.analysis.ml_events import EVENT_SETTINGS, METHOD_REVISION as EVENT_REVISION
from backend.analysis.ml_features import FEATURE_REVISION
from backend.analysis.ml_random_forest import DEFAULT_MODEL, METHOD_REVISION as RF_REVISION, WINDOW_S, predict
from backend.analysis.ml_training import ml_runtime
from backend.analysis.verdict import _RESULT, _route_limit_reasons, analyze_trip, assess_trip
from contracts.fixtures import JsonObject

METHOD_REVISION = "math-rf-hybrid-1"
MERGE_POLICY = "positive_time_overlap_same_route_part_unique_math_event"


def _event_times(event):
    return _instant(event["start_at"]), _instant(event["end_at"])


def _merge_predictions(plan, math_events, prediction, processed):
    measured = {row["observation_id"]: _instant(row["model_at"])
                for row in processed if row["quality"] == "observed"}
    scores = {row["observation_id"]: row["score"] for row in prediction["scores"]}
    candidates = []
    additional = []
    matches = defaultdict(list)
    math_intervals = [(event, *_event_times(event)) for event in math_events]
    for event in prediction["events"]:
        start, end = _event_times(event)
        overlapping = [item for item, left, right in math_intervals if max(left, start) < min(right, end)]
        peak_score = max(scores[fix_id] for fix_id in event["evidence_ids"]
                         if fix_id in scores and start <= measured[fix_id] < end)
        diagnostic = {
            "event": event, "peak_score": peak_score,
            "math_event_ids": [item["event_id"] for item in overlapping], "result_event_id": None,
        }
        candidates.append(diagnostic)
        if not overlapping:
            diagnostic.update(reason="additional_gps_confirmed", result_event_id=event["event_id"])
            additional.append(event)
        elif len(overlapping) > 1:
            diagnostic["reason"] = "overlaps_multiple_math_events"
        elif overlapping[0]["route_part_id"] != event["route_part_id"]:
            diagnostic["reason"] = "overlap_on_different_route_part"
        else:
            diagnostic["reason"] = "merged_with_math"
            matches[overlapping[0]["event_id"]].append(diagnostic)

    merged = []
    for base in math_events:
        overlapping = matches.get(base["event_id"])
        if not overlapping:
            merged.append(base)
            continue
        group = [base, *(row["event"] for row in overlapping)]
        start = min(_event_times(event)[0] for event in group)
        end = max(_event_times(event)[1] for event in group)
        evidence = {fix_id for event in group for fix_id in event["evidence_ids"]}
        combined = route_event(
            plan, start.isoformat(), end.isoformat(), max(event["max_distance_m"] for event in group),
            base["route_part_id"], sorted(evidence, key=lambda fix_id: (measured[fix_id], fix_id)),
        )
        merged.append(combined)
        for row in overlapping:
            row["result_event_id"] = combined["event_id"]

    return sorted(merged + additional, key=_event_times), candidates


def run_hybrid(
    input_path: Path, model_dir: Path = DEFAULT_MODEL, *, vehicle_id: str | None = None,
    nominal_sim_accuracy: bool = False, replay: JsonObject | None = None,
) -> JsonObject:
    """Run the local hybrid and optionally verify a previously saved result."""
    data = input_path.read_bytes()
    input_hash = sha256(data).hexdigest()
    if replay is not None and replay["hybrid"]["input_sha256"] != input_hash:
        raise ValueError("Replay input checksum mismatch")

    request = json.loads(data)
    run = analyze_trip(request, vehicle_id=vehicle_id)
    prediction = predict(model_dir, input_path, nominal_sim_accuracy=nominal_sim_accuracy)
    if prediction["input_sha256"] != input_hash:
        raise ValueError("Random Forest and MATH must use the same saved AnalysisInput")
    run = combine_hybrid(request, run, prediction)
    if replay is not None and replay != run:
        raise ValueError("Replay does not match the saved versions, settings, profile or result")
    return run


def combine_hybrid(request: JsonObject, run: JsonObject, prediction: JsonObject) -> JsonObject:
    """Reuse the hybrid with MATH and RF results computed on the same input."""
    baseline = run["analysis"]
    if prediction["method_revision"] != RF_REVISION or prediction["gaps"] != run["route"]["gaps"]:
        raise ValueError("Random Forest and MATH GPS preparation must agree")

    plan = request["plan"]
    events, candidates = _merge_predictions(plan, baseline["events"], prediction, baseline["processed"])
    assessment = assess_trip(
        plan, run["schedule"], events, vehicle_id=baseline["assessment"]["vehicle_id"],
        gps_quality=baseline["assessment"]["data_quality"],
    )
    assessment["reasons"].extend(_route_limit_reasons(run["route"]))
    analysis = baseline | {"events": events, "assessment": assessment}
    _RESULT.validate(analysis)

    hybrid = {
        "version": 1, "method_revision": METHOD_REVISION, "contract_revision": "foundation-v1",
        "input_sha256": prediction["input_sha256"], "plan_revision": plan["revision"],
        "rules_revision": assessment["rules_revision"], "vehicle_id": assessment["vehicle_id"],
        "merge_policy": MERGE_POLICY, "runtime": ml_runtime(),
        "model": {
            "method_revision": prediction["method_revision"], "model_sha256": prediction["model_sha256"],
            "feature_revision": FEATURE_REVISION, "window_s": WINDOW_S,
            "event_revision": EVENT_REVISION, "event_settings": EVENT_SETTINGS,
            "threshold": prediction["threshold"], "nominal_sim_accuracy": prediction["nominal_sim_accuracy"],
        },
        "math_event_ids": [event["event_id"] for event in baseline["events"]],
        "candidates": candidates,
    }
    return run | {"analysis": analysis, "hybrid": hybrid}


def main() -> None:
    parser = argparse.ArgumentParser(description="Run the local computed MATH and Random Forest hybrid")
    parser.add_argument("--input", type=Path, required=True, metavar="ANALYSIS_INPUT.json")
    parser.add_argument("--model-dir", type=Path, default=DEFAULT_MODEL, help="Locally trained RF model directory")
    parser.add_argument("--vehicle-id", help="Vehicle ID for an input without observations")
    parser.add_argument("--nominal-sim-accuracy", action="store_true", help="Use only with verified synthetic SIM GPS")
    parser.add_argument("--replay", type=Path, metavar="HYBRID_RESULT.json", help="Verify a saved hybrid result")
    args = parser.parse_args()
    try:
        replay = None
        if args.replay is not None:
            replay = json.loads(args.replay.read_bytes())
            if not isinstance(replay, dict):
                raise ValueError("Expected a saved hybrid result object")
        run = run_hybrid(
            args.input, args.model_dir, vehicle_id=args.vehicle_id,
            nominal_sim_accuracy=args.nominal_sim_accuracy, replay=replay,
        )
    except (OSError, ValueError, TypeError, KeyError, OverflowError, ValidationError) as error:
        parser.exit(1, f"MATH hybrid: {error}\n")
    except ImportError as error:
        parser.exit(1, f"MATH hybrid: install backend/analysis/requirements-ml.txt ({error})\n")
    print(json.dumps(run, ensure_ascii=False, indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
