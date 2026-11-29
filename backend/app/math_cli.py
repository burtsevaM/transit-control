"""Local BACK bridge for the documented MATH API."""
import argparse
import json
import sys
from pathlib import Path

from jsonschema import ValidationError

from backend.analysis.profiles import BASELINE_RULES_REVISION
from backend.analysis.route_progress import METHOD_REVISION
from backend.analysis.verdict import analyze_trip


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--vehicle-id")
    parser.add_argument("--compare", action="store_true")
    args = parser.parse_args()
    if (METHOD_REVISION, BASELINE_RULES_REVISION) != ("route-progress-1", "baseline-all-stops-1"):
        parser.exit(1, f"MATH versions changed: {METHOD_REVISION}, {BASELINE_RULES_REVISION}\n")
    try:
        request = json.load(sys.stdin)
        profiles = None
        if args.compare:
            path = Path(__file__).resolve().parents[1] / "analysis/examples/verdict-profiles.json"
            profiles = [profile for profile in json.loads(path.read_text(encoding="utf-8"))
                        if profile["rules_revision"] == "qa-strict-deviation-1"]
            if len(profiles) != 1:
                raise ValueError("QA profile qa-strict-deviation-1 is unavailable")
        run = analyze_trip(request, vehicle_id=args.vehicle_id, profiles=profiles)
        result = ({"baseline": run["analysis"], "profiles": run["profile_results"]}
                  if args.compare else run["analysis"])
        print(json.dumps(result, ensure_ascii=False, allow_nan=False))
    except ValidationError as error:
        parser.exit(1, f"MATH: invalid AnalysisInput at {error.json_path}: {error.message}\n")
    except (ValueError, OSError) as error:
        parser.exit(1, f"MATH: {error}\n")


if __name__ == "__main__":
    main()
