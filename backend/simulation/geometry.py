from bisect import bisect_right
from math import atan2, cos, degrees, hypot, isfinite, radians

from contracts.fixtures import JsonObject

METERS_PER_DEGREE = 111_195
STOP_SNAP_M = 15
Position = list[float]


def vector(start: Position, end: Position) -> tuple[float, float]:
    lon, lat = start
    end_lon, end_lat = end
    delta_lon = end_lon - lon
    if abs(delta_lon) > 180:
        delta_lon = (delta_lon + 180) % 360 - 180
    return (
        delta_lon * METERS_PER_DEGREE * cos(radians((lat + end_lat) / 2)),
        (end_lat - lat) * METERS_PER_DEGREE,
    )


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

    def stops(self, stops: list[JsonObject]) -> list[float]:
        distances = [0.0]
        for side, stop, endpoint in (("first", stops[0], self.points[0]), ("last", stops[-1], self.points[-1])):
            if not hypot(*vector(endpoint, stop["position"])) <= STOP_SNAP_M:
                raise ValueError(f"Stop {stop['stop_id']} must be near the {side} route vertex")
        for stop in stops[1:-1]:
            position = stop["position"]
            candidates = []
            for index, (start, end) in enumerate(zip(self.points, self.points[1:])):
                east, north = vector(start, end)
                stop_east, stop_north = vector(start, position)
                fraction = min(1, max(0, (east * stop_east + north * stop_north) / (east * east + north * north)))
                start_distance, end_distance = self.distances[index:index + 2]
                distance = end_distance if fraction == 1 else start_distance + fraction * (end_distance - start_distance)
                error = hypot(*vector(interpolate(start, end, fraction), position))
                if distances[-1] < distance < self.length and error <= STOP_SNAP_M:
                    candidates.append((error, distance))
            if not candidates:
                raise ValueError(f"Stop {stop['stop_id']} is off the route or out of order")
            distances.append(min(candidates)[1])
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
