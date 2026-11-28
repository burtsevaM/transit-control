import unittest
from copy import deepcopy

from backend.analysis.geometry import normalize_shape
from contracts.fixtures import example
from tests.test_foundation import check_schema


class NormalizeShapeTest(unittest.TestCase):
    def test_preserves_direction_and_repeated_vertices(self):
        cases = {
            "forward": (
                [[62.5, 65.6], [62.6, 65.7], [62.6, 65.7], [62.7, 65.9]],
                [[65.6, 62.5], [65.7, 62.6], [65.7, 62.6], [65.9, 62.7]],
            ),
            "reverse": (
                [[62.7, 65.9], [62.6, 65.7], [62.6, 65.7], [62.5, 65.6]],
                [[65.9, 62.7], [65.7, 62.6], [65.7, 62.6], [65.6, 62.5]],
            ),
        }
        for direction, (shape, expected) in cases.items():
            with self.subTest(direction=direction):
                original = deepcopy(shape)
                coordinates = normalize_shape(shape)
                self.assertEqual(coordinates, expected)
                self.assertEqual(shape, original)
                check_schema("TripPlan", example("trip-plan") | {"coordinates": coordinates})

    def test_accepts_wgs84_bounds(self):
        self.assertEqual(normalize_shape([[-90, -180], [90, 180]]), [[-180, -90], [180, 90]])

    def test_rejects_invalid_arrays(self):
        for shape in (None, {"shape": [[62.5, 65.6], [62.6, 65.7]]}, [], [[62.5, 65.6]]):
            with self.subTest(shape=shape), self.assertRaises(ValueError):
                normalize_shape(shape)

    def test_rejects_invalid_vertices(self):
        for vertex in (
            "62.5, 65.6", [62.5], [62.5, 65.6, 0],
            ["62.5", 65.6], [62.5, True], [None, 65.6],
            [-91, 65.6], [91, 65.6], [62.5, -181], [62.5, 181],
            [float("nan"), 65.6], [62.5, float("inf")],
        ):
            with self.subTest(vertex=vertex), self.assertRaisesRegex(ValueError, r"shape\[1\]"):
                normalize_shape([[62.5, 65.6], vertex])
