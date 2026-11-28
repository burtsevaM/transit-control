"""Confirm completed events from per-observation scores and observed GPS."""

from math import isfinite

from backend.analysis.deviations import _corridor_state, observed_fixes, route_event
from backend.analysis.gps_quality import _INPUT, _SCHEMA, _instant, prepare_observations
from backend.analysis.route_metrics import locate_route_parts
from contracts.fixtures import JsonObject

METHOD_REVISION = "scored-route-events-1"
EVENT_SETTINGS = {
    "route_tolerance_m": 15,
    "min_outside_s": 10,
    "min_outside_points": 2,
    "min_return_points": 2,
}
_EVENT = _INPUT.evolve(schema=_SCHEMA | {"$ref": "#/$defs/DetectedEvent"})


def assemble_scored_events(
    request: JsonObject, scores: dict[str, float], threshold: float, *, nominal_sim_accuracy: bool = False,
) -> list[JsonObject]:
    """Use the same evidence requirements for RF or GRU scores keyed by observation_id."""
    events, _ = _scan_scored_events(request, scores, threshold, nominal_sim_accuracy=nominal_sim_accuracy)
    return events


def _scan_scored_events(request, scores, threshold, *, nominal_sim_accuracy):
    if not isfinite(threshold) or not 0 <= threshold <= 1:
        raise ValueError("Expected a score threshold in [0, 1]")
    if any(not isfinite(score) or not 0 <= score <= 1 for score in scores.values()):
        raise ValueError("Expected scores in [0, 1]")
    gps = prepare_observations(request)
    breaks = {gap["end_at"] for gap in gps["gaps"] if gap["quality"] == "unknown"}
    tolerance = EVENT_SETTINGS["route_tolerance_m"]
    completed = []
    outside, supported, returning = [], [], []
    inside_seen = False
    for fix, accuracy, ids in observed_fixes(gps, nominal_sim_accuracy=nominal_sim_accuracy):
        instant = fix["model_at"]
        state = _corridor_state(fix["distance_to_route_m"], accuracy, tolerance, tolerance)
        if instant in breaks or state not in {"inside", "outside"}:
            outside, supported, returning = [], [], []
            inside_seen = False
        if state == "outside" and inside_seen:
            returning.clear()
            # Coincident fixes give one instant of evidence, regardless of delivery count.
            if all(observation_id in scores and scores[observation_id] >= threshold for observation_id in ids):
                supported.append(fix)
            if supported:
                outside.append(fix)
        elif state == "inside":
            inside_seen = True
            if not supported:
                continue
            if not _enough_outside(supported):
                outside, supported, returning = [], [], []
                continue
            returning.append(fix)
            if len(returning) == EVENT_SETTINGS["min_return_points"]:
                completed.append((outside, returning))
                outside, supported, returning = [], [], []

    plan = request["plan"]
    parts = locate_route_parts(plan, [outside[0]["position"] for outside, _ in completed])
    events = []
    for (outside, returning), part in zip(completed, parts, strict=True):
        event = route_event(
            plan, outside[0]["model_at"], returning[0]["model_at"],
            max(fix["distance_to_route_m"] for fix in outside), part,
            [fix["observation_id"] for fix in outside + returning],
        )
        _EVENT.validate(event)
        events.append(event)
    pending = [{
        "start_at": outside[0]["model_at"], "last_outside_at": outside[-1]["model_at"],
        "reason": "return_unobserved", "evidence_ids": [
            fix["observation_id"] for fix in outside + returning
        ],
    }] if _enough_outside(supported) else []
    return events, pending


def _enough_outside(supported):
    return (len(supported) >= EVENT_SETTINGS["min_outside_points"]
            and (_instant(supported[-1]["model_at"]) - _instant(supported[0]["model_at"])).total_seconds()
            >= EVENT_SETTINGS["min_outside_s"])


def scored_result(
    request: JsonObject, features: JsonObject, probabilities, metadata: JsonObject, input_sha256: str,
    *, nominal_sim_accuracy: bool, include_pending: bool = False,
) -> JsonObject:
    """Keep the saved-input prediction format identical for both offline models."""
    scores = [key | {"score": float(score)} for key, score in zip(features["row_keys"], probabilities, strict=True)]
    events, pending = _scan_scored_events(
        request, {row["observation_id"]: row["score"] for row in scores}, metadata["threshold"],
        nominal_sim_accuracy=nominal_sim_accuracy,
    )
    return {
        "mode": "computed", "method_revision": metadata["method_revision"], "model_sha256": metadata["model_sha256"],
        "input_sha256": input_sha256, "threshold": metadata["threshold"],
        "nominal_sim_accuracy": nominal_sim_accuracy, "scores": scores, "events": events, "gaps": features["gaps"],
    } | ({"pending": pending} if include_pending else {})
