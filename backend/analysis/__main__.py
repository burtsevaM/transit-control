import argparse
import json
from pathlib import Path

from backend.analysis import analyze
from contracts.fixtures import analysis_input, example


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--prepare", type=Path, metavar="ANALYSIS_INPUT.json")
    args = parser.parse_args()
    if args.prepare is None:
        result = analyze(analysis_input(example("trip-plan"), example("telemetry")))
    else:
        from jsonschema import ValidationError

        from backend.analysis.gps_quality import prepare_observations

        try:
            request = json.loads(args.prepare.read_text(encoding="utf-8"))
            result = prepare_observations(request)
        except (OSError, ValueError, ValidationError) as error:
            parser.error(str(error))
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
