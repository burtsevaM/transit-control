"""Shared input verification and point metrics for offline MATH experiments."""

import json
from hashlib import sha256
from importlib.metadata import version
from pathlib import Path
from platform import python_version

import numpy as np
import pyproj
import shapely

from backend.analysis.gps_quality import _instant
from backend.analysis.ml_features import COLUMNS, FEATURE_REVISION
from backend.analysis.sim_labels import SPLITS, assign_groups, checked_file
from contracts.fixtures import JsonObject

SEED = 42


def feature_sequences(features: JsonObject):
    """Return the checked GPS matrix, sequence boundaries and measurement times."""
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

    times = [_instant(row["measured_at"]) for row in rows]
    for start, end in zip(offsets, offsets[1:]):
        if any(left > right for left, right in zip(times[start:end], times[start + 1:end])):
            raise ValueError("GPS sequence must be ordered by measured_at")
    return matrix.reshape(-1, len(COLUMNS)), offsets, times


def load_supervision(features_path: Path, labels_path: Path):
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

    trips = {split: [] for split in ("train", "validation")}
    classes = {split: [] for split in trips}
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
        labels_for_rows = []
        for key in row_features["row_keys"]:
            target_row = observations[key["observation_id"]]
            if _instant(key["measured_at"]) != _instant(target_row["measured_at"]):
                raise ValueError(f"{trip_id}: feature and label time mismatch")
            if target_row["mask"]:
                labels_for_rows.append(None)
                continue
            label = target_row["label"]
            if type(label) is not int or label not in (0, 1):
                raise ValueError(f"{trip_id}: expected an unmasked binary label")
            labels_for_rows.append(label)
            classes[split].append(label)
        trips[split].append((row_features, labels_for_rows))
    for split in classes:
        if set(classes[split]) != {0, 1}:
            raise ValueError(f"{split}: expected both target classes on usable GPS rows")
    counts = {split: {"positive": sum(labels), "negative": len(labels) - sum(labels)}
              for split, labels in classes.items()}
    return trips, counts, {
        "gps": gps,
        "splits": labels["splits"],
        "trip_counts": trip_counts,
        "corpus_manifest_sha256": features["corpus_manifest_sha256"],
        "labels_manifest_sha256": labels_hash,
        "features_manifest_sha256": sha256(features_bytes).hexdigest(),
        "label_revision": labels["label_revision"],
        "feature_runtime": features["runtime"],
    }


def threshold_report(labels, scores):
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


def ml_runtime() -> JsonObject:
    packages = ("numpy", "scipy", "scikit-learn", "joblib", "threadpoolctl", "narwhals", "cloudpickle", "shapely", "pyproj")
    return {"python": python_version(), "geos": shapely.geos_version_string, "proj": pyproj.proj_version_str,
            **{name: version(name) for name in packages}}
