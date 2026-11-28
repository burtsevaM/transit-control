from collections.abc import Callable
from dataclasses import dataclass
from math import isfinite

from contracts.fixtures import JsonObject

ROUTE_KINDS = {"route_deviation", "shortcut"}
MOTION_KINDS = {"traffic", "breakdown"}
V1_GPS_KINDS = {"gps_noise", "gps_outlier", "gps_bias", "gps_spoof", "gps_loss"}
GPS_KINDS = V1_GPS_KINDS | {"gps_drift"}
V1_DELIVERY_KINDS = {"delivery_delay", "delivery_repeat", "delivery_loss"}
DELIVERY_KINDS = V1_DELIVERY_KINDS | {"delivery_outage"}
CONFIG_KINDS = {"stop_placement", "motion_profile", "telemetry_profile"}
V1_KINDS = ROUTE_KINDS | MOTION_KINDS | V1_GPS_KINDS | V1_DELIVERY_KINDS | {"departure_offset"}
V2_KINDS = V1_KINDS | CONFIG_KINDS | {"stop_pass_through", "gps_drift", "delivery_outage"}
WILDCARD_KINDS = CONFIG_KINDS | {"traffic"}

ALLOWED_PARAMS: dict[str, set[str]] = {
    "departure_offset": {"trip_id", "seconds"},
    "route_deviation": {"trip_id", "leg_index", "end_leg_index", "road_ids"},
    "shortcut": {"trip_id", "leg_index", "end_leg_index", "road_ids"},
    "stop_pass_through": {"trip_id", "stop_index"},
    "traffic": {"trip_id", "speed_factor", "road_ids", "stop_go"},
    "breakdown": {"trip_id"},
    "gps_noise": {"trip_id", "sigma_m", "reported_accuracy_m"},
    "gps_drift": {"trip_id", "sigma_m", "tau_s", "reported_accuracy_m"},
    "gps_bias": {"trip_id", "east_m", "north_m"},
    "gps_outlier": {"trip_id", "east_m", "north_m", "speed_kmh", "heading_deg"},
    "gps_spoof": {"trip_id", "position", "speed_kmh", "heading_deg"},
    "gps_loss": {"trip_id"},
    "delivery_delay": {"trip_id", "seconds"},
    "delivery_repeat": {"trip_id", "seconds"},
    "delivery_loss": {"trip_id"},
    "delivery_outage": {"trip_id", "flush_step_s"},
    "motion_profile": {"trip_id", "acceleration_m_s2", "deceleration_m_s2", "max_speed_m_s"},
    "telemetry_profile": {"trip_id", "moving_interval_s", "stopped_interval_s", "default_accuracy_m"},
}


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
    extra = set(item) - {"trip_id", "stop_index", "stop_id", "road_id", "road_position", "offset_m", "along_road_m"}
    if extra:
        raise ValueError(f"Unknown parameter(s) {sorted(extra)} at scenario[{index}] stop_placement")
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


def _validate_reported_accuracy(parameters: JsonObject, index: int, allow_v2: bool) -> None:
    if "reported_accuracy_m" not in parameters:
        return
    if not allow_v2:
        raise ValueError(f"scenario[{index}] reported_accuracy_m requires sim-engine-2")
    number(parameters, "reported_accuracy_m", 0)


def _validate_kinematics_override(parameters: JsonObject, index: int, allow_v2: bool) -> None:
    if "speed_kmh" in parameters:
        if not allow_v2:
            raise ValueError(f"scenario[{index}] speed_kmh override requires sim-engine-2")
        number(parameters, "speed_kmh", 0)
    if "heading_deg" in parameters:
        if not allow_v2:
            raise ValueError(f"scenario[{index}] heading_deg override requires sim-engine-2")
        if parameters["heading_deg"] is not None:
            deg = number(parameters, "heading_deg", 0)
            if deg >= 360:
                raise ValueError(f"scenario[{index}] heading_deg must be in [0, 360)")


def _validate_telemetry_profile(parameters: JsonObject, index: int) -> None:
    for key in ("moving_interval_s", "stopped_interval_s"):
        if key in parameters and number(parameters, key, 0) <= 0:
            raise ValueError(f"scenario[{index}] telemetry_profile {key} must be > 0")
    if "default_accuracy_m" in parameters and parameters["default_accuracy_m"] is not None:
        number(parameters, "default_accuracy_m", 0)


