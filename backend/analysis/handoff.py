"""Package two saved SIM trips for the computed MATH port and independent QA."""

import argparse
import json
from datetime import timedelta
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory

from jsonschema import ValidationError

from backend.analysis import analyze
from backend.analysis.gps_quality import _INPUT, _SCHEMA
from backend.analysis.ml_heldout import MATH_OPTIONS, _entry, _reference_settings
from backend.analysis.sim_corpus import DEFAULT_OUTPUT as CORPUS
from backend.analysis.sim_labels import checked_bytes, checked_file, instant, label_trip
from backend.analysis.verdict import analyze_trip
from backend.simulation.__main__ import write_json
from contracts.fixtures import analysis_input

DEFAULT_OUTPUT = Path("data/generated/math-handoff")
VARIANTS = ("detour", "detour-hidden")
_TELEMETRY = _INPUT.evolve(schema=_SCHEMA | {"$ref": "#/$defs/Telemetry"})
_FILES = {
    "simulation_input": "simulation-input.json",
    "plans": "plans.json",
    "deliveries": "telemetry.ndjson",
    "analysis_input": "analysis-input.json",
}


def _saved_input(root, files, model_start_at, model_end_at):
    simulation, plans, request = (
        checked_file(root, files[key]) for key in ("simulation_input", "plans", "analysis_input")
    )
    packets = [json.loads(line) for line in checked_bytes(root, files["deliveries"]).splitlines()]
    _TELEMETRY.validate(packets)
    plan, = plans
    times = [instant(packet["received_at"]) for packet in packets]
    if (not packets or times != sorted(times)
            or not instant(model_start_at) <= times[0] <= times[-1] <= instant(model_end_at)
            or any(instant(packet["observation"]["measured_at"]) > at
                   or packet["observation"]["trip_id"] != plan["trip_id"]
                   for at, packet in zip(times, packets, strict=True))):
        raise ValueError("Expected a chronologically ordered delivery log for the saved trip and model window")
    if plans != simulation["plans"] or request != analysis_input(plan, packets):
        raise ValueError("Saved SIM input, plans, deliveries and AnalysisInput disagree")
    return simulation, request


def build_handoff(corpus_path: Path, output: Path):
    if output.exists():
        raise FileExistsError(f"Choose a new output directory: {output}")
    corpus_path = corpus_path.resolve()
    raw = corpus_path.read_bytes()
    corpus = json.loads(raw)
    if corpus.get("version") != 1 or corpus.get("mode") != "computed":
        raise ValueError("Expected a computed v1 SIM corpus manifest")

    manifest = {
        "version": 1, "mode": "computed", "contract": "foundation-v1", "method": "math",
        "corpus_manifest_sha256": sha256(raw).hexdigest(), "runs": [],
    }
    output.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=output.parent) as temporary:
        stage = Path(temporary).resolve() / "handoff"
        for variant in VARIANTS:
            run, = (row for row in corpus["runs"]
                    if row["scenario_group"] == "hairpin" and row["variant"] == variant)
            source, start, end = run["files"], run["model_start_at"], run["model_end_at"]
            case = stage / variant
            case.mkdir(parents=True)
            files = {}
            for key, name in _FILES.items():
                path = case / name
                path.write_bytes(checked_bytes(corpus_path.parent, source[key]))
                files[key] = _entry(stage, path)

            simulation, request = _saved_input(stage, files, start, end)
            config, plan = simulation["config"], request["plan"]
            if config["model_start_at"] != start:
                raise ValueError("Saved SIM input and corpus model start disagree")
            details = analyze_trip(request, **MATH_OPTIONS)
            settings = _reference_settings(details)
            result_path = case / "analysis-result.json"
            write_json(result_path, details["analysis"])
            files["analysis_result"] = _entry(stage, result_path)
            manifest["runs"].append({
                "variant": variant, "trip_id": plan["trip_id"], "plan_revision": plan["revision"],
                "seed": config["seed"], "model_start_at": start, "model_end_at": end,
                "simulation_input_versions": config["inputs"], "method_settings": settings, "files": files,
            })

            truth_bytes = checked_bytes(corpus_path.parent, source["qa_ground_truth"])
            qa = stage / "qa-inputs" / variant
            qa.mkdir(parents=True)
            (qa / "ground-truth.json").write_bytes(truth_bytes)
            clock = instant(start), timedelta(seconds=config["sample_interval_s"])
            write_json(qa / "labels.json", label_trip(request, json.loads(truth_bytes), clock=clock))

        write_json(stage / "manifest.json", manifest)
        replay_handoff(stage)
        stage.rename(output)
    return manifest


def replay_handoff(bundle: Path):
    """Recompute and verify the saved outputs through the same port BACK uses."""
    root = bundle.resolve()
    manifest = json.loads((root / "manifest.json").read_bytes())
    if (manifest.get("version"), manifest.get("mode"), manifest.get("contract"), manifest.get("method")) != (
        1, "computed", "foundation-v1", "math",
    ):
        raise ValueError("Expected a computed MATH handoff for foundation-v1")
    if tuple(run["variant"] for run in manifest["runs"]) != VARIANTS:
        raise ValueError("Expected both handoff scenarios in the manifest")
    results = {}
    for run in manifest["runs"]:
        files = run["files"]
        simulation, request = _saved_input(root, files, run["model_start_at"], run["model_end_at"])
        config, plan = simulation["config"], request["plan"]
        if (run["trip_id"], run["plan_revision"], run["seed"], run["model_start_at"],
                run["simulation_input_versions"]) != (
            plan["trip_id"], plan["revision"], config["seed"], config["model_start_at"], config["inputs"],
        ):
            raise ValueError("Saved SIM provenance and manifest disagree")
        settings = run["method_settings"]
        options = settings["route"]["settings"]["deviation_settings"]
        computed = analyze(request, deviation_settings=options)
        if computed != checked_file(root, files["analysis_result"]):
            raise ValueError(f"{run['trip_id']}: computed result differs from the saved v1 output")
        if _reference_settings(analyze_trip(request, deviation_settings=options)) != settings:
            raise ValueError(f"{run['trip_id']}: effective settings or method revisions changed")
        results[run["variant"]] = computed
    return results


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--corpus-manifest", type=Path, default=CORPUS / "manifest.json")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--output-dir", type=Path)
    mode.add_argument("--replay", type=Path, metavar="BUNDLE")
    args = parser.parse_args()
    try:
        if args.replay:
            results = replay_handoff(args.replay)
            for variant, result in results.items():
                print(f"{variant}: mode={result['mode']} events={len(result['events'])} "
                      f"verdict={result['assessment']['verdict']}")
        else:
            output = args.output_dir or DEFAULT_OUTPUT
            manifest = build_handoff(args.corpus_manifest, output)
            print(f"mode={manifest['mode']} runs={len(manifest['runs'])} output={output}")
    except (OSError, KeyError, TypeError, ValueError, ValidationError) as error:
        parser.exit(1, f"MATH handoff: {error}\n")


if __name__ == "__main__":
    main()
