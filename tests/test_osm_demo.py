import json
import unittest
from datetime import datetime
from itertools import pairwise
from pathlib import Path
from xml.etree.ElementTree import fromstring

from backend.simulator.build_osm_demo import directed_segments, distance_m


FIXTURE = Path(__file__).resolve().parents[1] / "data" / "routes" / "surgut-demo"


def load(name):
    return json.loads((FIXTURE / f"{name}.json").read_text(encoding="utf-8"))


class OsmDemoTest(unittest.TestCase):
    def test_route_and_detour_follow_cached_directed_edges(self):
        config = load("config")
        route = load("route")
        network = load("network")
        edges = {(edge["from_node"], edge["to_node"]): edge for edge in network["edges"]}

        self.assertEqual(config["route_nodes"], network["route_nodes"])
        self.assertEqual(config["detours"], network["detours"])
        self.assertEqual(config["route_id"], network["route_id"])
        self.assertEqual(config["route_id"], route["route_id"])
        self.assertEqual(
            route["geometry"]["coordinates"],
            [network["nodes"][node] for node in network["route_nodes"]],
        )
        for path in [network["route_nodes"], *network["detours"].values()]:
            for start, end in pairwise(path):
                edge = edges[start, end]
                self.assertIn(edge["osm_way_id"], config["way_ids"])
                self.assertGreater(edge["length_m"], 0)
                self.assertEqual(edge["length_m"], distance_m(network["nodes"][start], network["nodes"][end]))

        detour = network["detours"]["DETOUR-01"]
        entry = network["route_nodes"].index(detour[0])
        exit_ = network["route_nodes"].index(detour[-1])
        self.assertLess(entry, exit_)
        self.assertFalse(set(detour[1:-1]) & set(network["route_nodes"]))
        self.assertTrue(any((end, start) not in edges for start, end in pairwise(detour)))

    def test_schedule_uses_the_same_stop_order(self):
        route = load("route")
        schedule = load("schedule")
        network = load("network")
        self.assertEqual(schedule["route_id"], route["route_id"])
        self.assertEqual(network["schedule_source"], "synthetic")
        self.assertEqual(
            [stop["stop_id"] for stop in route["stops"]],
            [stop["stop_id"] for stop in schedule["stops"]],
        )
        planned_times = [
            datetime.fromisoformat(stop[key])
            for stop in schedule["stops"]
            for key in ("arrival_at", "departure_at")
        ]
        self.assertEqual(planned_times, sorted(planned_times))
        positions = [
            network["route_nodes"].index(network["stop_nodes"][stop["stop_id"]])
            for stop in route["stops"]
        ]
        self.assertEqual(positions, sorted(set(positions)))

    def test_osm_way_direction(self):
        for value, expected in (
            ("yes", [("1", "2")]),
            ("-1", [("2", "1")]),
            ("no", [("1", "2"), ("2", "1")]),
        ):
            with self.subTest(value=value):
                way = fromstring(f'<way><nd ref="1"/><nd ref="2"/><tag k="oneway" v="{value}"/></way>')
                self.assertEqual(list(directed_segments(way)), expected)
