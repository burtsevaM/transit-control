from collections.abc import Callable, Iterable
from math import asin, atan2, cos, degrees, hypot, radians, sin
from random import Random

from contracts.fixtures import JsonObject

from .geometry import METERS_PER_DEGREE, Position
from .scenario import DELIVERY_KINDS, GPS_KINDS, Event

Fix = tuple[Position, float, float]
Effects = dict[int, tuple[float, float]]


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


def measure(
    samples: Iterable[tuple[int, float, Fix]], events: list[Event], effects: Effects, applied_outliers: set[int],
    seed: int, vehicle: str, trip: str, stamp: Callable[[float], str],
) -> list[tuple[float, JsonObject]]:
    rng = Random(f"{seed}:{trip}")
    gps_events = [event for event in events if event.kind in GPS_KINDS]
    observations = []
    for tick, measured_at, (position, speed, heading) in samples:
        active = [event for event in gps_events if event.active(measured_at)]
        losses = [event for event in active if event.kind == "gps_loss"]
        if losses:
            for event in losses:
                record(effects, event, measured_at)
            continue
        accuracy = None
        for event in active:
            parameters = event.parameters
            if event.kind == "gps_noise":
                sigma = parameters["sigma_m"]
                accuracy = hypot(accuracy or 0, sigma)
                if not sigma:
                    continue
                position = offset(position, rng.gauss(0, sigma), rng.gauss(0, sigma))
            elif event.kind == "gps_spoof":
                position = parameters["position"]
            else:
                if event.kind == "gps_outlier":
                    if event.index in applied_outliers:
                        continue
                    applied_outliers.add(event.index)
                position = offset(position, parameters["east_m"], parameters["north_m"])
            record(effects, event, measured_at)
        observations.append((measured_at, {
            "observation_id": f"{trip}:{tick}", "vehicle_id": vehicle, "trip_id": trip,
            "measured_at": stamp(measured_at), "position": [round(value, 8) for value in position],
            "speed_kmh": round(speed * 3.6, 6),
            "heading_deg": round(heading, 6) % 360 if speed else None,
            "accuracy_m": accuracy,
        }))
    return observations


def deliver(
    observations: list[tuple[float, JsonObject]], events: list[Event], effects: Effects,
    stamp: Callable[[float], str],
) -> list[tuple[float, JsonObject]]:
    delivery_events = [event for event in events if event.kind in DELIVERY_KINDS]
    packets = []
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
