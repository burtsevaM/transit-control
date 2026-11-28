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
    modes.add_argument("--analyze-path", type=Path, metavar="ANALYSIS_INPUT.json")
    modes.add_argument("--analyze-stops", type=Path, metavar="ANALYSIS_INPUT.json")
    args = parser.parse_args()
    input_path = args.prepare or args.detect or args.analyze_path or args.analyze_stops
    if input_path is None:
        result = analyze(analysis_input(example("trip-plan"), example("telemetry")))
    else:
        from jsonschema import ValidationError

        from backend.analysis.deviations import detect_route_deviations
        from backend.analysis.gps_quality import prepare_observations
        from backend.analysis.route_progress import analyze_route_progress
        from backend.analysis.stop_visits import analyze_stop_visits

        try:
            request = json.loads(input_path.read_text(encoding="utf-8"))
            if args.analyze_stops:
                result = analyze_stop_visits(request)
            elif args.analyze_path:
                result = analyze_route_progress(request)
            elif args.detect:
                result = detect_route_deviations(request)
            else:
                result = prepare_observations(request)
        except (OSError, ValueError, ValidationError) as error:
            parser.error(str(error))
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
