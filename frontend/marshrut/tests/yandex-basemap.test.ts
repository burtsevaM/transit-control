import assert from "node:assert/strict";
import test from "node:test";
import type { Map as MapboxMap } from "mapbox-gl";
import {
  addYandexBasemap,
  type Basemap,
} from "../components/yandex-basemap.ts";

test("Яндекс использует XYZ Mercator и возвращает Mapbox только после серии отказов", async () => {
  const listeners = new Map<string, (event: object) => void>();
  const options = new Map<string, unknown>([["show3dObjects", true]]);
  const removed: string[] = [];
  const providers: Basemap[] = [];
  let source: {
    tiles: string[];
    tileSize: number;
    maxzoom: number;
    scheme: string;
  };
  const map = {
    on: (event: string, listener: (event: object) => void) =>
      listeners.set(event, listener),
    off: (event: string) => listeners.delete(event),
    getConfig: () => Object.fromEntries(options),
    setConfigProperty: (_fragment: string, property: string, value: unknown) =>
      options.set(property, value),
    getTerrain: () => null,
    getStyle: () => ({ layers: [] }),
    getLights: () => [],
    setLights() {},
    addSource: (_id: string, specification: typeof source) => {
      source = specification;
    },
    addLayer() {},
    getSource: () => source,
    removeLayer: (id: string) => removed.push("layer:" + id),
    removeSource: (id: string) => removed.push("source:" + id),
  } as unknown as MapboxMap;
  addYandexBasemap(
    map,
    "key&value",
    (provider) => providers.push(provider),
    () => true,
  );

  const url = new URL(source!.tiles[0]);
  assert.equal(url.hostname, "tiles.api-maps.yandex.ru");
  assert.equal(url.searchParams.get("apikey"), "key&value");
  assert.equal(url.searchParams.get("projection"), "web_mercator");
  assert.equal(url.searchParams.get("x"), "{x}");
  assert.equal(url.searchParams.get("y"), "{y}");
  assert.equal(url.searchParams.get("z"), "{z}");
  assert.deepEqual(
    [source!.scheme, source!.tileSize, source!.maxzoom],
    ["xyz", 256, 20],
  );

  const fail = (key: string, sourceId = "yandex-tiles") =>
    listeners.get("error")?.({
      sourceId,
      error: new Error("403"),
      tile: { tileID: { key } },
    });
  fail("first");
  fail("first");
  fail("other-source", "routes");
  await Promise.resolve();
  assert.deepEqual(providers, []);

  listeners.get("sourcedata")?.({ sourceId: "yandex-tiles", coord: {} });
  await Promise.resolve();
  assert.deepEqual(providers, ["yandex"]);
  assert.equal(options.get("show3dObjects"), false);

  fail("second");
  fail("third");
  await Promise.resolve();
  assert.deepEqual(providers, ["yandex"]);
  fail("fourth");
  await Promise.resolve();
  assert.deepEqual(providers, ["yandex", "unavailable"]);
  assert.equal(options.get("show3dObjects"), true);
  assert.deepEqual(removed, ["layer:yandex-tiles", "source:yandex-tiles"]);
});
