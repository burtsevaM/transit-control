"""SIM owns the SimulationInput → SimulationResult port."""

from contracts.fixtures import JsonObject, example, simulation_input


def simulate_fixture(request: JsonObject) -> JsonObject:
    """Serve the agreed fixture until the simulation engine is implemented."""
    if request != simulation_input():
        raise NotImplementedError("SIM currently supports only the shared fixture")

    return {
        "mode": "fixture",
        "deliveries": example("telemetry"),
        "ground_truth": [example("ground-truth")],
    }


simulate = simulate_fixture
