"""Assess stop visits on one saved trip using observed GPS only."""

from dataclasses import dataclass
from datetime import datetime
from itertools import combinations, pairwise
from math import hypot, inf, isfinite, sqrt

from shapely import Point

from backend.analysis.deviations import observed_fixes
from backend.analysis.gps_quality import _instant
from backend.analysis.route_progress import _METER_EPS, _metric_segments, analyze_route_progress
from contracts.fixtures import JsonObject

METHOD_REVISION = "stop-visits-2"
DEFAULT_STOP_RADIUS_M = 50
_DEFAULT_MIN_VISIT_POINTS = 2
_DEFAULT_MATCH_RADIUS_M = 15


@dataclass(frozen=True)
class _Passage:
    start_m: float
    end_m: float
    anchor_m: float
    distance_m: float

    def contains(self, progress_m: float) -> bool:
        return self.start_m - _METER_EPS <= progress_m <= self.end_m + _METER_EPS


@dataclass(frozen=True)
class _Fix:
    progress: JsonObject
    position: Point
    time: datetime
    accuracy_m: float | None
    split: bool

    @property
    def observation_id(self):
        return self.progress["observation_id"]


def analyze_stop_visits(
    request: JsonObject,
    *,
    stop_radius_m: float = DEFAULT_STOP_RADIUS_M,
    min_visit_points: int = _DEFAULT_MIN_VISIT_POINTS,
    match_radius_m: float = _DEFAULT_MATCH_RADIUS_M,
    gps_settings: JsonObject | None = None,
) -> JsonObject:
    """Return internal stop facts in TripPlan.stops order for the schedule stage."""
    visits, _ = _analyze_stops_and_route(
        request, stop_radius_m=stop_radius_m, min_visit_points=min_visit_points,
        match_radius_m=match_radius_m, deviation_settings={"gps_settings": gps_settings},
    )
    return visits


def _analyze_stops_and_route(
    request: JsonObject,
    *,
    stop_radius_m: float,
    min_visit_points: int = _DEFAULT_MIN_VISIT_POINTS,
    match_radius_m: float = _DEFAULT_MATCH_RADIUS_M,
    deviation_settings: JsonObject | None = None,
) -> tuple[JsonObject, JsonObject]:
    if isinstance(stop_radius_m, bool) or not isfinite(stop_radius_m) or stop_radius_m <= 0:
        raise ValueError("Expected stop_radius_m > 0")
    if type(min_visit_points) is not int or min_visit_points < 2:
        raise ValueError("Expected at least two distinct instants for a stop visit")

    route = analyze_route_progress(
        request, match_radius_m=match_radius_m, deviation_settings=deviation_settings,
    )
    plan = request["plan"]
    segments, project = _metric_segments(plan["coordinates"])
    centers = [project(stop["position"]) for stop in plan["stops"]]
    placements = [_zone_passages(segments, center, stop_radius_m) for center in centers]
    passages = _ordered_passages(placements)

    measurements = {point["observation_id"]: (point, accuracy)
                    for point, accuracy, _ in observed_fixes(route)}
    gap_ends = {gap["end_at"] for gap in route["gaps"]}
    fixes = []
    for row in route["progress"]:
        point, accuracy = measurements[row["observation_id"]]
        measured_at = row["measured_at"]
        fixes.append(_Fix(
            row, project(point["position"]), _instant(measured_at), accuracy,
            measured_at in gap_ends or row["break_before"] is not None,
        ))

    visits, doubts = _visit_runs(fixes, centers, passages, stop_radius_m, min_visit_points)
    conflicting = set()
    for left, right in combinations(sorted(visits), 2):
        if visits[left][0].time >= visits[right][0].time:
            conflicting.update((left, right))
    speed = route["settings"]["deviation_settings"]["gps_settings"]["max_speed_kmh"] / 3.6
    facts = []
    for index, stop in enumerate(plan["stops"]):
        status, reason, actual_at, evidence = "unknown", None, None, []
        if not fixes:
            reason = "no_usable_observations"
        elif not placements[index]:
            reason = "stop_zone_off_plan"
        elif len(passages[index]) != 1:
            reason = "unresolved_stop_placement"
        elif index in conflicting:
            reason = "conflicting_visit_order"
        elif index in visits:
            status, evidence = "visited", visits[index]
            mark = evidence[-1] if index == 0 else evidence[0]
            actual_at = mark.progress["measured_at"]
        elif index in doubts:
            reason = doubts[index]
        else:
            evidence = _observed_bypass(fixes, centers[index], passages[index][0], stop_radius_m, speed)
            if evidence:
                status, reason = "missed", "observed_bypass"
            else:
                reason = "insufficient_observed_coverage"

        facts.append({
            "trip_id": plan["trip_id"],
            "stop_index": index,
            "stop_id": stop["stop_id"],
            "status": status,
            "actual_at": actual_at,
            "evidence_ids": [fix.observation_id for fix in evidence],
            "reason": reason,
        })

    return {
        "mode": "computed",
        "method_revision": METHOD_REVISION,
        "route_method_revision": route["method_revision"],
        "gps_method_revision": route["gps_method_revision"],
        "plan_revision": plan["revision"],
        "settings": {
            "stop_radius_m": stop_radius_m,
            "min_visit_points": min_visit_points,
            "match_radius_m": match_radius_m,
            "gps_settings": route["settings"]["deviation_settings"]["gps_settings"],
        },
        "stops": facts,
    }, route


