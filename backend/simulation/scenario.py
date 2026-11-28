from collections.abc import Callable
from dataclasses import dataclass
from math import isfinite

from contracts.fixtures import JsonObject

ROUTE_KINDS = {"route_deviation", "shortcut"}
MOTION_KINDS = {"traffic", "breakdown"}
GPS_KINDS = {"gps_noise", "gps_outlier", "gps_bias", "gps_spoof", "gps_loss"}
DELIVERY_KINDS = {"delivery_delay", "delivery_repeat", "delivery_loss"}
KINDS = ROUTE_KINDS | MOTION_KINDS | GPS_KINDS | DELIVERY_KINDS | {"departure_offset"}


@dataclass(frozen=True)
class Event:
    index: int
    kind: str
    start: float
    end: float
    parameters: JsonObject

    def active(self, at: float) -> bool:
        return self.start <= at < self.end


def number(parameters: JsonObject, key: str, minimum=float("-inf"), maximum=float("inf")) -> float:
    value = parameters.get(key)
    if type(value) not in (int, float) or not minimum <= value <= maximum or not isfinite(value):
        raise ValueError(f"Expected a finite {key} in [{minimum}, {maximum}]")
    return value


def read_events(
    scenario: list[JsonObject], vehicles: set[str], assignment: dict[str, str], seconds: Callable[[str], float]
) -> dict[str, list[Event]]:
    events = {vehicle: [] for vehicle in vehicles}
    for index, row in enumerate(scenario):
        kind, vehicle = row["kind"], row["vehicle_id"]
        start, end = seconds(row["start_at"]), seconds(row["end_at"])
        parameters = row.get("parameters", {})
        if kind not in KINDS or vehicle not in events or end <= start:
            raise ValueError(f"Invalid scenario kind, vehicle or time window at scenario[{index}]")
        trip = parameters.get("trip_id")
        if "trip_id" in parameters or kind in ROUTE_KINDS | {"departure_offset"}:
            if not isinstance(trip, str) or assignment.get(trip) != vehicle:
                raise ValueError(f"scenario[{index}] requires a trip_id assigned to {vehicle}")
        if kind in ROUTE_KINDS:
            road_ids, leg = parameters.get("road_ids"), parameters.get("leg_index")
            if (not isinstance(road_ids, list) or not road_ids
                    or not all(isinstance(road, str) for road in road_ids) or type(leg) is not int or leg < 0):
                raise ValueError(f"scenario[{index}] requires road_ids and a zero-based leg_index")
        elif kind == "traffic":
            if not 0 < number(parameters, "speed_factor", 0, 1) < 1:
                raise ValueError("Traffic speed_factor must be between 0 and 1")
        elif kind == "gps_noise":
            number(parameters, "sigma_m", 0)
        elif kind in {"gps_bias", "gps_outlier"}:
            number(parameters, "east_m")
            number(parameters, "north_m")
        elif kind == "gps_spoof":
            position = parameters.get("position")
            if not isinstance(position, list) or len(position) != 2:
                raise ValueError("GPS spoof position must contain WGS84 [longitude, latitude]")
            number({"longitude": position[0]}, "longitude", -180, 180)
            number({"latitude": position[1]}, "latitude", -90, 90)
        elif kind in {"delivery_delay", "delivery_repeat"}:
            number(parameters, "seconds", 0)
        elif kind == "departure_offset":
            number(parameters, "seconds")
        events[vehicle].append(Event(index, kind, start, end, parameters))
    return events
