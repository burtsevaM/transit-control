"""Compare NestJS and Marshrut reports with direct MATH on the same saved inputs."""

import argparse
import json
from datetime import datetime, timedelta
from time import monotonic, sleep
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from backend.analysis.route_progress import METHOD_REVISION
from backend.analysis.verdict import RULES_REVISION, analyze_trip
from backend.app.scripts.run_sim import DEFAULT_THRESHOLD, math_report
from contracts.fixtures import simulation_input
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
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--back-url", default="http://127.0.0.1:8081")
    base = parser.parse_args().back_url.rstrip("/") + "/api/v1/experiments"
    reports = [check_case(base, case, request) for case, request in cases()]

    print(json.dumps(reports, indent=2))
    return 0 if all(report["passed"] for report in reports) else 1


def check_case(base, case, request):
    plan = request["plan"]
    points = request["observations"]
    vehicle = points[0]["vehicle_id"]
    source = simulation_input()
    source["plans"] = [plan]
    source["config"].update(model_start_at=plan["stops"][0]["arrival_at"], scenario=[])
    source["config"]["inputs"].update(
        trip_plan=plan["revision"], simulator="import", analyzer=METHOD_REVISION,
        assessment_rules=RULES_REVISION,
    )
    body = {
        "input": source, "assignments": [{"trip_id": plan["trip_id"], "vehicle_id": vehicle}],
        "format": "json", "content": json.dumps(points),
    }
    upload = Request(base + "/import", json.dumps(body).encode(), {"Content-Type": "application/json"})
    try:
        with urlopen(upload, timeout=10) as response:
            imported = json.load(response)
    except HTTPError as error:
        raise RuntimeError(f"{case['id']}: import returned HTTP {error.code}: {error.read().decode()}") from error

    rows = imported["rows"]
    if len(rows) != len(points) or any(row["status"] != "stored" for row in rows):
        raise RuntimeError(f"{case['id']}: BACK did not store every control observation")
    normalized = [row["record"]["observation"] for row in rows]
    for original, saved in zip(points, normalized, strict=True):
        if (
            datetime.fromisoformat(saved["measured_at"]) != datetime.fromisoformat(original["measured_at"])
            or (saved | {"measured_at": original["measured_at"]}) != original
        ):
            raise RuntimeError(f"{case['id']}: BACK changed control observation {original['observation_id']}")

    url = f"{base}/{imported['experiment_id']}/trips/{plan['trip_id']}/report"
    deadline = monotonic() + 15
    while monotonic() < deadline:
        with urlopen(url, timeout=10) as response:
            if response.status != 202:
                back = json.load(response)
                return compare(
                    case, request | {"observations": normalized}, back["result"],
                    response.headers["X-Transit-Mode"],
                )
        sleep(0.1)
    raise RuntimeError(f"{case['id']}: BACK did not finish its MATH report")


if __name__ == "__main__":
    raise SystemExit(main())
