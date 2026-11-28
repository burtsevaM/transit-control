"""Compare local verdict profiles on one set of prepared analysis facts."""

from copy import deepcopy
from fractions import Fraction

from contracts.fixtures import JsonObject

BASELINE_RULES_REVISION = "baseline-all-stops-1"
_CHECKPOINT_MODES = ("checkpoints", "and", "or")
_SHARE_MODES = ("stop_share", "and", "or")
_CHECKPOINT_REASONS = {
    "missed": "подтверждён пропуск",
    "early": "посещение раньше допустимого времени",
    "late": "посещение позже допустимого времени",
}
_INSUFFICIENT_VISIT_GPS = "недостаточно данных GPS для подтверждения посещения"
_UNKNOWN_VISIT_REASONS = {
    "stop_zone_off_plan": "зона остановки не пересекает плановую линию",
    "unresolved_stop_placement": "не удалось однозначно привязать остановку к плановой линии",
    "ambiguous_stop_match": "по GPS нельзя однозначно определить, какая остановка пройдена",
    "unresolved_observation_progress": "не удалось однозначно привязать GPS-отметки к маршруту",
    "conflicting_visit_order": "порядок посещений по GPS расходится с планом",
    "insufficient_visit_points": _INSUFFICIENT_VISIT_GPS,
    "insufficient_observed_coverage": _INSUFFICIENT_VISIT_GPS,
    "no_usable_observations": _INSUFFICIENT_VISIT_GPS,
}


def explain_unknown_visit(code: object) -> str:
    """Explain an unknown visit, including saved facts without a known reason."""
    return _UNKNOWN_VISIT_REASONS.get(code if isinstance(code, str) else "", "посещение не удалось подтвердить")


def evaluate_profiles(run: JsonObject, profiles: list[JsonObject]) -> list[JsonObject]:
    """Apply fixture profiles to a baseline run, including a saved local run."""
    if not isinstance(profiles, list) or not profiles:
        raise ValueError("Expected a non-empty array of verdict profiles")
    analysis = run["analysis"]
    baseline = analysis["assessment"]
    stops = run["schedule"]["stops"]
    if baseline["rules_revision"] != BASELINE_RULES_REVISION:
        raise ValueError("Expected a baseline assessment for profile comparison")
    for index, (fact, assessed) in enumerate(zip(stops, baseline["stops"], strict=True)):
        if (
            fact["trip_id"] != baseline["trip_id"] or fact["stop_index"] != index
            or any(fact[key] != assessed[key] for key in ("stop_id", "actual_at", "planned_at", "status"))
        ):
            raise ValueError(f"Schedule fact at index {index} does not match the baseline assessment")
    if baseline["event_ids"] != [event["event_id"] for event in analysis["events"]]:
        raise ValueError("Events do not match the baseline assessment")

    seen = {BASELINE_RULES_REVISION}
    results = []
    for profile in profiles:
        _validate_profile(profile, len(stops))
        revision = profile["rules_revision"]
        if revision in seen:
            raise ValueError(f"Duplicate rules_revision: {revision}")
        seen.add(revision)
        results.append(_evaluate_profile(profile, baseline, stops, analysis["events"]))
    return results


def _validate_profile(profile, stop_count):
    required = {"rules_revision", "mode", "stop_rule"}
    if not isinstance(profile, dict) or not required <= profile.keys():
        raise ValueError("A verdict profile needs rules_revision, mode and stop_rule")
    revision = profile["rules_revision"]
    if not isinstance(revision, str) or not revision.strip() or profile["mode"] != "fixture":
        raise ValueError("Expected a named verdict profile with mode: fixture")

    stop_rule = profile["stop_rule"]
    if stop_rule not in ("all_on_time", *_CHECKPOINT_MODES, "stop_share"):
        raise ValueError("Unknown stop_rule")
    if stop_rule in _CHECKPOINT_MODES:
        required.add("checkpoints")
    if stop_rule in _SHARE_MODES:
        required.add("stop_share")
    if not required <= profile.keys() <= required | {"strict_deviation"}:
        raise ValueError("Profile fields must match stop_rule")

    if "checkpoints" in required:
        indices = profile["checkpoints"]
        if (
            not isinstance(indices, list) or not indices
            or any(type(index) is not int or not 0 <= index < stop_count for index in indices)
            or len(indices) != len(set(indices))
        ):
            raise ValueError("checkpoints must contain unique zero-based indices of planned stops")
    if "stop_share" in required:
        share = profile["stop_share"]
        if (
            not isinstance(share, dict) or share.keys() != {"basis", "minimum_percent"}
            or share["basis"] not in ("visited", "on_time")
            or not _number_between(share["minimum_percent"], 100)
        ):
            raise ValueError("stop_share requires basis visited or on_time and minimum_percent in [0, 100]")
    if "strict_deviation" in profile:
        strict = profile["strict_deviation"]
        if (
            not isinstance(strict, dict) or strict.keys() != {"distance_gt_m", "duration_ge_s"}
            or any(not _number_between(value, float("inf")) for value in strict.values())
        ):
            raise ValueError("strict_deviation requires finite non-negative distance_gt_m and duration_ge_s")


