from bisect import bisect_right
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from itertools import chain
from math import hypot, inf, sqrt

from contracts.fixtures import JsonObject

from .geometry import TRACE_EPSILON_M, Path, project_stops_to_path, road_index, road_path, vector, vertices
from .scenario import CONFIG_KINDS, MOTION_KINDS, ROUTE_KINDS, Event, number, read_events
from .telemetry import Fix, deliver, measure

REVISION = "sim-engine-1"
ENGINE_V2 = "sim-engine-2"
SUPPORTED_REVISIONS = {REVISION, ENGINE_V2}
MAX_SPEED_M_S = 12
MICROSECONDS = 1_000_000
TURNAROUND_GAP_M = 30.0
Spans = dict[int, list[tuple[float, float]]]


@dataclass(frozen=True)
class Motion:
    path: Path
    ramp: float
    duration: float

    @classmethod
    def for_leg(cls, path: Path, planned: Path, allotted_s: float) -> "Motion":
        # With 1 m/s² acceleration, ramp time in seconds equals cruise speed in m/s.
        length = planned.length
        duration = max(allotted_s, 2 * sqrt(length))
        cruise = min(MAX_SPEED_M_S, 2 * length / (duration + sqrt(max(0, duration**2 - 4 * length))))
        ramp = min(cruise, sqrt(path.length))
        return cls(path, ramp, path.length / ramp + ramp)

    def fix(self, elapsed: float, factor: float) -> Fix:
        elapsed = max(0, min(self.duration, elapsed))
        remaining = self.duration - elapsed
        if elapsed < self.ramp:
            distance, speed = elapsed**2 / 2, elapsed
        elif remaining < self.ramp:
            distance, speed = self.path.length - remaining**2 / 2, remaining
        else:
            distance, speed = self.ramp * (elapsed - self.ramp / 2), self.ramp
        position, heading = self.path.at(distance)
        return position, speed * factor, heading

    def reaches(self, distance: float) -> float:
        ramp_distance = self.ramp**2 / 2
        if distance <= ramp_distance:
            return sqrt(2 * distance)
        if self.path.length - distance <= ramp_distance:
            return self.duration - sqrt(2 * (self.path.length - distance))
        return distance / self.ramp + self.ramp / 2


@dataclass(frozen=True)
class Phase:
    start: float
    end: float
    motion: Motion
    elapsed: float
    factor: float

    def fix(self, at: float) -> Fix:
        time = min(self.end, max(self.start, at))
        return self.motion.fix(self.elapsed + (time - self.start) * self.factor, self.factor)


def drive(start: float, motion: Motion, disturbances: list[Event], executed: Spans) -> list[Phase]:
    cuts = sorted({time for event in disturbances for time in (event.start, event.end) if time > start})
    phases = []
    elapsed = 0.0
    for cut in chain(cuts, [inf]):
        active = [event for event in disturbances if event.active(start)]
        breakdowns = [event for event in active if event.kind == "breakdown"]
        if breakdowns:
            factor, applied = 0, breakdowns
        else:
            factor = min((event.parameters["speed_factor"] for event in active), default=1)
            applied = [event for event in active if event.parameters["speed_factor"] == factor]
        finish = start + (motion.duration - elapsed) / factor if factor else inf
        end = min(finish, cut)
        phases.append(Phase(start, end, motion, elapsed, factor))
        for event in applied:
            spans = executed.setdefault(event.index, [])
            if spans and spans[-1][1] == start:
                spans[-1] = spans[-1][0], end
            else:
                spans.append((start, end))
        if end == finish:
            break
        elapsed += (end - start) * factor
        start = end
    return phases


def real_time(phases: list[Phase], elapsed: float, *, departing: bool = False) -> float:
    # A stop can span many real seconds at the same position on the route.
    for phase in reversed(phases) if departing else phases:
        limit = phase.elapsed + (phase.end - phase.start) * phase.factor
        if phase.factor and phase.elapsed - 1e-9 <= elapsed <= limit + 1e-9:
            return min(phase.end, phase.start + max(0, elapsed - phase.elapsed) / phase.factor)
    return phases[-1].end


def deviation_times(phases: list[Phase], planned: Path, distances: list[tuple[float, float]]) -> list[tuple[float, float]]:
    motion = phases[0].motion
    pauses = [(phase.start, phase.end) for phase in phases
              if not phase.factor and planned.on_line(phase.fix(phase.start)[0])]
    spans = []
    for distance_start, distance_end in distances:
        start = real_time(phases, motion.reaches(distance_start), departing=True)
        end = real_time(phases, motion.reaches(distance_end))
        # A pause on the planned line takes time without adding any distance.
        for paused_at, resumed_at in pauses:
            if resumed_at <= start:
                continue
            if end <= paused_at:
                break
            if start < paused_at:
                spans.append((start, paused_at))
            start = resumed_at
        if start < end:
            spans.append((start, end))
    return spans


