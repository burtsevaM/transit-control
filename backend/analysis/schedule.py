"""Compare saved stop visits with the scheduled times of one trip plan."""

import re
from copy import deepcopy
from datetime import timedelta
from fractions import Fraction

from backend.analysis.gps_quality import _INPUT, _SCHEMA, _instant
from contracts.fixtures import JsonObject

METHOD_REVISION = "stop-schedule-2"
_LEGACY_VISIT_REVISIONS = {"stop-visits-1", "manual-stop-facts-1"}
MIN_DELTA_S = -300
MAX_DELTA_S = 900
_PLAN = _INPUT.evolve(schema=_SCHEMA | {"$ref": "#/$defs/TripPlan"})
_STOP_VISIT = _INPUT.evolve(schema=_SCHEMA | {"$ref": "#/$defs/StopVisit"})


def assess_schedule(plan: JsonObject, visit_result: JsonObject) -> JsonObject:
    """Return internal schedule facts in plan order, preserving the visit decisions."""
    _PLAN.validate(plan)
    if not isinstance(visit_result, dict):
        raise ValueError("Expected a stop visit result")
    if visit_result.get("plan_revision") != plan["revision"]:
        raise ValueError("Visit result and plan revisions must match")

    visit_mode = visit_result.get("mode")
    visit_revision = visit_result.get("method_revision")
    visit_settings = visit_result.get("settings")
    if visit_mode not in ("computed", "fixture") or not isinstance(visit_revision, str) or not visit_revision:
        raise ValueError("Expected visit mode and method revision")
    if not isinstance(visit_settings, dict):
        raise ValueError("Expected visit method settings")

    visits = visit_result.get("stops")
    if not isinstance(visits, list) or len(visits) != len(plan["stops"]):
        raise ValueError("Expected one visit fact per planned stop")

    legacy = visit_revision in _LEGACY_VISIT_REVISIONS
    stops = [
        _assess_stop(plan["trip_id"], index, planned, visit, first_departure=not legacy)
        for index, (planned, visit) in enumerate(zip(plan["stops"], visits, strict=True))
    ]
    return {
        "mode": "computed",
        "method_revision": "stop-schedule-1" if legacy else METHOD_REVISION,
        "plan_revision": plan["revision"],
        "settings": {"min_delta_s": MIN_DELTA_S, "max_delta_s": MAX_DELTA_S},
        "visit_mode": visit_mode,
        "visit_method_revision": visit_revision,
        "visit_settings": deepcopy(visit_settings),
        "stops": stops,
    }


def _assess_stop(trip_id, index, planned, visit, *, first_departure):
    if not isinstance(visit, dict) or (
        visit.get("trip_id") != trip_id
        or type(visit.get("stop_index")) is not int
        or visit["stop_index"] != index
        or visit.get("stop_id") != planned["stop_id"]
    ):
        raise ValueError(f"Visit at index {index} does not match the planned stop")

    if "actual_at" not in visit:
        raise ValueError(f"Missing actual_at at stop index {index}")
    actual_at = visit["actual_at"]
    planned_at = planned["departure_at"] if index == 0 and first_departure else planned["arrival_at"]
    status = visit.get("status")
    times = {"stop_id": planned["stop_id"], "planned_at": planned_at, "actual_at": actual_at, "status": status}
    _STOP_VISIT.validate(times)

    evidence = visit.get("evidence_ids")
    if not isinstance(evidence, list) or any(not isinstance(item, str) or not item for item in evidence):
        raise ValueError(f"Invalid evidence_ids at stop index {index}")

    schedule_status = "unknown"
    delta_s = None
    if status == "visited":
        if actual_at is None or not evidence:
            raise ValueError(f"Visited stop at index {index} requires a measured time and evidence")
        delta = _difference_in_seconds(actual_at, planned_at)
        if delta < MIN_DELTA_S:
            schedule_status = "early"
        elif delta > MAX_DELTA_S:
            schedule_status = "late"
        else:
            schedule_status = "on_time"
        delta_s = int(delta) if delta.denominator == 1 else float(delta)
    elif actual_at is not None:
        raise ValueError(f"Unconfirmed stop at index {index} must have a null actual_at")

    return {
        "trip_id": trip_id,
        "stop_index": index,
        **times,
        "evidence_ids": evidence.copy(),
        "reason": visit.get("reason"),
        "delta_s": delta_s,
        "schedule_status": schedule_status,
    }


def _difference_in_seconds(actual_at: str, planned_at: str) -> Fraction:
    # datetime stores microseconds. Compare the complete RFC 3339 fraction at the boundaries.
    actual_second = _instant(actual_at).replace(microsecond=0)
    planned_second = _instant(planned_at).replace(microsecond=0)
    seconds = (actual_second - planned_second) // timedelta(seconds=1)
    return seconds + _subsecond(actual_at) - _subsecond(planned_at)


def _subsecond(timestamp: str) -> Fraction:
    match = re.match(r"\.[0-9]+", timestamp[19:])
    return Fraction(match[0]) if match else Fraction(0)
