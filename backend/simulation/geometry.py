from bisect import bisect_right
from math import atan2, cos, degrees, hypot, isfinite, radians, sin

from pyproj import Geod

from contracts.fixtures import JsonObject

METERS_PER_DEGREE = 111_195
STOP_SNAP_M = 15
TRACE_EPSILON_M = 0.001
Position = list[float]
_GEOD = Geod(ellps="WGS84")


def _geod_segment(start: Position, end: Position) -> tuple[float, float, float]:
    if not (all(isfinite(v) for v in start) and all(isfinite(v) for v in end)):
        raise ValueError("Road vertices must describe finite, distinct positions")
    if start == end:
        return 0.0, 180.0, 0.0
    az12, az21, dist = _GEOD.inv(start[0], start[1], end[0], end[1])
    return az12, az21, dist


def _distance_m(start: Position, end: Position, *, geodesic: bool = False) -> float:
    return _geod_segment(start, end)[2] if geodesic else hypot(*vector(start, end))


def _seg_bbox(a, b, margin_m, geodesic_length_m=None):
    if geodesic_length_m is not None:
        # A disk around the first endpoint encloses the arc, including its latitude extremum.
        lat_margin = (geodesic_length_m + margin_m) / 110_000 + 1e-8
        polar_lat = abs(a[1]) + lat_margin
        if polar_lat >= 90:
            return None
        lon_margin = lat_margin / cos(radians(polar_lat))
        if abs(a[0]) + lon_margin >= 180:
            return None
        return a[0] - lon_margin, a[1] - lat_margin, a[0] + lon_margin, a[1] + lat_margin
    if abs(b[0] - a[0]) > 180:
        return None
    margin_lat = margin_m / 110_000.0 + 1e-5
    margin_lon = margin_lat / max(0.05, cos(radians((a[1] + b[1]) * 0.5)))
    return (
        min(a[0], b[0]) - margin_lon,
        min(a[1], b[1]) - margin_lat,
        max(a[0], b[0]) + margin_lon,
        max(a[1], b[1]) + margin_lat,
    )


def vector(start: Position, end: Position, *, reference_lat: float | None = None) -> tuple[float, float]:
    lon, lat = start
    end_lon, end_lat = end
    delta_lon = end_lon - lon
    if abs(delta_lon) > 180:
        delta_lon = (delta_lon + 180) % 360 - 180
    latitude = (lat + end_lat) / 2 if reference_lat is None else reference_lat
    return delta_lon * METERS_PER_DEGREE * cos(radians(latitude)), (end_lat - lat) * METERS_PER_DEGREE


def _tangent_vector(origin, point, geodesic):
    if geodesic:
        bearing, _, length = _geod_segment(origin, point)
        return length * sin(radians(bearing)), length * cos(radians(bearing))
    return vector(origin, point, reference_lat=origin[1])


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


def project(
    position: Position,
    start: Position,
    end: Position,
    *,
    reference_lat: float | None = None,
    geodesic: bool = False,
) -> tuple[float, float]:
    if geodesic:
        az12, _, seg_len = _geod_segment(start, end)
        if seg_len == 0:
            return 0.0, _geod_segment(start, position)[2]
        p_az, _, p_dist = _geod_segment(start, position)
        if p_dist == 0:
            return 0.0, 0.0
        ex, ey = seg_len * sin(radians(az12)), seg_len * cos(radians(az12))
        px, py = p_dist * sin(radians(p_az)), p_dist * cos(radians(p_az))
        fraction = min(1.0, max(0.0, (ex * px + ey * py) / (ex * ex + ey * ey)))
        proj_lon, proj_lat, _ = _GEOD.fwd(start[0], start[1], az12, fraction * seg_len)
        return fraction, _geod_segment([(proj_lon + 180) % 360 - 180, proj_lat], position)[2]
    east, north = vector(start, end, reference_lat=reference_lat)
    denom = east * east + north * north
    if denom == 0:
        return 0.0, hypot(*vector(start, position))
    offset_east, offset_north = vector(start, position, reference_lat=reference_lat)
    fraction = min(1, max(0, (east * offset_east + north * offset_north) / denom))
    return fraction, hypot(*vector(interpolate(start, end, fraction), position))


def vertices(coordinates: list[Position]) -> list[Position]:
    return [point for index, point in enumerate(coordinates) if index == 0 or point != coordinates[index - 1]]


