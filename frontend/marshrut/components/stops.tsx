"use client";

import { BusFront, LocateFixed } from "lucide-react";
import { useMemo, useState } from "react";
import type { SimRouteGeometry } from "@/lib/sim-types";
import { PRESENTATION_BUFFER_S } from "@/lib/sim-adapter";
import { displayTime, meters, type Coordinate } from "@/lib/telemetry";
import { MapPanel } from "./panels";
import { useSession } from "./session";

export type MapStop = {
  id: string;
  name: string;
  position: Coordinate;
  routes: { routeId: string; stopId: string }[];
};

export function collectStops(routes: SimRouteGeometry[]) {
  const result: MapStop[] = [];
  for (const route of routes) {
    for (const stop of route.stops) {
      const name = stop.name.replace(/\s*\((?:старт|финиш)\)$/i, "");
      const ref = { routeId: route.route_id, stopId: stop.stop_id };
      const existing = result.find((entry) => meters(entry.position, stop.position) < 9 &&
        (entry.name === name || entry.routes.some(({ stopId }) => stopId === stop.stop_id)));
      if (!existing) {
        result.push({ id: String(result.length), name, position: stop.position, routes: [ref] });
      } else if (!existing.routes.some(({ routeId, stopId }) => routeId === ref.routeId && stopId === ref.stopId)) {
        existing.routes.push(ref);
      }
    }
  }
  return result;
}

export function StopPanel({ stops, selected, onChoose }: {
  stops: MapStop[];
  selected: MapStop | undefined;
  onChoose: (stop: MapStop | undefined) => void;
}) {
  const { simBundle, cursor, run, setSelected, setTransport } = useSession();
  const [query, setQuery] = useState("");
  const choices = stops.filter((stop) => stop.name.toLocaleLowerCase("ru").includes(query.trim().toLocaleLowerCase("ru")));
  const routes = simBundle?.routes.filter((route) => selected?.routes.some(({ routeId }) => routeId === route.route_id));
  const visits = useMemo(() => {
    if (!selected || !simBundle) return [];
    return simBundle.buses.flatMap((trip) => trip.math.stops.flatMap((stop, index) =>
      selected.routes.some(({ routeId, stopId }) => routeId === trip.route_id && stopId === stop.stop_id)
        ? [{ trip, stop, index, planned: Date.parse(stop.planned_at) }] : []));
  }, [selected, simBundle]);
  const now = (run.start ?? 0) + Math.floor(cursor) * 1000;
  const times = visits.map((visit) => ({
    ...visit,
    actual: visit.stop.actual_at !== null && visit.stop.available_s <= cursor ? Date.parse(visit.stop.actual_at) : null,
    missed: visit.stop.status === "missed" && visit.stop.available_s <= cursor,
  }));
  const arrivals = times.filter(({ planned, actual, missed }) => planned >= now && actual === null && !missed)
    .sort((a, b) => a.planned - b.planned).slice(0, 4);
  const recent = times.filter(({ actual, missed }) => actual !== null || missed)
    .sort((a, b) => (b.actual ?? b.planned) - (a.actual ?? a.planned)).slice(0, 2);

  function showBus(id: string, at: number | null) {
    setSelected(id);
    if (at !== null && run.start !== undefined) {
      setTransport({ seconds: Math.max(0, (at - run.start) / 1000 + PRESENTATION_BUFFER_S), playing: false });
    }
  }
  return <MapPanel id="stops">
    {selected ? <div className="stop-card">
      <div className="stop-title"><BusFront size={22} aria-hidden="true" /><h3>{selected.name}</h3></div>
      <ul className="stop-routes">
        {routes?.map((route) => <li key={route.route_id}>
          <span className="stop-route-dot" style={{ backgroundColor: route.color }} aria-hidden="true" />{route.label}
        </li>)}
      </ul>
      {arrivals.length > 0 && <h4>Ближайшие по расписанию</h4>}
      {arrivals.map(({ trip, planned, index }) => (
        <div className="stop-visit" key={trip.trip_id + ":" + index}>
          <button className="text-button" onClick={() => showBus(trip.vehicle_id, null)}>{trip.route_label} · {trip.vehicle_id}</button>
          <span>{displayTime(planned).slice(0, 5)} <small>план</small></span>
        </div>
      ))}
      {recent.length > 0 && <h4>Последние отметки</h4>}
      {recent.map(({ trip, actual, missed, index }) => (
        <div className="stop-visit" key={trip.trip_id + ":" + index}>
          <button className="text-button" onClick={() => showBus(trip.vehicle_id, actual)}>{trip.route_label} · {trip.vehicle_id}</button>
          <span>{missed ? <small className="danger">Пропущена</small> : <>
            {displayTime(actual!).slice(0, 5)} <small>факт</small></>}</span>
        </div>
      ))}
      {!arrivals.length && !recent.length && <p className="muted">Для этого момента отметок о прибытии нет.</p>}
      <button className="secondary full" onClick={() => onChoose(undefined)}>Все остановки</button>
    </div> : <div className="stop-list">
      <label className="dialog-field">
        <span>Название остановки</span>
        <input type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Найти на карте" />
      </label>
      {choices.map((stop) => <button type="button" key={stop.id} className="stop-list-row" onClick={() => onChoose(stop)}>
        <span>{stop.name}</span><LocateFixed size={16} aria-hidden="true" />
      </button>)}
      {!choices.length && <p className="muted">Остановки не найдены.</p>}
    </div>}
  </MapPanel>;
}
