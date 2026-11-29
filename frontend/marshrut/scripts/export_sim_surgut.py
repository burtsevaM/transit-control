"""Export public OSM cartography for the Surgut web scene."""

import argparse
import hashlib
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
SOURCE = ROOT / "data/simulation"
OUTPUT = ROOT / "frontend/marshrut/public/sim-data/surgut-cartography.json"
CENTER = [73.4398, 61.2523]


def coords(points):
    return [[round(lon, 7), round(lat, 7)] for lon, lat in points]


def building_height(item):
    height = item.get("height_m")
    if height is not None and height >= 3:
        return round(height, 1)
    levels = hashlib.sha256(item["building_id"].encode()).digest()[0] % 7
    return 9 + 3 * levels


def neighborhood(path, zones, base_way_ids):
    import osmium

    def inside(lon, lat):
        return any(w <= lon <= e and s <= lat <= n for w, s, e, n in zones)

    roads, paths, signals, crossings, trees = [], [], [], [], []
    mapped_streets = {
        "primary", "secondary", "tertiary", "residential", "unclassified",
        "living_street", "primary_link", "secondary_link", "tertiary_link", "trunk",
        "trunk_link", "service",
    }
    for item in osmium.FileProcessor(path).with_locations():
        highway = item.tags.get("highway")
        if item.is_node():
            point = item.location.lon, item.location.lat
            if not inside(*point):
                continue
            if highway == "traffic_signals":
                signals.append(point)
            if highway == "crossing" and item.tags.get("crossing") != "unmarked":
                crossings.append(point)
            if item.tags.get("natural") == "tree":
                trees.append(point)
        elif item.is_way() and item.id not in base_way_ids and (highway in mapped_streets or highway in {"footway", "cycleway"}):
            points = [(node.lon, node.lat) for node in item.nodes if node.location.valid()]
            if len(points) >= 2 and any(inside(*point) for point in points):
                target = paths if highway in {"footway", "cycleway", "service"} else roads
                target.append(coords(points))
    return {
        "street_roads": roads, "paths": paths,
        "signals": coords(signals), "crossings": coords(crossings), "trees": coords(trees),
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--osm", type=Path, help="Surgut extract used by the SIM demo")
    args = parser.parse_args()
    raw = json.loads((SOURCE / "surgut-cartography.json").read_text(encoding="utf-8"))
    report = json.loads((SOURCE / "surgut-cartography-report.json").read_text(encoding="utf-8"))
    zones = [zone["bbox"] for zone in report["zones"]]
    meta = json.loads((SOURCE / "surgut-demo-meta.json").read_text(encoding="utf-8"))
    roads_by_id = {road["road_id"]: road["coordinates"] for road in raw["roads"]}
    alternatives = []
    for key in ("detour_leg10_road_ids", "bypass_gazprom_leg11_12_road_ids", "detour_loop_camera_road_ids"):
        path = []
        for road_id in meta[key]:
            points = roads_by_id[road_id]
            if path and path[-1] != points[0]:
                raise ValueError(f"Disconnected road alternative: {road_id}")
            path.extend(points[1:] if path else points)
        alternatives.append(coords(path))
    result = {
        "revision": raw["revision"],
        "center": CENTER,
        "detail_bounds": zones,
        "alternatives": alternatives,
        "roads": [coords(road["coordinates"]) for road in raw["roads"]],
        "buildings": [{"height_m": building_height(item), "outline": coords(item["outline"])} for item in raw["buildings"]],
    }
    if args.osm:
        base_way_ids = {int(road["road_id"].split(":")[1]) for road in raw["roads"]}
        result.update(neighborhood(args.osm, zones, base_way_ids))
    elif OUTPUT.exists():
        previous = json.loads(OUTPUT.read_text(encoding="utf-8"))
        if previous["revision"] == result["revision"]:
            for field in ("street_roads", "paths", "signals", "crossings", "trees"):
                result[field] = previous.get(field, [])
    OUTPUT.write_text(json.dumps(result, ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf-8")
    print(f"{OUTPUT}: {len(result['roads'])} рёбер SIM, {len(result.get('street_roads', []))} городских улиц, "
          f"{len(result['buildings'])} зданий, {len(result.get('crossings', []))} переходов")


if __name__ == "__main__":
    main()