def _number_between(value, upper):
    return type(value) in (int, float) and 0 <= value <= upper and value < float("inf")


def _evaluate_profile(profile, baseline, stops, events):
    stop_rule = profile["stop_rule"]
    criteria = {}
    reasons = [baseline["reasons"][0]]

    if stop_rule == "all_on_time":
        stops_passed = baseline["verdict"] == "pass"
        criteria["all_on_time"] = {"passed": stops_passed}
        reasons = baseline["reasons"].copy()
    else:
        if "checkpoints" in profile:
            checkpoints = _checkpoints(stops, profile["checkpoints"])
            criteria["checkpoints"] = checkpoints
            if checkpoints["passed"]:
                reasons.append("Все выбранные КП посещены в допуске.")
            else:
                reasons.extend(
                    f"КП {point['stop_index'] + 1} ({point['stop_id']}) — {point['reason']}."
                    for point in checkpoints["points"] if point["reason"]
                )
        if "stop_share" in profile:
            share = _stop_share(stops, profile["stop_share"])
            criteria["stop_share"] = share
            status = "выполнен" if share["passed"] else "не выполнен"
            counted = "посещено в допуске" if share["basis"] == "on_time" else "посещено"
            reasons.append(
                f"Критерий ОП {status} — {counted} {share['numerator']} из {share['denominator']}, "
                f"минимум {share['minimum_percent']}%."
            )
        checks = [criterion["passed"] for criterion in criteria.values()]
        stops_passed = any(checks) if stop_rule == "or" else all(checks)
        if stop_rule in ("and", "or"):
            operator = "ИЛИ" if stop_rule == "or" else "И"
            outcome = "выполнено" if stops_passed else "не выполнено"
            reasons.append(f"Условие КП {operator} ОП {outcome}.")
        if events:
            reasons.append("Подтверждённые сходы отражены в списке событий рейса.")

    blocking_ids = []
    if "strict_deviation" in profile:
        strict = profile["strict_deviation"]
        blocking_ids = [
            event["event_id"] for event in events
            if event["max_distance_m"] > strict["distance_gt_m"]
            and event["duration_s"] >= strict["duration_ge_s"]
        ]
        criteria["strict_deviation"] = {"passed": not blocking_ids, "event_ids": blocking_ids}
        reasons.extend(f"Строгое правило схода сработало для события {event_id}." for event_id in blocking_ids)

    assessment = deepcopy(baseline)
    assessment.update(
        rules_revision=profile["rules_revision"],
        verdict="pass" if stops_passed and not blocking_ids else "fail",
        reasons=reasons,
    )
    return {"profile": deepcopy(profile), "criteria": criteria, "assessment": assessment}


def _checkpoints(stops, indices):
    points = []
    for index in sorted(indices):
        row = stops[index]
        status = row["status"]
        schedule_status = row["schedule_status"]
        outcome = schedule_status if status == "visited" else status
        reason = None
        if status == "unknown":
            reason = explain_unknown_visit(row.get("reason"))
        elif outcome != "on_time":
            reason = _CHECKPOINT_REASONS.get(outcome, "неизвестная оценка расписания")
        points.append({
            "stop_index": index,
            "stop_id": row["stop_id"],
            "status": status,
            "schedule_status": schedule_status,
            "reason": reason,
        })
    return {"passed": all(point["reason"] is None for point in points), "points": points}


def _stop_share(stops, rule):
    basis = rule["basis"]
    counted = sum(
        row["status"] == "visited" and (basis == "visited" or row["schedule_status"] == "on_time")
        for row in stops
    )
    minimum = rule["minimum_percent"]
    return {
        "passed": Fraction(100 * counted, len(stops)) >= Fraction(str(minimum)),
        "basis": basis,
        "minimum_percent": minimum,
        "numerator": counted,
        "denominator": len(stops),
    }
