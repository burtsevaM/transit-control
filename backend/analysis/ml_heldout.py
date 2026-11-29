"""Export frozen MATH and ML predictions on the SIM test trips for offline QA."""

import argparse
import json
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory

from jsonschema import ValidationError

from backend.analysis.ml_compare import MATCH_POLICY
from backend.analysis.sim_corpus import DEFAULT_OUTPUT as CORPUS, ROOT
from backend.analysis.sim_labels import assign_groups, checked_file
from backend.analysis.verdict import _RESULT, _route_limit_reasons, analyze_trip, assess_trip
from backend.simulation import simulate
from backend.simulation.__main__ import export, write_json

DEFAULT_OUTPUT = Path("data/generated/math-heldout-comparison")
RF_MODEL = Path("data/generated/math-random-forest")
GRU_MODEL = Path("data/generated/math-gru")
MATH_OPTIONS = {"stop_radius_m": 50, "deviation_settings": {"nominal_sim_accuracy": True}}
METHODS = ("math", "rf", "gru", "hybrid", "gps-only")


def _entry(root, path):
    return {"path": path.relative_to(root).as_posix(), "sha256": sha256(path.read_bytes()).hexdigest()}


def _reference_settings(run):
    return {
        "rules_revision": run["analysis"]["assessment"]["rules_revision"],
        "route": {key: value for key, value in run["route"].items() if key not in {"gaps", "diagnostics"}},
        "schedule": {key: value for key, value in run["schedule"].items()
                     if key.endswith(("revision", "settings")) and key != "plan_revision"},
    }


def _controls(directory, root, runs):
    """Keep stress variants out of the corpus that supplied training and validation."""
    sources = {row["variant"]: row for row in runs if row["scenario_group"] == "hairpin"}
    if not sources:
        return
    for source, variant in (("normal", "gps-drift"), ("detour", "sparse-detour")):
        run = sources[source]
        original = checked_file(root, run["files"]["simulation_input"])
        plan, = original["plans"]
        trip_id = f"hairpin-{variant}"
        config = original["config"]
        if variant == "gps-drift":
            config = config | {"scenario": [{
                "vehicle_id": "bus-01", "kind": "gps_bias",
                "start_at": "2026-11-28T08:00:40Z", "end_at": "2026-11-28T08:02:00Z",
                "parameters": {"east_m": 55, "north_m": 0, "trip_id": trip_id},
            }]}
        else:
            event, = config["scenario"]
            event = event | {"parameters": event["parameters"] | {"trip_id": trip_id}}
            config = config | {"sample_interval_s": 30, "scenario": [event]}
        request = original | {"plans": [plan | {"trip_id": trip_id}], "config": config}
        result = simulate(request)
        saved = directory / variant
        export(saved, request, result)
        truth, = result["ground_truth"]
        yield directory, run | {
            "trip_id": trip_id, "variant": variant, "seed": config["seed"], "versions": config["inputs"],
            "model_start_at": config["model_start_at"], "model_end_at": truth["positions"][-1]["model_at"],
            "files": {
                "analysis_input": _entry(directory, saved / "trip-01/analysis-input.json"),
                "deliveries": _entry(directory, saved / "telemetry.ndjson"),
                "plans": _entry(directory, saved / "plans.json"),
                "qa_ground_truth": _entry(directory, saved / "trip-01/qa-ground-truth.json"),
                "simulation_input": _entry(directory, saved / "simulation-input.json"),
            },
        }


