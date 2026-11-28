"""QA owns the ValidationInput → ValidationResult port."""

import json
from pathlib import Path

from contracts.fixtures import JsonObject, example

CONTROL_CASE = Path(__file__).resolve().parent / "scenarios" / "detour-with-gap.json"


def control_expectation() -> JsonObject:
    return json.loads(CONTROL_CASE.read_text(encoding="utf-8"))


def verify_fixture(request: JsonObject) -> JsonObject:
    """Expose the example QA result while the measurement harness is pending."""
    expected = {"ground_truth": example("ground-truth"), "analysis": example("analysis-result")}
    if request != expected:
        raise NotImplementedError("QA currently supports only the shared fixture")

    return example("validation-result")


verify = verify_fixture
