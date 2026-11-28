"""Train and run the offline Random Forest using saved MATH features and SIM labels."""

import argparse
import json
from bisect import bisect_left
from datetime import timedelta
from hashlib import sha256
from importlib.metadata import version
from io import BytesIO
from itertools import groupby
from pathlib import Path
from platform import python_version
from tempfile import TemporaryDirectory

import numpy as np
import pyproj
import shapely
from jsonschema import ValidationError

from backend.analysis.gps_quality import _instant
from backend.analysis.ml_events import EVENT_SETTINGS, METHOD_REVISION as EVENT_REVISION, assemble_scored_events
from backend.analysis.ml_features import COLUMNS, DEFAULT_OUTPUT as FEATURES, FEATURE_REVISION, extract_features
from backend.analysis.sim_labels import DEFAULT_OUTPUT as LABELS, SPLITS, assign_groups, checked_file
from backend.simulation.__main__ import write_json
from contracts.fixtures import JsonObject

METHOD_REVISION = "random-forest-1"
DEFAULT_MODEL = Path("data/generated/math-random-forest")
WINDOW_S = 20
SEED = 42
WINDOW_COLUMNS = (
    "distance_now_m", "distance_mean_m", "distance_max_m", "distance_change_m",
    "progress_change_m", "duration_s", "speed_now_mps", "step_available",
    "accuracy_now_m", "accuracy_available", "accuracy_mean_reported_m", "accuracy_reported_fraction",
)


def window_features(features: JsonObject) -> np.ndarray:
    """One trailing window per usable observation, bounded by its sequence."""
    if features["feature_revision"] != FEATURE_REVISION or features["columns"] != list(COLUMNS):
        raise ValueError("Unexpected GPS feature revision or columns")
    rows = features["row_keys"]
    matrix = np.asarray(features["matrix"], dtype=np.float64)
    offsets = features["sequence_offsets"]
    if (not offsets or offsets[0] != 0 or offsets[-1] != len(rows)
            or any(left >= right for left, right in zip(offsets, offsets[1:]))):
        raise ValueError("Invalid GPS sequence offsets")
    if len(matrix) != len(rows) or (rows and matrix.shape != (len(rows), len(COLUMNS))):
        raise ValueError("Expected one GPS feature row per observation")
    if not np.isfinite(matrix).all():
        raise ValueError("Expected finite GPS features")

    def column(name):
        return matrix[:, COLUMNS.index(name)]

    output = np.empty((len(rows), len(WINDOW_COLUMNS)), dtype=np.float64)
    if not rows:
        return output
    times = [_instant(row["measured_at"]) for row in rows]
    distance, progress = column("distance_to_route_m"), column("progress_m")
    accuracy, has_accuracy = column("accuracy_m"), column("accuracy_available") == 1
    speed, has_step = column("speed_mps"), column("step_available")
    history = timedelta(seconds=WINDOW_S)
    for start, end in zip(offsets, offsets[1:]):
        if any(left > right for left, right in zip(times[start:end], times[start + 1:end])):
            raise ValueError("GPS sequence must be ordered by measured_at")
        for at, matching in groupby(range(start, end), key=times.__getitem__):
            first, *others = matching
            last = others[-1] if others else first
            left = bisect_left(times, at - history, start, first)
            window = slice(left, last + 1)
            reported = accuracy[window][has_accuracy[window]]
            for index in range(first, last + 1):
                output[index] = (
                    distance[index], distance[window].mean(), distance[window].max(),
                    distance[index] - distance[left], progress[index] - progress[left],
                    (at - times[left]).total_seconds(), speed[index], has_step[index],
                    accuracy[index], has_accuracy[index], reported.mean() if reported.size else 0.0,
                    has_accuracy[window].mean(),
                )
    return output


