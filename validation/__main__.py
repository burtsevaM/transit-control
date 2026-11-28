import json

from contracts.fixtures import example
from validation import control_expectation, verify

request = {"ground_truth": example("ground-truth"), "analysis": example("analysis-result")}
result = {"expectation": control_expectation(), "result": verify(request)}
print(json.dumps(result, ensure_ascii=False, indent=2))
