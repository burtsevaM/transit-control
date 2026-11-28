"""Read the geometry of routes and variants from the supplied routes.json."""

from contracts.fixtures import JsonObject


def import_customer_geometry(data: object) -> list[JsonObject]:
    """Return route geometries in the coordinate order of TripPlan."""
    if not isinstance(data, dict) or not isinstance(data.get("routes"), list):
        raise ValueError("routes.json must contain a routes array")

    geometries = []
    for route_index, route in enumerate(data["routes"]):
        if (
            not isinstance(route, dict)
            or not isinstance(route.get("route_number"), str)
            or not route["route_number"]
            or not isinstance(route.get("variants"), list)
        ):
            raise ValueError(f"routes[{route_index}] must contain route_number and a variants array")

        for variant_index, variant in enumerate(route["variants"]):
            if (
                not isinstance(variant, dict)
                or not isinstance(variant.get("route_variant_id"), str)
                or not variant["route_variant_id"]
            ):
                path = f"routes[{route_index}].variants[{variant_index}]"
                raise ValueError(f"{path} must contain route_variant_id")

            variant_id = variant["route_variant_id"]
            geometries.append({
                "route_number": route["route_number"],
                "route_variant_id": variant_id,
                "coordinates": _import_shape(variant.get("shape"), variant_id),
            })

    return geometries


def _import_shape(shape: object, variant_id: str) -> list[list[int | float]]:
    if not isinstance(shape, list) or len(shape) < 2:
        raise ValueError(f"{variant_id}: shape must contain at least two [latitude, longitude] points")

    coordinates = []
    for position, point in enumerate(shape):
        if not isinstance(point, list) or len(point) != 2:
            raise ValueError(f"{variant_id}: shape[{position}] must be [latitude, longitude]")

        latitude, longitude = point
        if (
            type(latitude) not in (int, float)
            or type(longitude) not in (int, float)
            or not (-90 <= latitude <= 90 and -180 <= longitude <= 180)
        ):
            raise ValueError(f"{variant_id}: shape[{position}] must contain valid WGS84 coordinates")

        coordinates.append([longitude, latitude])

    return coordinates
