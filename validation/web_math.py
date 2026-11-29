"""Compare computed saved-trip BACK and Marshrut reports with direct MATH."""

import json
from datetime import datetime, timedelta
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
from urllib.request import urlopen

from backend.analysis.verdict import analyze_trip
from backend.app.server import create_server
from frontend.marshrut.scripts.run_sim import DEFAULT_THRESHOLD, math_report
from validation.trip_rules import EXAMPLES, SCENARIOS, read_json


def cases():
    control = read_json(SCENARIOS / "web-math.json")
    for case in control:
        request = read_json(EXAMPLES / case["input"])
        request["plan"]["trip_id"] = case["id"]
        if "offset_s" in case:
            # The control track first confirms the three stops with these GPS points.
            for stop, point_index in zip(request["plan"]["stops"], (1, 2, 5), strict=True):
                at = request["observations"][point_index]["measured_at"]
                stop.update(arrival_at=at, departure_at=at)
        if case.get("omit"):
            request["observations"] = [
                point for point in request["observations"] if point["observation_id"] not in case["omit"]
            ]
        for point in request["observations"]:
            point["trip_id"] = case["id"]
            offset_s = case.get("offset_s", 0)
            if point["observation_id"] in case.get("delay_ids", []):
                offset_s += case["delay_s"]
            if offset_s:
                point["measured_at"] = (
                    datetime.fromisoformat(point["measured_at"]) + timedelta(seconds=offset_s)
                ).isoformat()
        yield case, request


def compare(case, request, back, mode):
    plan = request["plan"]
    observations = request["observations"]
    start = datetime.fromisoformat(plan["stops"][0]["departure_at"])
    vehicle = observations[0]["vehicle_id"]
    packets = [{"received_at": point["measured_at"], "observation": point} for point in observations]
    web = math_report(plan, vehicle, packets, start, DEFAULT_THRESHOLD, nominal=False)
    run = analyze_trip(request)
    direct = run["analysis"]
    assessment = direct["assessment"]
    stops = run["schedule"]["stops"]
    stop_fields = ("stop_id", "planned_at", "actual_at", "status", "schedule_status")
    summary_fields = ("verdict", "stop_coverage", "rules_revision", "data_quality", "reasons")

    def second(value):
        return (datetime.fromisoformat(value) - start).total_seconds()

    deviations = [event for event in direct["events"] if event["kind"] == "route_deviation"]
    expected_events = [
        (second(event["start_at"]), second(event["end_at"]), event["max_distance_m"])
        for event in deviations
    ]
    actual_events = [(event["start_s"], event["end_s"], event["max_distance_m"]) for event in web["deviations"]]
    expected = case["expected"]
    compared_stop = stops[case.get("stop_index", 0)]
    actual = {
        "verdict": assessment["verdict"],
        "events": len(deviations),
        "stop_status": compared_stop["schedule_status"],
    }
    if "delta_s" in expected:
        actual["delta_s"] = compared_stop["delta_s"]
    if "reason" in expected:
        actual["reason"] = next((reason for reason in assessment["reasons"] if expected["reason"] in reason), None)

    checks = {
        "independent_expectation": actual == expected,
        "back_analysis": mode == "computed" and back == direct,
        "web_summary": web["mode"] == "computed" and all(web[field] == assessment[field] for field in summary_fields),
        "web_stops": [
            [stop[field] for field in stop_fields] for stop in web["stops"]
        ] == [[stop[field] for field in stop_fields] for stop in stops],
        "web_deviations": actual_events == expected_events,
    }
    return {
        "case_id": case["id"], "passed": all(checks.values()), "checks": checks,
        "expected": expected, "actual": actual, "settings": run["schedule"]["settings"], "web_report": web,
    }


def main():
    inputs = list(cases())
    with TemporaryDirectory() as directory:
        paths = []
        for case, request in inputs:
            path = Path(directory) / f"{case['id']}.json"
            path.write_text(json.dumps(request), encoding="utf-8")
            paths.append(path)
        with create_server(0, saved_paths=tuple(paths)) as server:
            thread = Thread(target=server.serve_forever)
            thread.start()
            try:
                reports = []
                for case, request in inputs:
                    url = f"http://127.0.0.1:{server.server_port}/api/v1/saved-trips/{case['id']}/analysis"
                    with urlopen(url, timeout=10) as response:
                        reports.append(compare(case, request, json.load(response), response.headers["X-Transit-Mode"]))
            finally:
                server.shutdown()
                thread.join()

    print(json.dumps(reports, indent=2))
    return 0 if all(report["passed"] for report in reports) else 1


if __name__ == "__main__":
    raise SystemExit(main())
