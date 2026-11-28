from collections.abc import Callable
from dataclasses import dataclass
from math import isfinite

from contracts.fixtures import JsonObject

ROUTE_KINDS = {"route_deviation", "shortcut"}
MOTION_KINDS = {"traffic", "breakdown"}
GPS_KINDS = {"gps_noise", "gps_outlier", "gps_bias", "gps_spoof", "gps_loss"}
DELIVERY_KINDS = {"delivery_delay", "delivery_repeat", "delivery_loss"}
CONFIG_KINDS = {"stop_placement", "motion_profile"}
V1_KINDS = ROUTE_KINDS | MOTION_KINDS | GPS_KINDS | DELIVERY_KINDS | {"departure_offset"}
V2_KINDS = V1_KINDS | CONFIG_KINDS | {"stop_pass_through"}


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


def _validate_position(value: object, label: str) -> None:
    if not isinstance(value, list) or len(value) != 2:
        raise ValueError(f"{label} must contain WGS84 [longitude, latitude]")
    number({"longitude": value[0]}, "longitude", -180, 180)
    number({"latitude": value[1]}, "latitude", -90, 90)


def _validate_placement(item: object, index: int, vehicle: str, assignment: dict[str, str]) -> None:
    if not isinstance(item, dict):
        raise ValueError(f"scenario[{index}] placement must be an object")
    stop_id = item.get("stop_id")
    road_id = item.get("road_id")
    if not isinstance(stop_id, str) or not stop_id or not isinstance(road_id, str) or not road_id:
        raise ValueError(f"scenario[{index}] stop_placement requires stop_id and road_id")
    _validate_position(item.get("road_position"), "stop_placement road_position")
    if "stop_index" in item and (type(item["stop_index"]) is not int or item["stop_index"] < 0):
        raise ValueError(f"scenario[{index}] stop_placement stop_index must be a non-negative integer")
    if "trip_id" in item:
        trip = item["trip_id"]
        if not isinstance(trip, str) or trip not in assignment or (vehicle != "*" and assignment[trip] != vehicle):
            raise ValueError(f"scenario[{index}] stop_placement trip_id invalid")
    if "offset_m" in item:
        number(item, "offset_m", 0)
    if "along_road_m" in item:
        number(item, "along_road_m", 0)


def read_events(
    scenario: list[JsonObject],
    vehicles: set[str],
    assignment: dict[str, str],
    seconds: Callable[[str], float],
    *,
    allow_v2: bool = False,
) -> dict[str, list[Event]]:
    allowed_kinds = V2_KINDS if allow_v2 else V1_KINDS
    events = {vehicle: [] for vehicle in vehicles}
    if allow_v2:
        events["*"] = []
    for index, row in enumerate(scenario):
        kind, vehicle = row["kind"], row["vehicle_id"]
        start, end = seconds(row["start_at"]), seconds(row["end_at"])
        parameters = row.get("parameters", {})
        if kind not in allowed_kinds or vehicle not in events or end <= start:
            raise ValueError(f"Invalid scenario kind, vehicle or time window at scenario[{index}]")
        if vehicle == "*" and kind not in CONFIG_KINDS:
            raise ValueError(f"scenario[{index}] wildcard vehicle_id='*' is not allowed for {kind}")
        trip = parameters.get("trip_id")
        if ("trip_id" in parameters or kind in ROUTE_KINDS | {"departure_offset", "stop_pass_through"}) and kind != "stop_placement":
            if not isinstance(trip, str) or assignment.get(trip) != vehicle:
                raise ValueError(f"scenario[{index}] requires a trip_id assigned to {vehicle}")
        if kind in ROUTE_KINDS:
            road_ids, leg = parameters.get("road_ids"), parameters.get("leg_index")
            if (not isinstance(road_ids, list) or not road_ids
                    or not all(isinstance(road, str) for road in road_ids) or type(leg) is not int or leg < 0):
                raise ValueError(f"scenario[{index}] requires road_ids and a zero-based leg_index")
            if "end_leg_index" in parameters:
                if not allow_v2:
                    raise ValueError(f"scenario[{index}] end_leg_index requires sim-engine-2")
                end_leg = parameters["end_leg_index"]
                if type(end_leg) is not int or end_leg < leg:
                    raise ValueError(f"scenario[{index}] end_leg_index must be an integer >= leg_index")
        elif kind == "stop_pass_through":
            stop_idx = parameters.get("stop_index")
            if type(stop_idx) is not int or stop_idx < 1:
                raise ValueError(f"scenario[{index}] stop_pass_through requires integer stop_index >= 1")
        elif kind == "traffic":
            if not 0 < number(parameters, "speed_factor", 0, 1) < 1:
                raise ValueError("Traffic speed_factor must be between 0 and 1")
            if "stop_go" in parameters:
                if not allow_v2:
                    raise ValueError(f"scenario[{index}] traffic stop_go requires sim-engine-2")
                stop_go = parameters["stop_go"]
                if not isinstance(stop_go, dict):
                    raise ValueError(f"scenario[{index}] traffic stop_go must be an object")
                if number(stop_go, "move_s") <= 0 or number(stop_go, "stop_s") <= 0:
                    raise ValueError(f"scenario[{index}] traffic stop_go move_s and stop_s must be > 0")
        elif kind == "motion_profile":
            for key in ("acceleration_m_s2", "deceleration_m_s2", "max_speed_m_s"):
                if key in parameters and number(parameters, key) <= 0:
                    raise ValueError(f"scenario[{index}] motion_profile {key} must be > 0")
        elif kind == "gps_noise":
            number(parameters, "sigma_m", 0)
        elif kind in {"gps_bias", "gps_outlier"}:
            number(parameters, "east_m")
            number(parameters, "north_m")
        elif kind == "gps_spoof":
            _validate_position(parameters.get("position"), "GPS spoof position")
        elif kind in {"delivery_delay", "delivery_repeat"}:
            number(parameters, "seconds", 0)
        elif kind == "departure_offset":
            number(parameters, "seconds")
        elif kind == "stop_placement":
            placements = parameters.get("placements")
            if placements is not None:
                if not isinstance(placements, list) or not placements:
                    raise ValueError(f"scenario[{index}] stop_placement placements must be a non-empty list")
                for item in placements:
                    _validate_placement(item, index, vehicle, assignment)
            else:
                _validate_placement(parameters, index, vehicle, assignment)
        events[vehicle].append(Event(index, kind, start, end, parameters))
    return events
