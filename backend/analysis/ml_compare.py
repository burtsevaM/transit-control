"""Score the held-out prediction package against independent offline QA references."""

import argparse
import json
from hashlib import sha256
from pathlib import Path
from statistics import mean

from backend.analysis.route_metrics import measure_route_positions
from backend.analysis.sim_labels import ROOT, checked_file, instant, interval
from backend.simulation.__main__ import write_json
from backend.simulation.scenario import ROUTE_KINDS

REFERENCE = ROOT / "backend/analysis/examples/heldout-qa.json"
MATCH_POLICY = {"revision": "heldout-route-events-1", "minimum_time_iou": 0.5}


def _iou(left, right):
    start, end = interval(left)
    other_start, other_end = interval(right)
    intersection = max(0, (min(end, other_end) - max(start, other_start)).total_seconds())
    return intersection / (max(end, other_end) - min(start, other_start)).total_seconds()


def _matches(expected, predicted, *, overlap=_iou):
    """Find maximum-cardinality pairs; preserve observed matches ahead of partial ones."""
    pairs = {}
    for visibility in ("observed", "partial"):
        options = {}
        for index, event in enumerate(expected):
            if event["visibility"] != visibility:
                continue
            candidates = [(overlap(event["support"], actual), actual["event_id"], pos)
                          for pos, actual in enumerate(predicted)]
            options[index] = [pos for iou, _, pos in sorted(candidates, key=lambda x: (-x[0], x[1]))
                              if iou >= MATCH_POLICY["minimum_time_iou"]]

        def assign(index, visited):
            for pos in options[index]:
                if pos in visited:
                    continue
                visited.add(pos)
                owner = pairs.get(pos)
                if owner is None or (owner in options and assign(owner, visited)):
                    pairs[pos] = index
                    return True
            return False

        for index in options:
            assign(index, set())
    return pairs


def _peak(plan, positions):
    return max(distance for distance, _ in measure_route_positions(plan["coordinates"], positions))


def _expectations(request, truth, case):
    trip_id = request["plan"]["trip_id"]
    if truth["trip_id"] != trip_id:
        raise ValueError(f"{trip_id}: ground truth belongs to another trip")
    executed = sorted((row for row in truth["executed_events"] if row["kind"] in ROUTE_KINDS), key=interval)
    if [row["kind"] for row in executed] != [row["kind"] for row in case["events"]]:
        raise ValueError(f"{trip_id}: executed maneuvers differ from the independent expectations")
    if sorted(row["kind"] for row in truth["executed_events"] if row["kind"] not in ROUTE_KINDS) != case["effects"]:
        raise ValueError(f"{trip_id}: executed GPS or delivery effects differ from the independent expectations")

    fixes = {instant(row["measured_at"]): row["position"] for row in request["observations"]}
    references = []
    for event, label in zip(executed, case["events"], strict=True):
        start, end = interval(event)
        physical = {key: event[key] for key in ("start_at", "end_at")} | {
            "max_distance_m": _peak(request["plan"], [
                row["position"] for row in truth["positions"] if start <= instant(row["model_at"]) <= end
            ]),
        }
        support = label.get("support")
        observed = None
        if support:
            left, right = interval(support)
            if left >= right or left not in fixes or right not in fixes or max(start, left) >= min(end, right):
                raise ValueError(f"{trip_id}: invalid GPS support anchors")
            observed = label["observed"] | {
                "max_distance_m": _peak(request["plan"], [
                    position for at, position in fixes.items() if left <= at <= right and start <= at < end
                ]),
            }
        elif any(start <= at < end for at in fixes):
            raise ValueError(f"{trip_id}: fully hidden reference contains GPS measurements")
        references.append(label | {"physical": physical, "observed": observed})
    return references


def _errors(predicted, reference):
    return {
        name: {
            key: None if data[key] is None else (
                predicted[key] - data[key] if key == "max_distance_m"
                else (instant(predicted[key]) - instant(data[key])).total_seconds()
            )
            for key in ("start_at", "end_at", "max_distance_m")
        }
        for name, data in (("physical", reference["physical"]), ("observed", reference["observed"]))
    }


def score_trip(expected, events):
    predicted = sorted(events, key=lambda row: (*interval(row), row["event_id"]))
    pairs = _matches(expected, predicted)
    used = set(pairs.values())
    return {
        "matches": [
            {"prediction": predicted[pos], "reference": expected[index],
             "signed_errors": _errors(predicted[pos], expected[index])}
            for pos, index in sorted(pairs.items())
        ],
        "false_positives": [event for pos, event in enumerate(predicted) if pos not in pairs],
        "missed": [row for index, row in enumerate(expected) if row["visibility"] == "observed" and index not in used],
        "partial_unmatched": [row for index, row in enumerate(expected)
                              if row["visibility"] == "partial" and index not in used],
        "hidden": [row for row in expected if row["visibility"] == "hidden"],
    }


def _ratio(numerator, denominator):
    return {"numerator": numerator, "denominator": denominator,
            "value": numerator / denominator if denominator else None}