def export_predictions(corpus_path: Path, rf_dir: Path, gru_dir: Path, output: Path):
    # Keep the CLI and QA scorer usable without the optional ML packages.
    from backend.analysis.ml_events import EVENT_SETTINGS, assemble_scored_events
    from backend.analysis.ml_gru import predict as predict_gru
    from backend.analysis.ml_hybrid import MERGE_POLICY, METHOD_REVISION, combine_hybrid
    from backend.analysis.ml_random_forest import predict as predict_rf

    corpus_path = corpus_path.resolve()
    if output.exists():
        raise FileExistsError(f"Choose a new output directory: {output}")
    corpus_raw = corpus_path.read_bytes()
    corpus = json.loads(corpus_raw)
    if corpus.get("version") != 1 or corpus.get("mode") != "computed":
        raise ValueError("Expected a computed v1 SIM corpus manifest")
    groups = {row["scenario_group"] for row in corpus["runs"]}
    data_hash = sha256(corpus_raw).hexdigest()

    models = {name: json.loads((path / "metadata.json").read_bytes())
              for name, path in (("rf", rf_dir), ("gru", gru_dir))}
    supervision = models["rf"]["supervision"]
    if models["gru"]["supervision"] != supervision or supervision["corpus_manifest_sha256"] != data_hash:
        raise ValueError("RF and GRU must be frozen from the same corpus and supervision")
    assigned = assign_groups({"version": 1, **supervision["splits"]}, groups)
    runs = [row for row in corpus["runs"] if assigned[row["scenario_group"]] == "test"]
    if supervision["splits"]["test"] != ["hairpin"] or len(runs) != supervision["trip_counts"]["test"]:
        raise ValueError("Expected the frozen hairpin test split for the independent QA cases")

    example = json.loads((ROOT / "backend/analysis/examples/verdict-detour.json").read_bytes())
    settings = _reference_settings(analyze_trip(example, **MATH_OPTIONS))
    lock = {
        "version": 1, "mode": "computed", "contract": "foundation-v1", "scope": "synthetic_sim",
        "real_trips_evaluated": 0, "corpus_manifest_sha256": data_hash, "methods": list(METHODS),
        "split": supervision["splits"], "models": models, "math": settings, "matching": MATCH_POLICY,
        "hybrid": {"revision": METHOD_REVISION, "merge_policy": MERGE_POLICY, "model": "rf"},
        "gps-only": {"score": 1, "threshold": 1, "nominal_sim_accuracy": True, "event_settings": EVENT_SETTINGS},
    }

    output.parent.mkdir(parents=True, exist_ok=True)
    manifest = []
    with TemporaryDirectory(dir=output.parent) as workspace:
        staging_root = Path(workspace).resolve()
        stage = staging_root / "comparison"
        predictions, qa = stage / "predictions", stage / "qa-inputs"
        predictions.mkdir(parents=True)
        qa.mkdir()
        lock_path = predictions / "settings.json"
        write_json(lock_path, lock)
        controls = list(_controls(staging_root, corpus_path.parent, runs))
        for root, row in [(corpus_path.parent, run) for run in runs] + controls:
            trip_id = row["trip_id"]
            case = predictions / trip_id
            case.mkdir()
            source = row["files"]["analysis_input"]
            request = checked_file(root, source)
            path = case / "analysis-input.json"
            path.write_bytes((root / source["path"]).read_bytes())
            input_entry = _entry(predictions, path)
            if input_entry["sha256"] != source["sha256"] or request["plan"]["trip_id"] != trip_id:
                raise ValueError(f"{trip_id}: saved analysis input differs from the corpus")

            base = analyze_trip(request, **MATH_OPTIONS)
            if _reference_settings(base) != settings:
                raise ValueError(f"{trip_id}: MATH settings changed after freezing")
            scored = {
                "rf": predict_rf(rf_dir, path, nominal_sim_accuracy=True),
                "gru": predict_gru(gru_dir, path, nominal_sim_accuracy=True),
            }
            for name, prediction in scored.items():
                if (prediction["input_sha256"] != source["sha256"] or prediction["mode"] != "computed"
                        or prediction["gaps"] != base["route"]["gaps"]
                        or any(prediction[key] != models[name][key]
                               for key in ("method_revision", "model_sha256", "threshold"))):
                    raise ValueError(f"{trip_id}: {name} differs from the frozen input, settings or GPS preparation")

            analysis = base["analysis"]
            hybrid = combine_hybrid(request, base, scored["rf"])
            gps_only = assemble_scored_events(
                request, dict.fromkeys((row["observation_id"] for row in scored["rf"]["scores"]), 1),
                1, nominal_sim_accuracy=True,
            )
            results = {"math": analysis, "hybrid": hybrid["analysis"]}
            for name, events in (("rf", scored["rf"]["events"]), ("gru", scored["gru"]["events"]),
                                 ("gps-only", gps_only)):
                assessment = assess_trip(
                    request["plan"], base["schedule"], events, vehicle_id=analysis["assessment"]["vehicle_id"],
                    gps_quality=analysis["assessment"]["data_quality"],
                )
                assessment["reasons"].extend(_route_limit_reasons(base["route"]))
                results[name] = analysis | {"events": events, "assessment": assessment}
            for result in results.values():
                _RESULT.validate(result)
            result_path = case / "results.json"
            write_json(result_path, {"input_sha256": source["sha256"], "schedule": base["schedule"],
                                    "results": results, "scores": {name: p["scores"] for name, p in scored.items()}})
            record = {key: row[key] for key in (
                "trip_id", "scenario_group", "variant", "seed", "versions", "model_start_at", "model_end_at",
            )}
            manifest.append(record | {"analysis_input": input_entry, "results": _entry(predictions, result_path)})
            # This file goes to QA separately and is never read by any detector.
            truth = checked_file(root, row["files"]["qa_ground_truth"])
            write_json(qa / f"{trip_id}.json", truth)
        write_json(predictions / "manifest.json", {"settings": _entry(predictions, lock_path), "trips": manifest})
        stage.rename(output)
    return manifest


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--corpus-manifest", type=Path, default=CORPUS / "manifest.json")
    parser.add_argument("--rf-model", type=Path, default=RF_MODEL)
    parser.add_argument("--gru-model", type=Path, default=GRU_MODEL)
    parser.add_argument("--output-dir", type=Path, default=DEFAULT_OUTPUT)
    args = parser.parse_args()
    try:
        trips = export_predictions(args.corpus_manifest, args.rf_model, args.gru_model, args.output_dir)
    except (OSError, ValueError, KeyError, TypeError, ValidationError, ImportError) as error:
        parser.exit(1, f"MATH held-out export: {error}\n")
    print(f"mode=computed trips={len(trips)} methods={len(METHODS)} output={args.output_dir}")


if __name__ == "__main__":
    main()
