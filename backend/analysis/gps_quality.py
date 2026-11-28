"""Prepare saved observations before detecting events or assessing a trip."""

import json
from collections import defaultdict
from copy import deepcopy
from dataclasses import dataclass
from datetime import UTC, datetime
from itertools import groupby, pairwise
from math import isfinite
from operator import itemgetter
from pathlib import Path

from jsonschema import Draft202012Validator
from pyproj import Geod

from backend.analysis.route_metrics import measure_route_positions
from contracts.fixtures import JsonObject

METHOD_REVISION = "gps-quality-1"
_GEOD = Geod(ellps="WGS84")
_SCHEMA = json.loads(
    (Path(__file__).resolve().parents[2] / "contracts/foundation-v1.schema.json")
    .read_text(encoding="utf-8")
)
_INPUT = Draft202012Validator(
    _SCHEMA | {"$ref": "#/$defs/AnalysisInput"},
    format_checker=Draft202012Validator.FORMAT_CHECKER,
)


@dataclass
class _Sample:
    time: datetime
    points: list[JsonObject]

    @property
    def position(self) -> list[int | float]:
        return self.points[0]["position"]

    @property
    def accuracy_m(self) -> int | float:
        return max(point["accuracy_m"] or 0 for point in self.points)


def prepare_observations(
    request: JsonObject,
    *,
    gap_after_s: float = 15,
    max_interpolation_s: float = 30,
    max_speed_kmh: float = 100,
) -> JsonObject:
    """Calculate the quality of normalized observations for one saved trip."""
    if not all(
        isfinite(value) and value > 0
        for value in (gap_after_s, max_interpolation_s, max_speed_kmh)
    ) or max_interpolation_s < gap_after_s:
        raise ValueError("Expected 0 < gap_after_s <= max_interpolation_s and max_speed_kmh > 0")
    _INPUT.validate(request)
    plan = request["plan"]
    observations = request["observations"]
    if any(obs["trip_id"] != plan["trip_id"] for obs in observations) or len(
        {obs["vehicle_id"] for obs in observations}
    ) > 1:
        raise ValueError("Expected observations from one vehicle on the planned trip")

    samples, excluded = _collect_samples(observations)
    plausible = [
        _plausible_step(left, right, max_speed_kmh) for left, right in pairwise(samples)
    ]
    candidates = {
        index
        for index in range(1, len(samples) - 1)
        if not plausible[index - 1]
        and not plausible[index]
        and (samples[index + 1].time - samples[index - 1].time).total_seconds()
        <= max_interpolation_s
        and _plausible_step(samples[index - 1], samples[index + 1], max_speed_kmh)
    }
    usable = []
    processed = []
    accepted = []
    for index, sample in enumerate(samples):
        if index in candidates and index - 1 not in candidates and index + 1 not in candidates:
            excluded.update((point["observation_id"], "isolated_jump") for point in sample.points)
            continue
        accepted.append(sample)
        for point in sample.points:
            usable.append(deepcopy(point))
            processed.append(
                _processed(sample.time, "observed", point["position"].copy(), point["observation_id"])
            )

    gaps = []
    for left, right in pairwise(accepted):
        elapsed_s = (right.time - left.time).total_seconds()
        if elapsed_s > max_interpolation_s:
            _add_gap(gaps, processed, left.time, right.time, "long_gap")
        elif not _plausible_step(left, right, max_speed_kmh):
            _add_gap(gaps, processed, left.time, right.time, "implausible_transition")
        elif elapsed_s > gap_after_s:
            azimuth, _, length_m = _GEOD.inv(*left.position, *right.position)
            midpoint = _GEOD.fwd(*left.position, azimuth, length_m / 2)[:2]
            _add_gap(gaps, processed, left.time, right.time, "short_gap", list(midpoint))

    if not accepted:
        start = _instant(plan["stops"][0]["arrival_at"])
        end = _instant(plan["stops"][-1]["arrival_at"])
        if end < start:
            raise ValueError("The last planned arrival precedes the first")
        _add_gap(gaps, processed, start, end, "no_usable_observations")

    located = [item for item in processed if item["position"] is not None]
    metrics = measure_route_positions(plan["coordinates"], [item["position"] for item in located])
    for item, (distance_m, _) in zip(located, metrics, strict=True):
        item["distance_to_route_m"] = distance_m
    distances = {
        item["observation_id"]: item["distance_to_route_m"]
        for item in located if item["observation_id"] is not None
    }
    uncertain = {}
    for point in usable:
        observation_id = point["observation_id"]
        distance_m = distances[observation_id]
        accuracy_m = point["accuracy_m"]
        if accuracy_m is None and distance_m > 0:
            uncertain[observation_id] = "off_route_accuracy_unknown"
        elif accuracy_m is not None and distance_m > accuracy_m:
            uncertain[observation_id] = "off_route_cause_undetermined"

    processed.sort(key=lambda item: _instant(item["model_at"]))
    if not usable:
        data_quality = "insufficient"
    elif gaps or excluded or len(accepted) < 2:
        data_quality = "partial"
    else:
        data_quality = "sufficient"
    return {
        "method_revision": METHOD_REVISION,
        "settings": {
            "gap_after_s": gap_after_s,
            "max_interpolation_s": max_interpolation_s,
            "max_speed_kmh": max_speed_kmh,
        },
        "usable": usable,
        "processed": processed,
        "excluded": excluded,
        "uncertain": uncertain,
        "gaps": gaps,
        "data_quality": data_quality,
    }


