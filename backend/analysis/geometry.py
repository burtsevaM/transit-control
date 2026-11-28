"""Prepare route geometry for MATH."""


def normalize_shape(shape: object) -> list[list[int | float]]:
    """Convert decoded WGS84 shape vertices to TripPlan.coordinates order."""
    if not isinstance(shape, list) or len(shape) < 2:
        raise ValueError("shape must be an array of at least two vertices")

    coordinates = []
    for index, vertex in enumerate(shape):
        if not isinstance(vertex, list) or len(vertex) != 2:
            raise ValueError(f"shape[{index}] must be a [latitude, longitude] pair")

        latitude, longitude = vertex
        if type(latitude) not in (int, float) or type(longitude) not in (int, float):
            raise ValueError(f"shape[{index}] must contain two numbers")
        if not (-90 <= latitude <= 90 and -180 <= longitude <= 180):
            raise ValueError(f"shape[{index}] is outside WGS84 bounds")

        coordinates.append([longitude, latitude])

    return coordinates
