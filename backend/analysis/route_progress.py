"""Match a saved trip against its directed plan and find observable shortcuts."""

from dataclasses import dataclass
from datetime import datetime
from itertools import pairwise
from math import inf, isfinite
from operator import itemgetter

from shapely import LineString, Point

from backend.analysis.deviations import detect_route_deviations, observed_fixes, route_event
from backend.analysis.gps_quality import _instant
from backend.analysis.route_metrics import _project_route, route_part_id
from contracts.fixtures import JsonObject

METHOD_REVISION = "route-progress-1"
_METER_EPS = 1e-6


@dataclass(frozen=True)
class _Projection:
    progress_m: float
    distance_m: float
    segment_index: int


@dataclass
class _Fix:
    observation: JsonObject
    accuracy_m: float | None
    time: datetime
    position: Point
    options: list[_Projection]

    @property
    def observation_id(self):
        return self.observation["observation_id"]

    @property
    def measured_at(self):
        return self.observation["model_at"]

    def emission(self, option):
        return max(0, option.distance_m - (self.accuracy_m or 0))


def analyze_route_progress(
    request: JsonObject, *, match_radius_m: float = 15, deviation_settings: JsonObject | None = None,
) -> JsonObject:
    """Return progress, shortcut diagnostics and completed v1 events on a saved trip."""
    if not isfinite(match_radius_m) or match_radius_m <= 0:
        raise ValueError("Expected match_radius_m > 0")

    result = detect_route_deviations(request, **(deviation_settings or {}))
    plan = request["plan"]
    segments, project = _metric_segments(plan["coordinates"])

    speed = result["settings"]["gps_settings"]["max_speed_kmh"] / 3.6
    gap_ends = {gap["end_at"] for gap in result["gaps"]}
    fixes = []
    nominal = result["settings"].get("nominal_sim_accuracy", False)
    for observation, accuracy, _ in observed_fixes(result, nominal_sim_accuracy=nominal):
        position = project(observation["position"])
        options = _projections(segments, position, match_radius_m + (accuracy or 0))
        fixes.append(_Fix(observation, accuracy, _instant(observation["model_at"]), position, options))

    progress_rows = []
    shortcuts = []
    cut_events = []
    stop_spans = _stop_spans(plan["stops"], segments, project, match_radius_m)
    for block in _observed_blocks(fixes, gap_ends):
        matches, breaks = _best_projections(block, speed)
        progress_rows.extend(_progress_rows(block, matches, breaks))
        for window, departure, arrival in _shortcut_windows(block, matches):
            cut = _check_shortcut(plan, window, departure, arrival, speed, match_radius_m, stop_spans)
            if cut is not None:
                diagnostic, event = cut
                if event is not None:
                    diagnostic["corridor_overlap"] = any(
                        _overlaps(event, item) for item in result["events"]
                    )
                    cut_events.append(event)
                shortcuts.append(diagnostic)

    return result | {
        "method_revision": METHOD_REVISION,
        "deviation_method_revision": result["method_revision"],
        "settings": {"match_radius_m": match_radius_m, "deviation_settings": result["settings"]},
        "progress": progress_rows,
        "events": _merge_events(plan, result["events"], cut_events, fixes),
        "diagnostics": result["diagnostics"] | {"shortcuts": shortcuts},
    }


def _metric_segments(coordinates):
    line, projection = _project_route(coordinates)

    def project(position):
        return Point(projection.transform(*position, errcheck=True))

    segments = []
    progress = 0.0
    for index, pair in enumerate(pairwise(line.coords)):
        segment = LineString(pair)
        if segment.length:
            segments.append((index, progress, segment))
            progress += segment.length
    return segments, project


def _projections(segments, point, radius):
    options = []
    for index, start, segment in segments:
        distance = segment.distance(point)
        if distance > radius:
            continue
        progress = start + segment.project(point)
        option = _Projection(progress, distance, index)
        if options and abs(progress - options[-1].progress_m) <= _METER_EPS:
            if distance <= options[-1].distance_m + _METER_EPS:
                options[-1] = option
        else:
            options.append(option)
    return options


def _stop_spans(stops, segments, project, radius):
    # Only the portion between all feasible placements of consecutive stops is certain.
    options = [
        [item.progress_m for item in _projections(segments, project(stop["position"]), radius)]
        for stop in stops
    ]
    earliest, latest = [], []
    bound = -inf
    for choices in options:
        bound = next((value for value in choices if value >= bound - _METER_EPS), inf)
        earliest.append(bound)
    bound = inf
    for choices in reversed(options):
        bound = next((value for value in reversed(choices) if value <= bound + _METER_EPS), -inf)
        latest.append(bound)
    if earliest[-1] == inf:
        return []
    latest.reverse()
    return [
        (left, right, first["stop_id"], second["stop_id"])
        for left, right, (first, second) in zip(latest[:-1], earliest[1:], pairwise(stops), strict=True)
        if left <= right
    ]


def _transfer(left, right, scores, speed):
    elapsed = abs((right.time - left.time).total_seconds())
    direction = 1 if left.time < right.time else -1
    accuracy = (left.accuracy_m or 0) + (right.accuracy_m or 0)
    scores_at_right = []
    for destination in right.options:
        best = inf
        for source, score in zip(left.options, scores, strict=True):
            delta = direction * (destination.progress_m - source.progress_m)
            tolerance = accuracy + source.distance_m + destination.distance_m + _METER_EPS
            if -tolerance <= delta <= speed * elapsed + tolerance:
                best = min(best, score)
        scores_at_right.append(best + right.emission(destination))
    return scores_at_right


