import json
import subprocess
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

from backend.analysis.customer_routes import import_customer_geometry


ROUTES = {
    "routes": [{
        "route_number": "example",
        "variants": [
            {"route_variant_id": "forward", "shape": [[61.12, 76.23], [61.12, 76.23], [61.13, 76.25]]},
            {"route_variant_id": "reverse", "shape": [[61.13, 76.25], [61.12, 76.23]]},
        ],
    }],
}


class CustomerRouteGeometryTest(unittest.TestCase):
    def test_reorders_axes_and_preserves_route_variant_and_vertex_order(self):
        result = import_customer_geometry(ROUTES)

        self.assertEqual(result, [
            {
                "route_number": "example",
                "route_variant_id": "forward",
                "coordinates": [[76.23, 61.12], [76.23, 61.12], [76.25, 61.13]],
            },
            {
                "route_number": "example",
                "route_variant_id": "reverse",
                "coordinates": [[76.25, 61.13], [76.23, 61.12]],
            },
        ])
        self.assertEqual(ROUTES["routes"][0]["variants"][0]["shape"][0], [61.12, 76.23])

    def test_rejects_invalid_shape_coordinates(self):
        for point in ([92, 60], [60, 181], [True, 76], [61], [float("nan"), 76]):
            data = {"routes": [{
                "route_number": "example",
                "variants": [{"route_variant_id": "broken", "shape": [[61.12, 76.23], point]}],
            }]}
            with self.subTest(point=point), self.assertRaisesRegex(ValueError, r"broken: shape\[1\]"):
                import_customer_geometry(data)

    def test_cli_imports_the_routes_file(self):
        with TemporaryDirectory() as directory:
            path = Path(directory) / "routes.json"
            path.write_text(json.dumps(ROUTES), encoding="utf-8")
            result = subprocess.run(
                [sys.executable, "-m", "backend.analysis", "--routes", str(path)],
                check=True,
                capture_output=True,
                text=True,
            )

        self.assertEqual(json.loads(result.stdout)[0]["coordinates"][0], [76.23, 61.12])
