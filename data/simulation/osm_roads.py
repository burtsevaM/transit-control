"""Extract selected directed edges from a saved OpenStreetMap XML file."""

import argparse
import json
from pathlib import Path
from xml.etree import ElementTree

ATTRIBUTION = "© OpenStreetMap contributors, ODbL 1.0 (https://www.openstreetmap.org/copyright)"


def cartography(source: Path, city: str, revision: str, edges: list[str]) -> dict:
    osm = ElementTree.parse(source).getroot()
    nodes = {node.attrib["id"]: [float(node.attrib[axis]) for axis in ("lon", "lat")] for node in osm.findall("node")}
    ways = {way.attrib["id"]: way for way in osm.findall("way")}
    roads = []
    for edge in edges:
        way_id, start, end = edge.split(":")
        way = ways[way_id]
        refs = [node.attrib["ref"] for node in way.findall("nd")]
        tags = {tag.attrib["k"]: tag.attrib["v"] for tag in way.findall("tag")}
        access = next((tags[key] for key in ("bus", "psv", "motor_vehicle", "vehicle", "access") if key in tags), None)
        if tags.get("highway") in {None, "construction", "footway", "path", "cycleway", "steps"} or access in {"no", "private"}:
            raise ValueError(f"Way {way_id} is unavailable to buses")
        implied = "yes" if tags.get("junction") == "roundabout" or tags.get("highway") == "motorway" else "no"
        oneway = tags.get("oneway:bus", tags.get("oneway", implied))
        if start == end or oneway not in {"yes", "1", "true", "no", "0", "false", "-1"}:
            raise ValueError(f"Invalid nodes or unsupported oneway value for {edge}")
        if oneway == "-1":
            refs.reverse()
        first, last = refs.index(start), refs.index(end)
        if first > last and oneway in {"yes", "1", "true", "-1"}:
            if refs[0] != refs[-1]:
                raise ValueError(f"Wrong direction on OSM way {way_id}")
            section = refs[first:-1] + refs[:last + 1]
        else:
            section = refs[min(first, last):max(first, last) + 1]
            if first > last:
                section.reverse()
        roads.append({"road_id": f"osm:{edge}", "from_node": start, "to_node": end,
                      "coordinates": [nodes[node] for node in section]})
    return {"city_id": city, "revision": revision, "source": ATTRIBUTION, "roads": roads, "buildings": []}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("city")
    parser.add_argument("revision")
    parser.add_argument("edges", nargs="+", metavar="WAY:FROM_NODE:TO_NODE")
    args = parser.parse_args()
    try:
        print(json.dumps(cartography(args.source, args.city, args.revision, args.edges), ensure_ascii=False, indent=2))
    except (OSError, ValueError, KeyError, ElementTree.ParseError) as error:
        parser.exit(1, f"OSM: {error}\n")


if __name__ == "__main__":
    main()
