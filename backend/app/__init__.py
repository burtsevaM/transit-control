"""BACK joins ports and exposes the foundation over local HTTP."""

from collections.abc import Callable

from backend.analysis import analyze_fixture
from backend.simulation import simulate_fixture
from contracts.fixtures import JsonObject, analysis_input, demo_snapshot, simulation_input
from validation import verify_fixture

Port = Callable[[JsonObject], JsonObject]


def assemble_demo(
    simulator: Port = simulate_fixture,
    analyzer: Port = analyze_fixture,
    verifier: Port = verify_fixture,
) -> JsonObject:
    scenario = simulation_input()
    simulation = simulator(scenario)
    observed = simulation["deliveries"]
    plan = scenario["plans"][0]
    analysis = analyzer(analysis_input(plan, observed))
    ground_truth = next(trip for trip in simulation["ground_truth"] if trip["trip_id"] == plan["trip_id"])
    validation = verifier({"ground_truth": ground_truth, "analysis": analysis})
    return demo_snapshot(scenario, plan, observed, analysis, validation)
