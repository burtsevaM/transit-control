from bisect import bisect_right
from math import atan2, cos, degrees, hypot, isfinite, radians

from contracts.fixtures import JsonObject

METERS_PER_DEGREE = 111_195
STOP_SNAP_M = 15
TRACE_EPSILON_M = 0.001
Position = list[float]


def vector(start: Position, end: Position, *, reference_lat: float | None = None) -> tuple[float, float]:
    lon, lat = start
    end_lon, end_lat = end
    delta_lon = end_lon - lon
    if abs(delta_lon) > 180:
        delta_lon = (delta_lon + 180) % 360 - 180
    latitude = (lat + end_lat) / 2 if reference_lat is None else reference_lat
    return delta_lon * METERS_PER_DEGREE * cos(radians(latitude)), (end_lat - lat) * METERS_PER_DEGREE


def interpolate(start: Position, end: Position, fraction: float) -> Position:
    if fraction == 0 or fraction == 1:
        return list(start if fraction == 0 else end)
    lon, lat = start
    delta_lon = end[0] - lon
    if abs(delta_lon) > 180:
        delta_lon = (delta_lon + 180) % 360 - 180
    lon += fraction * delta_lon
    if abs(lon) > 180:
        lon = (lon + 180) % 360 - 180
    return [lon, lat + fraction * (end[1] - lat)]


def project(position: Position, start: Position, end: Position, *, reference_lat: float | None = None) -> tuple[float, float]:
    east, north = vector(start, end, reference_lat=reference_lat)
    offset_east, offset_north = vector(start, position, reference_lat=reference_lat)
    fraction = min(1, max(0, (east * offset_east + north * offset_north) / (east * east + north * north)))
    return fraction, hypot(*vector(interpolate(start, end, fraction), position))


def vertices(coordinates: list[Position]) -> list[Position]:
    return [point for index, point in enumerate(coordinates) if index == 0 or point != coordinates[index - 1]]


