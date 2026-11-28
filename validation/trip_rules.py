"""Check trip acceptance rules on independent GPS and stop-fact examples."""

import json
from datetime import datetime, timedelta
from pathlib import Path

from backend.analysis.profiles import evaluate_profiles
from backend.analysis.schedule import assess_schedule
from backend.analysis.verdict import analyze_trip, assess_trip

SCENARIOS = Path(__file__).resolve().parent / "scenarios"
EXAMPLES = SCENARIOS.parents[1] / "backend/analysis/examples"


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def _result(case_id, expected, actual, **details):
    return {"case_id": case_id, "passed": expected == actual, "expected": expected, "actual": actual, **details}


def _trip_cases():
    suite = read_json(SCENARIOS / "trip-rules.json")
    for case in suite["cases"]:
        request = read_json(EXAMPLES / suite["input"])
        request["observations"] = [
            fix for fix in request["observations"] if fix["observation_id"] not in case["omit"]
        ]
        # Keep the two terminal fixes outside the gap so the missing middle stop decides the result.
        if case["delay_after_center_s"]:
            for fix in request["observations"][-2:]:
                measured_at = datetime.fromisoformat(fix["measured_at"])
                fix["measured_at"] = (measured_at + timedelta(seconds=case["delay_after_center_s"])).isoformat()
        run = analyze_trip(request, stop_radius_m=suite["stop_radius_m"])
        assessment = run["analysis"]["assessment"]
        center = run["schedule"]["stops"][1]
        actual = {
            "center_evidence_ids": center["evidence_ids"],
            "center_status": center["status"],
            "center_schedule_status": center["schedule_status"],
            "data_quality": assessment["data_quality"],
            "verdict": assessment["verdict"],
            "unknown_gaps": sum(gap["quality"] == "unknown" for gap in run["route"]["gaps"]),
        }
        expected = case["expected"]
        if "reason" in expected:
            actual["reason"] = next((reason for reason in assessment["reasons"] if reason.startswith("Остановка 2 ")), None)
        yield _result(case["id"], expected, actual, rules_revision=assessment["rules_revision"])


def _schedule_case():
    case = read_json(SCENARIOS / "schedule.json")
    plan, visits = (read_json(EXAMPLES / case[key]) for key in ("plan", "visits"))
    schedule = assess_schedule(plan, visits)
    fields = ("stop_id", "status", "delta_s", "schedule_status")
    actual = [{field: stop[field] for field in fields} for stop in schedule["stops"]]
    return _result("schedule-boundaries", case["expected"], actual, thresholds=schedule["settings"])


def manual_run(statuses, *, visit_revision="manual-stop-facts-2"):
    """Build control inputs from manual visit facts without running GPS analysis."""
    plan = read_json(EXAMPLES / "schedule-plan.json")
    plan["stops"] = [
        plan["stops"][0] | {"stop_id": "repeat" if i in (0, 6) else f"stop-{i}"}
        for i in range(len(statuses))
    ]
    visits = read_json(EXAMPLES / "schedule-visits.json")
    visits["method_revision"] = visit_revision
    visits["stops"] = []
    offsets = {"on_time": 0, "early": -301, "late": 901}
    for index, (stop, status) in enumerate(zip(plan["stops"], statuses, strict=True)):
        actual = None
        if status in offsets:
            planned = datetime.fromisoformat(stop["departure_at"] if index == 0 else stop["arrival_at"])
            actual = (planned + timedelta(seconds=offsets[status])).isoformat()
        visits["stops"].append({
            "trip_id": plan["trip_id"], "stop_index": index, "stop_id": stop["stop_id"],
            "status": "visited" if actual else status,
            "actual_at": actual, "evidence_ids": [f"fix-{index}"] if actual or status == "missed" else [],
            "reason": "insufficient_observed_coverage" if status == "unknown" else None,
        })
    schedule = assess_schedule(plan, visits)
    assessment = assess_trip(plan, schedule, [], vehicle_id="bus", gps_quality="sufficient")
    return {"analysis": {"mode": "fixture", "assessment": assessment, "events": []}, "schedule": schedule}


def _profile_case(case_id, facts, profile, expected):
    run = manual_run(facts)
    [entry] = evaluate_profiles(run, [profile])
    criteria = entry["criteria"]
    actual = {"verdict": entry["assessment"]["verdict"]}
    if "checkpoint_passed" in expected:
        actual["checkpoint_passed"] = criteria["checkpoints"]["passed"]
    if "share_passed" in expected:
        actual["share_passed"] = criteria["stop_share"]["passed"]
    if "numerator" in expected:
        actual.update({key: criteria["stop_share"][key] for key in ("numerator", "denominator")})
    if "minimum_percent" in expected:
        actual["minimum_percent"] = entry["profile"]["stop_share"]["minimum_percent"]
    return _result(case_id, expected, actual, profile=entry["profile"], thresholds=run["schedule"]["settings"])


def _profile_cases():
    suite = read_json(SCENARIOS / "verdict-profiles.json")
    profiles = read_json(EXAMPLES / "verdict-profiles.json")
    by_rule = {profile["stop_rule"]: profile for profile in profiles}
    shares = {p["stop_share"]["basis"]: p for p in profiles if p["stop_rule"] == "stop_share"}
    facts = suite["stop_facts"]
    for basis, expected in suite["share"].items():
        yield _profile_case(f"stop-share-{basis}", facts, shares[basis], expected)
    half = suite["exact_half"]
    yield _profile_case("exactly-half", half["stop_facts"], shares["on_time"], {
        "numerator": half["numerator"], "denominator": 10, "minimum_percent": 50, "verdict": half["verdict"],
    })
    for index, case in enumerate(suite["combinations"], start=1):
        combined_facts = facts.copy()
        if not case["checkpoint_passed"]:
            combined_facts[0] = "early"
        if case["share_passed"]:
            combined_facts[4:6] = ["on_time", "on_time"]
        checkpoint_passed = case["checkpoint_passed"]
        yield _profile_case(f"checkpoints-{index}", combined_facts, by_rule["checkpoints"], {
            "checkpoint_passed": checkpoint_passed, "verdict": "pass" if checkpoint_passed else "fail",
        })
        for rule in ("and", "or"):
            yield _profile_case(f"{rule}-{index}", combined_facts, by_rule[rule], {
                "checkpoint_passed": checkpoint_passed, "share_passed": case["share_passed"],
                "verdict": case[rule],
            })


def main():
    results = [*_trip_cases(), _schedule_case(), *_profile_cases()]
    print(json.dumps(results, indent=2))
    return 0 if all(result["passed"] for result in results) else 1


if __name__ == "__main__":
    raise SystemExit(main())