def alternative(
    planned: Path, actual_raw: Path, kind: str, *, allow_mid_leg: bool = False
) -> tuple[Path, list[tuple[float, float]]]:
    start_node = actual_raw.nodes.get(0)
    end_node = actual_raw.nodes.get(actual_raw.length)
    if not allow_mid_leg:
        if start_node != planned.nodes.get(0) or end_node != planned.nodes.get(planned.length):
            raise ValueError("A route alternative must connect the same road nodes at adjacent stops")
        actual = actual_raw
    elif start_node == planned.nodes.get(0) and end_node == planned.nodes.get(planned.length):
        actual = actual_raw
    else:
        d_fork = next((d for d, n in sorted(planned.nodes.items()) if n == start_node), None)
        d_rejoin = next(
            (d for d, n in sorted(planned.nodes.items()) if n == end_node and d_fork is not None and d > d_fork),
            None,
        )
        if d_fork is None or d_rejoin is None:
            raise ValueError("A route alternative must connect the same road nodes at adjacent stops")
        pts: list[list[float]] = []
        spans: list[tuple[str, float, float]] = []
        cursor = 0.0
        if d_fork > TRACE_EPSILON_M:
            pre = planned.between(0, d_fork)
            pts.extend(pre.points)
            spans.extend(pre.road_spans)
            cursor = pre.length
        pts.extend(actual_raw.points if not pts else actual_raw.points[1:])
        spans.extend((rid, s + cursor, e + cursor) for rid, s, e in actual_raw.road_spans)
        cursor += actual_raw.length
        if planned.length - d_rejoin > TRACE_EPSILON_M:
            suf = planned.between(d_rejoin, planned.length)
            pts.extend(suf.points[1:])
            spans.extend((rid, s + cursor, e + cursor) for rid, s, e in suf.road_spans)
        pts = vertices(pts)
        nodes = {}
        if 0 in planned.nodes:
            nodes[0] = planned.nodes[0]
        if planned.length in planned.nodes:
            nodes[len(pts) - 1] = planned.nodes[planned.length]
        actual = Path(pts, nodes, spans, geodesic=planned.geodesic)
    if kind == "shortcut" and planned.length - actual.length <= TRACE_EPSILON_M:
        raise ValueError("A shortcut must be shorter than the planned leg")
    return actual, actual.off_plan(planned)


def _resolve_placements(plan: JsonObject, config_events: list[Event]) -> dict[int, JsonObject]:
    trip = plan["trip_id"]
    stop_indices_by_id: dict[str, list[int]] = {}
    for idx, stop in enumerate(plan["stops"]):
        stop_indices_by_id.setdefault(stop["stop_id"], []).append(idx)
    resolved: dict[int, JsonObject] = {}
    for event in config_events:
        if event.kind != "stop_placement":
            continue
        items = event.parameters.get("placements", [event.parameters])
        for item in items:
            if "trip_id" in item and item["trip_id"] != trip:
                continue
            stop_id = item["stop_id"]
            if "stop_index" in item:
                idx = item["stop_index"]
                if idx < len(plan["stops"]) and plan["stops"][idx]["stop_id"] == stop_id:
                    resolved[idx] = item
                elif "trip_id" in item:
                    raise ValueError(f"stop_placement stop_index={idx} does not match {stop_id} in trip {trip}")
            else:
                for idx in stop_indices_by_id.get(stop_id, []):
                    resolved[idx] = item
    return resolved


