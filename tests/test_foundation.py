import json
import unittest
from datetime import datetime
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from jsonschema import Draft202012Validator, ValidationError

from backend.analysis import analyze, analyze_fixture
from backend.app import assemble_demo
from backend.app.saved_trips import EXAMPLE_TRIPS, load_saved_trips
from backend.app.server import create_server
from backend.simulation import simulate_fixture
from contracts.fixtures import analysis_input, example, simulation_input, web_example
from frontend.build import build
from validation import control_expectation, verify_fixture

ROOT = Path(__file__).resolve().parents[1]
SCHEMA = json.loads((ROOT / "contracts/foundation-v1.schema.json").read_text(encoding="utf-8"))


def check_schema(name, data):
    validator = Draft202012Validator(
        SCHEMA | {"$ref": f"#/$defs/{name}"},
        format_checker=Draft202012Validator.FORMAT_CHECKER,
    )
    validator.validate(data)


class SimulationContractTest(unittest.TestCase):
    def test_pattern_keeps_delivery_and_ground_truth_separate(self):
        request = simulation_input()
        check_schema("SimulationInput", request)
        result = simulate_fixture(request)
        plan = request["plans"][0]
        check_schema("SimulationResult", result)
        self.assertEqual(result["mode"], "fixture")
        self.assertEqual(request["config"]["inputs"]["cartography"], request["cartography"]["revision"])
        self.assertEqual(request["config"]["inputs"]["trip_plan"], plan["revision"])
        self.assertEqual(request["cartography"]["city_id"], plan["city_id"])
        roads = {road["road_id"]: road for road in request["cartography"]["roads"]}
        planned_roads = [roads[road_id] for road_id in plan["road_ids"]]
        self.assertEqual(
            [road["to_node"] for road in planned_roads[:-1]],
            [road["from_node"] for road in planned_roads[1:]],
        )
        for building in request["cartography"]["buildings"]:
            self.assertEqual(building["outline"][0], building["outline"][-1])

        delivered = result["deliveries"]
        self.assertTrue(all(
            datetime.fromisoformat(item["received_at"]) >= datetime.fromisoformat(item["observation"]["measured_at"])
            for item in delivered
        ))
        measured_at = {item["observation"]["measured_at"] for item in delivered}
        self.assertNotIn("2026-11-28T08:00:20Z", measured_at)
        self.assertIn(
            "2026-11-28T08:00:20Z",
            {point["model_at"] for point in result["ground_truth"][0]["positions"]},
        )
        with self.assertRaises(NotImplementedError):
            simulate_fixture(request | {"config": request["config"] | {"seed": 43}})


class AnalysisContractTest(unittest.TestCase):
    def test_uses_observations_without_simulator_or_labels(self):
        request = analysis_input(example("trip-plan"), example("telemetry"))
        check_schema("AnalysisInput", request)
        result = analyze_fixture(request)
        check_schema("AnalysisResult", result)
        ids = {point["observation_id"] for point in request["observations"]}
        event = result["events"][0]
        self.assertLessEqual(set(event["evidence_ids"]), ids)
        self.assertEqual(event["trip_id"], request["plan"]["trip_id"])
        self.assertIn(event["route_part_id"], request["plan"]["road_ids"])
        self.assertEqual(result["assessment"]["event_ids"], [event["event_id"]])
        self.assertIsNone(result["processed"][2]["position"])
        with self.assertRaises(NotImplementedError):
            analyze_fixture(request | {"ground_truth": example("ground-truth")})

    def test_schema_rejects_unqualified_time_and_hidden_truth(self):
        request = analysis_input(example("trip-plan"), example("telemetry"))
        point = request["observations"][0]
        for changed in [
            point | {"measured_at": "2026-11-28T08:00:00"},
            point | {"position": [73.39, 91]},
            point | {"ground_truth": {"position": [73.39, 61.25]}},
        ]:
            with self.subTest(changed=changed), self.assertRaises(ValidationError):
                check_schema("Observation", changed)


class ValidationContractTest(unittest.TestCase):
    def test_sample_can_be_checked_against_independent_expectation(self):
        expected = control_expectation()
        check_schema("ControlExpectation", expected)
        truth = example("ground-truth")
        result = example("analysis-result")
        request = {"ground_truth": truth, "analysis": result}
        check_schema("ValidationInput", request)
        comparison = verify_fixture(request)
        check_schema("ValidationResult", comparison)
        self.assertEqual(comparison["mode"], "fixture")
        self.assertEqual(comparison["case_id"], expected["case_id"])
        self.assertEqual(truth["trip_id"], expected["trip_id"])
        self.assertEqual(len(result["events"]), expected["event_count"])
        self.assertTrue(all(event["kind"] == expected["event_kind"] for event in result["events"]))
        self.assertEqual(result["assessment"]["verdict"], expected["expected_verdict"])


class AssemblyContractTest(unittest.TestCase):
    def test_backend_routes_truth_to_qa_only(self):
        captured = {}

        def math_port(request):
            captured["math"] = request
            return example("analysis-result")

        def qa_port(request):
            captured["qa"] = request
            return example("validation-result")

        data = assemble_demo(analyzer=math_port, verifier=qa_port)
        Draft202012Validator.check_schema(SCHEMA)
        check_schema("DemoSnapshot", data)
        check_schema("ExperimentCommand", {"command": "start", "config": data["experiment"]["config"]})
        check_schema("ExperimentCommand", {"command": "replay", "replay_key": data["experiment"]["replay_key"]})
        check_schema("ExperimentCommand", {
            "command": "seek",
            "experiment_id": data["experiment"]["experiment_id"],
            "model_at": data["experiment"]["model_at"],
        })
        self.assertEqual(set(captured["math"]), {"plan", "observations"})
        self.assertEqual(captured["qa"]["ground_truth"], example("ground-truth"))
        self.assertEqual(data, web_example())


class HttpContractTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        workspace = TemporaryDirectory()
        cls.addClassCleanup(workspace.cleanup)
        web = Path(workspace.name)
        build(web)
        server = create_server(0, web)
        cls.addClassCleanup(server.server_close)
        worker = Thread(target=server.serve_forever)
        worker.start()
        cls.addClassCleanup(worker.join, 5)
        cls.addClassCleanup(server.shutdown)
        cls.base_url = f"http://127.0.0.1:{server.server_port}"

    def test_health_feed_and_web_snapshot_are_fixture_data(self):
        with urlopen(self.base_url + "/api/v1/health", timeout=3) as response:
            health = json.load(response)
            self.assertEqual(health["status"], "ok")
            self.assertEqual(health["mode"], "fixture")
            self.assertIn("live_stream", health["not_implemented"])
        with urlopen(self.base_url + "/api/v1/telemetry", timeout=3) as response:
            self.assertEqual(response.headers["X-Transit-Mode"], "fixture")
            self.assertEqual(response.headers.get_content_type(), "application/x-ndjson")
            deliveries = [json.loads(line) for line in response]
        check_schema("Telemetry", deliveries)
        self.assertEqual(deliveries, example("telemetry"))
        for path in ["/api/v1/demo", "/demo.json"]:
            with urlopen(self.base_url + path, timeout=3) as response:
                self.assertEqual(json.load(response), web_example())
        with urlopen(self.base_url + "/", timeout=3) as response:
            self.assertIn("Демонстрационные данные", response.read().decode())
        with urlopen(self.base_url + "/app.mjs", timeout=3) as response:
            self.assertEqual(response.headers.get_content_type(), "text/javascript")

    def test_saved_trip_reports_use_v1_and_the_same_observations_as_math(self):
        collection = self.base_url + "/api/v1/saved-trips"
        with urlopen(collection, timeout=3) as response:
            self.assertEqual(json.load(response), ["detector-demo", "surgut-01"])

        for path in EXAMPLE_TRIPS:
            original = json.loads(path.read_text(encoding="utf-8"))
            trip_id = original["plan"]["trip_id"]
            with self.subTest(trip_id=trip_id):
                with urlopen(f"{collection}/{trip_id}/input", timeout=3) as response:
                    request = json.load(response)
                check_schema("AnalysisInput", request)
                self.assertEqual(request, original)

                with urlopen(f"{collection}/{trip_id}/analysis", timeout=3) as response:
                    self.assertEqual(response.headers["X-Transit-Mode"], "computed")
                    result = json.load(response)
                check_schema("AnalysisResult", result)
                self.assertEqual(result, analyze(original))
                self.assertEqual(result["mode"], "computed")
                self.assertEqual(result["assessment"]["trip_id"], trip_id)

        with urlopen(self.base_url + "/saved-trips", timeout=3) as response:
            self.assertIn('id="trip-picker"', response.read().decode())
        with self.assertRaises(HTTPError) as error:
            urlopen(collection + "/absent/analysis", timeout=3)
        self.assertEqual(error.exception.code, 404)

    def test_saved_input_keeps_duplicates_and_rejects_qa_data(self):
        cases = ROOT / "validation/scenarios/baseline-verdict.json"
        expected = json.loads(cases.read_text(encoding="utf-8"))["repeated_final_fix"]
        request = json.loads(EXAMPLE_TRIPS[0].read_text(encoding="utf-8"))
        request["observations"] = [
            item for item in request["observations"]
            if item["observation_id"] != expected["drop_observation_id"]
        ]
        request["observations"].append(next(
            item for item in request["observations"]
            if item["observation_id"] == expected["repeat_observation_id"]
        ))

        with TemporaryDirectory() as workspace:
            path = Path(workspace) / "saved.json"
            path.write_text(json.dumps(request), encoding="utf-8")
            saved, analysis = load_saved_trips((path,))["detector-demo"]
            self.assertEqual(saved, request)
            self.assertEqual(analysis["assessment"]["verdict"], expected["verdict"])
            self.assertEqual(analysis["assessment"]["stops"][-1]["status"], expected["statuses"][-1])
            self.assertIsNone(analysis["assessment"]["stops"][-1]["actual_at"])
            self.assertEqual(len(analysis["events"]), expected["event_count"])
            self.assertIn(expected["reason"], " ".join(analysis["assessment"]["reasons"]))

            path.write_text(json.dumps(request | {"ground_truth": example("ground-truth")}), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "ground_truth"):
                load_saved_trips((path,))

    def test_experiment_commands_are_explicitly_pending(self):
        command = Request(
            self.base_url + "/api/v1/experiments",
            data=b'{"command":"replay","replay_key":"fixture-detour-42"}',
            headers={"Content-Type": "application/json"},
        )
        with self.assertRaises(HTTPError) as error:
            urlopen(command, timeout=3)
        self.assertEqual(error.exception.code, 501)
        with error.exception as response:
            self.assertEqual(json.load(response)["error"], "not_implemented")


class WebContractTest(unittest.TestCase):
    def test_build_uses_the_shared_fixture_without_backend(self):
        with TemporaryDirectory() as workspace:
            output = Path(workspace)
            build(output)
            self.assertEqual({path.name for path in output.iterdir()}, {"index.html", "styles.css", "app.mjs", "demo.json"})
            data = json.loads((output / "demo.json").read_text(encoding="utf-8"))
            check_schema("DemoSnapshot", data)
            self.assertEqual(data, web_example())
