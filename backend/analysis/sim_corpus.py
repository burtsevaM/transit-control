"""Build the offline MATH pilot from calculated SIM runs."""

import argparse
import json
from datetime import datetime, timedelta
from hashlib import sha256
from pathlib import Path
from platform import python_version
from tempfile import TemporaryDirectory

from backend.simulation import simulate
from backend.simulation.__main__ import export, write_json
from contracts.fixtures import JsonObject

ROOT = Path(__file__).resolve().parents[2]
SURGUT = Path("data/simulation/surgut-input.json")
SYNTHETIC = Path("backend/analysis/examples/sim-corpus-geometries.json")
DEFAULT_OUTPUT = Path("data/generated/math-sim-corpus")


def stamp(at: datetime) -> str:
    return at.isoformat().replace("+00:00", "Z")


def synthetic_input(group: str, layout: JsonObject, catalog: JsonObject, config: JsonObject) -> JsonObject:
    nodes = layout["nodes"]
    edges = dict.fromkeys(
        (start, end)
        for kind in ("plan", "detour", "shortcut")
        for start, end in zip(layout[kind], layout[kind][1:])
    )
    cartography = {
        "city_id": group,
        "revision": f"{catalog['revision']}-{group}",
        "source": catalog["source"],
        "roads": [
            {"road_id": f"{group}:{start}-{end}", "from_node": start, "to_node": end,
             "coordinates": [nodes[start], nodes[end]]}
            for start, end in edges
        ],
        "buildings": [],
    }
    route = layout["plan"]
    origin = datetime.fromisoformat(config["model_start_at"]) + timedelta(minutes=10)
    plan_revision = "math-pilot-schedule-1"
    plan = {
        "trip_id": group, "route_id": group, "city_id": group, "revision": plan_revision,
        "road_ids": [f"{group}:{start}-{end}" for start, end in zip(route, route[1:])],
        "coordinates": [nodes[node] for node in route],
        "stops": [
            {"stop_id": node, "name": node, "position": nodes[node],
             "arrival_at": stamp(origin + timedelta(seconds=seconds)),
             "departure_at": stamp(origin + timedelta(seconds=seconds + 10))}
            for node, seconds in zip((route[0], layout["detour"][-1], route[-1]), (0, 160, 230))
        ],
    }
    return {"cartography": cartography, "plans": [plan], "config": config | {
        "inputs": config["inputs"] | {"cartography": cartography["revision"], "trip_plan": plan_revision},
    }}


def run_scenarios(group: str, base: JsonObject, detour: JsonObject, shortcut: JsonObject | None):
    first_stop, second_stop = base["plans"][0]["stops"][:2]
    first = datetime.fromisoformat(first_stop["arrival_at"])
    departure = datetime.fromisoformat(first_stop["departure_at"])

    def event(kind, start, end, **parameters):
        return {"kind": kind, "vehicle_id": "bus-01", "start_at": stamp(start),
                "end_at": stamp(end), "parameters": parameters}

    def request(variant, events):
        trip_id = f"{group}-{variant}"
        return base | {
            "plans": [base["plans"][0] | {"trip_id": trip_id}],
            "config": base["config"] | {"scenario": [
                row | {"parameters": row["parameters"] | {"trip_id": trip_id}} for row in events
            ]},
        }

    clean_request = request("detour", [detour])
    clean = simulate(clean_request)
    # The actual window can extend beyond the route change trigger window.
    spans = [row for row in clean["ground_truth"][0]["executed_events"] if row["kind"] == "route_deviation"]
    if not spans:
        raise ValueError(f"{group}: the detour did not execute")
    start = datetime.fromisoformat(spans[0]["start_at"])
    end = datetime.fromisoformat(spans[-1]["end_at"])
    midpoint = start + (end - start) / 2
    end += timedelta(seconds=1)

    variants = {
        "normal": [],
        "noise": [event("gps_noise", departure, datetime.fromisoformat(second_stop["arrival_at"]), sigma_m=8)],
        "repeat": [event("delivery_repeat", first, first + timedelta(seconds=1), seconds=3),
                   event("delivery_delay", departure, departure + timedelta(seconds=1), seconds=15)],
        "detour-partial": [detour, event("gps_loss", start, midpoint)],
        "detour-hidden": [detour, event("gps_loss", start, end), event("delivery_repeat", start, end, seconds=3)],
    }
    if shortcut:
        variants["shortcut"] = [shortcut]
    yield "detour", clean_request, clean
    for variant, events in variants.items():
        sim_input = request(variant, events)
        yield variant, sim_input, simulate(sim_input)


