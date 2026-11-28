import json
import subprocess
import sys
import unittest
from copy import deepcopy
from datetime import datetime, timedelta
from pathlib import Path
from tempfile import TemporaryDirectory

from backend.simulation import simulate
from backend.simulation.engine import REVISION
from backend.simulation.geometry import METERS_PER_DEGREE
from contracts.fixtures import analysis_input, simulation_input
from data.simulation.osm_roads import cartography
from tests.test_foundation import ROOT, check_schema

DATA = ROOT / "data/simulation"
INPUT = DATA / "surgut-input.json"
ORIGIN = datetime.fromisoformat("2026-11-28T08:00:00Z")
FIRST = "surgut-01"
WAYPOINT = [73.411619, 61.2506066]
REJOIN = [73.4150524, 61.2528878]


def stamp(seconds):
    return (ORIGIN + timedelta(seconds=seconds)).isoformat().replace("+00:00", "Z")


def event(kind, start, end, **parameters):
    return {"kind": kind, "vehicle_id": "bus-01", "start_at": stamp(start), "end_at": stamp(end),
            "parameters": {"trip_id": FIRST, **parameters}}


def truth(result, trip=FIRST):
    return next(item for item in result["ground_truth"] if item["trip_id"] == trip)


def first_visit(result, position):
    return next(datetime.fromisoformat(point["model_at"]) for point in truth(result)["positions"]
                if point["position"] == position)


