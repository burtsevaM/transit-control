import argparse
import json
from pathlib import Path

from backend.analysis import analyze
from backend.analysis.customer_routes import import_customer_geometry
from contracts.fixtures import analysis_input, example


def main() -> None:
    parser = argparse.ArgumentParser(description="Run the MATH example or import route geometry.")
    parser.add_argument("--routes", type=Path, help="Path to routes.json from case2-data.zip")
    args = parser.parse_args()

    if args.routes is None:
        request = analysis_input(example("trip-plan"), example("telemetry"))
        result = analyze(request)
    else:
        try:
            with args.routes.open(encoding="utf-8-sig") as source:
                result = import_customer_geometry(json.load(source))
        except (OSError, ValueError) as error:
            parser.error(str(error))

    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
