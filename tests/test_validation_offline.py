import json
import unittest
from contextlib import redirect_stdout
from io import StringIO
from unittest.mock import patch

from validation import offline


class OfflineValidationTest(unittest.TestCase):
    def run_cases(self):
        output = StringIO()
        with redirect_stdout(output):
            code = offline.main()
        return code, json.loads(output.getvalue())

    def test_saved_cases_pass_with_distinct_visibility(self):
        code, (visible, hidden) = self.run_cases()

        self.assertEqual(code, 0)
        self.assertEqual(visible["actual"]["confirmed_detours"], 1)
        self.assertEqual(visible["actual"]["verdict"], "pass")
        self.assertEqual(hidden["actual"]["physical_detours"], 1)
        self.assertEqual(hidden["actual"]["confirmed_detours"], 0)
        self.assertEqual(hidden["actual"]["unobservable_detours"], 1)
        self.assertEqual(hidden["actual"]["missed_detours"], 0)

    def test_missing_visible_event_fails_and_preserves_hidden_result(self):
        analyze_trip = offline.analyze_trip

        def omit_detected_events(request):
            self.assertEqual(set(request), {"plan", "observations"})
            result = analyze_trip(request)
            result["analysis"]["events"] = []
            return result

        with patch.object(offline, "analyze_trip", side_effect=omit_detected_events):
            code, (visible, hidden) = self.run_cases()

        self.assertEqual(code, 1)
        self.assertEqual(visible["case_id"], "visible-detour")
        self.assertFalse(visible["passed"])
        self.assertEqual(visible["expected"]["confirmed_detours"], 1)
        self.assertEqual(visible["actual"]["confirmed_detours"], 0)
        self.assertEqual(visible["actual"]["missed_detours"], 1)
        self.assertTrue(hidden["passed"])
