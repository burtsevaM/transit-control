"""Verify locally trained model artifacts against saved held-out results."""

import argparse
import json
import subprocess
import sys
from pathlib import Path
from shutil import copytree
from tempfile import TemporaryDirectory

from backend.analysis.ml_heldout import export_predictions
from backend.analysis.sim_labels import checked_file

CASES = {"hairpin-detour": (1, "pass"), "hairpin-detour-hidden": (0, "fail")}
METHODS = ("math", "rf", "gru", "hybrid")


def verify_cases(saved, replayed):
    saved, replayed = saved.resolve(), replayed.resolve()
    manifests = [json.loads((root / "manifest.json").read_bytes()) for root in (saved, replayed)]
    stored_settings, replay_settings = [
        checked_file(root, manifest["settings"])
        for root, manifest in zip((saved, replayed), manifests, strict=True)
    ]
    if stored_settings != replay_settings:
        raise ValueError("Saved and replayed settings differ")
    original, repeated = [{row["trip_id"]: row for row in manifest["trips"]} for manifest in manifests]
    results = []
    for trip_id, (event_count, verdict) in CASES.items():
        before, after = original[trip_id], repeated[trip_id]
        for root, row in ((saved, before), (replayed, after)):
            checked_file(root, row["analysis_input"])
        input_hash = before["analysis_input"]["sha256"]
        if input_hash != after["analysis_input"]["sha256"]:
            raise ValueError(f"{trip_id}: saved and replayed inputs differ")
        stored_result = checked_file(saved, before["results"])
        replay_result = checked_file(replayed, after["results"])
        if stored_result["input_sha256"] != input_hash or stored_result != replay_result:
            raise ValueError(f"{trip_id}: saved and replayed results differ")
        for method in METHODS:
            result = replay_result["results"][method]
            if (len(result["events"]), result["assessment"]["verdict"]) != (event_count, verdict):
                raise ValueError(f"{trip_id}/{method}: events or verdict differ from the QA expectation")
        results.append({"trip_id": trip_id, "input_sha256": input_hash, "events": event_count, "verdict": verdict})
    return {"cases": results, "methods": list(METHODS), "math": stored_settings["math"], "models": {
        name: {key: meta[key] for key in ("method_revision", "model_sha256", "threshold", "runtime")}
        | {"features": meta["window" if name == "rf" else "features"]["columns"]}
        for name, meta in stored_settings["models"].items()
    }}


def check_rejections(workspace, name, source, input_path):
    binary, feature_key = ("model.joblib", "window") if name == "rf" else ("weights.pt", "features")
    module = "ml_random_forest" if name == "rf" else "ml_gru"
    failures = {}
    for mutation, explanation in (
        ("checksum", "checksum mismatch"),
        ("method_version", "Model metadata does not match"),
        ("feature_order", "Model metadata does not match"),
    ):
        scratch = workspace / f"{name}-{mutation}"
        copytree(source, scratch)
        metadata_path = scratch / "metadata.json"
        metadata = json.loads(metadata_path.read_bytes())
        if mutation == "checksum":
            model_file = scratch / binary
            model_file.write_bytes(model_file.read_bytes() + b"qa")
        else:
            if mutation == "method_version":
                metadata["method_revision"] = "qa-incompatible-version"
            else:
                columns = metadata[feature_key]["columns"]
                columns[0], columns[1] = columns[1], columns[0]
            metadata_path.write_text(json.dumps(metadata), encoding="utf-8")
        run = subprocess.run(
            [sys.executable, "-m", f"backend.analysis.{module}", "predict", "--model-dir", str(scratch),
             "--input", str(input_path)], capture_output=True, text=True, encoding="utf-8",
        )
        if run.returncode != 1 or run.stdout.strip() or explanation not in run.stderr:
            raise ValueError(f"{name}/{mutation}: expected rejection without result, got {run.stderr.strip()}")
        failures[mutation] = run.stderr.strip()
    return failures


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for argument in ("corpus-manifest", "rf-model", "gru-model", "predictions"):
        parser.add_argument(f"--{argument}", type=Path, required=True)
    args = parser.parse_args()
    try:
        with TemporaryDirectory() as directory:
            workspace = Path(directory)
            export_predictions(args.corpus_manifest, args.rf_model, args.gru_model, workspace / "replay")
            report = verify_cases(args.predictions, workspace / "replay" / "predictions")
            saved = args.predictions.resolve()
            manifest = json.loads((saved / "manifest.json").read_bytes())
            visible, = (row for row in manifest["trips"] if row["trip_id"] == "hairpin-detour")
            input_path = saved / visible["analysis_input"]["path"]
            report["rejections"] = {
                name: check_rejections(workspace, name, model, input_path)
                for name, model in (("rf", args.rf_model), ("gru", args.gru_model))
            }
    except (OSError, ValueError, KeyError, ImportError) as error:
        parser.exit(1, f"QA model replay: {error}\n")
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
