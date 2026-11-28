"""Train and run the offline Random Forest using saved MATH features and SIM labels."""

import argparse
import json
from bisect import bisect_left
from datetime import timedelta
from hashlib import sha256
from io import BytesIO
from itertools import groupby
from pathlib import Path
from tempfile import TemporaryDirectory

import numpy as np
from jsonschema import ValidationError

from backend.analysis.ml_events import EVENT_SETTINGS, METHOD_REVISION as EVENT_REVISION, scored_result
from backend.analysis.ml_features import COLUMNS, DEFAULT_OUTPUT as FEATURES, FEATURE_REVISION, extract_features
from backend.analysis.ml_training import SEED, feature_sequences, load_supervision, ml_runtime, threshold_report
from backend.analysis.sim_labels import DEFAULT_OUTPUT as LABELS
from backend.simulation.__main__ import write_json
from contracts.fixtures import JsonObject

METHOD_REVISION = "random-forest-1"
DEFAULT_MODEL = Path("data/generated/math-random-forest")
WINDOW_S = 20
WINDOW_COLUMNS = (
    "distance_now_m", "distance_mean_m", "distance_max_m", "distance_change_m",
    "progress_change_m", "duration_s", "speed_now_mps", "step_available",
    "accuracy_now_m", "accuracy_available", "accuracy_mean_reported_m", "accuracy_reported_fraction",
)


def window_features(features: JsonObject) -> np.ndarray:
    """One trailing window per usable observation, bounded by its sequence."""
    matrix, offsets, times = feature_sequences(features)

    def column(name):
        return matrix[:, COLUMNS.index(name)]

    output = np.empty((len(matrix), len(WINDOW_COLUMNS)), dtype=np.float64)
    if not len(matrix):
        return output
    distance, progress = column("distance_to_route_m"), column("progress_m")
    accuracy, has_accuracy = column("accuracy_m"), column("accuracy_available") == 1
    speed, has_step = column("speed_mps"), column("step_available")
    history = timedelta(seconds=WINDOW_S)
    for start, end in zip(offsets, offsets[1:]):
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


def train(features_path: Path, labels_path: Path, output: Path, *, seed: int = SEED) -> JsonObject:
    from joblib import dump
    from sklearn.ensemble import RandomForestClassifier

    if output.exists():
        raise FileExistsError(f"Choose a new output directory: {output}")
    trips, counts, supervision = load_supervision(features_path, labels_path)
    matrices, classes = {}, {}
    for split, records in trips.items():
        matrices[split], classes[split] = [], []
        for features, labels in records:
            for window, label in zip(window_features(features), labels, strict=True):
                if label is not None:
                    matrices[split].append(window)
                    classes[split].append(label)
    model = RandomForestClassifier(
        n_estimators=128, max_depth=6, min_samples_leaf=3, class_weight="balanced", random_state=seed, n_jobs=1,
    )
    model.fit(matrices["train"], classes["train"])
    threshold, validation = threshold_report(classes["validation"], model.predict_proba(matrices["validation"])[:, 1])
    metadata = {
        "version": 1, "method_revision": METHOD_REVISION, "event_revision": EVENT_REVISION,
        "event_settings": EVENT_SETTINGS, "feature_revision": FEATURE_REVISION,
        "window": {"seconds": WINDOW_S, "columns": list(WINDOW_COLUMNS)},
        "runtime": ml_runtime(), "seed": seed, "classifier": model.get_params(), "threshold": threshold,
        "supervision": supervision, "validation": validation,
        "label_counts": counts,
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


def load_model(model_dir: Path):
    from joblib import load

    metadata = json.loads((model_dir / "metadata.json").read_bytes())
    if (metadata.get("version") != 1 or metadata.get("method_revision") != METHOD_REVISION
            or metadata.get("feature_revision") != FEATURE_REVISION or metadata.get("event_revision") != EVENT_REVISION
            or metadata.get("window") != {"seconds": WINDOW_S, "columns": list(WINDOW_COLUMNS)}
            or metadata.get("event_settings") != EVENT_SETTINGS or metadata.get("runtime") != ml_runtime()):
        raise ValueError("Model metadata does not match the local RF environment or method")
    serialized_model = (model_dir / "model.joblib").read_bytes()
    if sha256(serialized_model).hexdigest() != metadata["model_sha256"]:
        raise ValueError("Random Forest model checksum mismatch")

    return load(BytesIO(serialized_model)), metadata


def predict_request(model, metadata, request, input_sha256, *, nominal_sim_accuracy=False, include_pending=False):
    features = extract_features(request)
    if any(features[key] != value for key, value in metadata["supervision"]["gps"].items()):
        raise ValueError("GPS preparation does not match the training inputs")
    windows = window_features(features)
    probabilities = model.predict_proba(windows)[:, 1] if len(windows) else []
    return scored_result(
        request, features, probabilities, metadata, input_sha256,
        nominal_sim_accuracy=nominal_sim_accuracy, include_pending=include_pending,
    )


def predict(model_dir: Path, input_path: Path, *, nominal_sim_accuracy: bool = False) -> JsonObject:
    model, metadata = load_model(model_dir)
    data = input_path.read_bytes()
    return predict_request(
        model, metadata, json.loads(data), sha256(data).hexdigest(), nominal_sim_accuracy=nominal_sim_accuracy,
    )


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