def read_events(
    scenario: list[JsonObject],
    vehicles: set[str],
    assignment: dict[str, str],
    seconds: Callable[[str], float],
    *,
    allow_v2: bool = False,
    valid_roads: set[str] | None = None,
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
        if vehicle == "*" and kind not in WILDCARD_KINDS:
            raise ValueError(f"scenario[{index}] wildcard vehicle_id='*' is not allowed for {kind}")
        if allow_v2 and kind != "stop_placement":
            extra = set(parameters) - ALLOWED_PARAMS[kind]
            if extra:
                raise ValueError(f"Unknown parameter(s) {sorted(extra)} at scenario[{index}] for {kind}")
        trip = parameters.get("trip_id")
        if ("trip_id" in parameters or kind in ROUTE_KINDS | {"departure_offset", "stop_pass_through"}) and kind != "stop_placement":
            if not isinstance(trip, str) or trip not in assignment or (vehicle != "*" and assignment.get(trip) != vehicle):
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
            if "road_ids" in parameters:
                if not allow_v2:
                    raise ValueError(f"scenario[{index}] traffic road_ids requires sim-engine-2")
                road_ids = parameters["road_ids"]
                if not isinstance(road_ids, list) or not road_ids or not all(isinstance(r, str) and r for r in road_ids):
                    raise ValueError(f"scenario[{index}] traffic road_ids must be a non-empty list of road_id strings")
                if valid_roads is not None:
                    unknown = [r for r in road_ids if r not in valid_roads]
                    if unknown:
                        raise ValueError(f"Unknown road_id {unknown[0]!r} in traffic.road_ids at scenario[{index}]")
            if "stop_go" in parameters:
                if not allow_v2:
                    raise ValueError(f"scenario[{index}] traffic stop_go requires sim-engine-2")
                stop_go = parameters["stop_go"]
                if not isinstance(stop_go, dict):
                    raise ValueError(f"scenario[{index}] traffic stop_go must be an object")
                extra_sg = set(stop_go) - {"move_s", "stop_s"}
                if extra_sg:
                    raise ValueError(f"Unknown parameter(s) {sorted(extra_sg)} in traffic.stop_go at scenario[{index}]")
                if number(stop_go, "move_s") <= 0 or number(stop_go, "stop_s") <= 0:
                    raise ValueError(f"scenario[{index}] traffic stop_go move_s and stop_s must be > 0")
        elif kind == "motion_profile":
            for key in ("acceleration_m_s2", "deceleration_m_s2", "max_speed_m_s"):
                if key in parameters and number(parameters, key) <= 0:
                    raise ValueError(f"scenario[{index}] motion_profile {key} must be > 0")
        elif kind == "gps_noise":
            number(parameters, "sigma_m", 0)
            _validate_reported_accuracy(parameters, index, allow_v2)
        elif kind == "gps_drift":
            number(parameters, "sigma_m", 0)
            if number(parameters, "tau_s", 0) <= 0:
                raise ValueError(f"scenario[{index}] gps_drift tau_s must be > 0")
            _validate_reported_accuracy(parameters, index, allow_v2)
        elif kind == "gps_bias":
            number(parameters, "east_m")
            number(parameters, "north_m")
        elif kind == "gps_outlier":
            number(parameters, "east_m")
            number(parameters, "north_m")
            _validate_kinematics_override(parameters, index, allow_v2)
        elif kind == "gps_spoof":
            _validate_position(parameters.get("position"), "GPS spoof position")
            _validate_kinematics_override(parameters, index, allow_v2)
        elif kind in {"delivery_delay", "delivery_repeat"}:
            number(parameters, "seconds", 0)
        elif kind == "delivery_outage":
            if "flush_step_s" in parameters:
                number(parameters, "flush_step_s", 0)
        elif kind == "departure_offset":
            number(parameters, "seconds")
        elif kind == "telemetry_profile":
            _validate_telemetry_profile(parameters, index)
        elif kind == "stop_placement":
            placements = parameters.get("placements")
            if placements is not None:
                if set(parameters) - {"placements"}:
                    raise ValueError(f"Unknown parameter(s) {sorted(set(parameters) - {'placements'})} at scenario[{index}] stop_placement")
                if not isinstance(placements, list) or not placements:
                    raise ValueError(f"scenario[{index}] stop_placement placements must be a non-empty list")
                for item in placements:
                    _validate_placement(item, index, vehicle, assignment)
            else:
                _validate_placement(parameters, index, vehicle, assignment)
        events[vehicle].append(Event(index, kind, start, end, parameters))
    return events
