"""Train and run the offline CPU GRU using saved MATH features and SIM labels."""

import argparse
import json
from datetime import UTC, datetime
from hashlib import sha256
from io import BytesIO
from pathlib import Path
from platform import machine, system
from tempfile import TemporaryDirectory

import numpy as np
import torch
from jsonschema import ValidationError
from torch import nn
from torch.nn.utils.rnn import pad_sequence

from backend.analysis.gps_quality import _instant
from backend.analysis.ml_events import EVENT_SETTINGS, METHOD_REVISION as EVENT_REVISION, scored_result
from backend.analysis.ml_features import COLUMNS, DEFAULT_OUTPUT as FEATURES, FEATURE_REVISION, extract_features
from backend.analysis.ml_training import SEED, feature_sequences, load_supervision, ml_runtime, threshold_report
from backend.analysis.sim_labels import DEFAULT_OUTPUT as LABELS
from backend.simulation.__main__ import write_json
from contracts.fixtures import JsonObject

METHOD_REVISION = "gru-1"
DEFAULT_MODEL = Path("data/generated/math-gru")
FEATURE_SCALES = {
    "distance_to_route_m": 100, "progress_m": 1000, "accuracy_m": 30, "accuracy_available": 1,
    "elapsed_s": 10, "displacement_m": 100, "speed_mps": 10, "step_available": 1,
    "course_sin": 1, "course_cos": 1, "course_available": 1,
}
HIDDEN_SIZE = 16
TRAINING = {"optimizer": "Adam", "learning_rate": 0.01, "max_epochs": 100, "patience": 12,
            "checkpoint": "minimum_masked_validation_bce"}


class _GRU(nn.Module):
    def __init__(self):
        super().__init__()
        self.gru = nn.GRU(len(COLUMNS), HIDDEN_SIZE, batch_first=True, device="cpu", dtype=torch.float32)
        self.head = nn.Linear(HIDDEN_SIZE, 1, device="cpu", dtype=torch.float32)

    def forward(self, inputs):
        hidden, _ = self.gru(inputs)
        return self.head(hidden).squeeze(-1)


def _sequences(features):
    matrix, offsets, _ = feature_sequences(features)
    values = torch.tensor(matrix / [FEATURE_SCALES[name] for name in COLUMNS], dtype=torch.float32, device="cpu")
    if not values.isfinite().all():
        raise ValueError("GPS features exceed the GRU float32 range")
    return values, list(zip(offsets, offsets[1:]))


def _batch(trips):
    inputs, targets = [], []
    for features, labels in trips:
        values, spans = _sequences(features)
        for start, end in spans:
            inputs.append(values[start:end])
            targets.append(torch.tensor(
                [-1 if label is None else label for label in labels[start:end]], dtype=torch.float32, device="cpu",
            ))
    return (
        pad_sequence(inputs, batch_first=True),
        pad_sequence(targets, batch_first=True, padding_value=-1),
    )


def _masked_loss(logits, targets, positive_weight=None):
    # Right padding cannot change an earlier GRU output. Both padding and disputed rows lack a target.
    valid = targets >= 0
    return nn.functional.binary_cross_entropy_with_logits(logits[valid], targets[valid], pos_weight=positive_weight)


@torch.inference_mode()
def _probabilities(model, features):
    values, spans = _sequences(features)
    if not spans:
        return np.empty(0)
    return torch.cat([model(values[start:end].unsqueeze(0)).flatten() for start, end in spans]).sigmoid().numpy()


def _signature():
    return {
        "version": 1, "method_revision": METHOD_REVISION, "event_revision": EVENT_REVISION,
        "event_settings": EVENT_SETTINGS, "feature_revision": FEATURE_REVISION,
        "features": {"columns": list(COLUMNS), "scales": FEATURE_SCALES},
        "network": {"hidden_size": HIDDEN_SIZE, "layers": 1, "bidirectional": False, "device": "cpu",
                    "dtype": "float32"},
        "runtime": ml_runtime() | {"torch": str(torch.__version__), "os": system(), "architecture": machine()},
    }