class SimulationTest(unittest.TestCase):
    def setUp(self):
        self.request = json.loads(INPUT.read_text(encoding="utf-8"))
        self.plan = self.request["plans"][0]

    def calculate(self, *events, **config):
        return simulate(self.request | {"config": self.request["config"] | {"scenario": list(events), **config}})

    def observed(self, result):
        return {point["measured_at"]: point for point in analysis_input(self.plan, result["deliveries"])["observations"]}

    def test_osm_input_is_repeatable_and_exports_separate_outputs(self):
        before = deepcopy(self.request)
        result = simulate(self.request)
        check_schema("SimulationInput", self.request)
        check_schema("SimulationResult", result)
        for plan in self.request["plans"]:
            check_schema("AnalysisInput", analysis_input(plan, result["deliveries"]))
        self.assertEqual(result["mode"], "computed")
        self.assertEqual(simulate(self.request), result)
        self.assertEqual(self.request, before)
        self.assertEqual({truth["trip_id"] for truth in result["ground_truth"]}, {FIRST, "surgut-02", "surgut-03"})

        with TemporaryDirectory() as directory:
            output = Path(directory) / "run"
            subprocess.run([sys.executable, "-m", "backend.simulation", "--input", str(INPUT),
                            "--output-dir", str(output)], cwd=ROOT, check=True, capture_output=True)
            for file_name, expected in (
                ("analysis-input.json", analysis_input(self.plan, result["deliveries"])),
                ("qa-ground-truth.json", truth(result)),
            ):
                exported = json.loads((output / "trip-01" / file_name).read_text(encoding="utf-8"))
                saved = json.loads((DATA / "example" / file_name).read_text(encoding="utf-8"))
                self.assertEqual(exported, expected)
                self.assertEqual(exported, saved)
            packets = (output / "telemetry.ndjson").read_text(encoding="utf-8").splitlines()
            self.assertEqual([json.loads(line) for line in packets], result["deliveries"])
            self.assertEqual(json.loads((output / "plans.json").read_text(encoding="utf-8")), self.request["plans"])
        self.assertEqual(simulate(simulation_input())["mode"], "fixture")

    def test_normal_run_accelerates_brakes_and_observes_planned_stops(self):
        result = self.calculate(sample_interval_s=1)
        observed = self.observed(result)
        self.assertEqual([observed[stamp(second)]["speed_kmh"] for second in (10, 11, 12)], [0, 3.6, 7.2])
        self.assertEqual([observed[stamp(second)]["speed_kmh"] for second in (102, 103, 104)], [7.2, 3.6, 0])
        for stop in self.plan["stops"]:
            self.assertEqual(observed[stop["arrival_at"]]["position"], stop["position"])
            self.assertEqual(observed[stop["arrival_at"]]["speed_kmh"], 0)
        self.assertEqual(truth(result)["executed_events"], [])
        self.assertEqual(truth(result, "surgut-03")["positions"][0]["model_at"], stamp(240))
        together = {packet["observation"]["vehicle_id"] for packet in result["deliveries"]
                    if packet["observation"]["measured_at"] == stamp(60)}
        self.assertEqual(together, {"bus-01", "bus-02"})

    def test_detour_returns_before_last_stop_and_can_be_hidden_by_gps_loss(self):
        detour = self.request["config"]["scenario"][0]
        normal = self.calculate()
        changed = self.calculate(detour)
        hidden = self.calculate(detour, event("gps_loss", 9, 211))
        self.assertIn(WAYPOINT, [point["position"] for point in truth(changed)["positions"]])
        self.assertNotIn(WAYPOINT, [point["position"] for point in truth(normal)["positions"]])
        self.assertEqual(truth(hidden)["positions"], truth(changed)["positions"])
        for stop in self.plan["stops"]:
            delay = (first_visit(changed, stop["position"]) - datetime.fromisoformat(stop["arrival_at"])).total_seconds()
            self.assertTrue(-300 <= delay <= 900, stop["name"])
        reported = {item["kind"]: item for item in truth(hidden)["executed_events"]}
        self.assertEqual(reported["route_deviation"]["start_at"], stamp(10))
        self.assertEqual(datetime.fromisoformat(reported["route_deviation"]["end_at"]), first_visit(changed, REJOIN))
        self.assertEqual(set(reported), {"route_deviation", "gps_loss"})
        self.assertIn(stamp(60), {point["model_at"] for point in truth(hidden)["positions"]})
        self.assertFalse(any(stamp(9) <= time < stamp(211) for time in self.observed(hidden)))
        self.assertNotIn(self.plan["stops"][1]["position"], [point["position"] for point in self.observed(hidden).values()])
        missed = detour | {"start_at": stamp(20), "end_at": stamp(25)}
        self.assertEqual(self.calculate(missed), normal)

    def test_detour_window_uses_departure_after_overlapping_breakdowns(self):
        detour = self.request["config"]["scenario"][0]
        breakdowns = [event("breakdown", 10, 50), event("breakdown", 45, 60)]
        self.assertEqual(self.calculate(detour, *breakdowns), self.calculate(*breakdowns))
        available = detour | {"start_at": stamp(55), "end_at": stamp(80)}
        events = truth(self.calculate(available, *breakdowns))["executed_events"]
        realized = next(row for row in events if row["kind"] == "route_deviation")
        self.assertEqual(realized["start_at"], stamp(60))

    def test_detour_interval_excludes_breakdown_on_the_plan_at_the_branch(self):
        request = simulation_input()
        config, plan = request["config"], request["plans"][0]
        config["inputs"]["simulator"] = REVISION
        a, b, c, d = [[meters / METERS_PER_DEGREE, 0] for meters in (0, 50, 200, 400)]
        detour_point = [125 / METERS_PER_DEGREE, 100 / METERS_PER_DEGREE]
        request["cartography"]["roads"] = [
            {"road_id": road, "from_node": start, "to_node": end, "coordinates": points}
            for road, start, end, points in [("ab", "A", "B", [a, b]), ("bc", "B", "C", [b, c]),
                                             ("cd", "C", "D", [c, d]), ("alt", "B", "C", [b, detour_point, c])]
        ]
        plan.update(road_ids=["ab", "bc", "cd"], coordinates=[a, b, c, d])
        plan["stops"][0]["position"] = a
        plan["stops"][-1].update(position=d, arrival_at=stamp(20), departure_at=stamp(20))
        config["scenario"] = [
            event("route_deviation", 0, 1, trip_id=plan["trip_id"], leg_index=0, road_ids=["ab", "alt", "cd"]),
            event("breakdown", 10, 30, trip_id=plan["trip_id"]),
        ]
        ground = truth(simulate(request), plan["trip_id"])
        positions = {row["model_at"]: row["position"] for row in ground["positions"]}
        self.assertEqual(positions[stamp(10)], positions[stamp(20)])
        self.assertEqual(positions[stamp(20)], positions[stamp(30)])
        self.assertEqual([(row["kind"], row["start_at"]) for row in ground["executed_events"]],
                         [("breakdown", stamp(10)), ("route_deviation", stamp(30))])

    def test_breakdown_on_the_plan_separates_adjacent_detours(self):
        request = simulation_input()
        config, plan = request["config"], request["plans"][0]
        config["inputs"]["simulator"] = REVISION
        a, b, d, north, south = [[x / METERS_PER_DEGREE, y / METERS_PER_DEGREE]
                                 for x, y in [(0, 0), (30, 0), (400, 0), (15, 20), (100, -40)]]
        request["cartography"]["roads"] = [
            {"road_id": road, "from_node": start, "to_node": end, "coordinates": points}
            for road, start, end, points in [("ab", "A", "B", [a, b]), ("bd", "B", "D", [b, d]),
                                             ("north", "A", "B", [a, north, b]), ("south", "B", "D", [b, south, d])]
        ]
        plan.update(road_ids=["ab", "bd"], coordinates=[a, b, d])
        plan["stops"][0]["position"] = a
        plan["stops"][-1].update(position=d, arrival_at=stamp(20), departure_at=stamp(20))
        detour = event("route_deviation", 0, 1, trip_id=plan["trip_id"], leg_index=0, road_ids=["north", "south"])

        def deviations(start, end):
            config["scenario"] = [detour, event("breakdown", start, end, trip_id=plan["trip_id"])]
            ground = truth(simulate(request), plan["trip_id"])
            return [row for row in ground["executed_events"] if row["kind"] == "route_deviation"]

        off_plan = deviations(5, 25)
        self.assertEqual(len(off_plan), 1)
        self.assertEqual(off_plan[0]["start_at"], stamp(0))
        self.assertGreater(datetime.fromisoformat(off_plan[0]["end_at"]), datetime.fromisoformat(stamp(25)))
        on_plan = deviations(10, 30)
        self.assertEqual(len(on_plan), 2)
        self.assertEqual((on_plan[0]["start_at"], on_plan[0]["end_at"], on_plan[1]["start_at"]),
                         (stamp(0), stamp(10), stamp(30)))

    def test_two_detours_record_separate_intervals_and_resampling_is_not_a_detour(self):
        request = simulation_input()
        config, plan = request["config"], request["plans"][0]
        config["inputs"]["simulator"] = REVISION
        config["scenario"] = []
        original = simulate(request)
        roads = request["cartography"]["roads"]
        for road in (roads[0], roads[2]):
            start, end = road["coordinates"]
            midpoint = [(start[0] + end[0]) / 2, start[1] + 0.001]
            roads.append(road | {"road_id": f"alt-{road['road_id']}", "coordinates": [start, midpoint, end]})

        detour = event("route_deviation", 0, 10, trip_id=plan["trip_id"], leg_index=0,
                       road_ids=["alt-main-west", "main-center", "alt-main-east"])
        config["scenario"] = [detour]
        result = truth(simulate(request), plan["trip_id"])
        first_detour, second_detour = result["executed_events"]
        at = {tuple(row["position"]): row["model_at"] for row in result["positions"]}
        self.assertEqual(first_detour["end_at"], at[tuple(roads[0]["coordinates"][-1])])
        self.assertEqual(second_detour["start_at"], at[tuple(roads[2]["coordinates"][0])])
        self.assertLess(datetime.fromisoformat(first_detour["end_at"]), datetime.fromisoformat(second_detour["start_at"]))

        roads[-2]["coordinates"][1][1] = roads[0]["coordinates"][0][1]
        detour["parameters"]["road_ids"][-1] = "main-east"
        result = simulate(request)
        self.assertEqual(result["deliveries"], original["deliveries"])
        self.assertEqual(truth(result, plan["trip_id"])["executed_events"], [])

    def test_shortcut_uses_a_shorter_connected_path(self):
        longer = self.request["config"]["scenario"][0]["parameters"]["road_ids"]
        direct = self.plan["road_ids"][:-1]
        roads = {road["road_id"]: road["coordinates"] for road in self.request["cartography"]["roads"]}
        self.plan["road_ids"] = [*longer, self.plan["road_ids"][-1]]
        self.plan["coordinates"] = [point for index, road in enumerate(self.plan["road_ids"])
                                    for point in roads[road][int(index > 0):]]
        baseline = self.calculate()
        shorter = self.calculate(event("shortcut", 0, 20, leg_index=0, road_ids=direct))
        stop = self.plan["stops"][1]["position"]
        self.assertLess(first_visit(shorter, stop), first_visit(baseline, stop))
        self.assertEqual([row["kind"] for row in truth(shorter)["executed_events"]], ["shortcut"])
        self.assertNotIn(WAYPOINT, [point["position"] for point in truth(shorter)["positions"]])

    def test_breakdown_stops_between_stops_and_traffic_adds_delay(self):
        baseline = self.calculate()
        broken = self.calculate(event("breakdown", 40, 70))
        stopped = self.observed(broken)
        position = self.observed(baseline)[stamp(40)]["position"]
        self.assertNotIn(position, [stop["position"] for stop in self.plan["stops"]])
        for second in (40, 50, 60):
            self.assertEqual(stopped[stamp(second)]["position"], position)
            self.assertEqual(stopped[stamp(second)]["speed_kmh"], 0)
        self.assertNotEqual(stopped[stamp(80)]["position"], position)
        self.assertEqual(truth(broken)["executed_events"], [event("breakdown", 40, 70)])
        self.assertEqual(truth(broken)["positions"][-1]["model_at"], stamp(190))

        congested = self.calculate(event("traffic", 20, 30, speed_factor=0.5))
        self.assertEqual(truth(congested)["positions"][-1]["model_at"], stamp(165))

    def test_gps_and_delivery_have_independent_effects(self):
        baseline = self.calculate()
        gps = [event("gps_bias", 30, 50, east_m=100, north_m=0),
               event("gps_outlier", 50, 80, east_m=0, north_m=200),
               event("gps_spoof", 80, 81, position=[73.43, 61.25]),
               event("gps_loss", 100, 120), event("gps_noise", 120, 131, sigma_m=5)]
        noisy = self.calculate(*gps)
        raw, expected = self.observed(noisy), self.observed(baseline)
        for second in (30, 40):
            self.assertGreater(raw[stamp(second)]["position"][0], expected[stamp(second)]["position"][0])
        self.assertGreater(raw[stamp(50)]["position"][1], expected[stamp(50)]["position"][1] + 0.001)
        self.assertEqual(raw[stamp(60)], expected[stamp(60)])
        self.assertEqual(raw[stamp(80)]["position"], [73.43, 61.25])
        self.assertNotIn(stamp(110), raw)
        self.assertEqual(raw[stamp(120)]["accuracy_m"], 5)
        different_seed = self.calculate(*gps, seed=43)
        self.assertNotEqual(raw[stamp(120)], self.observed(different_seed)[stamp(120)])
        self.assertEqual(self.calculate(*gps, vehicle_count=2.0, seed=42.0), noisy)

        delivered = self.calculate(*gps, event("delivery_repeat", 10, 11, seconds=2),
                                   event("delivery_delay", 20, 21, seconds=35), event("delivery_loss", 30, 31))
        packets = [packet for packet in delivered["deliveries"] if packet["observation"]["trip_id"] == FIRST]
        repeats = [packet for packet in packets if packet["observation"]["measured_at"] == stamp(10)]
        self.assertEqual([packet["received_at"] for packet in repeats], [stamp(10), stamp(12)])
        self.assertEqual(repeats[0]["observation"], repeats[1]["observation"])
        self.assertEqual([packet["observation"]["measured_at"] for packet in packets[:7]],
                         [stamp(n) for n in (0, 10, 10, 40, 50, 20, 60)])
        self.assertTrue(all(packet["observation"] == raw[packet["observation"]["measured_at"]] for packet in packets))
        self.assertEqual(set(self.observed(delivered)), set(raw) - {stamp(30)})
        for result in (noisy, different_seed, delivered):
            self.assertEqual(truth(result)["positions"], truth(baseline)["positions"])

    def test_one_outlier_stays_one_across_trips(self):
        planned = self.calculate()
        anomaly = event("gps_outlier", 150, 260, east_m=100, north_m=0)
        del anomaly["parameters"]["trip_id"]
        changed = self.calculate(anomaly)
        original = {row["observation"]["observation_id"]: row["observation"] for row in planned["deliveries"]}
        differences = [row["observation"] for row in changed["deliveries"]
                       if row["observation"] != original[row["observation"]["observation_id"]]]
        self.assertEqual([(row["trip_id"], row["measured_at"]) for row in differences], [(FIRST, stamp(150))])
        self.assertEqual(truth(changed, "surgut-03")["executed_events"], [])

    def test_timing_boundaries_and_delayed_trips_share_one_bus_without_overlap(self):
        for shift in (-301, -300, -299, 899, 900, 901):
            with self.subTest(shift=shift):
                result = self.calculate(event("departure_offset", -1, 1, seconds=shift), sample_interval_s=1)
                received = self.observed(result)
                for second, stop in zip((0, 104, 150), self.plan["stops"]):
                    self.assertEqual(received[stamp(second + shift)]["position"], stop["position"])
                first, third = truth(result), truth(result, "surgut-03")
                self.assertEqual(third["positions"][0]["model_at"], stamp(max(240, shift + 160)))
                self.assertEqual(first["positions"][0]["model_at"], stamp(shift))
                keys = [(row["observation"]["vehicle_id"], row["observation"]["measured_at"]) for row in result["deliveries"]]
                self.assertEqual(len(keys), len(set(keys)))

    def test_requested_number_of_vehicles_requires_enough_plans(self):
        with self.assertRaisesRegex(ValueError, "one plan per vehicle"):
            self.calculate(vehicle_count=4)

    def test_invalid_trip_scope_is_rejected_before_an_event_can_be_lost(self):
        with self.assertRaisesRegex(ValueError, "trip_id assigned to bus-01"):
            self.calculate(event("gps_loss", 10, 60, trip_id=None))

    def test_directed_paths_and_stop_order(self):
        detour = self.request["config"]["scenario"][0]
        first_road = next(road for road in self.request["cartography"]["roads"]
                          if road["road_id"] == detour["parameters"]["road_ids"][0])
        first_road["from_node"] = "isolated-node-at-same-position"
        with self.assertRaisesRegex(ValueError, "same road nodes"):
            self.calculate(detour)
        planned_roads = self.plan["road_ids"].copy()
        self.plan["road_ids"][:2] = reversed(planned_roads[:2])
        with self.assertRaisesRegex(ValueError, "Directed roads do not connect"):
            self.calculate()
        self.plan["road_ids"] = planned_roads
        self.plan["stops"][1]["position"] = [73.42, 61.24]
        with self.assertRaisesRegex(ValueError, "off the route or out of order"):
            self.calculate()

    def test_repeated_road_and_stop_keep_distinct_visits(self):
        request = simulation_input()
        cart, plan = request["cartography"], request["plans"][0]
        west = cart["roads"][0]
        cart["roads"].append({"road_id": "west-back", "from_node": "B", "to_node": "A",
                              "coordinates": list(reversed(west["coordinates"]))})
        plan["road_ids"][:0] = ["main-west", "west-back"]
        a, b = west["coordinates"]
        plan["coordinates"][:0] = [a, b]
        plan["stops"][1:1] = [{"stop_id": "B", "name": "B", "position": b, "arrival_at": stamp(second),
                               "departure_at": stamp(second)} for second in (30, 70)]
        plan["stops"][-1].update(arrival_at=stamp(140), departure_at=stamp(145))
        request["config"]["scenario"] = []
        request["config"]["inputs"]["simulator"] = REVISION
        points = {point["model_at"]: point["position"] for point in truth(simulate(request), "trip-01")["positions"]}
        self.assertEqual([points[stamp(second)] for second in (0, 30, 70)], [a, b, b])
        self.assertIn(a, [point for at, point in points.items() if stamp(30) < at < stamp(70)])

    def test_stop_snapping_respects_the_full_sequence_on_a_folded_route(self):
        request = simulation_input()
        config, plan = request["config"], request["plans"][0]
        config["inputs"]["simulator"] = REVISION
        config["scenario"] = []
        line = [[0, 0], [0.003, 0], [0.003, 0.0002], [0, 0.0002]]
        request["cartography"]["roads"] = [{"road_id": "loop", "from_node": "A", "to_node": "B", "coordinates": line}]
        plan.update(road_ids=["loop"], coordinates=line)
        plan["stops"] = [
            {"stop_id": name, "name": name, "position": point, "arrival_at": stamp(at), "departure_at": stamp(at + 1)}
            for name, point, at in [("start", line[0], 0), ("S1", [0.001, 0.00012], 40), ("S2", [0.002, 0], 80),
                                    ("end", line[-1], 150)]
        ]
        positions = {point["model_at"]: point["position"] for point in truth(simulate(request), plan["trip_id"])["positions"]}
        self.assertEqual(positions[stamp(40)], [0.001, 0])
        self.assertEqual(positions[stamp(80)], [0.002, 0])

    def test_osm_import_checks_way_direction(self):
        with TemporaryDirectory() as directory:
            source = Path(directory) / "mini.osm"
            source.write_text('<osm><node id="1" lon="73.4" lat="61.25"/><node id="2" lon="73.41" lat="61.25"/>'
                              '<way id="3"><nd ref="1"/><nd ref="2"/><tag k="highway" v="residential"/>'
                              '<tag k="oneway" v="-1"/></way></osm>', encoding="utf-8")
            city = cartography(source, "test", "roads-1", ["3:2:1"])
            check_schema("Cartography", city)
            self.assertEqual(city["roads"][0]["coordinates"], [[73.41, 61.25], [73.4, 61.25]])
            with self.assertRaisesRegex(ValueError, "Wrong direction"):
                cartography(source, "test", "roads-1", ["3:1:2"])

    def test_osm_import_respects_the_direction_of_a_roundabout_across_the_end_node(self):
        with TemporaryDirectory() as directory:
            source = Path(directory) / "roundabout.osm"
            source.write_text(
                '<osm><node id="1" lon="0" lat="0"/><node id="2" lon="0.001" lat="0"/>'
                '<node id="3" lon="0.001" lat="0.001"/><way id="7">'
                '<nd ref="1"/><nd ref="2"/><nd ref="3"/><nd ref="1"/>'
                '<tag k="highway" v="residential"/><tag k="junction" v="roundabout"/></way></osm>', encoding="utf-8",
            )
            city = cartography(source, "test", "roads-1", ["7:3:2"])
            self.assertEqual(city["roads"][0]["coordinates"], [[0.001, 0.001], [0, 0], [0.001, 0]])
