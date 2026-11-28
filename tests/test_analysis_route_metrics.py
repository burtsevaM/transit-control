import unittest
from copy import deepcopy

from shapely import LineString, Point

from backend.analysis.geometry import normalize_shape
from backend.analysis.route_metrics import _measure_projected, measure_route
from contracts.fixtures import example


class RouteMetricsTest(unittest.TestCase):
    def test_distance_and_progress_in_both_directions(self):
        vertices = [(0, 0), (100, 0), (100, 100)]
        for direction, route, progress in (
            ("forward", vertices, 40.0),
            ("reverse", vertices[::-1], 160.0),
        ):
            with self.subTest(direction=direction):
                result = _measure_projected(LineString(route), Point(40, 30))
                self.assertEqual(result, (30.0, progress))

    def test_repeated_vertex_preserves_metrics(self):
        line = LineString([(0, 0), (100, 0), (100, 0), (100, 100)])
        self.assertEqual(_measure_projected(line, Point(40, 30)), (30.0, 40.0))

    def test_zero_length_route_measures_distance_to_its_vertex(self):
        line = LineString([(0, 0), (0, 0), (0, 0)])
        self.assertEqual(_measure_projected(line, Point(3, 4)), (5.0, 0.0))

    def test_saved_wgs84_plan_and_observation(self):
        plan = example("trip-plan")
        observation = example("telemetry")[1]["observation"]
        original_plan, original_observation = deepcopy(plan), deepcopy(observation)

        distance_m, progress_m = measure_route(plan["coordinates"], observation["position"])

        # Independent values use the WGS84 meridional and parallel radii at 61.25°N.
        # The short meridional offset is 0.0005° and the longitudinal advance is 0.003°.
        self.assertAlmostEqual(distance_m, 55.7166, delta=0.05)
        self.assertAlmostEqual(progress_m, 161.0451, delta=0.05)
        self.assertEqual(plan, original_plan)
        self.assertEqual(observation, original_observation)

    def test_consumes_normalized_shape(self):
        shape = [[61.25, 73.3900], [61.25, 73.3920], [61.25, 73.3955], [61.25, 73.3975]]
        plan = example("trip-plan")
        position = example("telemetry")[1]["observation"]["position"]
        self.assertEqual(
            measure_route(normalize_shape(shape), position),
            measure_route(plan["coordinates"], position),
        )
