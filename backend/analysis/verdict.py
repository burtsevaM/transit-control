"""Apply the baseline trip rules to observed stop and route facts."""

from backend.analysis.gps_quality import _INPUT, _SCHEMA
from backend.analysis.profiles import BASELINE_RULES_REVISION, evaluate_profiles, explain_unknown_visit
from backend.analysis.schedule import assess_schedule
from backend.analysis.stop_visits import DEFAULT_STOP_RADIUS_M, _analyze_stops_and_route
from contracts.fixtures import JsonObject

RULES_REVISION = BASELINE_RULES_REVISION
_RESULT = _INPUT.evolve(schema=_SCHEMA | {"$ref": "#/$defs/AnalysisResult"})
_STOP_FIELDS = ("stop_id", "planned_at", "actual_at", "status")
_ROUTE_LIMIT_REASONS = {
    "long_gap": "Часть маршрута не удалось проверить из-за разрыва GPS.",
    "implausible_transition": "Часть маршрута не удалось проверить из-за неправдоподобного перехода между GPS-отметками.",
    "no_usable_observations": "Для проверки маршрута нет пригодных GPS-измерений.",
    "accuracy_unreported": "Проверка коридора маршрута ограничена из-за неизвестной точности GPS.",
    "accuracy_overlaps_corridor": "Погрешность GPS-измерений перекрывает границу коридора и ограничивает проверку маршрута.",
}


def analyze_trip(
    request: JsonObject, *, stop_radius_m: float = DEFAULT_STOP_RADIUS_M,
    vehicle_id: str | None = None, profiles: list[JsonObject] | None = None,
    deviation_settings: JsonObject | None = None,
) -> JsonObject:
    """Return the v1 analysis and local facts and settings for a repeatable run."""
    visits, route = _analyze_stops_and_route(
        request, stop_radius_m=stop_radius_m, deviation_settings=deviation_settings,
    )
    observations = request["observations"]
    if observations:
        observed_vehicle_id = observations[0]["vehicle_id"]
        if vehicle_id is not None and vehicle_id != observed_vehicle_id:
            raise ValueError("Vehicle ID does not match the observations")
        vehicle_id = observed_vehicle_id
    if not isinstance(vehicle_id, str) or not vehicle_id:
        raise ValueError("Expected a vehicle ID when no observations are available")

    plan = request["plan"]
    schedule = assess_schedule(plan, visits)
    events = route["events"]
    assessment = assess_trip(plan, schedule, events, vehicle_id=vehicle_id, gps_quality=route["data_quality"])
    assessment["reasons"].extend(_route_limit_reasons(route))
    analysis = {
        "mode": "computed",
        "processed": route["processed"],
        "events": events,
        "assessment": assessment,
    }
    _RESULT.validate(analysis)
    run = {
        "analysis": analysis,
        "schedule": schedule,
        "route": {key: route[key] for key in (
            "method_revision", "gps_method_revision", "deviation_method_revision",
            "settings", "gaps", "diagnostics",
        )},
    }
    if profiles is not None:
        run["profile_results"] = evaluate_profiles(run, profiles)
    return run


def _route_limit_reasons(route):
    limits = {gap["reason"] for gap in route["gaps"] if gap["quality"] == "unknown"}
    limits.update(route["diagnostics"]["uncertain_points"].values())
    return [message for code, message in _ROUTE_LIMIT_REASONS.items() if code in limits]


def assess_trip(
    plan: JsonObject, schedule: JsonObject, events: list[JsonObject], *,
    vehicle_id: str, gps_quality: str,
) -> JsonObject:
    """Apply the baseline profile to prepared facts from the same plan and trip."""
    trip_id = plan["trip_id"]
    if schedule["plan_revision"] != plan["revision"]:
        raise ValueError("Schedule and plan revisions must match")
    if any(event["trip_id"] != trip_id for event in events):
        raise ValueError("Events must belong to the planned trip")

    stops = []
    failures = []
    visited = 0
    has_unknown = False
    for index, (planned, row) in enumerate(zip(plan["stops"], schedule["stops"], strict=True)):
        stop_id = planned["stop_id"]
        if (row["trip_id"], row["stop_index"], row["stop_id"]) != (trip_id, index, stop_id):
            raise ValueError(f"Schedule fact at index {index} does not match the planned stop")

        stops.append({key: row[key] for key in _STOP_FIELDS})
        label = f"Остановка {index + 1} ({stop_id})"
        status = row["status"]
        if status == "visited":
            visited += 1
            schedule_status = row["schedule_status"]
            if schedule_status == "early":
                failures.append(f"{label} — посещение раньше допустимого времени.")
            elif schedule_status == "late":
                failures.append(f"{label} — посещение позже допустимого времени.")
            elif schedule_status != "on_time":
                raise ValueError(f"Visited stop at index {index} requires a known schedule status")
        elif status == "missed":
            failures.append(f"{label} — подтверждён пропуск остановки.")
        elif status == "unknown":
            has_unknown = True
            failures.append(f"{label} — {explain_unknown_visit(row.get('reason'))}.")
        else:
            raise ValueError(f"Unknown visit status at index {index}")

    event_ids = [event["event_id"] for event in events]
    reasons = [f"Подтверждены {visited} из {len(stops)} плановых посещений."]
    reasons.extend(failures or ["Все плановые остановки посещены в пределах допуска расписания."])
    if event_ids:
        reasons.append("Подтверждённые сходы отражены в списке событий рейса.")

    return {
        "trip_id": trip_id,
        "vehicle_id": vehicle_id,
        "rules_revision": RULES_REVISION,
        "stops": stops,
        "stop_coverage": visited / len(stops),
        "event_ids": event_ids,
        "verdict": "fail" if failures else "pass",
        "reasons": reasons,
        "data_quality": "partial" if has_unknown and gps_quality == "sufficient" else gps_quality,
    }
