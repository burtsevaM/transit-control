"""Extract selected directed edges and building footprints from OpenStreetMap XML or PBF files."""

import argparse
import json
import math
import re
from collections.abc import Sequence
from pathlib import Path
from typing import Any
from xml.etree import ElementTree

ATTRIBUTION = "© OpenStreetMap contributors, ODbL 1.0 (https://www.openstreetmap.org/copyright)"
DEFAULT_LEVELS_HEIGHT_M = 3.0
FEET_TO_METERS = 0.3048
_HEIGHT_RE = re.compile(r"^\s*([+-]?\d+(?:[.,]\d+)?)\s*(m|м|ft)?\s*$", re.IGNORECASE)
_NUMBER_RE = re.compile(r"^\s*([+-]?\d+(?:[.,]\d+)?)\s*$")
_BLOCKED_HIGHWAYS = {None, "construction", "footway", "path", "cycleway", "steps"}
_BLOCKED_ACCESS = {"no", "private"}
_VALID_ONEWAY = {"yes", "1", "true", "no", "0", "false", "-1"}


def _parse_positive_float(raw: str) -> float | None:
    match = _NUMBER_RE.match(raw)
    if match is None:
        return None
    value = float(match.group(1).replace(",", "."))
    if not math.isfinite(value) or value <= 0:
        return None
    return value


def parse_height_m(raw: str) -> float | None:
    """Parse an OSM ``height`` tag value into positive meters, or return ``None``."""
    match = _HEIGHT_RE.match(raw)
    if match is None:
        return None
    value = float(match.group(1).replace(",", "."))
    if not math.isfinite(value) or value <= 0:
        return None
    unit = (match.group(2) or "m").lower()
    if unit == "ft":
        value *= FEET_TO_METERS
    return round(value, 3)


def _resolve_height(tags: dict[str, str], levels_height_m: float | None) -> tuple[float | None, str, str | None]:
    invalid_height: str | None = None
    if "height" in tags:
        parsed = parse_height_m(tags["height"])
        if parsed is not None:
            return parsed, "tag:height", None
        invalid_height = tags["height"]
    if levels_height_m is not None and levels_height_m > 0 and "building:levels" in tags:
        levels = _parse_positive_float(tags["building:levels"])
        if levels is not None:
            return round(levels * levels_height_m, 3), "estimated:building:levels", invalid_height
    return None, "null", invalid_height


def _load_xml(source: Path) -> tuple[dict[str, list[float]], dict[str, tuple[list[str], dict[str, str]]], list[tuple[str, dict[str, str], list[tuple[str, str, str]]]]]:
    osm = ElementTree.parse(source).getroot()
    nodes = {
        node.attrib["id"]: [float(node.attrib["lon"]), float(node.attrib["lat"])]
        for node in osm.findall("node")
    }
    ways = {
        way.attrib["id"]: (
            [nd.attrib["ref"] for nd in way.findall("nd")],
            {tag.attrib["k"]: tag.attrib["v"] for tag in way.findall("tag")},
        )
        for way in osm.findall("way")
    }
    relations = [
        (
            rel.attrib["id"],
            {tag.attrib["k"]: tag.attrib["v"] for tag in rel.findall("tag")},
            [
                (m.attrib["type"][:1], m.attrib["ref"], m.attrib.get("role", ""))
                for m in rel.findall("member")
            ],
        )
        for rel in osm.findall("relation")
    ]
    return nodes, ways, relations


def _load_pbf(source: Path) -> tuple[dict[str, list[float]], dict[str, tuple[list[str], dict[str, str]]], list[tuple[str, dict[str, str], list[tuple[str, str, str]]]]]:
    import osmium as osm  # Lazy import so XML extraction & offline tests do not require osmium.

    nodes: dict[str, list[float]] = {}
    ways: dict[str, tuple[list[str], dict[str, str]]] = {}
    relations: list[tuple[str, dict[str, str], list[tuple[str, str, str]]]] = []
    for obj in osm.FileProcessor(source):
        kind = obj.type_str()
        if kind == "n":
            nodes[str(obj.id)] = [float(obj.location.lon), float(obj.location.lat)]
        elif kind == "w":
            ways[str(obj.id)] = ([str(nd.ref) for nd in obj.nodes], dict(obj.tags))
        elif kind == "r":
            relations.append((
                str(obj.id),
                dict(obj.tags),
                [(m.type, str(m.ref), m.role) for m in obj.members],
            ))
    return nodes, ways, relations