def _load_supervision(features_path: Path, labels_path: Path):
    features_path, labels_path = features_path.resolve(), labels_path.resolve()
    features_bytes, labels_bytes = features_path.read_bytes(), labels_path.read_bytes()
    features, labels = json.loads(features_bytes), json.loads(labels_bytes)
    labels_hash = sha256(labels_bytes).hexdigest()
    if (features.get("version") != 1 or features.get("feature_revision") != FEATURE_REVISION
            or labels.get("version") != 1 or features.get("labels_manifest_sha256") != labels_hash
            or features.get("corpus_manifest_sha256") != labels.get("corpus_manifest_sha256")
            or features.get("label_revision") != labels.get("label_revision")):
        raise ValueError("Expected matching #77 feature and #76 label manifests")
    groups = assign_groups(
        {"version": 1, **labels["splits"]}, {run["scenario_group"] for run in labels["runs"]},
    )
    targets = {run["trip_id"]: run for run in labels["runs"]}
    trip_ids = {run["trip_id"] for run in features["runs"]}
    if len(targets) != len(labels["runs"]) or len(trip_ids) != len(features["runs"]) or targets.keys() != trip_ids:
        raise ValueError("Expected the same unique trips in the feature and label manifests")

    matrices = {split: [] for split in ("train", "validation")}
    classes = {split: [] for split in matrices}
    trip_counts = dict.fromkeys(SPLITS, 0)
    gps = {"gps_revision": labels["settings"]["gps_revision"], "gps_settings": labels["settings"]["gps"]}
    for run in features["runs"]:
        trip_id, group, split = (run[key] for key in ("trip_id", "scenario_group", "split"))
        target = targets[trip_id]
        if split != groups.get(group) or any(
            run[key] != target[key] for key in ("scenario_group", "split", "analysis_input")
        ):
            raise ValueError(f"{trip_id}: feature and label run mismatch")
        trip_counts[split] += 1
        if split == "test":
            continue
        row_features = checked_file(features_path.parent, run["features"])
        row_labels = checked_file(labels_path.parent, target["labels"])
        if (row_features["trip_id"] != trip_id or row_labels["trip_id"] != trip_id
                or row_features["input_sha256"] != run["analysis_input"]["sha256"]
                or row_labels["label_revision"] != labels["label_revision"]
                or row_features["runtime"] != features["runtime"]
                or any(row_features[key] != value for key, value in gps.items())):
            raise ValueError(f"{trip_id}: features or labels do not match their provenance")

        observations = {row["observation_id"]: row for row in row_labels["observations"]}
        if len(observations) != len(row_labels["observations"]):
            raise ValueError(f"{trip_id}: repeated label observation")
        windows = window_features(row_features)
        for key, window in zip(row_features["row_keys"], windows, strict=True):
            target_row = observations[key["observation_id"]]
            if _instant(key["measured_at"]) != _instant(target_row["measured_at"]):
                raise ValueError(f"{trip_id}: feature and label time mismatch")
            if target_row["mask"]:
                continue
            label = target_row["label"]
            if type(label) is not int or label not in (0, 1):
                raise ValueError(f"{trip_id}: expected an unmasked binary label")
            matrices[split].append(window)
            classes[split].append(label)
    for split in matrices:
        if set(classes[split]) != {0, 1}:
            raise ValueError(f"{split}: expected both target classes on usable GPS rows")
    return matrices, classes, {
        "gps": gps,
        "splits": labels["splits"],
        "trip_counts": trip_counts,
        "corpus_manifest_sha256": features["corpus_manifest_sha256"],
        "labels_manifest_sha256": labels_hash,
        "features_manifest_sha256": sha256(features_bytes).hexdigest(),
        "label_revision": labels["label_revision"],
        "feature_runtime": features["runtime"],
    }


def _threshold_report(labels, scores):
    from sklearn.metrics import precision_recall_curve

    precision, recall, thresholds = precision_recall_curve(labels, scores)
    # precision_recall_curve appends a point with no associated threshold.
    precision, recall = precision[:-1], recall[:-1]
    f1 = np.divide(
        2 * precision * recall, precision + recall, out=np.zeros_like(precision), where=precision + recall > 0,
    )
    best = np.flatnonzero(f1 == f1.max())[-1]
    threshold = float(thresholds[best])
    truth, predicted = np.asarray(labels) == 1, scores >= threshold
    return threshold, {
        "criterion": "maximum_point_f1_on_validation_then_highest_threshold",
        "precision": float(precision[best]), "recall": float(recall[best]), "f1": float(f1[best]),
        "tp": int((truth & predicted).sum()), "fp": int((~truth & predicted).sum()),
        "fn": int((truth & ~predicted).sum()), "tn": int((~truth & ~predicted).sum()),
    }


def _runtime() -> JsonObject:
    packages = ("numpy", "scipy", "scikit-learn", "joblib", "threadpoolctl", "narwhals", "cloudpickle", "shapely", "pyproj")
    return {"python": python_version(), "geos": shapely.geos_version_string, "proj": pyproj.proj_version_str,
            **{name: version(name) for name in packages}}


