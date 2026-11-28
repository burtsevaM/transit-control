import unittest

from validation.load import ROOT, benchmark, measure


class LoadMeasurementTest(unittest.TestCase):
    def test_saved_run_counts_files_and_repeatability(self):
        report = benchmark(ROOT / "data/simulation/surgut-input.json", 2)
        self.assertTrue(report["repeatable_outputs"])
        self.assertEqual(len(report["samples"]), 2)
        counts = report["samples"][0]["counts"]
        self.assertEqual(counts["requested_vehicles"], 2)
        self.assertEqual(counts["delivered_vehicles"], 2)
        self.assertEqual(counts["plans"], 3)
        self.assertEqual(counts["delivered_trips"], 3)
        self.assertEqual(counts["files"], 9)
        self.assertGreater(counts["deliveries"], counts["unique_observations"])
        self.assertGreater(counts["export_bytes"], 0)
        for values in report["summary"].values():
            self.assertLessEqual(values["min_seconds"], values["median_seconds"])
            self.assertLessEqual(values["median_seconds"], values["max_seconds"])
            self.assertGreater(values["max_peak_python_bytes"], 0)

    def test_rejects_zero_repeats_and_propagates_failure(self):
        with self.assertRaises(ValueError):
            benchmark(ROOT / "data/simulation/surgut-input.json", 0)
        with self.assertRaises(ZeroDivisionError):
            measure(lambda: 1 / 0)
        import tracemalloc
        self.assertFalse(tracemalloc.is_tracing())
