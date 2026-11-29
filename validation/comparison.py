"""Independently calibrate held-out metrics and audit a saved prediction package."""

import argparse
import json
from datetime import UTC, datetime, timedelta
from hashlib import sha256
from pathlib import Path

from jsonschema import Draft202012Validator

from backend.analysis.ml_compare import REFERENCE, _summary, compare, score_trip
from backend.analysis.sim_labels import checked_file

ROOT = Path(__file__).resolve().parents[1]
SCENARIO = ROOT / "validation/scenarios/comparison-metrics.json"


def _extent(start, end, peak=100):
    epoch = datetime(2026, 11, 28, tzinfo=UTC)
    return {"start_at": (epoch + timedelta(seconds=start)).isoformat(),
            "end_at": (epoch + timedelta(seconds=end)).isoformat(), "max_distance_m": peak}


def calibrate():
    raw = SCENARIO.read_bytes()
    suite = json.loads(raw)
    results = []
    for case in suite["cases"]:
        references = []
        for start, end, visibility in case["references"]:
            extent = _extent(start, end)
            references.append({"visibility": visibility, "physical": extent,
                               "support": extent if visibility != "hidden" else None,
                               "observed": extent | {"start_at": None} if visibility == "partial" else extent})
        events = [_extent(start, end, peak) | {"event_id": name}
                  for name, start, end, peak in case["predictions"]]
        outcome = score_trip(references, events)
        summary = _summary([{"variant": case["variant"], "methods": {"control": outcome}}], "control")
        actual = {key: summary[key]["value"] if isinstance(summary[key], dict) else summary[key]
                  for key in case["expected"]}
        wanted = dict(case["expected"])
        if "pairs" in case:
            actual["pairs"] = {match["prediction"]["event_id"]: references.index(match["reference"])
                               for match in outcome["matches"]}
            wanted["pairs"] = case["pairs"]
        if "errors" in case:
            actual["errors"], wanted["errors"] = summary["errors"], case["errors"]
        differences = [{"field": key, "expected": value, "actual": actual[key]}
                       for key, value in wanted.items() if actual[key] != value]
        results.append({"case_id": case["id"], "passed": not differences,
                        "expected": wanted, "actual": actual, "differences": differences})
    return {"revision": suite["revision"], "scenario_sha256": sha256(raw).hexdigest(),
            "passed": all(row["passed"] for row in results), "results": results}


def audit_package(predictions, qa_inputs):
    predictions = predictions.resolve()
    report = compare(predictions, qa_inputs)
    schema = json.loads((ROOT / "contracts/foundation-v1.schema.json").read_bytes())
    validator = Draft202012Validator(schema | {"$ref": "#/$defs/AnalysisResult"},
                                     format_checker=Draft202012Validator.FORMAT_CHECKER)
    cases = json.loads(REFERENCE.read_bytes())["cases"]
    differences = []
    predicted_counts = {}

    def check(field, actual, expected):
        if actual != expected:
            differences.append({"field": field, "expected": expected, "actual": actual})

    for trip in report["trips"]:
        trip_id = trip["trip_id"]
        request = checked_file(predictions, trip["analysis_input"])
        results = checked_file(predictions, trip["results"])["results"]
        raw_ids = {point["observation_id"] for point in request["observations"]}
        for method, analysis in results.items():
            validator.validate(analysis)
            predicted_counts[trip_id, method] = len(analysis["events"])
            for field in ("stops", "stop_coverage", "rules_revision"):
                check(f"{trip_id}/{method}/common_{field}", analysis["assessment"][field],
                      results["math"]["assessment"][field])
            ids = [event["event_id"] for event in analysis["events"]]
            check(f"{trip_id}/{method}/unique_event_ids", len(set(ids)), len(ids))
            check(f"{trip_id}/{method}/assessment_event_ids", analysis["assessment"]["event_ids"], ids)
            check(f"{trip_id}/{method}/evidence_in_raw_input",
                  all(set(event["evidence_ids"]) <= raw_ids for event in analysis["events"]), True)
    for tag, summaries in report["summary"].items():
        selected = [trip for trip in report["trips"] if tag == "all" or tag in trip["slices"]]
        references = [event for trip in selected for event in cases[trip["trip_id"]]["events"]]
        for method, summary in summaries.items():
            outcomes = [trip["methods"][method] for trip in selected]
            tp = sum(match["reference"]["visibility"] == "observed" for row in outcomes for match in row["matches"])
            fp, fn = (sum(len(row[key]) for row in outcomes) for key in ("false_positives", "missed"))
            prefix = f"{tag}/{method}"
            check(prefix + "/trips", summary["trips"], len(selected))
            check(prefix + "/physical_events", summary["physical_events"], len(references))
            check(prefix + "/predicted_events", summary["predicted_events"],
                  sum(predicted_counts[trip["trip_id"], method] for trip in selected))
            check(prefix + "/counts", [summary["tp"], summary["fp"], summary["fn"]], [tp, fp, fn])
            check(prefix + "/observed_total", tp + fn, sum(event["visibility"] == "observed" for event in references))
            check(prefix + "/partial_total", summary["partial_matched"] + summary["partial_unmatched"],
                  sum(event["visibility"] == "partial" for event in references))
            check(prefix + "/hidden_total", summary["hidden"], sum(event["visibility"] == "hidden" for event in references))
            for name, numerator, denominator in (("precision", tp, tp + fp), ("recall", tp, tp + fn),
                                                  ("f1", 2 * tp, 2 * tp + fp + fn)):
                check(prefix + "/" + name, summary[name], {"numerator": numerator, "denominator": denominator,
                                                            "value": numerator / denominator if denominator else None})
            normal = [trip for trip in selected if trip["variant"] == "normal"]
            normal_fp = sum(len(trip["methods"][method]["false_positives"]) for trip in normal)
            check(prefix + "/false_events_per_100_normal_trips", summary["false_events_per_100_normal_trips"],
                  {"numerator": normal_fp, "denominator": len(normal),
                   "value": 100 * normal_fp / len(normal) if normal else None})
    return {"passed": not differences, "differences": differences,
            "prediction_manifest_sha256": report["prediction_manifest_sha256"],
            "qa_reference_sha256": report["qa_reference_sha256"],
            "settings": report["settings"], "summary": report["summary"]}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--predictions", type=Path)
    parser.add_argument("--qa-inputs", type=Path)
    parser.add_argument("--output", type=Path, help="New QA report file")
    args = parser.parse_args()
    if bool(args.predictions) != bool(args.qa_inputs):
        parser.error("Pass both --predictions and --qa-inputs")
    if args.output and args.output.exists():
        parser.error("Choose a new report path")
    report = {"calibration": calibrate()}
    if args.predictions:
        report["package"] = audit_package(args.predictions, args.qa_inputs)
    report["scope"] = "saved_prediction_package" if args.predictions else "metric_calibration_only"
    report["passed"] = all(row["passed"] for row in report.values() if isinstance(row, dict))
    encoded = json.dumps(report, ensure_ascii=False, indent=2) + "\n"
    if args.output:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        with args.output.open("x", encoding="utf-8") as stream:
            stream.write(encoded)
    else:
        print(encoded, end="")
    return int(not report["passed"])


if __name__ == "__main__":
    raise SystemExit(main())