def build_corpus(output: Path) -> JsonObject:
    if output.exists():
        raise FileExistsError(f"Choose a new output directory: {output}")
    sources = {}
    for path in (SURGUT, SYNTHETIC):
        raw = (ROOT / path).read_bytes()
        sources[path] = (json.loads(raw), {"path": path.as_posix(), "sha256": sha256(raw).hexdigest()})
    surgut, catalog = (sources[path][0] for path in (SURGUT, SYNTHETIC))
    source_detour = next(row for row in surgut["config"]["scenario"] if row["kind"] == "route_deviation")
    config = surgut["config"] | {"vehicle_count": 1, "scenario": []}
    groups = {"surgut-outbound": (SURGUT, surgut | {"plans": surgut["plans"][:1], "config": config},
                                  source_detour, None)}
    for group, layout in catalog["groups"].items():
        base = synthetic_input(group, layout, catalog, config)
        first_stop, second_stop = base["plans"][0]["stops"][:2]
        manoeuvre = {"vehicle_id": "bus-01", "start_at": first_stop["departure_at"],
                     "end_at": second_stop["arrival_at"]}
        detour, shortcut = (
            manoeuvre | {"kind": kind, "parameters": {"leg_index": 0, "road_ids": [
                f"{group}:{start}-{end}" for start, end in zip(layout[path], layout[path][1:])
            ]}}
            for kind, path in (("route_deviation", "detour"), ("shortcut", "shortcut"))
        )
        groups[group] = SYNTHETIC, base, detour, shortcut

    manifest = {"version": 1, "python": python_version(), "mode": "computed",
                "sources": [source for _, source in sources.values()], "groups": [], "runs": []}
    totals = {"independent_geometries": len(groups), "trips": 0, "events": 0, "observations": 0, "deliveries": 0}
    output.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=output.parent) as temporary:
        directory = Path(temporary) / "corpus"
        for group, (source, base, detour, shortcut) in groups.items():
            plan = base["plans"][0]
            manifest["groups"].append({
                "scenario_group": group, "source_path": source.as_posix(),
                "source_trip_id": plan["trip_id"], "route_id": plan["route_id"],
                "cartography_source": base["cartography"]["source"],
            })
            for variant, request, result in run_scenarios(group, base, detour, shortcut):
                trip_id = request["plans"][0]["trip_id"]
                settings = request["config"]
                if result["mode"] != "computed":
                    raise ValueError(f"{trip_id}: expected a computed SIM run")
                truth = result["ground_truth"][0]
                executed = {row["kind"] for row in truth["executed_events"]}
                skipped = [index for index, row in enumerate(settings["scenario"]) if row["kind"] not in executed]
                if skipped != ([2] if variant == "detour-hidden" else []):
                    raise ValueError(f"{trip_id}: unexpected unexecuted scenario indices: {skipped}")

                run_dir = directory / group / variant
                export(run_dir, request, result)
                files = {}
                for key, name in (
                    ("simulation_input", "simulation-input.json"), ("plans", "plans.json"),
                    ("deliveries", "telemetry.ndjson"), ("analysis_input", "trip-01/analysis-input.json"),
                    ("qa_ground_truth", "trip-01/qa-ground-truth.json"),
                ):
                    file = run_dir / name
                    files[key] = {"path": file.relative_to(directory).as_posix(),
                                  "sha256": sha256(file.read_bytes()).hexdigest()}
                deliveries = result["deliveries"]
                counts = {"events": len(truth["executed_events"]), "deliveries": len(deliveries),
                          "observations": len({row["observation"]["observation_id"] for row in deliveries})}
                manifest["runs"].append({
                    "scenario_group": group, "variant": variant, "trip_id": trip_id,
                    "seed": settings["seed"], "model_start_at": settings["model_start_at"],
                    "model_end_at": truth["positions"][-1]["model_at"], "versions": settings["inputs"],
                    "plan_revision": plan["revision"], "counts": counts,
                    "unexecuted_scenario_indices": skipped, "files": files,
                })
                totals["trips"] += 1
                for key, count in counts.items():
                    totals[key] += count
        manifest["totals"] = totals
        write_json(directory / "manifest.json", manifest)
        directory.rename(output)
    return manifest


def main() -> None:
    parser = argparse.ArgumentParser(description="Export the computed SIM pilot for MATH and QA")
    parser.add_argument("--output-dir", type=Path, default=DEFAULT_OUTPUT, help="New corpus directory")
    args = parser.parse_args()
    try:
        manifest = build_corpus(args.output_dir)
    except (OSError, ValueError) as error:
        parser.exit(1, f"MATH corpus: {error}\n")
    print("mode=computed", *(f"{key}={count}" for key, count in manifest["totals"].items()))


if __name__ == "__main__":
    main()
