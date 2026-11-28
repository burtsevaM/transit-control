from bisect import bisect_right
from collections.abc import Callable, Iterable
from dataclasses import dataclass, field
from itertools import pairwise
from math import asin, atan2, cos, degrees, exp, hypot, radians, sin, sqrt
from random import Random
from typing import Any

from contracts.fixtures import JsonObject

from .geometry import METERS_PER_DEGREE, Position
from .scenario import DELIVERY_KINDS, GPS_KINDS, Event

MICROSECONDS = 1_000_000
Fix = tuple[Position, float, float]
Effects = dict[int, tuple[float, float]]


@dataclass
class TelemetryContext:
    """Per-trip and per-vehicle state for sim-engine-2 telemetry and contiguous QA spans."""

    sample_interval_s: float
    profiles: list[Event] = field(default_factory=list)
    drift_states: dict[int, tuple[float, float, float]] = field(default_factory=dict)
    outage_counts: dict[int, int] = field(default_factory=dict)
    grid_by_obs: dict[str, int] = field(default_factory=dict)
    spans: dict[int, list[list[Any]]] = field(default_factory=dict)


def offset(position: Position, east: float, north: float) -> Position:
    if east == north == 0:
        return position
    lon, lat = map(radians, position)
    distance = radians(hypot(east, north) / METERS_PER_DEGREE)
    course = atan2(east, north)
    up = sin(lat) * cos(distance) + cos(lat) * sin(distance) * cos(course)
    new_lat = asin(max(-1, min(1, up)))
    new_lon = lon + atan2(sin(course) * sin(distance) * cos(lat), cos(distance) - sin(lat) * sin(new_lat))
    return [(degrees(new_lon) + 180) % 360 - 180, degrees(new_lat)]


def record(effects: Effects, event: Event, measured_at: float) -> None:
    first, _ = effects.get(event.index, (measured_at, measured_at))
    effects[event.index] = first, measured_at


def _combine_accuracy(current: float | None, added: float) -> float:
    return added if current is None else hypot(current, added)


def _record_grid(
    spans: dict[int, list[list[Any]]],
    event_index: int,
    grid_idx: int,
    measured_at: float,
    obs_id: str | None,
) -> None:
    event_spans = spans.setdefault(event_index, [])
    if event_spans and event_spans[-1][2] == grid_idx - 1:
        event_spans[-1][1] = measured_at
        event_spans[-1][2] = grid_idx
        if obs_id is not None:
            event_spans[-1][3].append(obs_id)
    else:
        event_spans.append([measured_at, measured_at, grid_idx, [obs_id] if obs_id is not None else []])


def telemetry_profile_at(
    profiles: list[Event], at: float, default_interval_s: float
) -> tuple[float, float, float | None]:
    """Resolve active moving interval, stopped interval, and default accuracy at model time `at`."""
    moving = default_interval_s
    stopped = default_interval_s
    default_accuracy: float | None = None
    for event in profiles:
        if not event.active(at):
            continue
        params = event.parameters
        if "moving_interval_s" in params:
            moving = params["moving_interval_s"]
        if "stopped_interval_s" in params:
            stopped = params["stopped_interval_s"]
        if "default_accuracy_m" in params:
            default_accuracy = params["default_accuracy_m"]
    return moving, stopped, default_accuracy