def _summary(trips, method):
    outcomes = [row["methods"][method] for row in trips]
    matches = [match for outcome in outcomes for match in outcome["matches"]]
    tp = sum(match["reference"]["visibility"] == "observed" for match in matches)
    partial = len(matches) - tp
    fp, fn, hidden, partial_unmatched = (
        sum(len(outcome[key]) for outcome in outcomes)
        for key in ("false_positives", "missed", "hidden", "partial_unmatched")
    )
    normal = [row for row in trips if row["variant"] == "normal"]
    normal_fp = sum(len(row["methods"][method]["false_positives"]) for row in normal)
    errors = {}
    for boundary in ("physical", "observed"):
        errors[boundary] = {}
        for key, label in (("start_at", "start_s"), ("end_at", "end_s"), ("max_distance_m", "peak_distance_m")):
            values = [match["signed_errors"][boundary][key] for match in matches
                      if match["signed_errors"][boundary][key] is not None]
            errors[boundary][label] = {
                "n": len(values), "mae": mean(map(abs, values)) if values else None,
                "mean_signed": mean(values) if values else None,
            }
    return {
        "trips": len(trips), "physical_events": tp + fn + partial + partial_unmatched + hidden,
        "predicted_events": tp + partial + fp, "tp": tp, "fp": fp, "fn": fn, "hidden": hidden,
        "partial_matched": partial, "partial_unmatched": partial_unmatched,
        "precision": _ratio(tp, tp + fp), "recall": _ratio(tp, tp + fn), "f1": _ratio(2 * tp, 2 * tp + fp + fn),
        "false_events_per_100_normal_trips": _ratio(normal_fp, len(normal)) | {
            "value": 100 * normal_fp / len(normal) if normal else None,
        },
        "errors": errors,
    }


def compare(predictions: Path, truth_dir: Path, reference_path: Path = REFERENCE):
    predictions = predictions.resolve()
    manifest_raw = (predictions / "manifest.json").read_bytes()
    manifest = json.loads(manifest_raw)
    settings = checked_file(predictions, manifest["settings"])
    if settings["matching"] != MATCH_POLICY or settings["scope"] != "synthetic_sim":
        raise ValueError("Prediction package does not use the frozen QA protocol")
    reference_raw = reference_path.read_bytes()
    reference = json.loads(reference_raw)
    cases = reference["cases"]
    rows = manifest["trips"]
    trip_ids = [row["trip_id"] for row in rows]
    if (reference["matching"] != MATCH_POLICY or len(trip_ids) != len(set(trip_ids))
            or set(trip_ids) != cases.keys()):
        raise ValueError("Independent reference must cover each frozen test trip exactly once")

    trips = []
    for row in rows:
        trip_id = row["trip_id"]
        request = checked_file(predictions, row["analysis_input"])
        packaged = checked_file(predictions, row["results"])
        if (request["plan"]["trip_id"] != trip_id or row["variant"] != cases[trip_id]["variant"]
                or row["scenario_group"] not in settings["split"]["test"]
                or packaged["input_sha256"] != row["analysis_input"]["sha256"]
                or packaged["results"].keys() != set(settings["methods"])):
            raise ValueError(f"{trip_id}: inconsistent inputs or methods in prediction package")
        truth_raw = (truth_dir / f"{trip_id}.json").read_bytes()
        expected = _expectations(request, json.loads(truth_raw), cases[trip_id])
        methods = {}
        for name, result in packaged["results"].items():
            assessment = result["assessment"]
            events = result["events"]
            if (result["mode"] != "computed" or assessment["trip_id"] != trip_id
                    or assessment["rules_revision"] != settings["math"]["rules_revision"]
                    or any(event["trip_id"] != trip_id or event["kind"] != "route_deviation"
                           or interval(event)[0] >= interval(event)[1] for event in events)):
                raise ValueError(f"{trip_id}: inconsistent result from {name}")
            methods[name] = score_trip(expected, events)

        trips.append(row | {"ground_truth_sha256": sha256(truth_raw).hexdigest(),
                            "slices": cases[trip_id]["slices"], "methods": methods})
    slices = sorted({tag for row in trips for tag in row["slices"]})
    groups = {"all": trips} | {tag: [row for row in trips if tag in row["slices"]] for tag in slices}
    return {
        "prediction_manifest_sha256": sha256(manifest_raw).hexdigest(),
        "qa_reference_sha256": sha256(reference_raw).hexdigest(),
        "settings": settings, "trips": trips,
        "summary": {tag: {name: _summary(group, name) for name in settings["methods"]}
                    for tag, group in groups.items()},
    }


def _table(report):
    header = "Slice\tMethod\tTrips\tPhysical\tPredicted\tTP\tFP\tFN\tPartial matched\tPartial missed\tHidden"
    header += "\tPrecision\tRecall\tF1\tFP per 100 normal trips\tPhysical MAE (s/s/m)\tObserved MAE (s/s/m)"
    print(header)
    for tag, methods in report["summary"].items():
        for name, row in methods.items():
            values = [row[key] for key in ("trips", "physical_events", "predicted_events", "tp", "fp", "fn",
                                          "partial_matched", "partial_unmatched", "hidden")]
            for key in ("precision", "recall", "f1", "false_events_per_100_normal_trips"):
                metric = row[key]
                value = "—" if metric["value"] is None else f'{metric["value"]:.3f}'
                values.append(f'{value} ({metric["numerator"]}/{metric["denominator"]})')
            for boundary in ("physical", "observed"):
                values.append(" / ".join(
                    "— (0)" if metric["mae"] is None else f'{metric["mae"]:.2f} ({metric["n"]})'
                    for metric in row["errors"][boundary].values()
                ))
            print(tag, name, *values, sep="\t")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--predictions", type=Path, required=True)
    parser.add_argument("--qa-inputs", type=Path, required=True)
    parser.add_argument("--report", type=Path, required=True)
    args = parser.parse_args()
    try:
        report = compare(args.predictions, args.qa_inputs)
        write_json(args.report, report)
    except (OSError, KeyError, TypeError, ValueError) as error:
        parser.exit(1, f"MATH held-out scoring: {error}\n")
    _table(report)


if __name__ == "__main__":
    main()