def train(features_path: Path, labels_path: Path, output: Path, *, seed: int = SEED) -> JsonObject:
    from joblib import dump
    from sklearn.ensemble import RandomForestClassifier

    if output.exists():
        raise FileExistsError(f"Choose a new output directory: {output}")
    matrices, classes, supervision = _load_supervision(features_path, labels_path)
    model = RandomForestClassifier(
        n_estimators=128, max_depth=6, min_samples_leaf=3, class_weight="balanced", random_state=seed, n_jobs=1,
    )
    model.fit(matrices["train"], classes["train"])
    threshold, validation = _threshold_report(classes["validation"], model.predict_proba(matrices["validation"])[:, 1])
    metadata = {
        "version": 1, "method_revision": METHOD_REVISION, "event_revision": EVENT_REVISION,
        "event_settings": EVENT_SETTINGS, "feature_revision": FEATURE_REVISION,
        "window": {"seconds": WINDOW_S, "columns": list(WINDOW_COLUMNS)},
        "runtime": _runtime(), "seed": seed, "classifier": model.get_params(), "threshold": threshold,
        "supervision": supervision, "validation": validation,
        "label_counts": {split: {"positive": sum(labels), "negative": len(labels) - sum(labels)}
                         for split, labels in classes.items()},
    }

    output.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=output.parent) as workspace:
        directory = Path(workspace) / "random-forest"
        directory.mkdir()
        path = directory / "model.joblib"
        dump(model, path)
        metadata["model_sha256"] = sha256(path.read_bytes()).hexdigest()
        write_json(directory / "metadata.json", metadata)
        directory.rename(output)
    return metadata


def predict(model_dir: Path, input_path: Path, *, nominal_sim_accuracy: bool = False) -> JsonObject:
    from joblib import load

    metadata = json.loads((model_dir / "metadata.json").read_bytes())
    if (metadata.get("version") != 1 or metadata.get("method_revision") != METHOD_REVISION
            or metadata.get("feature_revision") != FEATURE_REVISION or metadata.get("event_revision") != EVENT_REVISION
            or metadata.get("window") != {"seconds": WINDOW_S, "columns": list(WINDOW_COLUMNS)}
            or metadata.get("event_settings") != EVENT_SETTINGS or metadata.get("runtime") != _runtime()):
        raise ValueError("Model metadata does not match the local RF environment or method")
    serialized_model = (model_dir / "model.joblib").read_bytes()
    if sha256(serialized_model).hexdigest() != metadata["model_sha256"]:
        raise ValueError("Random Forest model checksum mismatch")

    data = input_path.read_bytes()
    request = json.loads(data)
    features = extract_features(request)
    if any(features[key] != value for key, value in metadata["supervision"]["gps"].items()):
        raise ValueError("GPS preparation does not match the training inputs")
    windows = window_features(features)
    model = load(BytesIO(serialized_model))
    probabilities = model.predict_proba(windows)[:, 1] if len(windows) else []
    scores = [key | {"score": float(score)} for key, score in zip(features["row_keys"], probabilities, strict=True)]
    events = assemble_scored_events(
        request, {row["observation_id"]: row["score"] for row in scores}, metadata["threshold"],
        nominal_sim_accuracy=nominal_sim_accuracy,
    )
    return {
        "mode": "computed", "method_revision": METHOD_REVISION, "model_sha256": metadata["model_sha256"],
        "input_sha256": sha256(data).hexdigest(), "threshold": metadata["threshold"],
        "nominal_sim_accuracy": nominal_sim_accuracy, "scores": scores, "events": events, "gaps": features["gaps"],
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Train or run the offline MATH Random Forest")
    commands = parser.add_subparsers(dest="command", required=True)
    learning = commands.add_parser("train")
    learning.add_argument("--features-manifest", type=Path, default=FEATURES / "manifest.json")
    learning.add_argument("--labels-manifest", type=Path, default=LABELS / "manifest.json")
    learning.add_argument("--output-dir", type=Path, default=DEFAULT_MODEL)
    learning.add_argument("--seed", type=int, default=SEED)
    inference = commands.add_parser("predict")
    inference.add_argument("--model-dir", type=Path, default=DEFAULT_MODEL, help="Locally trained model directory")
    inference.add_argument("--input", type=Path, required=True, metavar="ANALYSIS_INPUT.json")
    inference.add_argument("--nominal-sim-accuracy", action="store_true", help="Use only with verified synthetic SIM GPS")
    args = parser.parse_args()
    try:
        if args.command == "train":
            result = train(args.features_manifest, args.labels_manifest, args.output_dir, seed=args.seed)
        else:
            result = predict(args.model_dir, args.input, nominal_sim_accuracy=args.nominal_sim_accuracy)
    except (OSError, ValueError, TypeError, KeyError, OverflowError, ValidationError) as error:
        parser.exit(1, f"MATH Random Forest: {error}\n")
    except ImportError as error:
        parser.exit(1, f"MATH Random Forest: install backend/analysis/requirements-ml.txt ({error})\n")
    print(json.dumps(result, ensure_ascii=False, indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
