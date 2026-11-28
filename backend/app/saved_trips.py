"""Load local AnalysisInput files and compute reports through the MATH port."""

import json
from pathlib import Path

from jsonschema import ValidationError

from backend.analysis import analyze
from contracts.fixtures import JsonObject

_ROOT = Path(__file__).resolve().parents[2]
EXAMPLE_TRIPS = (
    _ROOT / "backend/analysis/examples/verdict-detour.json",
    _ROOT / "data/simulation/example/analysis-input.json",
)


def load_saved_trips(paths: tuple[Path, ...]) -> dict[str, tuple[JsonObject, JsonObject]]:
    trips = {}
    for path in paths:
        try:
            request = json.loads(path.read_text(encoding="utf-8"))
            result = analyze(request)
        except ValidationError as error:
            raise ValueError(f"{path}: invalid {error.json_path}: {error.message}") from error
        except (OSError, ValueError) as error:
            raise ValueError(f"{path}: {error}") from error

        trip_id = request["plan"]["trip_id"]
        if trip_id in trips:
            raise ValueError(f"{path}: duplicate saved trip ID {trip_id}")
        trips[trip_id] = (request, result)
    return trips
