"""Build a small, explicit demonstration route from a local OpenStreetMap export."""

import argparse
import json
from itertools import pairwise
from math import asin, cos, radians, sin, sqrt
from pathlib import Path
from xml.etree import ElementTree


def osm_tags(element):
    return {tag.attrib["k"]: tag.attrib["v"] for tag in element.findall("tag")}


def directed_segments(way):
    tags = osm_tags(way)
    oneway = tags.get("oneway")
    if oneway is None and (
        tags.get("junction") in {"roundabout", "circular"} or tags.get("highway") == "motorway"
    ):
        oneway = "yes"

    for start, end in pairwise(node.attrib["ref"] for node in way.findall("nd")):
        if oneway != "-1":
            yield start, end
        if oneway not in {"yes", "1", "true"}:
            yield end, start


def distance_m(start, end):
    lon1, lat1 = map(radians, start)
    lon2, lat2 = map(radians, end)
    a = sin((lat2 - lat1) / 2) ** 2 + cos(lat1) * cos(lat2) * sin((lon2 - lon1) / 2) ** 2
    return round(2 * 6_371_008.8 * asin(min(1, sqrt(a))), 2)


def build_demo(osm, config):
    route_nodes = config["route_nodes"]
    detours = config["detours"]
    paths = {"route": route_nodes} | detours
    if any(len(path) < 2 or len(path) != len(set(path)) for path in paths.values()):
        raise ValueError("A path must have at least two distinct nodes")
    route_positions = {node: index for index, node in enumerate(route_nodes)}
    for name, path in detours.items():
        if (
            path[0] not in route_positions
            or path[-1] not in route_positions
            or route_positions[path[0]] >= route_positions[path[-1]]
            or set(path[1:-1]) & route_positions.keys()
            or len(path) < 3
        ):
            raise ValueError(f"{name} must leave and rejoin the route downstream")

    required_pairs = {pair for path in paths.values() for pair in pairwise(path)}
    retained_pairs = required_pairs | {(end, start) for start, end in required_pairs}
    required_nodes = {node for path in paths.values() for node in path}
    stop_ids = {stop["osm_stop_id"] for stop in config["stops"]}
    node_records = {
        item.attrib["id"]: item
        for item in osm.findall("node")
        if item.attrib["id"] in required_nodes | stop_ids
    }
    absent_nodes = (required_nodes | stop_ids) - node_records.keys()
    if absent_nodes:
        raise ValueError(f"OSM nodes missing: {', '.join(sorted(absent_nodes))}")
    coordinates = {
        node: [float(item.attrib["lon"]), float(item.attrib["lat"])]
        for node, item in node_records.items()
    }

    edges = {}
    way_ids = set(config["way_ids"])
    for way in osm.findall("way"):
        way_id = way.attrib["id"]
        if way_id not in way_ids:
            continue
        tags = osm_tags(way)
        if "highway" not in tags:
            raise ValueError(f"OSM way {way_id} is missing its highway tag")
        for start, end in directed_segments(way):
            if (start, end) not in retained_pairs:
                continue
            edges[start, end] = {
                "from_node": start,
                "to_node": end,
                "osm_way_id": way_id,
                "length_m": distance_m(coordinates[start], coordinates[end]),
            }
    missing = required_pairs - edges.keys()
    if missing:
        first = min(missing)
        raise ValueError(f"OSM has no permitted directed segment {first[0]} → {first[1]}")

    route_stops = []
    schedule_stops = []
    stop_nodes = {}
    last_position = -1
    for stop in config["stops"]:
        stop_id = stop["stop_id"]
        node_id = stop["route_node"]
        position = route_positions.get(node_id, -1)
        if position <= last_position or stop_id in stop_nodes:
            raise ValueError(f"Stop {stop_id} has a duplicate ID or is out of route order")
        last_position = position
        stop_nodes[stop_id] = node_id
        osm_stop_id = stop["osm_stop_id"]
        tags = osm_tags(node_records[osm_stop_id])
        if tags.get("highway") != "bus_stop" or not tags.get("name"):
            raise ValueError(f"OSM node {osm_stop_id} must be a named bus stop")
        longitude, latitude = coordinates[osm_stop_id]
        route_stops.append({
            "stop_id": stop_id, "name": tags["name"], "longitude": longitude, "latitude": latitude
        })
        schedule_stops.append({key: stop[key] for key in ("stop_id", "arrival_at", "departure_at")})

    route_id = config["route_id"]
    return {
        "route": {
            "route_id": route_id,
            "geometry": {"type": "LineString", "coordinates": [coordinates[node] for node in route_nodes]},
            "stops": route_stops,
        },
        "schedule": {"trip_id": config["trip_id"], "route_id": route_id, "stops": schedule_stops},
        "network": {
            "city": config["city"],
            "route_id": route_id,
            "source_url": config["source_url"],
            "attribution": "© OpenStreetMap contributors",
            "attribution_url": "https://www.openstreetmap.org/copyright",
            "license": "ODbL-1.0",
            "schedule_source": "synthetic",
            "nodes": {node: coordinates[node] for node in sorted(required_nodes)},
            "edges": [edges[pair] for pair in sorted(edges)],
            "route_nodes": route_nodes,
            "stop_nodes": stop_nodes,
            "detours": detours,
        },
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--osm", type=Path, required=True, help="Local OSM XML export")
    parser.add_argument("--config", type=Path, required=True, help="Route and schedule configuration")
    parser.add_argument("--output", type=Path, required=True, help="Directory for generated JSON files")
    args = parser.parse_args()
    config = json.loads(args.config.read_text(encoding="utf-8"))
    try:
        files = build_demo(ElementTree.parse(args.osm).getroot(), config)
    except (ElementTree.ParseError, ValueError) as error:
        parser.error(str(error))
    args.output.mkdir(parents=True, exist_ok=True)
    for name, data in files.items():
        (args.output / f"{name}.json").write_text(
            json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
        )


if __name__ == "__main__":
    main()
