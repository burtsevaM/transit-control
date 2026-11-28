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
    modes.add_argument("--analyze-schedule", type=Path, metavar="ANALYSIS_INPUT.json")
    modes.add_argument("--analyze-trip", type=Path, metavar="ANALYSIS_INPUT.json")
    modes.add_argument("--schedule-facts", type=Path, nargs=2, metavar=("TRIP_PLAN.json", "STOP_VISITS.json"))
    parser.add_argument("--stop-radius-m", type=float, help="Shared radius for stop, schedule and trip analysis")
    parser.add_argument("--vehicle-id", help="Vehicle ID for trip analysis without observations")
    parser.add_argument("--verdict-details", action="store_true", help="Include local analysis facts and settings")
    parser.add_argument("--profiles", type=Path, metavar="PROFILES.json", help="Compare local verdict profiles")
    args = parser.parse_args()
    if args.stop_radius_m is not None and not (args.analyze_stops or args.analyze_schedule or args.analyze_trip):
        parser.error("--stop-radius-m requires --analyze-stops, --analyze-schedule or --analyze-trip")
    if (args.vehicle_id is not None or args.verdict_details) and args.analyze_trip is None:
        parser.error("--vehicle-id and --verdict-details require --analyze-trip")
    if args.profiles is not None and args.analyze_trip is None:
        parser.error("--profiles requires --analyze-trip")
    input_path = (
        args.prepare or args.detect or args.analyze_path or args.analyze_stops
        or args.analyze_schedule or args.analyze_trip
    )
    if args.schedule_facts:
        input_path, visits_path = args.schedule_facts
    if input_path is None:
        result = analyze(analysis_input(example("trip-plan"), example("telemetry")))
    else:
        from jsonschema import ValidationError

        from backend.analysis.deviations import detect_route_deviations
        from backend.analysis.gps_quality import prepare_observations
        from backend.analysis.route_progress import analyze_route_progress
        from backend.analysis.schedule import assess_schedule
        from backend.analysis.stop_visits import DEFAULT_STOP_RADIUS_M, analyze_stop_visits
        from backend.analysis.verdict import analyze_trip

        try:
            request = json.loads(input_path.read_text(encoding="utf-8"))
            radius = DEFAULT_STOP_RADIUS_M if args.stop_radius_m is None else args.stop_radius_m
            if args.schedule_facts:
                visits = json.loads(visits_path.read_text(encoding="utf-8"))
                result = assess_schedule(request, visits)
            elif args.analyze_trip:
                profiles = json.loads(args.profiles.read_text(encoding="utf-8")) if args.profiles else None
                if args.profiles and profiles is None:
                    raise ValueError("Expected a non-empty array of verdict profiles")
                run = analyze_trip(request, stop_radius_m=radius, vehicle_id=args.vehicle_id, profiles=profiles)
                result = run if args.verdict_details or args.profiles else run["analysis"]
            elif args.analyze_schedule or args.analyze_stops:
                visits = analyze_stop_visits(request, stop_radius_m=radius)
                result = assess_schedule(request["plan"], visits) if args.analyze_schedule else visits
            elif args.analyze_path:
                result = analyze_route_progress(request)
            elif args.detect:
                result = detect_route_deviations(request)
            else:
                result = prepare_observations(request)
        except (OSError, ValueError, OverflowError, ValidationError) as error:
            parser.error(str(error))
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
