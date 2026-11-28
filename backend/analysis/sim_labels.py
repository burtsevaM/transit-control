"""Build offline supervision and fixed group splits for the computed SIM corpus."""

import argparse
import json
from collections import Counter, defaultdict
from datetime import UTC, datetime, timedelta
from hashlib import sha256
from itertools import chain
from pathlib import Path
from tempfile import TemporaryDirectory

from jsonschema import ValidationError
from shapely import LineString

from backend.analysis.gps_quality import METHOD_REVISION, prepare_observations
from backend.analysis.sim_corpus import DEFAULT_OUTPUT as CORPUS, ROOT
from backend.simulation.__main__ import write_json
from backend.simulation.geometry import road_index, road_path
from backend.simulation.scenario import ROUTE_KINDS
from contracts.fixtures import JsonObject

SPLITS = ("train", "validation", "test")
DEFAULT_SPLITS = ROOT / "backend/analysis/examples/sim-corpus-splits.json"
DEFAULT_OUTPUT = Path("data/generated/math-sim-labels")
LABEL_REVISION = "sim-labels-1"
DISTANCE_M = {"route_deviation": 150, "shortcut": 1}
GPS_SETTINGS = {"gap_after_s": 15, "max_interpolation_s": 30, "max_speed_kmh": 100}


def instant(value: str) -> datetime:
    at = datetime.fromisoformat(value.upper())
    if at.tzinfo is None:
        raise ValueError(f"Expected a timezone in {value}")
    return at.astimezone(UTC)


def interval(record: JsonObject) -> tuple[datetime, datetime]:
    return instant(record["start_at"]), instant(record["end_at"])


def assign_groups(config: JsonObject, groups: set[str]) -> dict[str, str]:
    if config.get("version") != 1 or set(config) != {"version", *SPLITS}:
        raise ValueError("Expected a v1 split config with train, validation and test")
    assigned = {}
    for split in SPLITS:
        members = config[split]
        if not isinstance(members, list) or not members:
            raise ValueError(f"{split}: expected a non-empty list of scenario groups")
        for group in members:
            if not isinstance(group, str) or group not in groups:
                raise ValueError(f"{split}: unknown scenario group {group!r}")
            if group in assigned:
                raise ValueError(f"Repeated scenario group {group}: {assigned[group]} and {split}")
            assigned[group] = split
    if assigned.keys() != groups:
        raise ValueError(f"Missing scenario groups: {', '.join(sorted(groups - assigned.keys()))}")
    return assigned


def label_trip(
    request: JsonObject, truth: JsonObject, *,
    clock: tuple[datetime, timedelta] | None = None,
) -> JsonObject:
    trip_id = request["plan"]["trip_id"]
    if trip_id != truth["trip_id"]:
        raise ValueError("Analysis input and ground truth must have the same trip_id")

    quality = prepare_observations(request, **GPS_SETTINGS)
    distances = {
        row["observation_id"]: row["distance_to_route_m"]
        for row in quality["processed"] if row["quality"] == "observed"
    }
    suspect_times = {at for gap in quality["gaps"] if gap["reason"] == "implausible_transition"
                     for at in interval(gap)}
    samples = {}
    for point in sorted(request["observations"], key=lambda row: (instant(row["measured_at"]), row["measured_at"])):
        samples.setdefault(point["observation_id"], point)

    episodes = []
    for event in truth["executed_events"]:
        if event["kind"] not in ROUTE_KINDS:
            continue
        start, end = interval(event)
        if end <= start:
            raise ValueError(f"{trip_id}: invalid physical event interval")
        episodes.append((start, end, event["kind"]))
    episodes.sort()

    rows = []
    hits = [Counter() for _ in episodes]
    captured = {instant(point["measured_at"]) for point in request["observations"]}
    for observation_id, point in sorted(samples.items(), key=lambda item: (instant(item[1]["measured_at"]), item[0])):
        at = instant(point["measured_at"])
        active = [(index, kind) for index, (start, end, kind) in enumerate(episodes) if start <= at < end]
        reason = quality["excluded"].get(observation_id)
        if at in suspect_times and reason is None:
            reason = "implausible_transition"
        supported = []
        if reason is None:
            # SIM's nominal coordinates are sufficiently accurate even without a reported accuracy.
            lower_m = distances[observation_id] - (point["accuracy_m"] or 0)
            supported = [index for index, kind in active if lower_m > DISTANCE_M[kind]]
            if active and not supported:
                reason = "ambiguous_event_position"

        label = None if reason is not None else int(bool(supported))
        row = {"observation_id": observation_id, "measured_at": at.isoformat(), "label": label, "mask": label is None}
        if reason is not None:
            row["reason"] = reason
        rows.append(row)
        for index, _ in active:
            hits[index]["positive" if index in supported else "masked"] += 1

    coverage = []
    for (start, end, kind), counts in zip(episodes, hits, strict=True):
        missing = []
        if clock is not None:
            epoch, step = clock
            tick = start + (epoch - start) % step
            while tick < end:
                if tick not in captured:
                    missing.append(tick.isoformat())
                tick += step
        if not counts["positive"]:
            visibility = "ambiguous" if any(start <= at < end for at in captured) else "hidden"
        else:
            interrupted = missing or any(
                max(start, gap_start) < min(end, gap_end)
                for gap_start, gap_end in map(interval, quality["gaps"])
            )
            visibility = "partial" if interrupted else "observed"
        coverage.append({
            "kind": kind, "start_at": start.isoformat(), "end_at": end.isoformat(), "visibility": visibility,
            "positive": counts["positive"], "masked": counts["masked"], "missing_sample_times": missing,
        })

    return {"label_revision": LABEL_REVISION, "trip_id": trip_id,
            "observations": rows, "gaps": quality["gaps"], "events": coverage}