class Path:
    def __init__(
        self,
        coordinates: list[Position],
        node_indices: dict[int, str] | None = None,
        road_spans: list[tuple[str, float, float]] | None = None,
        *,
        geodesic: bool = False,
    ):
        self.geodesic = geodesic
        self.points = vertices(coordinates)
        self.distances = [0.0]
        self._seg_geod: list[tuple[float, float, float]] = []
        for start, end in zip(self.points, self.points[1:]):
            if geodesic:
                az12, az21, length = _geod_segment(start, end)
                self._seg_geod.append((az12, az21, length))
            else:
                length = hypot(*vector(start, end))
            if not isfinite(length) or length == 0:
                raise ValueError("Road vertices must describe finite, distinct positions")
            self.distances.append(self.distances[-1] + length)
        self.length = self.distances[-1]
        if not self.length:
            raise ValueError("A road path must have positive length")
        self.nodes = {self.distances[index]: node for index, node in (node_indices or {}).items()}
        self.road_spans: list[tuple[str, float, float]] = list(road_spans or [])

    def at(self, distance: float) -> tuple[Position, float]:
        distance = min(self.length, max(0, distance))
        index = min(bisect_right(self.distances, distance) - 1, len(self.points) - 2)
        start, end = self.points[index:index + 2]
        if self.geodesic:
            az12, az21, seg_len = self._seg_geod[index]
            local_d = distance - self.distances[index]
            if local_d <= 0:
                return list(start), az12 % 360
            if local_d >= seg_len:
                return list(end), (az21 + 180) % 360
            lon, lat, back_az = _GEOD.fwd(start[0], start[1], az12, local_d)
            return [(lon + 180) % 360 - 180, lat], (back_az + 180) % 360
        fraction = (distance - self.distances[index]) / (self.distances[index + 1] - self.distances[index])
        east, north = vector(start, end)
        return interpolate(start, end, fraction), degrees(atan2(east, north)) % 360

    def between(self, start: float, end: float) -> "Path":
        middle_pairs = [(point, distance) for point, distance in zip(self.points, self.distances) if start < distance < end]
        middle = [point for point, _ in middle_pairs]
        nodes: dict[int, str] = {}
        for d_key, d_val in self.nodes.items():
            if abs(d_key - start) <= TRACE_EPSILON_M:
                nodes[0] = d_val
            elif abs(d_key - end) <= TRACE_EPSILON_M:
                nodes[len(middle) + 1] = d_val
        for idx, (_, distance) in enumerate(middle_pairs, 1):
            if distance in self.nodes:
                nodes[idx] = self.nodes[distance]
        spans = []
        for road_id, r_start, r_end in self.road_spans:
            lo, hi = max(start, r_start), min(end, r_end)
            if hi - lo > TRACE_EPSILON_M:
                spans.append((road_id, lo - start, hi - start))
        return Path([self.at(start)[0], *middle, self.at(end)[0]], nodes, spans, geodesic=self.geodesic)

    def off_plan(self, planned: "Path", *, stats: dict[str, int] | None = None) -> list[tuple[float, float]]:
        """Return distances travelled outside the planned line, across any vertex subdivision."""
        reference = list(zip(planned.points, planned.points[1:]))
        ref_boxes = [_seg_bbox(left, right, TRACE_EPSILON_M, planned._seg_geod[i][2] if planned.geodesic else None)
                     for i, (left, right) in enumerate(reference)]
        spans = []
        pair_checks = 0
        total_pairs = (len(self.points) - 1) * len(reference)
        for index, (start, end) in enumerate(zip(self.points, self.points[1:])):
            seg_box = _seg_bbox(start, end, TRACE_EPSILON_M, self._seg_geod[index][2] if self.geodesic else None)
            east, north = _tangent_vector(start, end, self.geodesic)
            squared = east * east + north * north
            cross_limit = TRACE_EPSILON_M * hypot(east, north)
            on_plan = []
            for (left, right), ref_box in zip(reference, ref_boxes):
                if seg_box is not None and ref_box is not None:
                    if (seg_box[2] < ref_box[0] or ref_box[2] < seg_box[0]
                            or seg_box[3] < ref_box[1] or ref_box[3] < seg_box[1]):
                        continue
                pair_checks += 1
                first_east, first_north = _tangent_vector(start, left, self.geodesic)
                last_east, last_north = _tangent_vector(start, right, self.geodesic)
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
        if stats is not None:
            stats["pair_checks"] = pair_checks
            stats["total_pairs"] = total_pairs
        return spans

    def on_line(self, position: Position) -> bool:
        return any(project(position, start, end, reference_lat=start[1], geodesic=self.geodesic)[1] <= TRACE_EPSILON_M
                   for start, end in zip(self.points, self.points[1:]))

    def stops(self, stops: list[JsonObject]) -> list[float]:
        distances, _ = project_stops_to_path(self, stops)
        return distances


def _project_onto_path(path: Path, position: Position, start_m: float = 0.0, end_m: float | None = None) -> list[tuple[float, float]]:
    end_limit = path.length if end_m is None else end_m
    matches = []
    for index, (start, end) in enumerate(zip(path.points, path.points[1:])):
        start_d, end_d = path.distances[index], path.distances[index + 1]
        if end_d < start_m - TRACE_EPSILON_M or start_d > end_limit + TRACE_EPSILON_M:
            continue
        fraction, error = project(position, start, end, geodesic=path.geodesic)
        distance = end_d if fraction == 1 else start_d + fraction * (end_d - start_d)
        if start_m - TRACE_EPSILON_M <= distance <= end_limit + TRACE_EPSILON_M:
            matches.append((error, min(end_limit, max(start_m, distance))))
    return matches


