"""SIM owns the SimulationInput → SimulationResult port."""

import json
from pathlib import Path

from contracts.fixtures import JsonObject, example, simulation_input

from .engine import run


def simulate_fixture(request: JsonObject) -> JsonObject:
    """Serve the shared demo with its original telemetry and labels."""
    if request != simulation_input():
        raise NotImplementedError("SIM currently supports only the shared fixture")

    return {
        "mode": "fixture",
        "deliveries": example("telemetry"),
        "ground_truth": [example("ground-truth")],
    }


def simulate(request: JsonObject) -> JsonObject:
    """Compute a run, preserving the agreed fixture for the foundation demo."""
    if request == simulation_input():
        return simulate_fixture(request)

    from jsonschema import Draft202012Validator, ValidationError

    schema_path = Path(__file__).resolve().parents[2] / "contracts/foundation-v1.schema.json"
    schema = json.loads(schema_path.read_text(encoding="utf-8"))
    validator = Draft202012Validator(
        schema | {"$ref": "#/$defs/SimulationInput"},
        format_checker=Draft202012Validator.FORMAT_CHECKER,
    )
    try:
        validator.validate(request)
    except ValidationError as error:
        raise ValueError(f"Invalid SimulationInput at {error.json_path}: {error.message}") from error
    return run(request)