def _load_osm(source: Path):
    if source.name.lower().endswith(".pbf"):
        return _load_pbf(source)
    return _load_xml(source)


def _is_building_tags(tags: dict[str, str], include_building_parts: bool) -> bool:
    building = tags.get("building")
    if building is not None and building != "no":
        return True
    if include_building_parts:
        part = tags.get("building:part")
        if part is not None and part != "no":
            return True
    return False


def _valid_outline(refs: list[str], nodes: dict[str, list[float]]) -> list[list[float]] | None:
    if len(refs) < 4 or refs[0] != refs[-1]:
        return None
    outline: list[list[float]] = []
    for ref in refs:
        pt = nodes.get(ref)
        if pt is None:
            return None
        lon, lat = pt
        if not (math.isfinite(lon) and math.isfinite(lat) and -180.0 <= lon <= 180.0 and -90.0 <= lat <= 90.0):
            return None
        outline.append([lon, lat])
    outline[-1] = list(outline[0])
    return outline


def _in_any_bbox(coords: Sequence[Sequence[float]], bboxes: Sequence[Sequence[float]] | None) -> bool:
    if not bboxes:
        return True
    for lon, lat in coords:
        for min_lon, min_lat, max_lon, max_lat in bboxes:
            if min_lon <= lon <= max_lon and min_lat <= lat <= max_lat:
                return True
    return False


def _assemble_rings(way_ids: list[str], ways: dict[str, tuple[list[str], dict[str, str]]]) -> tuple[list[list[str]], list[list[str]]]:
    """Assemble closed node-ref rings from single closed ways or chained open ways."""
    closed: list[list[str]] = []
    open_segments: list[list[str]] = []
    for wid in way_ids:
        entry = ways.get(wid)
        if entry is None:
            continue
        refs = entry[0]
        if not refs:
            continue
        if len(refs) >= 4 and refs[0] == refs[-1]:
            closed.append(list(refs))
        else:
            open_segments.append(list(refs))

    unclosed: list[list[str]] = []
    while open_segments:
        ring = open_segments.pop(0)
        while ring[0] != ring[-1]:
            tail = ring[-1]
            matched_idx = None
            reverse_match = False
            for idx, seg in enumerate(open_segments):
                if seg[0] == tail:
                    matched_idx = idx
                    break
                if seg[-1] == tail:
                    matched_idx = idx
                    reverse_match = True
                    break
            if matched_idx is None:
                break
            seg = open_segments.pop(matched_idx)
            if reverse_match:
                seg = list(reversed(seg))
            ring.extend(seg[1:])
        if len(ring) >= 4 and ring[0] == ring[-1]:
            closed.append(ring)
        else:
            unclosed.append(ring)
    return closed, unclosed


