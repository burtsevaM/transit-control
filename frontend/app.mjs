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

function drawMap(canvas, data) {
  const context = canvas.getContext("2d");
  const {roads, buildings} = data.cartography;
  const extent = [
    ...roads.flatMap(road => road.coordinates),
    ...buildings.flatMap(building => building.outline),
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

  function line(positions, color, width) {
    path(positions);
    context.strokeStyle = color;
    context.lineWidth = width;
    context.lineCap = "round";
    context.lineJoin = "round";
    context.stroke();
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

  for (const stop of data.plan.stops) dot(stop.position, 7, "#ffffff", "#162742");
}

function setText(id, value) {
  document.getElementById(id).textContent = value;
}

try {
  const response = await fetch("./demo.json");
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const data = await response.json();
  if (data.schema_version !== 1 || data.mode !== "fixture") throw new Error("Unexpected snapshot");

  const {assessment, events, processed} = data.analysis;
  setText("scenario", `${assessment.vehicle_id} · ${data.plan.trip_id} · ${data.cartography.source}`);
  setText("replay-key", data.experiment.replay_key ?? "—");
  setText("model-time", `${utcTime.format(new Date(data.experiment.model_at))} UTC`);
  setText("verdict", assessment.verdict === "pass" ? "Зачёт" : "Незачёт");
  setText("reason", assessment.reasons.join(" "));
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
  document.getElementById("preview").hidden = false;
  document.getElementById("load-status").hidden = true;
} catch (error) {
  setText("load-status", "Пример не загрузился. Соберите страницу и откройте её через локальный HTTP-сервер.");
  console.error(error);
}
