"""Measure a GPS position against a directed route."""

from pyproj import Transformer
from shapely import LineString, Point, distance, line_locate_point


def measure_route(
    coordinates: list[list[int | float]], position: list[int | float]
) -> tuple[float, float]:
    """Return (distance_m, progress_m) for a valid WGS84 route and position."""
    origin_lon, origin_lat = coordinates[0]
    projection = Transformer.from_crs(
        "EPSG:4326",
        f"+proj=aeqd +lon_0={origin_lon} +lat_0={origin_lat} +datum=WGS84 +units=m",
        always_xy=True,
    )
    longitudes, latitudes = zip(*coordinates, strict=True)
    eastings, northings = projection.transform(longitudes, latitudes, errcheck=True)
    line = LineString(zip(eastings, northings, strict=True))
    point = Point(projection.transform(*position, errcheck=True))
    return _measure_projected(line, point)


def _measure_projected(line: LineString, point: Point) -> tuple[float, float]:
    distance_m = float(distance(line, point))
    progress_m = 0.0 if line.length == 0 else float(line_locate_point(line, point))
    return distance_m, progress_m