def _best_projections(fixes, speed):
    """Return all optimal projections and boundaries with no reachable plan transition."""
    # Forward and backward costs retain ties instead of choosing an arbitrary path.
    matches = [[] for _ in fixes]
    breaks = set()
    start = 0
    while start < len(fixes):
        first = fixes[start]
        if not first.options:
            start += 1
            continue

        forward = [[first.emission(item) for item in first.options]]
        end = start + 1
        while end < len(fixes) and fixes[end].options:
            scores = _transfer(fixes[end - 1], fixes[end], forward[-1], speed)
            if min(scores) == inf:
                breaks.add(end)
                break
            forward.append(scores)
            end += 1

        last = fixes[end - 1]
        backward = [last.emission(item) for item in last.options]
        for index in range(end - 1, start - 1, -1):
            fix = fixes[index]
            scores = [a + b - fix.emission(item) for a, b, item in
                      zip(forward[index - start], backward, fix.options, strict=True)]
            best = min(scores)
            matches[index] = [item for item, score in zip(fix.options, scores, strict=True)
                              if score <= best + _METER_EPS]
            if index > start:
                backward = _transfer(fix, fixes[index - 1], backward, speed)
        start = end
    return matches, breaks


def _observed_blocks(fixes, gap_ends):
    start = 0
    for index, fix in enumerate(fixes):
        if index > start and fix.measured_at in gap_ends:
            yield fixes[start:index]
            start = index
    if start < len(fixes):
        yield fixes[start:]


def _progress_rows(fixes, matches, breaks):
    for index, (fix, choices) in enumerate(zip(fixes, matches, strict=True)):
        unique = choices[0] if len(choices) == 1 else None
        reason = None
        if len(choices) > 1:
            reason = "ambiguous_branch"
        elif not choices:
            reason = "outside_match_radius"
        yield {
            "observation_id": fix.observation_id,
            "measured_at": fix.measured_at,
            "distance_to_route_m": fix.observation["distance_to_route_m"],
            "progress_m": unique.progress_m if unique else None,
            "segment_index": unique.segment_index if unique else None,
            "reason": reason,
            "break_before": "unreachable_plan_transition" if index in breaks else None,
            "candidate_progress_m": [choice.progress_m for choice in choices],
        }


def _shortcut_windows(fixes, matches):
    previous = None
    for index, choices in enumerate(matches):
        if len(choices) > 1:
            previous = None
        elif len(choices) == 1:
            if previous is not None and index - previous >= 3:
                yield fixes[previous:index + 1], matches[previous][0], choices[0]
            previous = index


def _check_shortcut(plan, fixes, departure, arrival, speed, radius, stop_spans):
    first, last = fixes[0], fixes[-1]
    if any(
        fix.accuracy_m is None or fix.accuracy_m + option.distance_m > radius
        for fix, option in ((first, departure), (last, arrival))
    ):
        return
    witnesses = [
        fix for fix in fixes[1:-1] if fix.accuracy_m is not None
        and fix.observation["distance_to_route_m"] - fix.accuracy_m > radius
    ]
    if len(witnesses) < 2:
        return

    planned = arrival.progress_m - departure.progress_m
    time_limit = speed * (last.time - first.time).total_seconds()
    anchor_error = first.accuracy_m + last.accuracy_m + departure.distance_m + arrival.distance_m
    if planned <= time_limit + anchor_error + _METER_EPS:
        return

    span = next(
        ((a, b) for left, right, a, b in stop_spans
         if left <= departure.progress_m + _METER_EPS and arrival.progress_m <= right + _METER_EPS),
        None,
    )
    ids = [fix.observation_id for fix in fixes]
    shortcut = {
        "start_at": first.measured_at,
        "end_at": last.measured_at,
        "from_progress_m": departure.progress_m,
        "to_progress_m": arrival.progress_m,
        "planned_distance_m": planned,
        "observed_distance_m": sum(a.position.distance(b.position) for a, b in pairwise(fixes)),
        "max_reachable_m": time_limit + anchor_error,
        "evidence_ids": ids,
    }
    if span is None:
        return shortcut | {"reason": "stop_span_unresolved"}, None

    part = route_part_id(plan, departure.segment_index)
    event = route_event(
        plan, first.measured_at, last.measured_at,
        max(fix.observation["distance_to_route_m"] for fix in fixes), part, ids,
    )
    return shortcut | {"reason": "observed_shortcut", "stop_ids": list(span), "route_part_id": part}, event


def _overlaps(left, right):
    return max(left["start_at"], right["start_at"]) < min(left["end_at"], right["end_at"])


def _merge_events(plan, corridor, cuts, fixes):
    order = {fix.observation_id: fix.time for fix in fixes}
    events = sorted(corridor + cuts, key=itemgetter("start_at", "end_at"))
    merged = []
    for event in events:
        if not merged or not _overlaps(event, merged[-1]):
            merged.append(event)
            continue
        previous = merged.pop()
        ids = sorted(set(previous["evidence_ids"] + event["evidence_ids"]),
                     key=lambda item: (order[item], item))
        merged.append(route_event(
            plan, previous["start_at"], max(previous["end_at"], event["end_at"]),
            max(previous["max_distance_m"], event["max_distance_m"]), previous["route_part_id"], ids,
        ))
    return merged
