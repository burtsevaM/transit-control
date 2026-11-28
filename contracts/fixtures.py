import json
from pathlib import Path
from typing import Any

JsonObject = dict[str, Any]
EXAMPLES = Path(__file__).resolve().parent / "examples"


def example(name: str) -> Any:
    return json.loads((EXAMPLES / f"{name}.json").read_text(encoding="utf-8"))


def simulation_input() -> JsonObject:
    return {
        "cartography": example("cartography"),
        "plans": [example("trip-plan")],
        "config": example("experiment-config"),
    }


def analysis_input(plan: JsonObject, deliveries: list[JsonObject]) -> JsonObject:
    observations = [
        item["observation"]
        for item in deliveries
        if item["observation"]["trip_id"] == plan["trip_id"]
    ]
    return {"plan": plan, "observations": observations}


def demo_snapshot(
    scenario: JsonObject,
    plan: JsonObject,
    deliveries: list[JsonObject],
    analysis: JsonObject,
    validation: JsonObject,
) -> JsonObject:
    return {
        "schema_version": 1,
        "mode": "fixture",
        "cartography": scenario["cartography"],
        "plan": plan,
        "experiment": example("experiment-state") | {"config": scenario["config"]},
        "deliveries": deliveries,
        "analysis": analysis,
        "validation": validation,
    }


def web_example() -> JsonObject:
    return demo_snapshot(
        simulation_input(),
        example("trip-plan"),
        example("telemetry"),
        example("analysis-result"),
        example("validation-result"),
    )
