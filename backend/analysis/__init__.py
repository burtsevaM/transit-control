"""MATH owns the AnalysisInput → AnalysisResult port."""

from contracts.fixtures import JsonObject, analysis_input, example


def analyze_fixture(request: JsonObject) -> JsonObject:
    """Return the example result for the agreed observations."""
    expected = analysis_input(example("trip-plan"), example("telemetry"))
    if request != expected:
        raise NotImplementedError("MATH currently supports only the shared fixture")

    return example("analysis-result")


analyze = analyze_fixture
