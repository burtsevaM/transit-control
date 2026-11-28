import json

from backend.simulation import simulate
from contracts.fixtures import simulation_input

print(json.dumps(simulate(simulation_input()), ensure_ascii=False, indent=2))
