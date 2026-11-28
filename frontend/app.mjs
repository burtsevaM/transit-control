const utcTime = new Intl.DateTimeFormat("ru", {
  timeZone: "UTC", hour: "2-digit", minute: "2-digit", second: "2-digit",
});

function coordinatesToCanvas(coordinates, width, height) {
  const longitudes = coordinates.map(([longitude]) => longitude);
  const latitudes = coordinates.map(([, latitude]) => latitude);
  const west = Math.min(...longitudes);
  const east = Math.max(...longitudes);
  const south = Math.min(...latitudes);
  const north = Math.max(...latitudes);
  const longitudeScale = Math.cos(((north + south) / 2) * Math.PI / 180);
  const horizontal = (east - west) * longitudeScale;
  const vertical = north - south;
  const scale = Math.min(
    (width - 100) / Math.max(horizontal, Number.EPSILON),
    (height - 100) / Math.max(vertical, Number.EPSILON),
  );
  return ([longitude, latitude]) => [
    width / 2 + (longitude - (west + east) / 2) * longitudeScale * scale,
    height / 2 - (latitude - (south + north) / 2) * scale,
  ];
}

function drawMap(canvas, data, selected = null) {
  const context = canvas.getContext("2d");
  context.clearRect(0, 0, canvas.width, canvas.height);
  const {roads, buildings} = data.cartography ?? {roads: [], buildings: []};
  const computed = data.analysis.mode === "computed";
  const extent = [
    ...roads.flatMap(road => road.coordinates),
    ...buildings.flatMap(building => building.outline),
    ...data.plan.coordinates,
    ...data.plan.stops.map(stop => stop.position),
    ...(computed ? data.analysis.processed.flatMap(point => point.position ? [point.position] : []) : []),
  ];
  const project = coordinatesToCanvas(extent, canvas.width, canvas.height);

  function path(positions) {
    context.beginPath();
    positions.forEach((point, index) => {
      const [x, y] = project(point);
      if (index === 0) context.moveTo(x, y);
      else context.lineTo(x, y);
    });
  }

  function line(positions, color, width, dash = []) {
    path(positions);
    context.strokeStyle = color;
    context.lineWidth = width;
    context.lineCap = "round";
    context.lineJoin = "round";
    context.setLineDash(dash);
    context.stroke();
    context.setLineDash([]);
  }

  function dot(point, radius, fill, outline = fill) {
    context.beginPath();
    context.arc(...project(point), radius, 0, Math.PI * 2);
    context.fillStyle = fill;
    context.fill();
    context.strokeStyle = outline;
    context.lineWidth = 2;
    context.stroke();
  }

  for (const building of buildings) {
    path(building.outline);
    context.fillStyle = "#c8d7d4";
    context.fill();
  }
  for (const road of roads) line(road.coordinates, "#9aadc1", 8);
  line(data.plan.coordinates, "#205bd3", 5);

  if (computed) {
    const events = selected ? [selected] : data.analysis.events;
    const evidence = new Set(events.flatMap(event => event.evidence_ids));
    let previous = null;
    for (const point of data.analysis.processed) {
      if (point.quality === "unknown") {
        previous = null;
        continue;
      }
      if (previous) {
        const estimated = previous.quality === "estimated" || point.quality === "estimated";
        const deviation = !estimated && events.some(event =>
          Date.parse(previous.model_at) >= Date.parse(event.start_at) &&
          Date.parse(point.model_at) <= Date.parse(event.end_at)
        );
        const color = estimated ? "#6b5189" : deviation ? "#b92a42" : "#127661";
        line([previous.position, point.position], color, 3, estimated ? [6, 5] : []);
      }
      previous = point;
    }
    for (const point of data.analysis.processed) {
      if (evidence.has(point.observation_id)) {
        dot(point.position, selected ? 7 : 5, "#b92a42", "#ffffff");
      } else if (point.quality === "estimated") {
        dot(point.position, 4, "#ffffff", "#6b5189");
      } else if (point.quality === "observed") {
        dot(point.position, 3, "#127661");
      }
    }
  } else {
    drawFixtureTrack(data, line, dot);
  }

  for (const stop of data.plan.stops) dot(stop.position, 7, "#ffffff", "#162742");
}