def _road_at(path: Path, distance_m: float) -> tuple[str | None, float]:
    for road_id, start_m, end_m in path.road_spans:
        if start_m - TRACE_EPSILON_M <= distance_m <= end_m + TRACE_EPSILON_M:
            return road_id, max(0.0, distance_m - start_m)
    return None, 0.0


def project_stops_to_path(
    path: Path,
    stops: list[JsonObject],
    *,
    snap_radius_m: float = STOP_SNAP_M,
    placements: dict[int, JsonObject] | None = None,
) -> tuple[list[float], list[JsonObject]]:
    """Project stops onto the route path, using explicit per-stop road placements when provided."""
    mapped = placements or {}
    candidates: list[list[tuple[float, float]]] = []
    used_placement: list[bool] = []

    for idx, stop in enumerate(stops):
        if idx in mapped:
            rule = mapped[idx]
            road_id = rule["road_id"]
            road_pos = rule["road_position"]
            spans = [(s, e) for rid, s, e in path.road_spans if rid == road_id]
            if not spans:
                raise ValueError(f"Stop {stop['stop_id']} placement road_id {road_id!r} is not on the route")
            matches = []
            for span_start, span_end in spans:
                for error, dist in _project_onto_path(path, road_pos, span_start, span_end):
                    if error <= snap_radius_m:
                        if idx == 0:
                            if dist > snap_radius_m:
                                continue
                            dist = 0.0
                        elif idx == len(stops) - 1:
                            if path.length - dist > snap_radius_m:
                                continue
                            dist = path.length
                        matches.append((error, dist))
            if not matches:
                raise ValueError(
                    f"Stop {stop['stop_id']} placement road_position is more than {snap_radius_m} m from {road_id}"
                )
            candidates.append(matches)
            used_placement.append(True)
            continue

        used_placement.append(False)
        if idx == 0:
            if not _distance_m(path.points[0], stop["position"], geodesic=path.geodesic) <= snap_radius_m:
                raise ValueError(f"Stop {stop['stop_id']} must be near the first route vertex")
            candidates.append([(0.0, 0.0)])
        elif idx == len(stops) - 1:
            if not _distance_m(path.points[-1], stop["position"], geodesic=path.geodesic) <= snap_radius_m:
                raise ValueError(f"Stop {stop['stop_id']} must be near the last route vertex")
            candidates.append([(0.0, path.length)])
        else:
            matches = [
                (error, distance)
                for error, distance in _project_onto_path(path, stop["position"])
                if 0 < distance < path.length and error <= snap_radius_m
            ]
            candidates.append(matches)

    limits = [path.length + TRACE_EPSILON_M]
    for idx in range(len(stops) - 1, -1, -1):
        stop = stops[idx]
        matches = candidates[idx]
        latest = max((distance for _, distance in matches if distance < limits[-1]), default=None)
        if latest is None:
            raise ValueError(f"Stop {stop['stop_id']} is off the route or out of order")
        limits.append(latest)

    distances: list[float] = []
    report: list[JsonObject] = []
    for idx, (stop, matches, limit) in enumerate(zip(stops, candidates, reversed(limits[1:]))):
        low = -TRACE_EPSILON_M if idx == 0 else distances[-1]
        _, dist = min((error, distance) for error, distance in matches if low < distance <= limit)
        distances.append(dist)
        snapped_pos, _ = path.at(dist)
        road_id, along_road_m = _road_at(path, dist)
        report.append({
            "stop_index": idx,
            "stop_id": stop["stop_id"],
            "name": stop.get("name", ""),
            "published_position": list(stop["position"]),
            "road_id": road_id,
            "along_route_m": round(dist, 3),
            "along_road_m": round(along_road_m, 3),
            "road_position": [round(v, 8) for v in snapped_pos],
            "offset_m": round(_distance_m(snapped_pos, stop["position"], geodesic=path.geodesic), 2),
            "placement_used": used_placement[idx],
        })
    return distances, report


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


def road_path(roads: dict[str, JsonObject], road_ids: list[str], *, geodesic: bool = False) -> Path:
    points = []
    nodes = {}
    vertex_spans = []
    previous = None
    for road_id in road_ids:
        if road_id not in roads:
            raise ValueError(f"Unknown directed road {road_id}")
        road = roads[road_id]
        if previous is not None and previous != road["from_node"]:
            raise ValueError(f"Directed roads do not connect at {road_id}")
        coordinates = vertices(road["coordinates"])
        if previous is None:
            start_idx = 0
            nodes[0] = road["from_node"]
            points.extend(coordinates)
        else:
            start_idx = len(points) - 1
            points.extend(coordinates[1:])
        previous = road["to_node"]
        end_idx = len(points) - 1
        nodes[end_idx] = previous
        vertex_spans.append((road_id, start_idx, end_idx))
    path = Path(points, nodes, geodesic=geodesic)
    path.road_spans = [(road_id, path.distances[start_idx], path.distances[end_idx]) for road_id, start_idx, end_idx in vertex_spans]
    return path
