"""Export observed GPS features and the offline MATH baseline on the same saved inputs."""

import argparse
import json
from hashlib import sha256
from itertools import groupby
from pathlib import Path
from platform import python_version
from tempfile import TemporaryDirectory

import numpy as np
import pyproj
import shapely
from jsonschema import ValidationError

from backend.analysis.gps_quality import _GEOD, _instant, prepare_observations
from backend.analysis.route_metrics import measure_route_positions
from backend.analysis.sim_corpus import DEFAULT_OUTPUT as CORPUS
from backend.analysis.sim_labels import DEFAULT_OUTPUT as LABELS, assign_groups, checked_file
from backend.analysis.verdict import analyze_trip
from backend.simulation.__main__ import write_json
from contracts.fixtures import JsonObject

FEATURE_REVISION = "ml-features-1"
DEFAULT_OUTPUT = Path("data/generated/math-ml-features")
COLUMNS = (
    "distance_to_route_m", "progress_m", "accuracy_m", "accuracy_available",
    "elapsed_s", "displacement_m", "speed_mps", "step_available",
    "course_sin", "course_cos", "course_available",
)


def extract_features(request: JsonObject) -> JsonObject:
    """Prepare numeric features and row/sequence metadata for one AnalysisInput."""
    gps = prepare_observations(request)
    observations = gps["usable"]
    metrics = iter(measure_route_positions(
        request["plan"]["coordinates"], [fix["position"] for fix in observations],
    ))
    break_ends = {_instant(gap["end_at"]) for gap in gps["gaps"] if gap["quality"] == "unknown"}
    previous_at, previous_position = None, None
    row_keys, rows = [], []
    offsets = [0]
    for at, fixes in groupby(observations, key=lambda fix: _instant(fix["measured_at"])):
        fixes = list(fixes)
        position = fixes[0]["position"]
        elapsed_s = displacement_m = speed_mps = course_sin = course_cos = 0.0
        step_available = previous_at is not None and at not in break_ends
        course_available = False
        if step_available:
            elapsed_s = (at - previous_at).total_seconds()
            azimuth, _, displacement_m = _GEOD.inv(*previous_position, *position)
            speed_mps = displacement_m / elapsed_s
            course_available = displacement_m > 0
            if course_available:
                radians = np.deg2rad(azimuth)
                course_sin, course_cos = np.sin(radians), np.cos(radians)
        elif rows:
            offsets.append(len(rows))
        for fix in fixes:
            distance_m, progress_m = next(metrics)
            accuracy_m = fix["accuracy_m"]
            rows.append((
                distance_m, progress_m, accuracy_m if accuracy_m is not None else 0.0,
                accuracy_m is not None, elapsed_s, displacement_m, speed_mps, step_available,
                course_sin, course_cos, course_available,
            ))
            row_keys.append({"observation_id": fix["observation_id"], "measured_at": at.isoformat()})
        previous_at, previous_position = at, position

    if rows:
        offsets.append(len(rows))
    matrix = np.asarray(rows, dtype=np.float64).reshape(-1, len(COLUMNS))
    if not np.isfinite(matrix).all():
        raise ValueError("Expected finite GPS features")
    return {
        "feature_revision": FEATURE_REVISION,
        "gps_revision": gps["method_revision"],
        "gps_settings": gps["settings"],
        "columns": list(COLUMNS),
        "matrix": matrix.tolist(),
        "row_keys": row_keys,
        "sequence_offsets": offsets,
        "gaps": gps["gaps"],
    }


def _corpus_inputs(corpus_path: Path, labels_path: Path, manifest: JsonObject):
    corpus_path = corpus_path.resolve()
    corpus_bytes = corpus_path.read_bytes()
    labels_bytes = labels_path.read_bytes()
    corpus, labels = json.loads(corpus_bytes), json.loads(labels_bytes)
    corpus_hash = sha256(corpus_bytes).hexdigest()
    if corpus.get("version") != 1 or corpus.get("mode") != "computed":
        raise ValueError("Expected a computed v1 SIM corpus manifest")
    if labels.get("version") != 1 or labels.get("corpus_manifest_sha256") != corpus_hash:
        raise ValueError("The label manifest must refer to the same v1 SIM corpus")
    manifest["corpus_manifest_sha256"] = corpus_hash
    manifest["labels_manifest_sha256"] = sha256(labels_bytes).hexdigest()
    manifest["label_revision"] = labels["label_revision"]
    groups = assign_groups(
        {"version": 1, **labels["splits"]}, {run["scenario_group"] for run in corpus["runs"]},
    )
    labeled = {run["trip_id"]: run for run in labels["runs"]}
    trip_ids = {run["trip_id"] for run in corpus["runs"]}
    if len(labeled) != len(labels["runs"]) or len(trip_ids) != len(corpus["runs"]) or labeled.keys() != trip_ids:
        raise ValueError("Expected the same unique trips in the corpus and label manifests")
    for run in corpus["runs"]:
        entry = {key: run[key] for key in (
            "trip_id", "variant", "scenario_group", "seed", "model_start_at", "model_end_at", "versions",
        )}
        label_run = labeled[entry["trip_id"]]
        entry["split"] = groups[entry["scenario_group"]]
        entry["analysis_input"] = run["files"]["analysis_input"]
        if any(entry[key] != label_run[key] for key in ("variant", "scenario_group", "split", "analysis_input")):
            raise ValueError(f"{entry['trip_id']}: mismatched corpus and label run")
        request = checked_file(corpus_path.parent, entry["analysis_input"])
        if (request["plan"]["trip_id"], request["plan"]["revision"]) != (entry["trip_id"], run["plan_revision"]):
            raise ValueError(f"{entry['trip_id']}: the saved plan must match the corpus run")
        yield request, entry