function drawFixtureTrack(data, line, dot) {
  const observations = data.deliveries.map(item => item.observation)
    .sort((first, second) => Date.parse(first.measured_at) - Date.parse(second.measured_at));
  const evidence = new Set(data.analysis.events.flatMap(event => event.evidence_ids));
  const previousByTrip = new Map();
  for (const point of observations) {
    const previous = previousByTrip.get(point.trip_id);
    const permittedGap = data.experiment.config.sample_interval_s * 1000;
    if (previous && Date.parse(point.measured_at) - Date.parse(previous.measured_at) <= permittedGap) {
      line([previous.position, point.position], "#127661", 3);
    }
    previousByTrip.set(point.trip_id, point);
    const color = evidence.has(point.observation_id) ? "#b92a42" : "#127661";
    dot(point.position, 5, color);
  }
}

function setText(id, value) {
  document.getElementById(id).textContent = value;
}

function time(value) {
  return utcTime.format(new Date(value));
}

function showAssessment(assessment) {
  setText("verdict", assessment.verdict === "pass" ? "Зачёт" : "Незачёт");
  document.getElementById("verdict").dataset.verdict = assessment.verdict;
  setText("reason", assessment.reasons.join(" "));
}

async function readJson(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

function showStops(plan, assessment) {
  const labels = {visited: "Посещение подтверждено", missed: "Пропуск подтверждён", unknown: "Неизвестно"};
  for (const [index, visit] of assessment.stops.entries()) {
    const row = document.getElementById("stops").insertRow();
    const stop = document.createElement("th");
    stop.scope = "row";
    stop.textContent = plan.stops[index].name;
    row.append(stop);
    for (const value of [visit.planned_at, visit.actual_at]) {
      const cell = row.insertCell();
      if (value === null) {
        cell.textContent = "—";
      } else {
        const timestamp = document.createElement("time");
        timestamp.dateTime = value;
        timestamp.title = value;
        timestamp.textContent = time(value);
        cell.append(timestamp);
      }
    }
    row.insertCell().textContent = labels[visit.status];
  }
}

function showEvents(data) {
  const list = document.getElementById("events");
  if (data.analysis.events.length === 0) {
    const item = document.createElement("li");
    item.textContent = "Подтверждённых сходов нет.";
    list.append(item);
    return;
  }

  for (const event of data.analysis.events) {
    const item = document.createElement("li");
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = `${time(event.start_at)}–${time(event.end_at)} UTC · ${event.duration_s} с · ${event.max_distance_m.toLocaleString("ru")} м`;
    button.setAttribute("aria-pressed", "false");
    button.setAttribute("aria-controls", "map");
    button.addEventListener("click", () => {
      const selected = button.getAttribute("aria-pressed") === "false";
      for (const control of list.querySelectorAll("button")) control.setAttribute("aria-pressed", "false");
      button.setAttribute("aria-pressed", String(selected));
      drawMap(document.getElementById("map"), data, selected ? event : null);
    });

    const details = document.createElement("details");
    const summary = document.createElement("summary");
    summary.textContent = "Доказательства GPS";
    const ids = document.createElement("p");
    ids.textContent = `Событие ${event.event_id}. Участок ${event.route_part_id}. Измерения ${event.evidence_ids.join(", ")}.`;
    details.append(summary, ids);
    item.append(button, details);
    list.append(item);
  }
}

async function showSavedTrip() {
  setText("load-status", "Загружаем сохранённый рейс…");
  setText("mode", "Вычисляемый анализ · computed");
  const modeLink = document.getElementById("mode-link");
  modeLink.href = "./";
  modeLink.textContent = "Учебный пример";
  document.getElementById("report-nav").hidden = false;

  const api = "./api/v1/saved-trips";
  const trips = await readJson(api);
  const tripId = new URLSearchParams(location.search).get("trip") ?? trips[0];
  const picker = document.getElementById("trip-select");
  for (const id of trips) picker.add(new Option(id, id));
  if (trips.includes(tripId)) picker.value = tripId;
  document.getElementById("trip-picker").hidden = false;

  const tripApi = `${api}/${encodeURIComponent(tripId)}`;
  const [input, analysis] = await Promise.all([
    readJson(`${tripApi}/input`), readJson(`${tripApi}/analysis`),
  ]);
  const {plan} = input;
  const {assessment, processed} = analysis;
  if (analysis.mode !== "computed" || plan.trip_id !== tripId || assessment.trip_id !== tripId) {
    throw new Error("Unexpected saved trip");
  }
  setText("page-heading", "Отчёт по рейсу");
  setText("results-heading", "Результат анализа");
  setText("scenario", `${assessment.vehicle_id} · ${tripId}`);
  document.getElementById("fixture-metadata").hidden = true;
  document.getElementById("fixture-validation").hidden = true;
  document.getElementById("report-metadata").hidden = false;
  document.getElementById("stops-panel").hidden = false;
  document.getElementById("estimated-legend").hidden = !processed.some(point => point.quality === "estimated");

  showAssessment(assessment);
  const visited = assessment.stops.filter(stop => stop.status === "visited").length;
  const coverage = assessment.stop_coverage.toLocaleString("ru", {style: "percent", maximumFractionDigits: 1});
  setText("stop-coverage", `${visited}/${assessment.stops.length} · ${coverage}`);
  const quality = {sufficient: "Достаточно данных", partial: "Неполные данные", insufficient: "Недостаточно данных"};
  setText("data-quality", quality[assessment.data_quality]);
  setText("rules-revision", assessment.rules_revision);

  const gaps = processed.flatMap((point, index) => {
    if (point.quality !== "unknown") return [];
    const left = processed[index - 1];
    const right = processed[index + 1];
    return left?.quality === "observed" && right?.quality === "observed"
      ? [`Неизвестный участок ${time(left.model_at)}–${time(right.model_at)} UTC.`]
      : ["Недостаточно наблюдений, чтобы показать участок трека."];
  });
  setText("map-caption", gaps.join(" ") || "Показаны доступные измерения GPS.");
  const data = {plan, analysis};
  showEvents(data);
  showStops(plan, assessment);
  setText("snapshot", JSON.stringify({input, analysis}, null, 2));
  drawMap(document.getElementById("map"), data);
}

async function showFixture() {
  const response = await fetch("./demo.json");
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const data = await response.json();
  if (data.schema_version !== 1 || data.mode !== "fixture") throw new Error("Unexpected snapshot");
  if (response.headers.get("X-Transit-Mode") === "fixture") {
    document.getElementById("report-nav").hidden = false;
  }

  const {assessment, events, processed} = data.analysis;
  setText("scenario", `${assessment.vehicle_id} · ${data.plan.trip_id} · ${data.cartography.source}`);
  setText("replay-key", data.experiment.replay_key ?? "—");
  setText("model-time", `${time(data.experiment.model_at)} UTC`);
  showAssessment(assessment);
  setText("validation", data.validation.findings.join(" "));
  setText("map-caption", processed.some(point => point.quality === "unknown")
    ? "На участке без GPS линия трека прерывается."
    : "Показаны доступные измерения GPS.");
  for (const event of events) {
    const item = document.createElement("li");
    item.textContent = `Сход · ${event.duration_s} с · ${event.max_distance_m.toLocaleString("ru")} м`;
    document.getElementById("events").append(item);
  }
  setText("snapshot", JSON.stringify(data, null, 2));
  drawMap(document.getElementById("map"), data);
}

const savedReport = location.pathname.endsWith("/saved-trips");
try {
  if (savedReport) await showSavedTrip();
  else await showFixture();
  document.getElementById("preview").hidden = false;
  document.getElementById("load-status").hidden = true;
} catch (error) {
  setText("load-status", savedReport
    ? "Отчёт не загрузился. Выберите доступный рейс и откройте его снова."
    : "Пример не загрузился. Соберите страницу и откройте её через локальный HTTP-сервер.");
  console.error(error);
}