def run_trip(
    plan: JsonObject, path: Path, stops: list[tuple[float, float]], roads: dict[str, JsonObject],
    events: list[Event], ready: float, config_events: list[Event] | None = None, *, is_v2: bool = False,
) -> tuple[list[Phase], set[float], Spans]:
    placements = _resolve_placements(plan, config_events or [])
    stop_distances, _ = project_stops_to_path(path, plan["stops"], placements=placements)
    legs = [path.between(start, end) for start, end in zip(stop_distances, stop_distances[1:])]
    alternatives = {}
    for event in events:
        if event.kind in ROUTE_KINDS:
            index = event.parameters["leg_index"]
            end_leg = event.parameters.get("end_leg_index", index)
            if end_leg >= len(legs):
                raise ValueError(f"Invalid leg_index for trip {plan['trip_id']}")
            planned_span = legs[index] if end_leg == index else path.between(stop_distances[index], stop_distances[end_leg + 1])
            actual_raw = road_path(roads, event.parameters["road_ids"], geodesic=is_v2)
            actual, divergent = alternative(planned_span, actual_raw, event.kind, allow_mid_leg=is_v2)
            alternatives[event.index] = planned_span, actual, divergent, end_leg

    pass_throughs: dict[int, Event] = {}
    for event in events:
        if event.kind == "stop_pass_through":
            stop_idx = event.parameters["stop_index"]
            if not (1 <= stop_idx <= len(plan["stops"]) - 2):
                raise ValueError(f"stop_pass_through stop_index={stop_idx} must be an intermediate stop for trip {plan['trip_id']}")
            pass_throughs[stop_idx] = event

    planned_start = stops[0][0]
    offset = next((event for event in events if event.kind == "departure_offset" and event.active(planned_start)), None)
    arrival = max(ready, planned_start + (offset.parameters["seconds"] if offset else 0))
    executed: Spans = {}
    if offset and arrival != max(ready, planned_start):
        executed[offset.index] = [(arrival, arrival)]
    disturbances = [event for event in events if event.kind in MOTION_KINDS]
    breakdowns = sorted((event for event in disturbances if event.kind == "breakdown"), key=lambda event: event.start)
    phases = []
    vertices_at = set()
    index = 0
    while index < len(legs):
        planned_arrival, planned_departure = stops[index]
        departure = arrival + (planned_departure - planned_arrival)
        moving_from = departure
        for breakdown in breakdowns:
            if breakdown.active(moving_from):
                moving_from = breakdown.end
        change = next((event for event in events if event.index in alternatives
                       and event.parameters["leg_index"] == index and event.active(moving_from)), None)
        if change:
            planned, actual, divergent, end_leg = alternatives[change.index]
            end_stop = end_leg + 1
            passed_stops = []
        else:
            end_stop = index + 1
            passed_stops = []
            while end_stop in pass_throughs and pass_throughs[end_stop].active(stops[end_stop][0]):
                passed_stops.append((end_stop, pass_throughs[end_stop]))
                end_stop += 1
            planned = legs[index] if end_stop == index + 1 else path.between(stop_distances[index], stop_distances[end_stop])
            actual, divergent = planned, None
        motion = Motion.for_leg(actual, planned, stops[end_stop][0] - planned_departure)
        phases.append(Phase(arrival, departure, motion, 0, 0))
        moving = drive(departure, motion, disturbances, executed)
        phases.extend(moving)
        arrival = moving[-1].end
        vertices_at.update(real_time(moving, motion.reaches(distance)) for distance in actual.distances[1:-1])
        for stop_idx, pass_ev in passed_stops:
            t_pass = real_time(moving, motion.reaches(stop_distances[stop_idx] - stop_distances[index]))
            executed[pass_ev.index] = [(t_pass, t_pass)]
            vertices_at.add(t_pass)
        if divergent:
            spans = deviation_times(moving, planned, divergent)
            executed[change.index] = spans
            vertices_at.update(time for span in spans for time in span)
        elif change and change.kind == "shortcut":
            executed[change.index] = [(moving_from, arrival)]
        index = end_stop

    dwell = stops[-1][1] - stops[-1][0]
    phases.append(Phase(arrival, arrival + dwell, motion, motion.duration, 0))
    return phases, vertices_at, executed


def _connected_terminus(roads: dict[str, JsonObject], end_node: str, next_start_node: str, *, allow_turnaround: bool) -> bool:
    if end_node == next_start_node:
        return True
    if not allow_turnaround:
        return False
    for road in roads.values():
        if road["from_node"] == end_node and road["to_node"] == next_start_node:
            coords = road["coordinates"]
            if sum(hypot(*vector(a, b)) for a, b in zip(coords, coords[1:])) <= TURNAROUND_GAP_M:
                return True
    return False