def _extract_buildings_from_data(
    nodes: dict[str, list[float]],
    ways: dict[str, tuple[list[str], dict[str, str]]],
    relations: list[tuple[str, dict[str, str], list[tuple[str, str, str]]]],
    *,
    bboxes: Sequence[Sequence[float]] | None = None,
    levels_height_m: float | None = DEFAULT_LEVELS_HEIGHT_M,
    include_building_parts: bool = True,
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    buildings_by_id: dict[str, dict[str, Any]] = {}
    height_sources = {"tag:height": 0, "estimated:building:levels": 0, "null": 0}
    skipped_unclosed_ways: list[dict[str, Any]] = []
    skipped_unclosed_relation_outers: list[dict[str, Any]] = []
    multipolygon_inner_rings_omitted: list[dict[str, Any]] = []
    ignored_invalid_heights: list[dict[str, str]] = []

    for wid, (refs, tags) in ways.items():
        if not _is_building_tags(tags, include_building_parts):
            continue
        if len(refs) < 4 or refs[0] != refs[-1]:
            resolved = [nodes[r] for r in refs if r in nodes]
            if _in_any_bbox(resolved, bboxes):
                skipped_unclosed_ways.append({
                    "way_id": wid,
                    "node_count": len(refs),
                    "reason": "too_few_nodes" if len(refs) < 4 else "unclosed_ring",
                })
            continue
        outline = _valid_outline(refs, nodes)
        if outline is None or not _in_any_bbox(outline, bboxes):
            continue
        height_m, provenance, invalid_height = _resolve_height(tags, levels_height_m)
        height_sources[provenance] += 1
        building_id = f"osm:way:{wid}"
        if invalid_height is not None:
            ignored_invalid_heights.append({"building_id": building_id, "raw_height": invalid_height})
        buildings_by_id[building_id] = {
            "building_id": building_id,
            "outline": outline,
            "height_m": height_m,
        }

    for rid, tags, members in relations:
        if tags.get("type") != "multipolygon" or not _is_building_tags(tags, include_building_parts):
            continue
        outer_wids = [ref for mtype, ref, role in members if mtype == "w" and role in {"outer", ""}]
        inner_wids = [ref for mtype, ref, role in members if mtype == "w" and role == "inner"]
        outer_rings, unclosed_outers = _assemble_rings(outer_wids, ways)
        extracted_ids: list[str] = []
        for idx, ring_refs in enumerate(outer_rings):
            outline = _valid_outline(ring_refs, nodes)
            if outline is None or not _in_any_bbox(outline, bboxes):
                continue
            height_m, provenance, invalid_height = _resolve_height(tags, levels_height_m)
            height_sources[provenance] += 1
            building_id = f"osm:relation:{rid}:outer:{idx}"
            if invalid_height is not None:
                ignored_invalid_heights.append({"building_id": building_id, "raw_height": invalid_height})
            buildings_by_id[building_id] = {
                "building_id": building_id,
                "outline": outline,
                "height_m": height_m,
            }
            extracted_ids.append(building_id)
        if unclosed_outers:
            resolved = [nodes[r] for ring in unclosed_outers for r in ring if r in nodes]
            if _in_any_bbox(resolved, bboxes):
                skipped_unclosed_relation_outers.append({
                    "relation_id": rid,
                    "unclosed_ring_count": len(unclosed_outers),
                })
        if inner_wids and extracted_ids:
            inner_closed, inner_unclosed = _assemble_rings(inner_wids, ways)
            omitted_count = len(inner_closed) + len(inner_unclosed)
            multipolygon_inner_rings_omitted.append({
                "relation_id": rid,
                "building_ids": extracted_ids,
                "omitted_inner_rings": omitted_count,
                "inner_way_ids": inner_wids,
                "reason": "Cartography v1 Building.outline supports a single outer ring without interior holes",
            })

    buildings = [buildings_by_id[key] for key in sorted(buildings_by_id)]
    skipped_unclosed_ways.sort(key=lambda item: item["way_id"])
    skipped_unclosed_relation_outers.sort(key=lambda item: item["relation_id"])
    multipolygon_inner_rings_omitted.sort(key=lambda item: item["relation_id"])
    ignored_invalid_heights.sort(key=lambda item: item["building_id"])

    report = {
        "building_count": len(buildings),
        "levels_height_m": levels_height_m if levels_height_m is not None and levels_height_m > 0 else None,
        "include_building_parts": include_building_parts,
        "height_sources": height_sources,
        "skipped_unclosed_ways_count": len(skipped_unclosed_ways),
        "skipped_unclosed_ways": skipped_unclosed_ways,
        "skipped_unclosed_relation_outers_count": len(skipped_unclosed_relation_outers),
        "skipped_unclosed_relation_outers": skipped_unclosed_relation_outers,
        "multipolygon_inner_rings_omitted_count": sum(
            item["omitted_inner_rings"] for item in multipolygon_inner_rings_omitted
        ),
        "multipolygon_inner_rings_omitted": multipolygon_inner_rings_omitted,
        "ignored_invalid_heights": ignored_invalid_heights,
    }
    return buildings, report


def extract_buildings(
    source: Path,
    *,
    bboxes: Sequence[Sequence[float]] | None = None,
    levels_height_m: float | None = DEFAULT_LEVELS_HEIGHT_M,
    include_building_parts: bool = True,
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """Extract Cartography v1 building footprints, heights, and audit report from OSM XML or PBF."""
    nodes, ways, relations = _load_osm(source)
    return _extract_buildings_from_data(
        nodes,
        ways,
        relations,
        bboxes=bboxes,
        levels_height_m=levels_height_m,
        include_building_parts=include_building_parts,
    )


def _extract_roads(
    nodes: dict[str, list[float]],
    ways: dict[str, tuple[list[str], dict[str, str]]],
    edges: list[str],
) -> list[dict[str, Any]]:
    roads = []
    for edge in edges:
        way_id, start, end = edge.split(":")
        refs, tags = ways[way_id]
        refs = list(refs)
        access = next((tags[key] for key in ("bus", "psv", "motor_vehicle", "vehicle", "access") if key in tags), None)
        if tags.get("highway") in _BLOCKED_HIGHWAYS or access in _BLOCKED_ACCESS:
            raise ValueError(f"Way {way_id} is unavailable to buses")
        implied = "yes" if tags.get("junction") == "roundabout" or tags.get("highway") == "motorway" else "no"
        oneway = tags.get("oneway:bus", tags.get("oneway", implied))
        if start == end or oneway not in _VALID_ONEWAY:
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
        roads.append({
            "road_id": f"osm:{edge}",
            "from_node": start,
            "to_node": end,
            "coordinates": [nodes[node] for node in section],
        })
    return roads


def cartography(
    source: Path,
    city: str,
    revision: str,
    edges: list[str],
    *,
    include_buildings: bool = False,
    bboxes: Sequence[Sequence[float]] | None = None,
    levels_height_m: float | None = DEFAULT_LEVELS_HEIGHT_M,
    include_building_parts: bool = True,
    audit: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Build a Cartography v1 payload from OSM XML or PBF."""
    nodes, ways, relations = _load_osm(source)
    roads = _extract_roads(nodes, ways, edges)
    buildings: list[dict[str, Any]] = []
    if include_buildings:
        buildings, report = _extract_buildings_from_data(
            nodes,
            ways,
            relations,
            bboxes=bboxes,
            levels_height_m=levels_height_m,
            include_building_parts=include_building_parts,
        )
        if audit is not None:
            audit.update(report)
    return {
        "city_id": city,
        "revision": revision,
        "source": ATTRIBUTION,
        "roads": roads,
        "buildings": buildings,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("city")
    parser.add_argument("revision")
    parser.add_argument("edges", nargs="*", metavar="WAY:FROM_NODE:TO_NODE")
    parser.add_argument("--buildings", action="store_true", help="Extract building footprints and heights")
    parser.add_argument("--bbox", nargs=4, type=float, action="append", metavar=("MIN_LON", "MIN_LAT", "MAX_LON", "MAX_LAT"))
    parser.add_argument("--levels-height-m", type=float, default=DEFAULT_LEVELS_HEIGHT_M)
    parser.add_argument("--no-building-parts", action="store_true", help="Exclude building:part-only features")
    parser.add_argument("--base-cartography", type=Path, help="Optional Cartography or SimulationInput JSON whose roads/meta are reused")
    parser.add_argument("--output", type=Path, help="Write Cartography JSON to file instead of stdout")
    parser.add_argument("--report", type=Path, help="Write building extraction audit JSON to file")
    args = parser.parse_args()
    try:
        audit: dict[str, Any] = {}
        if args.base_cartography is not None:
            base_raw = json.loads(args.base_cartography.read_text(encoding="utf-8"))
            base = base_raw["cartography"] if "cartography" in base_raw else base_raw
            buildings, audit = extract_buildings(
                args.source,
                bboxes=args.bbox,
                levels_height_m=args.levels_height_m,
                include_building_parts=not args.no_building_parts,
            )
            payload = {
                "city_id": base["city_id"],
                "revision": base["revision"],
                "source": base["source"],
                "roads": base["roads"],
                "buildings": buildings,
            }
        else:
            if not args.edges:
                parser.error("the following arguments are required: WAY:FROM_NODE:TO_NODE")
            payload = cartography(
                args.source,
                args.city,
                args.revision,
                args.edges,
                include_buildings=args.buildings,
                bboxes=args.bbox,
                levels_height_m=args.levels_height_m,
                include_building_parts=not args.no_building_parts,
                audit=audit if args.buildings else None,
            )
        encoded = json.dumps(payload, ensure_ascii=False, indent=2)
        if args.output is not None:
            args.output.write_text(encoded + "\n", encoding="utf-8")
        else:
            print(encoded)
        if args.report is not None:
            args.report.write_text(json.dumps(audit, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    except (OSError, ValueError, KeyError, ElementTree.ParseError) as error:
        parser.exit(1, f"OSM: {error}\n")


if __name__ == "__main__":
    main()
