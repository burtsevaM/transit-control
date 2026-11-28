import type {
  LightsSpecification,
  Map as MapboxMap,
  MapSourceDataEvent,
} from "mapbox-gl";

const id = "yandex-tiles";
const standardOptions = [
  "show3dObjects",
  "showPlaceLabels",
  "showRoadLabels",
  "showPointOfInterestLabels",
  "showTransitLabels",
  "showLandmarkIcons",
  "showLandmarkIconLabels",
  "showIndoorLabels",
  "showIndoor",
  "showHdRoads",
  "showPedestrianRoads",
  "showAdminBoundaries",
] as const;

export type Basemap = "mapbox" | "yandex" | "unavailable";
type TileEvent = { tile?: { tileID: { key: string } } };

export function addYandexBasemap(
  map: MapboxMap,
  key: string,
  setBasemap: (basemap: Basemap) => void,
  is3d: () => boolean,
) {
  const failures = new Set<string>();
  let active = false;
  let pendingFallback = false;
  let restoreStyle: (() => void) | undefined;
  const config = map.getConfig("basemap");
  const terrain = map.getTerrain();
  const cityLayers = map
    .getStyle()
    .layers.filter(({ type }) =>
      ["symbol", "model", "building", "fill-extrusion"].includes(type),
    );
  // Keep the flat Mercator layer order even with a published terrain style.
  if (terrain) map.setTerrain(null);

  function tileFailed(coordinate: string) {
    failures.add(coordinate);
    if (failures.size < 3 || pendingFallback) return;
    pendingFallback = true;
    queueMicrotask(() => {
      if (!map.getSource(id)) return;
      map.off("sourcedata", onData);
      map.off("error", onError);
      map.removeLayer(id);
      map.removeSource(id);
      restoreStyle?.();
      if (terrain) map.setTerrain(terrain);
      setBasemap("unavailable");
    });
  }

  function onError(event: { error: Error; sourceId?: string } & TileEvent) {
    if (event.sourceId === id && event.tile) tileFailed(event.tile.tileID.key);
  }

  function onData(event: MapSourceDataEvent) {
    if (event.sourceId !== id || pendingFallback) return;
    if (event.sourceDataType === "error") {
      const tile = (event as MapSourceDataEvent & TileEvent).tile;
      if (tile) tileFailed(tile.tileID.key);
      return;
    }
    if (!event.coord) return;
    failures.clear();
    if (active) return;
    active = true;
    queueMicrotask(() => {
      if (!map.getSource(id) || pendingFallback) return;
      const visibility = cityLayers.map(
        ({ id, layout }) => [id, layout?.visibility ?? "visible"] as const,
      );
      for (const option of standardOptions) {
        if (config?.[option] != null)
          map.setConfigProperty("basemap", option, false);
      }
      for (const [layer] of visibility)
        map.setLayoutProperty(layer, "visibility", "none");
      const lights = map.getLights();
      const directional = lights?.find((light) => light.type === "directional");
      const ambient = lights?.find((light) => light.type === "ambient");
      const daylight: LightsSpecification[] = [
        ambient ?? {
          id: "marshrut-ambient",
          type: "ambient",
          properties: { intensity: 0.55 },
        },
        {
          id: directional?.id ?? "marshrut-sun",
          type: "directional",
          properties: {
            ...directional?.properties,
            direction: [210, 45],
            "cast-shadows": true,
            "shadow-intensity": 0.35,
            "shadow-draw-before-layer": "route-casing",
          },
        },
      ];
      map.setLights(daylight);
      restoreStyle = () => {
        map.setLights(lights);
        for (const option of standardOptions) {
          if (config?.[option] != null) {
            map.setConfigProperty(
              "basemap",
              option,
              option === "show3dObjects" ? is3d() : config[option],
            );
          }
        }
        for (const [layer, value] of visibility)
          map.setLayoutProperty(layer, "visibility", value);
      };
      setBasemap("yandex");
    });
  }

  map.on("sourcedata", onData);
  map.on("error", onError);
  map.addSource(id, {
    type: "raster",
    tiles: [
      "https://tiles.api-maps.yandex.ru/v1/tiles/?x={x}&y={y}&z={z}&lang=ru_RU&l=map&maptype=map&scale=1&projection=web_mercator&apikey=" +
        encodeURIComponent(key),
    ],
    scheme: "xyz",
    tileSize: 256,
    maxzoom: 20,
  });
  // Unslotted layers are above Standard's slots. Project layers are added next.
  map.addLayer({
    id,
    type: "raster",
    source: id,
    paint: {
      "raster-opacity": 1,
      "raster-fade-duration": 0,
      "raster-emissive-strength": 1,
    },
  });
}
