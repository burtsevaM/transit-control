import json

from backend.analysis import analyze
from contracts.fixtures import analysis_input, example

request = analysis_input(example("trip-plan"), example("telemetry"))
print(json.dumps(analyze(request), ensure_ascii=False, indent=2))