def train(features_path: Path, labels_path: Path, output: Path, *, seed: int = SEED) -> JsonObject:
    if output.exists():
        raise FileExistsError(f"Choose a new output directory: {output}")
    trips, counts, supervision = load_supervision(features_path, labels_path)
    train_values, train_targets = _batch(trips["train"])
    validation_values, validation_targets = _batch(trips["validation"])
    with torch.random.fork_rng(devices=[]):
        torch.random.default_generator.manual_seed(seed)
        model = _GRU()
    optimizer = torch.optim.Adam(model.parameters(), lr=TRAINING["learning_rate"])
    positive_weight = counts["train"]["negative"] / counts["train"]["positive"]
    weight = torch.tensor(positive_weight, dtype=torch.float32, device="cpu")
    best_loss, best_epoch = float("inf"), 0
    checkpoint = BytesIO()
    for epoch in range(1, TRAINING["max_epochs"] + 1):
        model.train()
        optimizer.zero_grad()
        _masked_loss(model(train_values), train_targets, weight).backward()
        optimizer.step()
        model.eval()
        with torch.inference_mode():
            loss = _masked_loss(model(validation_values), validation_targets).item()
        if loss < best_loss:
            best_loss, best_epoch = loss, epoch
            checkpoint = BytesIO()
            torch.save(model.state_dict(), checkpoint)
        elif epoch - best_epoch >= TRAINING["patience"]:
            break
    if not best_epoch:
        raise ValueError("No finite GRU validation loss")
    model.load_state_dict(torch.load(BytesIO(checkpoint.getvalue()), map_location="cpu", weights_only=True))

    expected, scores = [], []
    for features, labels in trips["validation"]:
        for label, score in zip(labels, _probabilities(model, features), strict=True):
            if label is not None:
                expected.append(label)
                scores.append(score)
    threshold, validation = threshold_report(expected, np.asarray(scores))
    metadata = _signature() | {
        "seed": seed,
        "training": TRAINING | {"positive_weight": positive_weight, "best_epoch": best_epoch, "epochs_run": epoch},
        "supervision": supervision, "label_counts": counts, "threshold": threshold,
        "validation": validation | {"checkpoint_loss": best_loss},
        "model_sha256": sha256(checkpoint.getvalue()).hexdigest(),
    }
    output.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=output.parent) as workspace:
        directory = Path(workspace) / "gru"
        directory.mkdir()
        (directory / "weights.pt").write_bytes(checkpoint.getvalue())
        write_json(directory / "metadata.json", metadata)
        directory.rename(output)
    return metadata


def load_model(model_dir: Path):
    metadata = json.loads((model_dir / "metadata.json").read_bytes())
    if any(metadata.get(key) != value for key, value in _signature().items()):
        raise ValueError("Model metadata does not match the local GRU environment or method")
    weights = (model_dir / "weights.pt").read_bytes()
    if sha256(weights).hexdigest() != metadata["model_sha256"]:
        raise ValueError("GRU weights checksum mismatch")

    with torch.random.fork_rng(devices=[]):
        model = _GRU()
    model.load_state_dict(torch.load(BytesIO(weights), map_location="cpu", weights_only=True))
    return model.eval(), metadata


def predict_request(model, metadata, request, input_sha256, *, nominal_sim_accuracy=False, include_pending=False):
    features = extract_features(request)
    if any(features[key] != value for key, value in metadata["supervision"]["gps"].items()):
        raise ValueError("GPS preparation does not match the training inputs")
    return scored_result(
        request, features, _probabilities(model, features), metadata, input_sha256,
        nominal_sim_accuracy=nominal_sim_accuracy, include_pending=include_pending,
    )


def predict(
    model_dir: Path, input_path: Path, *, nominal_sim_accuracy: bool = False, through: str | None = None,
) -> JsonObject:
    model, metadata = load_model(model_dir)
    data = input_path.read_bytes()
    request = json.loads(data)
    if through is not None:
        cutoff = datetime.fromisoformat(through.upper())
        if cutoff.tzinfo is None:
            raise ValueError("The prefix cutoff must include a UTC offset")
        cutoff = cutoff.astimezone(UTC)
        # Filter before GPS preparation, which can revise a spike after the next fix arrives.
        request["observations"] = [
            point for point in request["observations"] if _instant(point["measured_at"]) <= cutoff
        ]
    result = predict_request(
        model, metadata, request, sha256(data).hexdigest(), nominal_sim_accuracy=nominal_sim_accuracy,
    )
    if through is not None:
        result["prefix_through"] = cutoff.isoformat()
    return result


def main() -> None:
    parser = argparse.ArgumentParser(description="Train or run the offline MATH CPU GRU")
    commands = parser.add_subparsers(dest="command", required=True)
    learning = commands.add_parser("train")
    learning.add_argument("--features-manifest", type=Path, default=FEATURES / "manifest.json")
    learning.add_argument("--labels-manifest", type=Path, default=LABELS / "manifest.json")
    learning.add_argument("--output-dir", type=Path, default=DEFAULT_MODEL)
    learning.add_argument("--seed", type=int, default=SEED)
    inference = commands.add_parser("predict")
    inference.add_argument("--model-dir", type=Path, default=DEFAULT_MODEL)
    inference.add_argument("--input", type=Path, required=True, metavar="ANALYSIS_INPUT.json")
    inference.add_argument("--through", metavar="ISO_TIMESTAMP", help="Only use observations measured by this time")
    inference.add_argument("--nominal-sim-accuracy", action="store_true", help="Use only with verified synthetic SIM GPS")
    args = parser.parse_args()
    try:
        if args.command == "train":
            result = train(args.features_manifest, args.labels_manifest, args.output_dir, seed=args.seed)
        else:
            result = predict(args.model_dir, args.input, nominal_sim_accuracy=args.nominal_sim_accuracy, through=args.through)
    except (OSError, ValueError, TypeError, KeyError, OverflowError, ValidationError) as error:
        parser.exit(1, f"MATH GRU: {error}\n")
    print(json.dumps(result, ensure_ascii=False, indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