def checked_bytes(root: Path, entry: JsonObject) -> bytes:
    path = (root / entry["path"]).resolve()
    if not path.is_relative_to(root):
        raise ValueError(f"Corpus path outside its root: {entry['path']}")
    data = path.read_bytes()
    if sha256(data).hexdigest() != entry["sha256"]:
        raise ValueError(f"Corpus checksum mismatch: {entry['path']}")
    return data


def checked_file(root: Path, entry: JsonObject) -> JsonObject:
    return json.loads(checked_bytes(root, entry))


def build_labels(corpus_path: Path, split_path: Path, output: Path) -> JsonObject:
    if output.exists():
        raise FileExistsError(f"Choose a new output directory: {output}")
    corpus_path = corpus_path.resolve()
    source = corpus_path.read_bytes()
    corpus = json.loads(source)
    if corpus.get("version") != 1 or corpus.get("mode") != "computed":
        raise ValueError("Expected a computed v1 SIM corpus manifest")
    groups = {row["scenario_group"] for row in corpus["groups"]}
    if len(groups) != len(corpus["groups"]) or groups != {row["scenario_group"] for row in corpus["runs"]}:
        raise ValueError("Corpus groups must match its run groups")
    splits_bytes = split_path.read_bytes()
    assigned = assign_groups(json.loads(splits_bytes), groups)
    totals = {
        split: Counter(groups=sum(value == split for value in assigned.values()), trips=0, events=0,
                       observed_events=0, partial_events=0, hidden_events=0, ambiguous_events=0,
                       positive=0, negative=0, masked=0, missing_event_ticks=0)
        for split in SPLITS
    }
    manifest = {
        "version": 1, "label_revision": LABEL_REVISION,
        "corpus_manifest_sha256": sha256(source).hexdigest(),
        "split_config_sha256": sha256(splits_bytes).hexdigest(),
        "settings": {"distance_m": DISTANCE_M, "gps_revision": METHOD_REVISION, "gps": GPS_SETTINGS},
        "splits": {split: sorted(group for group in assigned if assigned[group] == split) for split in SPLITS},
        "runs": [], "counts": totals,
    }
    trips = set()
    geometries = defaultdict(dict)
    output.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=output.parent) as workspace:
        directory = Path(workspace) / "labels"
        directory.mkdir()
        for index, run in enumerate(corpus["runs"], 1):
            group, trip_id = run["scenario_group"], run["trip_id"]
            if trip_id in trips:
                raise ValueError(f"Repeated trip_id in corpus: {trip_id}")
            trips.add(trip_id)

            files = run["files"]
            request, truth, simulation = (
                checked_file(corpus_path.parent, files[key])
                for key in ("analysis_input", "qa_ground_truth", "simulation_input")
            )
            plan = request["plan"]
            if plan["trip_id"] != trip_id or simulation["plans"] != [plan]:
                raise ValueError(f"Plans do not match corpus run {trip_id}")
            config = simulation["config"]
            roads = road_index(simulation["cartography"])
            alternatives = (road_path(roads, event["parameters"]["road_ids"]).points
                            for event in truth["executed_events"] if event["kind"] in ROUTE_KINDS)
            for coordinates in chain([plan["coordinates"]], alternatives):
                line = LineString(coordinates)
                candidates = geometries[line.bounds]
                for candidate, owner in candidates.items():
                    if owner != group and line.equals(candidate):
                        raise ValueError(f"One road geometry appears in groups {owner} and {group}")
                candidates[line] = group

            step = timedelta(seconds=config["sample_interval_s"])
            if step <= timedelta(0):
                raise ValueError(f"{trip_id}: non-positive SIM sampling interval")
            labels = label_trip(request, truth, clock=(instant(config["model_start_at"]), step))
            path = directory / f"trip-{index:02d}.json"
            write_json(path, labels)

            split = assigned[group]
            counts = totals[split]
            counts["trips"] += 1
            counts.update("masked" if row["mask"] else ("positive" if row["label"] else "negative")
                          for row in labels["observations"])
            counts["events"] += len(labels["events"])
            for event in labels["events"]:
                counts[f"{event['visibility']}_events"] += 1
                counts["missing_event_ticks"] += len(event["missing_sample_times"])
            manifest["runs"].append({
                "trip_id": trip_id, "variant": run["variant"], "scenario_group": group, "split": split,
                "analysis_input": files["analysis_input"], "qa_ground_truth": files["qa_ground_truth"],
                "simulation_input": files["simulation_input"],
                "labels": {"path": path.name, "sha256": sha256(path.read_bytes()).hexdigest()},
            })
        for split, counts in totals.items():
            if not counts["positive"] or not counts["negative"]:
                raise ValueError(f"{split}: expected both label classes on usable observations")
        write_json(directory / "manifest.json", manifest)
        directory.rename(output)
    return manifest


def main() -> None:
    parser = argparse.ArgumentParser(description="Label the computed SIM pilot and freeze its split by scenario group")
    parser.add_argument("--corpus-manifest", type=Path, default=CORPUS / "manifest.json")
    parser.add_argument("--split-config", type=Path, default=DEFAULT_SPLITS)
    parser.add_argument("--output-dir", type=Path, default=DEFAULT_OUTPUT, help="New labels directory")
    args = parser.parse_args()
    try:
        manifest = build_labels(args.corpus_manifest, args.split_config, args.output_dir)
    except (OSError, ValueError, TypeError, KeyError, ValidationError) as error:
        parser.exit(1, f"MATH labels: {error}\n")
    for split, counts in manifest["counts"].items():
        print(split, *(f"{key}={count}" for key, count in counts.items()))


if __name__ == "__main__":
    main()