def sample_ticks(
    starts: list[float],
    phases: list[Any],
    ready: float,
    step: int,
    sample_interval_s: float,
    profiles: list[Event],
    last_sample_us: int | None,
    *,
    is_v2: bool = False,
) -> tuple[list[tuple[int, float]], int | None]:
    """Generate measurement grid `(tick, model_seconds)` pairs for a trip."""
    start_us, end_us = round(starts[0] * MICROSECONDS), round(ready * MICROSECONDS)
    has_adaptive = is_v2 and any(
        "moving_interval_s" in event.parameters or "stopped_interval_s" in event.parameters
        for event in profiles
    )
    if not has_adaptive:
        next_tick = 0 if last_sample_us is None else (last_sample_us // step) + 1
        first = max(next_tick, (start_us + step - 1) // step)
        last = end_us // step
        ticks = [(tick, tick * step / MICROSECONDS) for tick in range(first, last + 1)]
        if ticks:
            last_sample_us = ticks[-1][0] * step
        return ticks, last_sample_us

    for event in profiles:
        for key in ("moving_interval_s", "stopped_interval_s"):
            if key in event.parameters and round(event.parameters[key] * MICROSECONDS) <= 0:
                raise ValueError(f"telemetry_profile {key} must be at least one microsecond after rounding")

    min_t_us = 0 if last_sample_us is None else last_sample_us + 1
    cuts = {start_us, end_us}
    for s in starts:
        us = round(s * MICROSECONDS)
        if start_us <= us <= end_us:
            cuts.add(us)
    for event in profiles:
        for boundary in (event.start, event.end):
            us = round(boundary * MICROSECONDS)
            if start_us <= us <= end_us:
                cuts.add(us)

    def _interval_us(at_us: int) -> int:
        at_s = at_us / MICROSECONDS
        phase = phases[max(0, bisect_right(starts, at_s) - 1)]
        moving_s, stopped_s, _ = telemetry_profile_at(profiles, at_s, sample_interval_s)
        is_moving = phase.factor > 0 if hasattr(phase, "factor") else (phase.v0 > 0 or phase.acc > 0)
        return round((moving_s if is_moving else stopped_s) * MICROSECONDS)

    t_us_list: list[int] = []
    for a_us, b_us in pairwise(sorted(cuts)):
        interval_us = _interval_us(a_us)
        lo = max(a_us, min_t_us)
        k = (lo + interval_us - 1) // interval_us
        while k * interval_us < b_us:
            t_us_list.append(k * interval_us)
            k += 1

    if end_us >= min_t_us:
        interval_us = _interval_us(end_us)
        if end_us % interval_us == 0:
            t_us_list.append(end_us)

    ticks = [(idx, t_us / MICROSECONDS) for idx, t_us in enumerate(t_us_list)]
    if t_us_list:
        last_sample_us = t_us_list[-1]
    return ticks, last_sample_us


def _apply_drift(
    drift_states: dict[int, tuple[float, float, float]],
    event: Event,
    measured_at: float,
    rng: Random,
    position: Position,
) -> Position:
    sigma = event.parameters["sigma_m"]
    if not sigma:
        drift_states[event.index] = (measured_at, 0.0, 0.0)
        return position
    tau = event.parameters["tau_s"]
    prev = drift_states.get(event.index)
    if prev is None:
        east, north = rng.gauss(0, sigma), rng.gauss(0, sigma)
    else:
        prev_at, prev_east, prev_north = prev
        dt = max(0.0, measured_at - prev_at)
        phi = exp(-dt / tau)
        innov = sigma * sqrt(max(0.0, 1.0 - phi * phi))
        east = phi * prev_east + innov * rng.gauss(0, 1)
        north = phi * prev_north + innov * rng.gauss(0, 1)
    drift_states[event.index] = (measured_at, east, north)
    return offset(position, east, north)


def measure(
    samples: Iterable[tuple[int, float, Fix]], events: list[Event], effects: Effects, applied_outliers: set[int],
    seed: int, vehicle: str, trip: str, stamp: Callable[[float], str],
    *, context: TelemetryContext | None = None,
) -> list[tuple[float, JsonObject]]:
    rng = Random(f"{seed}:{trip}")
    gps_events = [event for event in events if event.kind in GPS_KINDS]
    observations = []
    for grid_idx, (tick, measured_at, (position, speed, heading)) in enumerate(samples):
        active = [event for event in gps_events if event.active(measured_at)]
        losses = [event for event in active if event.kind == "gps_loss"]
        if losses:
            for event in losses:
                if context is not None:
                    _record_grid(context.spans, event.index, grid_idx, measured_at, None)
                else:
                    record(effects, event, measured_at)
            continue

        obs_id = f"{trip}:{tick}"
        if context is not None:
            context.grid_by_obs[obs_id] = grid_idx
            _, _, accuracy = telemetry_profile_at(context.profiles, measured_at, context.sample_interval_s)
        else:
            accuracy = None
        obs_speed_kmh = round(speed * 3.6, 6)
        obs_heading_deg = round(heading, 6) % 360 if speed else None

        for event in active:
            parameters = event.parameters
            if event.kind == "gps_noise":
                sigma = parameters["sigma_m"]
                if context is not None:
                    acc = parameters.get("reported_accuracy_m", sigma)
                    accuracy = _combine_accuracy(accuracy, acc)
                    if sigma:
                        position = offset(position, rng.gauss(0, sigma), rng.gauss(0, sigma))
                else:
                    accuracy = hypot(accuracy or 0, sigma)
                    if not sigma:
                        continue
                    position = offset(position, rng.gauss(0, sigma), rng.gauss(0, sigma))
            elif event.kind == "gps_drift":
                assert context is not None
                acc = parameters.get("reported_accuracy_m", parameters["sigma_m"])
                accuracy = _combine_accuracy(accuracy, acc)
                position = _apply_drift(context.drift_states, event, measured_at, rng, position)
            elif event.kind == "gps_spoof":
                position = parameters["position"]
                if context is not None:
                    obs_speed_kmh = round(parameters["speed_kmh"], 6) if "speed_kmh" in parameters else 0.0
                    if "heading_deg" in parameters:
                        obs_heading_deg = (
                            None if parameters["heading_deg"] is None else round(parameters["heading_deg"], 6) % 360
                        )
                    else:
                        obs_heading_deg = None
            else:
                if event.kind == "gps_outlier":
                    if event.index in applied_outliers:
                        continue
                    applied_outliers.add(event.index)
                    if context is not None:
                        if "speed_kmh" in parameters:
                            obs_speed_kmh = round(parameters["speed_kmh"], 6)
                        if "heading_deg" in parameters:
                            obs_heading_deg = (
                                None if parameters["heading_deg"] is None else round(parameters["heading_deg"], 6) % 360
                            )
                position = offset(position, parameters["east_m"], parameters["north_m"])
            if context is not None:
                _record_grid(context.spans, event.index, grid_idx, measured_at, obs_id)
            else:
                record(effects, event, measured_at)

        observations.append((measured_at, {
            "observation_id": obs_id, "vehicle_id": vehicle, "trip_id": trip,
            "measured_at": stamp(measured_at), "position": [round(value, 8) for value in position],
            "speed_kmh": obs_speed_kmh,
            "heading_deg": obs_heading_deg,
            "accuracy_m": accuracy,
        }))
    return observations


def deliver(
    observations: list[tuple[float, JsonObject]], events: list[Event], effects: Effects,
    stamp: Callable[[float], str],
    *, context: TelemetryContext | None = None,
) -> list[tuple[float, JsonObject]]:
    delivery_events = [event for event in events if event.kind in DELIVERY_KINDS]
    packets: list[tuple[float, JsonObject]] = []
    if context is None:
        for measured_at, observation in observations:
            active = [event for event in delivery_events if event.active(measured_at)]
            losses = [event for event in active if event.kind == "delivery_loss"]
            if losses:
                for event in losses:
                    record(effects, event, measured_at)
                continue
            received_at = measured_at
            repeats = []
            for event in active:
                seconds = event.parameters["seconds"]
                if event.kind == "delivery_repeat":
                    repeats.append(seconds)
                elif seconds:
                    received_at += seconds
                else:
                    continue
                record(effects, event, measured_at)
            for when in [received_at, *(received_at + delay for delay in repeats)]:
                packets.append((when, {"received_at": stamp(when), "observation": observation}))
        return packets

    outage_buffers: dict[int, tuple[Event, list[tuple[JsonObject, float, list[float]]]]] = {}

    def _flush_outages(up_to: float | None) -> None:
        ready = sorted(
            (item for item in outage_buffers.values() if up_to is None or item[0].end <= up_to),
            key=lambda item: (item[0].end, item[0].index),
        )
        for outage_event, items in ready:
            step_s = outage_event.parameters.get("flush_step_s", 0.0)
            for buf_obs, extra_delay, repeats in items:
                k = context.outage_counts.get(outage_event.index, 0)
                context.outage_counts[outage_event.index] = k + 1
                received_at = outage_event.end + k * step_s + extra_delay
                for when in [received_at, *(received_at + delay for delay in repeats)]:
                    packets.append((when, {"received_at": stamp(when), "observation": buf_obs}))
            del outage_buffers[outage_event.index]

    for measured_at, observation in observations:
        _flush_outages(measured_at)
        obs_id = observation["observation_id"]
        grid_idx = context.grid_by_obs[obs_id]
        active = [event for event in delivery_events if event.active(measured_at)]
        losses = [event for event in active if event.kind == "delivery_loss"]
        if losses:
            for event in losses:
                _record_grid(context.spans, event.index, grid_idx, measured_at, obs_id)
            continue

        extra_delay = 0.0
        repeats = []
        outages = []
        for event in active:
            if event.kind == "delivery_outage":
                outages.append(event)
                _record_grid(context.spans, event.index, grid_idx, measured_at, obs_id)
                continue
            seconds = event.parameters["seconds"]
            if event.kind == "delivery_repeat":
                repeats.append(seconds)
            elif seconds:
                extra_delay += seconds
            else:
                continue
            _record_grid(context.spans, event.index, grid_idx, measured_at, obs_id)

        if outages:
            target = max(outages, key=lambda ev: (ev.end, ev.index))
            outage_buffers.setdefault(target.index, (target, []))[1].append((observation, extra_delay, repeats))
        else:
            received_at = measured_at + extra_delay
            for when in [received_at, *(received_at + delay for delay in repeats)]:
                packets.append((when, {"received_at": stamp(when), "observation": observation}))

    _flush_outages(None)
    return packets