def _zone_passages(segments, center, radius):
    """Keep separate progress intervals even when the route returns to the same zone."""
    passages = []
    for _, start, segment in segments:
        a, b = segment.coords
        length = segment.length
        dx, dy = (b[0] - a[0]) / length, (b[1] - a[1]) / length
        x, y = center.x - a[0], center.y - a[1]
        along, across = x * dx + y * dy, abs(x * dy - y * dx)
        if across > radius:
            continue
        reach = sqrt((radius - across) * (radius + across))
        enter, leave = max(0.0, along - reach), min(length, along + reach)
        if enter > leave:
            continue
        nearest = min(length, max(0.0, along))
        passage = _Passage(start + enter, start + leave, start + nearest, hypot(across, along - nearest))
        if passages and passage.start_m <= passages[-1].end_m + _METER_EPS:
            last = passages.pop()
            anchor = min((last, passage), key=lambda item: item.distance_m)
            passage = _Passage(last.start_m, passage.end_m, anchor.anchor_m, anchor.distance_m)
        passages.append(passage)
    return passages


def _ordered_passages(placements):
    indexed = [(index, options) for index, options in enumerate(placements) if options]
    result = [[] for _ in placements]
    if not indexed:
        return result

    choices = [options for _, options in indexed]
    forward = _placement_costs(choices, 1)
    backward = _placement_costs(choices[::-1], -1)[::-1]
    best = min(forward[-1])
    if best[0] == inf:
        return result

    for (index, options), before, after in zip(indexed, forward, backward, strict=True):
        for option, forward_cost, backward_cost in zip(options, before, after, strict=True):
            distance = forward_cost[0] + backward_cost[0] - round(option.distance_m / _METER_EPS)
            shared = forward_cost[1] + backward_cost[1]
            if (distance, shared) == best:
                result[index].append(option)
    return result


def _placement_costs(choices, direction):
    # Among equally close placements, prefer distinct passages for repeated stops.
    costs = [[(round(option.distance_m / _METER_EPS), 0) for option in choices[0]]]
    for left, right in pairwise(choices):
        next_costs = []
        for option in right:
            distance = round(option.distance_m / _METER_EPS)
            best = (inf, inf)
            for earlier, (previous_distance, shared) in zip(left, costs[-1], strict=True):
                delta = direction * (option.anchor_m - earlier.anchor_m)
                if delta >= -_METER_EPS:
                    best = min(best, (previous_distance + distance, shared + (delta <= _METER_EPS)))
            next_costs.append(best)
        costs.append(next_costs)
    return costs


def _visit_runs(fixes, centers, passages, radius, min_points):
    runs = []
    doubts = {}
    previous = None
    for fix in fixes:
        index, uncertain, reason = _match_stop(fix, centers, passages, radius)
        for candidate in uncertain:
            doubts.setdefault(candidate, reason)
        if index is not None:
            if fix.split or index != previous:
                runs.append((index, []))
            runs[-1][1].append(fix)
        previous = index

    visits = {}
    for index, run in runs:
        if len(run) >= min_points:
            visits.setdefault(index, run)
        else:
            doubts.setdefault(index, "insufficient_visit_points")
    return visits, doubts


def _match_stop(fix, centers, passages, radius):
    nearby = {index for index, center in enumerate(centers)
              if passages[index] and fix.position.distance(center) <= radius + _METER_EPS}
    if not nearby:
        return None, (), None

    by_progress = []
    for progress in fix.progress["candidate_progress_m"]:
        # A wider radius can cover two stops on the same leg. Compare their positions along the plan.
        candidates = [(abs(progress - passage.anchor_m), index)
                      for index in nearby for passage in passages[index] if passage.contains(progress)]
        nearest = min((distance for distance, _ in candidates), default=inf)
        by_progress.append({index for distance, index in candidates if distance <= nearest + _METER_EPS})

    if not by_progress:
        return None, nearby, "unresolved_observation_progress"
    possible = set().union(*by_progress)
    if not possible:
        return None, (), None
    if len(possible) != 1 or any(candidates != possible for candidates in by_progress):
        return None, possible, "ambiguous_stop_match"

    index = next(iter(possible))
    if len(passages[index]) != 1:
        return None, possible, "unresolved_stop_placement"
    return index, (), None


def _observed_bypass(fixes, center, passage, radius, speed):
    start = None
    previous_clearance = 0.0
    for index, fix in enumerate(fixes):
        if fix.split or fix.progress["reason"] == "ambiguous_branch":
            start = None
        if fix.accuracy_m is None:
            start = None
            continue

        clearance = fix.position.distance(center) - fix.accuracy_m - radius
        if clearance <= _METER_EPS:
            start = None
            continue
        if start is not None:
            elapsed = (fix.time - fixes[index - 1].time).total_seconds()
            # A visit between two fixes would require covering both clearances in the same interval.
            if previous_clearance + clearance <= speed * elapsed + _METER_EPS:
                start = None
        previous_clearance = clearance

        progress = fix.progress["progress_m"]
        if progress is None:
            continue
        anchor_error = fix.accuracy_m + fix.progress["distance_to_route_m"]
        if progress + anchor_error < passage.start_m - _METER_EPS:
            start = index
        elif start is not None and progress - anchor_error > passage.end_m + _METER_EPS:
            return fixes[start:index + 1]
    return []
