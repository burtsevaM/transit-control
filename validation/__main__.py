import argparse
import json

from contracts.fixtures import example
from validation import control_expectation, verify


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--offline", action="store_true", help="Check both saved detour cases using MATH")
    if parser.parse_args().offline:
        from validation.offline import main as run_offline

        return run_offline()

    request = {"ground_truth": example("ground-truth"), "analysis": example("analysis-result")}
    result = {"expectation": control_expectation(), "result": verify(request)}
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
