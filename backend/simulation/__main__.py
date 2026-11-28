import argparse
import json
from pathlib import Path
from tempfile import TemporaryDirectory

from backend.simulation import simulate
from contracts.fixtures import JsonObject, simulation_input


def write_json(path: Path, value: object) -> None:
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False) + "\n", encoding="utf-8")


def export(output: Path, request: JsonObject, result: JsonObject) -> None:
    if output.exists():
        raise FileExistsError(f"Choose a new output directory: {output}")
    output.parent.mkdir(parents=True, exist_ok=True)
    truths = {row["trip_id"]: row for row in result["ground_truth"]}
    deliveries = result["deliveries"]
    observations_by_trip: dict[str, list[JsonObject]] = {}
    for delivery in deliveries:
        obs = delivery["observation"]
        observations_by_trip.setdefault(obs["trip_id"], []).append(obs)
    with TemporaryDirectory(dir=output.parent) as workspace:
        directory = Path(workspace) / "run"
        directory.mkdir()
        write_json(directory / "simulation-input.json", request)
        write_json(directory / "plans.json", request["plans"])
        with (directory / "telemetry.ndjson").open("w", encoding="utf-8") as stream:
            for delivery in deliveries:
                stream.write(json.dumps(delivery, ensure_ascii=False, allow_nan=False) + "\n")
        for index, plan in enumerate(request["plans"], 1):
            trip = directory / f"trip-{index:02d}"
            trip.mkdir()
            write_json(trip / "analysis-input.json", {
                "plan": plan,
                "observations": observations_by_trip.get(plan["trip_id"], []),
            })
            write_json(trip / "qa-ground-truth.json", truths[plan["trip_id"]])
        directory.rename(output)


def main() -> None:
    parser = argparse.ArgumentParser(description="Run Transit Control SIM offline")
    parser.add_argument("--input", type=Path, help="SimulationInput JSON")
    parser.add_argument("--output-dir", type=Path, help="New directory for the plans, deliveries and QA truth")
    args = parser.parse_args()
    try:
        request = json.loads(args.input.read_text(encoding="utf-8")) if args.input else simulation_input()
        result = simulate(request)
        if args.output_dir:
            export(args.output_dir, request, result)
            print(f"mode={result['mode']} trips={len(result['ground_truth'])} deliveries={len(result['deliveries'])}")
        else:
            print(json.dumps(result, ensure_ascii=False, indent=2, allow_nan=False))
    except (OSError, ValueError, OverflowError) as error:
        parser.exit(1, f"SIM: {error}\n")


if __name__ == "__main__":
    main()
