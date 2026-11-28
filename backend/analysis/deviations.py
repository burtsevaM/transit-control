"""Detect completed route deviations on a saved trip."""

from dataclasses import dataclass, field
from hashlib import sha256
from itertools import groupby
from json import dumps
from math import isfinite
from operator import itemgetter

from backend.analysis.gps_quality import _instant, prepare_observations
from backend.analysis.route_metrics import locate_route_parts
from contracts.fixtures import JsonObject

METHOD_REVISION = "route-deviations-1"


@dataclass
class _Candidate:
    outside: list[JsonObject]
    entry_observed: bool
    confirmed: bool = False
    returning: list[JsonObject] = field(default_factory=list)
    held: list[JsonObject] = field(default_factory=list)

    def evidence(self) -> list[str]:
        points = sorted(self.outside + self.held + self.returning, key=itemgetter("model_at"))
        return [point["observation_id"] for point in points]

    def diagnostic(self, reason: str) -> JsonObject:
        return {
            "reason": reason,
            "start_at": self.outside[0]["model_at"],
            "end_at": None,
            "last_outside_at": self.outside[-1]["model_at"],
            "entry_observed": self.entry_observed,
            "outside_confirmed": self.confirmed,
            "evidence_ids": self.evidence(),
        }


def detect_route_deviations(
    request: JsonObject,
    *,
    exit_distance_m: float = 150,
    return_distance_m: float | None = None,
    min_outside_s: float = 10,
    min_outside_points: int = 2,
    min_return_points: int = 2,
    gps_settings: JsonObject | None = None,
) -> JsonObject:
    """Return completed DetectedEvents and diagnostics, without assessing stops."""
    if return_distance_m is None:
        return_distance_m = exit_distance_m
    if (
        not all(isfinite(value) for value in (exit_distance_m, return_distance_m, min_outside_s))
        or not 0 < return_distance_m <= exit_distance_m
        or min_outside_s <= 0
    ):
        raise ValueError("Expected 0 < return_distance_m <= exit_distance_m and min_outside_s > 0")
    if any(type(count) is not int or count < 2 for count in (min_outside_points, min_return_points)):
        raise ValueError("Expected at least two distinct instants for exit and return")

    prepared = prepare_observations(request, **(gps_settings or {}))
    accuracy = {point["observation_id"]: point["accuracy_m"] for point in prepared["usable"]}
    unknown_ends = {
        gap["end_at"]: gap["reason"] for gap in prepared["gaps"] if gap["quality"] == "unknown"
    }
    observed = (point for point in prepared["processed"] if point["quality"] == "observed")
    completed = []
    candidates = []
    uncertain_points = {}
    candidate = None
    inside_seen = False

    # Stage 2 has already discarded conflicting positions at the same instant.
    for instant, measurements in groupby(observed, key=lambda point: point["model_at"]):
        fixes = list(measurements)
        # Coincident fixes count once. Prefer a fix with the widest reported bound.
        point = max(fixes, key=lambda fix: _reported_accuracy(fix, accuracy))
        state = _corridor_state(
            point["distance_to_route_m"], accuracy[point["observation_id"]],
            exit_distance_m, return_distance_m,
        )

        if instant in unknown_ends:
            if candidate is not None:
                candidates.append(candidate.diagnostic(unknown_ends[instant]))
            candidate = None
            inside_seen = False

        if state == "outside":
            if candidate is None:
                candidate = _Candidate([point], inside_seen)
            else:
                candidate.outside.append(point)
                candidate.returning.clear()
            elapsed = (_instant(instant) - _instant(candidate.outside[0]["model_at"])).total_seconds()
            candidate.confirmed = len(candidate.outside) >= min_outside_points and elapsed >= min_outside_s
        elif state == "inside":
            inside_seen = True
            if candidate is None:
                continue
            if not candidate.confirmed:
                candidates.append(candidate.diagnostic("insufficient_outside_evidence"))
                candidate = None
                continue
            candidate.returning.append(point)
            if len(candidate.returning) == min_return_points:
                if candidate.entry_observed:
                    completed.append(candidate)
                else:
                    candidates.append(candidate.diagnostic("entry_unobserved"))
                candidate = None
        elif state == "borderline":
            if candidate is None:
                continue
            candidate.returning.clear()
            if candidate.confirmed:
                candidate.held.append(point)
            else:
                candidates.append(candidate.diagnostic("insufficient_outside_evidence"))
                candidate = None
        else:
            uncertain_points.update((fix["observation_id"], state) for fix in fixes)
            if candidate is not None:
                candidates.append(candidate.diagnostic(state))
            candidate = None
            inside_seen = False

    if candidate is not None:
        reason = "return_unobserved" if candidate.confirmed else "insufficient_outside_evidence"
        candidates.append(candidate.diagnostic(reason))

    plan = request["plan"]
    parts = locate_route_parts(plan, [item.outside[0]["position"] for item in completed])
    events = [_event(plan, candidate, part) for candidate, part in zip(completed, parts, strict=True)]
    return {
        **prepared,
        "mode": "computed",
        "method_revision": METHOD_REVISION,
        "settings": {
            "exit_distance_m": exit_distance_m,
            "return_distance_m": return_distance_m,
            "min_outside_s": min_outside_s,
            "min_outside_points": min_outside_points,
            "min_return_points": min_return_points,
            "gps_settings": prepared["settings"],
        },
        "gps_method_revision": prepared["method_revision"],
        "events": events,
        "diagnostics": {"candidates": candidates, "uncertain_points": uncertain_points},
    }


def _reported_accuracy(point, accuracy):
    meters = accuracy[point["observation_id"]]
    return meters if meters is not None else -1


def _corridor_state(distance_m, accuracy_m, exit_distance_m, return_distance_m):
    if accuracy_m is None:
        return "accuracy_unreported"
    near, far = distance_m - accuracy_m, distance_m + accuracy_m
    if near > exit_distance_m:
        return "outside"
    if far <= return_distance_m:
        return "inside"
    if near <= return_distance_m and far > exit_distance_m:
        return "accuracy_overlaps_corridor"
    return "borderline"


def _event(plan, candidate, part):
    start, end = candidate.outside[0]["model_at"], candidate.returning[0]["model_at"]
    trip_id = plan["trip_id"]
    identity = dumps([trip_id, plan["revision"], start, end], ensure_ascii=False)
    return {
        "event_id": f"route-deviation-{sha256(identity.encode()).hexdigest()}",
        "trip_id": trip_id,
        "kind": "route_deviation",
        "start_at": start,
        "end_at": end,
        "duration_s": (_instant(end) - _instant(start)).total_seconds(),
        "max_distance_m": max(point["distance_to_route_m"] for point in candidate.outside + candidate.held),
        "route_part_id": part,
        "evidence_ids": candidate.evidence(),
    }
