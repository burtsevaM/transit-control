import argparse
import json
from pathlib import Path

from backend.analysis import analyze
from contracts.fixtures import analysis_input, example


def main():
    parser = argparse.ArgumentParser()
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--prepare", type=Path, metavar="ANALYSIS_INPUT.json")
    modes.add_argument("--detect", type=Path, metavar="ANALYSIS_INPUT.json")
    args = parser.parse_args()
    input_path = args.prepare or args.detect
    if input_path is None:
        result = analyze(analysis_input(example("trip-plan"), example("telemetry")))
    else:
        from jsonschema import ValidationError

        from backend.analysis.deviations import detect_route_deviations
        from backend.analysis.gps_quality import prepare_observations

        try:
            request = json.loads(input_path.read_text(encoding="utf-8"))
            run = detect_route_deviations if args.detect else prepare_observations
            result = run(request)
        except (OSError, ValueError, ValidationError) as error:
            parser.error(str(error))
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