def run(request: JsonObject) -> JsonObject:
    cartography, config = request["cartography"], request["config"]
    sim_revision = config["inputs"]["simulator"]
    if config["inputs"]["cartography"] != cartography["revision"] or sim_revision not in SUPPORTED_REVISIONS:
        raise ValueError(f"Input versions must match cartography.revision and simulator in {sorted(SUPPORTED_REVISIONS)}")
    is_v2 = sim_revision == ENGINE_V2
    step = round(number(config, "sample_interval_s", 0) * MICROSECONDS)
    if step == 0:
        raise ValueError("sample_interval_s must be at least one microsecond after rounding")
    epoch = datetime.fromisoformat(config["model_start_at"].upper()).astimezone(UTC)
    vehicle_count, seed = int(config["vehicle_count"]), int(config["seed"])
    if vehicle_count > len(request["plans"]):
        raise ValueError("The simulation requires at least one plan per vehicle")

    def seconds(time: str) -> float:
        return (datetime.fromisoformat(time.upper()) - epoch).total_seconds()

    def stamp(time: float) -> str:
        return (epoch + timedelta(seconds=time)).isoformat().replace("+00:00", "Z")

    roads = road_index(cartography)
    assignment = {}
    vehicles: dict[str, list[tuple[JsonObject, Path, list[tuple[float, float]]]]] = {}
    for index, plan in enumerate(request["plans"]):
        trip = plan["trip_id"]
        if trip in assignment or plan["city_id"] != cartography["city_id"]:
            raise ValueError(f"Duplicate trip_id or wrong city_id for trip {trip}")
        path = road_path(roads, plan["road_ids"], geodesic=is_v2)
        if path.points != vertices(plan["coordinates"]):
            raise ValueError(f"Trip {trip} coordinates must follow its directed road_ids")
        stops = [(seconds(stop["arrival_at"]), seconds(stop["departure_at"])) for stop in plan["stops"]]
        times = [time for stop in stops for time in stop]
        if times != sorted(times):
            raise ValueError(f"Trip {trip} stop times are out of order")
        vehicle = f"bus-{index % vehicle_count + 1:02d}"
        assignment[trip] = vehicle
        vehicles.setdefault(vehicle, []).append((plan, path, stops))
    scenarios = read_events(config["scenario"], set(vehicles), assignment, seconds, allow_v2=is_v2)

    ground_truth = []
    packets = []
    global_configs = [event for event in scenarios.get("*", []) if event.kind in CONFIG_KINDS]
    for vehicle, trips in vehicles.items():
        trips.sort(key=lambda trip: trip[2][0][0])
        ready, next_tick = 0.0, 0
        previous = None
        applied_outliers: set[int] = set()
        for plan, path, stops in trips:
            trip = plan["trip_id"]
            if previous:
                end_node, planned_end = previous
                if stops[0][0] < planned_end or not _connected_terminus(
                    roads, end_node, path.nodes[0], allow_turnaround=is_v2
                ):
                    raise ValueError(f"Trip {trip} overlaps the schedule or starts away from the previous terminus")
            previous = path.nodes[path.length], stops[-1][1]
            vehicle_events = [event for event in scenarios[vehicle] if event.parameters.get("trip_id", trip) == trip]
            events = [event for event in vehicle_events if event.kind not in CONFIG_KINDS]
            config_events = global_configs + [event for event in vehicle_events if event.kind in CONFIG_KINDS]
            phases, marks, executed = run_trip(plan, path, stops, roads, events, ready, config_events, is_v2=is_v2)
            ready = phases[-1].end
            starts = [phase.start for phase in phases]

            def fix(at: float) -> Fix:
                return phases[max(0, bisect_right(starts, at) - 1)].fix(at)

            start_us, end_us = round(starts[0] * MICROSECONDS), round(ready * MICROSECONDS)
            first = max(next_tick, (start_us + step - 1) // step)
            last = end_us // step
            next_tick = max(first, last + 1)
            ticks = [(tick, tick * step / MICROSECONDS) for tick in range(first, last + 1)]
            marks.update(starts)
            marks.update(at for _, at in ticks)
            marks.add(ready)
            positions = {
                stamp(at): [round(value, 8) for value in fix(at)[0]]
                for at in sorted(marks)
            }
            effects = {}
            samples = ((tick, at, fix(at)) for tick, at in ticks)
            observations = measure(samples, events, effects, applied_outliers, seed, vehicle, trip, stamp)
            packets.extend(deliver(observations, events, effects, stamp))
            executed.update({index: [interval] for index, interval in effects.items()})
            actual_events = sorted((start, end, event.index, event) for event in events
                                   for start, end in executed.get(event.index, []))
            ground_truth.append({
                "trip_id": trip,
                "positions": [{"model_at": at, "position": position} for at, position in positions.items()],
                "executed_events": [
                    {"vehicle_id": vehicle, "kind": event.kind, "start_at": stamp(start), "end_at": stamp(end)}
                    | ({"parameters": event.parameters} if event.parameters else {})
                    for start, end, _, event in actual_events
                ],
            })
    packets.sort(key=lambda packet: packet[0])
    return {"mode": "computed", "deliveries": [packet for _, packet in packets], "ground_truth": ground_truth}
