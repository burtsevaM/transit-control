"""MATH owns the AnalysisInput → AnalysisResult port."""

from contracts.fixtures import JsonObject, analysis_input, example


def analyze_fixture(request: JsonObject) -> JsonObject:
    """Return the example result for the agreed observations."""
    expected = analysis_input(example("trip-plan"), example("telemetry"))
    if request != expected:
        raise NotImplementedError("MATH currently supports only the shared fixture")

    return example("analysis-result")


def analyze(
    request: JsonObject, *, vehicle_id: str | None = None,
    deviation_settings: JsonObject | None = None,
) -> JsonObject:
    """Compute a v1 result from the saved plan and observations of one trip."""
    from backend.analysis.verdict import analyze_trip

    return analyze_trip(
        request, vehicle_id=vehicle_id, deviation_settings=deviation_settings,
    )["analysis"]