class Path:
    def __init__(self, coordinates: list[Position], node_indices: dict[int, str] | None = None):
        self.points = vertices(coordinates)
        self.distances = [0.0]
        for start, end in zip(self.points, self.points[1:]):
            length = hypot(*vector(start, end))
            if not isfinite(length) or length == 0:
                raise ValueError("Road vertices must describe finite, distinct positions")
            self.distances.append(self.distances[-1] + length)
        self.length = self.distances[-1]
        if not self.length:
            raise ValueError("A road path must have positive length")
        self.nodes = {self.distances[index]: node for index, node in (node_indices or {}).items()}

    def at(self, distance: float) -> tuple[Position, float]:
        distance = min(self.length, max(0, distance))
        index = min(bisect_right(self.distances, distance) - 1, len(self.points) - 2)
        start, end = self.points[index:index + 2]
        fraction = (distance - self.distances[index]) / (self.distances[index + 1] - self.distances[index])
        east, north = vector(start, end)
        return interpolate(start, end, fraction), degrees(atan2(east, north)) % 360

    def between(self, start: float, end: float) -> "Path":
        middle = [point for point, distance in zip(self.points, self.distances) if start < distance < end]
        nodes = {index: self.nodes[distance] for index, distance in ((0, start), (len(middle) + 1, end))
                 if distance in self.nodes}
        return Path([self.at(start)[0], *middle, self.at(end)[0]], nodes)

    def off_plan(self, planned: "Path") -> list[tuple[float, float]]:
        """Return distances travelled outside the planned line, across any vertex subdivision."""
        reference = list(zip(planned.points, planned.points[1:]))
        spans = []
        for index, (start, end) in enumerate(zip(self.points, self.points[1:])):
            east, north = vector(start, end, reference_lat=start[1])
            squared = east * east + north * north
            cross_limit = TRACE_EPSILON_M * hypot(east, north)
            on_plan = []
            for left, right in reference:
                first_east, first_north = vector(start, left, reference_lat=start[1])
                last_east, last_north = vector(start, right, reference_lat=start[1])
                if (abs(east * first_north - north * first_east) > cross_limit
                        or abs(east * last_north - north * last_east) > cross_limit):
                    continue
                first = (east * first_east + north * first_north) / squared
                last = (east * last_east + north * last_north) / squared
                lower, upper = max(0, min(first, last)), min(1, max(first, last))
                if lower < upper:
                    on_plan.append((lower, upper))

            start_distance, end_distance = self.distances[index:index + 2]
            length = end_distance - start_distance
            cursor = start_distance
            for lower, upper in [*sorted(on_plan), (1, 1)]:
                gap_end = start_distance + lower * length
                if gap_end - cursor > TRACE_EPSILON_M:
                    if spans and cursor - spans[-1][1] <= TRACE_EPSILON_M:
                        spans[-1] = spans[-1][0], gap_end
                    else:
                        spans.append((cursor, gap_end))
                cursor = max(cursor, start_distance + upper * length)
        return spans

    def on_line(self, position: Position) -> bool:
        return any(project(position, start, end, reference_lat=start[1])[1] <= TRACE_EPSILON_M
                   for start, end in zip(self.points, self.points[1:]))

    def stops(self, stops: list[JsonObject]) -> list[float]:
        for side, stop, endpoint in (("first", stops[0], self.points[0]), ("last", stops[-1], self.points[-1])):
            if not hypot(*vector(endpoint, stop["position"])) <= STOP_SNAP_M:
                raise ValueError(f"Stop {stop['stop_id']} must be near the {side} route vertex")
        intermediate = stops[1:-1]
        candidates = []
        for stop in intermediate:
            position = stop["position"]
            matches = []
            for index, (start, end) in enumerate(zip(self.points, self.points[1:])):
                fraction, error = project(position, start, end)
                start_distance, end_distance = self.distances[index:index + 2]
                distance = end_distance if fraction == 1 else start_distance + fraction * (end_distance - start_distance)
                if 0 < distance < self.length and error <= STOP_SNAP_M:
                    matches.append((error, distance))
            candidates.append(matches)

        # Reserve an attainable later visit before taking the nearest projection.
        limits = [self.length]
        for stop, matches in reversed(list(zip(intermediate, candidates))):
            latest = max((distance for _, distance in matches if distance < limits[-1]), default=None)
            if latest is None:
                raise ValueError(f"Stop {stop['stop_id']} is off the route or out of order")
            limits.append(latest)
        distances = [0.0]
        for matches, limit in zip(candidates, reversed(limits[1:])):
            _, distance = min((error, distance) for error, distance in matches if distances[-1] < distance <= limit)
            distances.append(distance)
        return [*distances, self.length]


def road_index(cartography: JsonObject) -> dict[str, JsonObject]:
    roads = {}
    nodes = {}
    for road in cartography["roads"]:
        road_id = road["road_id"]
        if road_id in roads:
            raise ValueError(f"Duplicate road_id {road_id}")
        shape = Path(road["coordinates"])
        for node, position in zip((road["from_node"], road["to_node"]), (shape.points[0], shape.points[-1])):
            if nodes.setdefault(node, position) != position:
                raise ValueError(f"Conflicting coordinates for road node {node}")
        roads[road_id] = road
    return roads


def road_path(roads: dict[str, JsonObject], road_ids: list[str]) -> Path:
    points = []
    nodes = {}
    previous = None
    for road_id in road_ids:
        if road_id not in roads:
            raise ValueError(f"Unknown directed road {road_id}")
        road = roads[road_id]
        if previous is not None and previous != road["from_node"]:
            raise ValueError(f"Directed roads do not connect at {road_id}")
        coordinates = vertices(road["coordinates"])
        if previous is None:
            nodes[0] = road["from_node"]
            points.extend(coordinates)
        else:
            points.extend(coordinates[1:])
        previous = road["to_node"]
        nodes[len(points) - 1] = previous
    return Path(points, nodes)