def _single_input(input_path: Path):
    data = input_path.read_bytes()
    request = json.loads(data)
    yield request, {"analysis_input": {"path": input_path.name, "sha256": sha256(data).hexdigest()}}


def export_features(
    output: Path, *, input_path: Path | None = None, corpus_path: Path = CORPUS / "manifest.json",
    labels_path: Path = LABELS / "manifest.json", vehicle_id: str | None = None,
) -> JsonObject:
    if output.exists():
        raise FileExistsError(f"Choose a new output directory: {output}")
    if vehicle_id is not None and input_path is None:
        raise ValueError("Use --vehicle-id with --input")
    runtime = {
        "python": python_version(), "numpy": np.__version__,
        "shapely": shapely.__version__, "geos": shapely.geos_version_string,
        "pyproj": pyproj.__version__, "proj": pyproj.proj_version_str,
    }
    manifest = {"version": 1, "feature_revision": FEATURE_REVISION, "runtime": runtime, "runs": []}
    inputs = (_corpus_inputs(corpus_path, labels_path, manifest)
              if input_path is None else _single_input(input_path))
    output.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=output.parent) as workspace:
        directory = Path(workspace) / "features"
        directory.mkdir()
        for index, (request, entry) in enumerate(inputs, 1):
            features = extract_features(request)
            baseline = analyze_trip(request, vehicle_id=vehicle_id)
            provenance = {
                "version": 1, "runtime": runtime, "contract_revision": "foundation-v1",
                "trip_id": request["plan"]["trip_id"], "plan_revision": request["plan"]["revision"],
                "input_sha256": entry["analysis_input"]["sha256"],
            }
            entry["trip_id"] = provenance["trip_id"]
            for name, record in (("features", features), ("baseline", baseline)):
                path = directory / f"trip-{index:02d}-{name}.json"
                write_json(path, provenance | record)
                entry[name] = {"path": path.name, "sha256": sha256(path.read_bytes()).hexdigest()}
            entry["rows"] = len(features["matrix"])
            entry["sequences"] = len(features["sequence_offsets"]) - 1
            manifest["runs"].append(entry)
        write_json(directory / "manifest.json", manifest)
        directory.rename(output)
    return manifest


def main() -> None:
    parser = argparse.ArgumentParser(description="Export versioned GPS features and the computed MATH baseline")
    source = parser.add_mutually_exclusive_group()
    source.add_argument("--input", type=Path, metavar="ANALYSIS_INPUT.json")
    source.add_argument("--corpus-manifest", type=Path, metavar="MANIFEST.json")
    parser.add_argument("--labels-manifest", type=Path, metavar="MANIFEST.json")
    parser.add_argument("--output-dir", type=Path, default=DEFAULT_OUTPUT, help="New output directory")
    parser.add_argument("--vehicle-id", help="Vehicle ID for a single input without GPS observations")
    args = parser.parse_args()
    if args.input is not None and args.labels_manifest is not None:
        parser.error("--labels-manifest is for corpus mode")
    try:
        manifest = export_features(
            args.output_dir, input_path=args.input, vehicle_id=args.vehicle_id,
            corpus_path=args.corpus_manifest or CORPUS / "manifest.json",
            labels_path=args.labels_manifest or LABELS / "manifest.json",
        )
    except (OSError, ValueError, TypeError, KeyError, OverflowError, ValidationError) as error:
        parser.exit(1, f"MATH features: {error}\n")
    print("mode=computed", f"trips={len(manifest['runs'])}",
          *(f"{key}={sum(run[key] for run in manifest['runs'])}" for key in ("rows", "sequences")))


if __name__ == "__main__":
    main()