def _collect_samples(observations: list[JsonObject]) -> tuple[list[_Sample], dict[str, str]]:
    by_id = defaultdict(list)
    for point in observations:
        by_id[point["observation_id"]].append(point)

    unique = []
    excluded = {}
    for observation_id, copies in sorted(by_id.items()):
        first = min(copies, key=itemgetter("measured_at"))
        instant = _instant(first["measured_at"])
        canonical = first | {"measured_at": instant}
        if any(
            (point | {"measured_at": _instant(point["measured_at"])}) != canonical
            for point in copies
        ):
            excluded[observation_id] = "conflicting_observation_id"
        else:
            unique.append((instant, first))

    samples = []
    unique.sort(key=itemgetter(0))
    for instant, group in groupby(unique, key=itemgetter(0)):
        points = [point for _, point in group]
        if any(point["position"] != points[0]["position"] for point in points):
            excluded.update(
                (point["observation_id"], "conflicting_simultaneous_positions")
                for point in points
            )
        else:
            samples.append(_Sample(instant, points))
    return samples, excluded


def _plausible_step(left: _Sample, right: _Sample, max_speed_kmh: float) -> bool:
    elapsed_s = (right.time - left.time).total_seconds()
    _, _, distance_m = _GEOD.inv(*left.position, *right.position)
    return distance_m <= (max_speed_kmh / 3.6) * elapsed_s + left.accuracy_m + right.accuracy_m


def _instant(value: str) -> datetime:
    return datetime.fromisoformat(value.upper()).astimezone(UTC)


def _processed(
    time: datetime, quality: str, position: list[int | float] | None,
    observation_id: str | None = None,
) -> JsonObject:
    return {
        "observation_id": observation_id,
        "model_at": time.isoformat(),
        "position": position,
        "quality": quality,
        "distance_to_route_m": None,
    }


def _add_gap(
    gaps: list[JsonObject], processed: list[JsonObject], start: datetime, end: datetime,
    reason: str, position: list[int | float] | None = None,
) -> None:
    quality = "estimated" if position is not None else "unknown"
    gaps.append({
        "start_at": start.isoformat(),
        "end_at": end.isoformat(),
        "quality": quality,
        "reason": reason,
    })
    processed.append(_processed(start + (end - start) / 2, quality, position))
