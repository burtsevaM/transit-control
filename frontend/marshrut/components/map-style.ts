import type {
  Map as MapLibreMap,
  SkySpecification,
  StyleSpecification,
} from "maplibre-gl";
import type { AtmospherePreset } from "@/lib/sim-types";

export const OPENFREEMAP_SOURCE_URL = "https://tiles.openfreemap.org/planet";
export const OPENFREEMAP_GLYPHS_URL =
  "https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf";

export type AtmospherePalette = {
  background: string;
  landcoverGrass: string;
  landcoverWood: string;
  landuseResidential: string;
  landuseCommercial: string;
  park: string;
  water: string;
  waterway: string;
  aeroway: string;
  roadCasingMinor: string;
  roadCasingMajor: string;
  roadCasingTrunk: string;
  roadMinor: string;
  roadSecondary: string;
  roadPrimary: string;
  roadTrunk: string;
  roadCenterline: string;
  roadCenterlineOpacity: number;
  rail: string;
  buildingFill: string;
  buildingExtrusionBase: string;
  buildingExtrusionTop: string;
  buildingExtrusionOpacity: number;
  labelRoad: string;
  labelRoadHalo: string;
  labelPlace: string;
  labelPlaceHalo: string;
  labelWater: string;
  labelWaterHalo: string;
  routeCasing: string;
  routePlan: string;
  routeActual: string;
  routeDeviation: string;
  routeTraffic: string;
  routeQaTruth: string;
  stopFill: string;
  stopStroke: string;
  sky: SkySpecification;
};

export const ATMOSPHERE_PALETTES: Record<AtmospherePreset, AtmospherePalette> =
  {
    day: {
      background: "#ebede6",
      landcoverGrass: "#dde8d4",
      landcoverWood: "#cfe0c5",
      landuseResidential: "#e5e8df",
      landuseCommercial: "#e8e4da",
      park: "#d3e4c9",
      water: "#b7dce5",
      waterway: "#a5d3df",
      aeroway: "#dfe3db",
      roadCasingMinor: "#d5dce0",
      roadCasingMajor: "#c9d2d8",
      roadCasingTrunk: "#e2c88e",
      roadMinor: "#ffffff",
      roadSecondary: "#ffffff",
      roadPrimary: "#fefcf4",
      roadTrunk: "#fff2cc",
      roadCenterline: "#d7dfe6",
      roadCenterlineOpacity: 0.45,
      rail: "#b9c2c9",
      buildingFill: "#dfe3dc",
      buildingExtrusionBase: "#d7ddd6",
      buildingExtrusionTop: "#edf0ea",
      buildingExtrusionOpacity: 0.72,
      labelRoad: "#4c6270",
      labelRoadHalo: "rgba(255, 255, 255, 0.92)",
      labelPlace: "#273b49",
      labelPlaceHalo: "rgba(255, 255, 255, 0.94)",
      labelWater: "#3e7b8e",
      labelWaterHalo: "rgba(235, 247, 251, 0.85)",
      routeCasing: "#ffffff",
      routePlan: "#2162f3",
      routeActual: "#0d7d8a",
      routeDeviation: "#e63b42",
      routeTraffic: "#f09d18",
      routeQaTruth: "#10b981",
      stopFill: "#ffffff",
      stopStroke: "#2162f3",
      sky: {
        "sky-color": "#6cb8f6",
        "horizon-color": "#e5f1fa",
        "fog-color": "#e4edf2",
        "sky-horizon-blend": 0.72,
        "horizon-fog-blend": 0.85,
        "fog-ground-blend": 0.45,
      },
    },
    dusk: {
      background: "#131a26",
      landcoverGrass: "#16242b",
      landcoverWood: "#122126",
      landuseResidential: "#172030",
      landuseCommercial: "#1b2435",
      park: "#14272d",
      water: "#0c1b2e",
      waterway: "#10243d",
      aeroway: "#1a2434",
      roadCasingMinor: "#2c3950",
      roadCasingMajor: "#3d506f",
      roadCasingTrunk: "#576e93",
      roadMinor: "#1e2838",
      roadSecondary: "#243146",
      roadPrimary: "#2a3952",
      roadTrunk: "#334563",
      roadCenterline: "#6985b0",
      roadCenterlineOpacity: 0.42,
      rail: "#36455e",
      buildingFill: "#1a2436",
      buildingExtrusionBase: "#182233",
      buildingExtrusionTop: "#293954",
      buildingExtrusionOpacity: 0.65,
      labelRoad: "#a7bed8",
      labelRoadHalo: "rgba(12, 18, 28, 0.92)",
      labelPlace: "#dce8f6",
      labelPlaceHalo: "rgba(10, 15, 24, 0.94)",
      labelWater: "#5e92c2",
      labelWaterHalo: "rgba(9, 18, 32, 0.9)",
      routeCasing: "#0b1424",
      routePlan: "#3b82f6",
      routeActual: "#22d3ee",
      routeDeviation: "#ff4d57",
      routeTraffic: "#fbbf24",
      routeQaTruth: "#34d399",
      stopFill: "#142033",
      stopStroke: "#60a5fa",
      sky: {
        "sky-color": "#131c38",
        "horizon-color": "#c97a4f",
        "fog-color": "#262842",
        "sky-horizon-blend": 0.65,
        "horizon-fog-blend": 0.82,
        "fog-ground-blend": 0.52,
      },
    },
    night: {
      background: "#090e17",
      landcoverGrass: "#0c171d",
      landcoverWood: "#091418",
      landuseResidential: "#0d1320",
      landuseCommercial: "#101726",
      park: "#0b1a1f",
      water: "#050d1a",
      waterway: "#09172b",
      aeroway: "#0f1726",
      roadCasingMinor: "#1e2b40",
      roadCasingMajor: "#2d4366",
      roadCasingTrunk: "#3f6090",
      roadMinor: "#131b29",
      roadSecondary: "#182336",
      roadPrimary: "#1d2b42",
      roadTrunk: "#233552",
      roadCenterline: "#4f79b0",
      roadCenterlineOpacity: 0.45,
      rail: "#26344a",
      buildingFill: "#0f1726",
      buildingExtrusionBase: "#0d1524",
      buildingExtrusionTop: "#1b2b45",
      buildingExtrusionOpacity: 0.6,
      labelRoad: "#8aa8cc",
      labelRoadHalo: "rgba(6, 10, 18, 0.95)",
      labelPlace: "#cfe2f7",
      labelPlaceHalo: "rgba(5, 9, 16, 0.95)",
      labelWater: "#4a7eb5",
      labelWaterHalo: "rgba(5, 11, 22, 0.92)",
      routeCasing: "#050a14",
      routePlan: "#38bdf8",
      routeActual: "#2dd4bf",
      routeDeviation: "#ff3b5c",
      routeTraffic: "#f59e0b",
      routeQaTruth: "#34d399",
      stopFill: "#0b1322",
      stopStroke: "#38bdf8",
      sky: {
        "sky-color": "#040814",
        "horizon-color": "#142646",
        "fog-color": "#0b1426",
        "sky-horizon-blend": 0.55,
        "horizon-fog-blend": 0.85,
        "fog-ground-blend": 0.58,
      },
    },
  };

export function getSkyForPreset(preset: AtmospherePreset): SkySpecification {
  return ATMOSPHERE_PALETTES[preset].sky;
}

export function createMapStyle(
  preset: AtmospherePreset,
  options?: { show3dBuildings?: boolean },
): StyleSpecification {
  const p = ATMOSPHERE_PALETTES[preset];
  const show3d = options?.show3dBuildings ?? true;

  return {
    version: 8,
    name: `Surgut Marshrut (${preset})`,
    glyphs: OPENFREEMAP_GLYPHS_URL,
    sky: p.sky,
    sources: {
      openmaptiles: {
        type: "vector",
        url: OPENFREEMAP_SOURCE_URL,
      },
    },
    layers: [
      {
        id: "background",
        type: "background",
        paint: {
          "background-color": p.background,
        },
      },
      {
        id: "landuse-residential",
        type: "fill",
        source: "openmaptiles",
        "source-layer": "landuse",
        filter: [
          "in",
          ["get", "class"],
          ["literal", ["residential", "neighbourhood", "suburb"]],
        ],
        paint: {
          "fill-color": p.landuseResidential,
          "fill-opacity": 0.8,
        },
      },
      {
        id: "landuse-commercial",
        type: "fill",
        source: "openmaptiles",
        "source-layer": "landuse",
        filter: [
          "in",
          ["get", "class"],
          ["literal", ["commercial", "industrial", "retail", "hospital", "school"]],
        ],
        paint: {
          "fill-color": p.landuseCommercial,
          "fill-opacity": 0.72,
        },
      },
      {
        id: "landcover-grass",
        type: "fill",
        source: "openmaptiles",
        "source-layer": "landcover",
        filter: ["==", ["get", "class"], "grass"],
        paint: {
          "fill-color": p.landcoverGrass,
          "fill-opacity": 0.75,
        },
      },
      {
        id: "landcover-wood",
        type: "fill",
        source: "openmaptiles",
        "source-layer": "landcover",
        filter: ["==", ["get", "class"], "wood"],
        paint: {
          "fill-color": p.landcoverWood,
          "fill-opacity": 0.78,
        },
      },
      {
        id: "park",
        type: "fill",
        source: "openmaptiles",
        "source-layer": "park",
        paint: {
          "fill-color": p.park,
          "fill-opacity": 0.82,
        },
      },
      {
        id: "water",
        type: "fill",
        source: "openmaptiles",
        "source-layer": "water",
        paint: {
          "fill-color": p.water,
        },
      },
      {
        id: "waterway",
        type: "line",
        source: "openmaptiles",
        "source-layer": "waterway",
        paint: {
          "line-color": p.waterway,
          "line-width": ["interpolate", ["linear"], ["zoom"], 10, 1, 16, 4],
        },
      },
      {
        id: "aeroway-fill",
        type: "fill",
        source: "openmaptiles",
        "source-layer": "aeroway",
        filter: ["==", ["geometry-type"], "Polygon"],
        paint: {
          "fill-color": p.aeroway,
          "fill-opacity": 0.85,
        },
      },
      {
        id: "building-footprint",
        type: "fill",
        source: "openmaptiles",
        "source-layer": "building",
        minzoom: 12,
        paint: {
          "fill-color": p.buildingFill,
          "fill-opacity": ["interpolate", ["linear"], ["zoom"], 12, 0.25, 14, 0.75],
        },
      },
      // Road casings
      {
        id: "road-casing-minor",
        type: "line",
        source: "openmaptiles",
        "source-layer": "transportation",
        minzoom: 12,
        filter: [
          "in",
          ["get", "class"],
          ["literal", ["minor", "service", "track"]],
        ],
        layout: { "line-cap": "round", "line-join": "round" },
        paint: {
          "line-color": p.roadCasingMinor,
          "line-width": [
            "interpolate",
            ["exponential", 1.5],
            ["zoom"],
            12,
            1.4,
            15,
            5,
            18,
            14,
          ],
        },
      },
      {
        id: "road-casing-major",
        type: "line",
        source: "openmaptiles",
        "source-layer": "transportation",
        filter: [
          "in",
          ["get", "class"],
          ["literal", ["secondary", "tertiary", "primary"]],
        ],
        layout: { "line-cap": "round", "line-join": "round" },
        paint: {
          "line-color": p.roadCasingMajor,
          "line-width": [
            "interpolate",
            ["exponential", 1.5],
            ["zoom"],
            10,
            1.6,
            14,
            7,
            18,
            24,
          ],
        },
      },
      {
        id: "road-casing-trunk",
        type: "line",
        source: "openmaptiles",
        "source-layer": "transportation",
        filter: [
          "in",
          ["get", "class"],
          ["literal", ["trunk", "motorway"]],
        ],
        layout: { "line-cap": "round", "line-join": "round" },
        paint: {
          "line-color": p.roadCasingTrunk,
          "line-width": [
            "interpolate",
            ["exponential", 1.5],
            ["zoom"],
            9,
            2,
            14,
            9,
            18,
            29,
          ],
        },
      },
      // Road fills
      {
        id: "road-rail",
        type: "line",
        source: "openmaptiles",
        "source-layer": "transportation",
        filter: ["==", ["get", "class"], "rail"],
        paint: {
          "line-color": p.rail,
          "line-width": 1.2,
          "line-dasharray": [4, 4],
        },
      },
      {
        id: "road-minor",
        type: "line",
        source: "openmaptiles",
        "source-layer": "transportation",
        minzoom: 12,
        filter: [
          "in",
          ["get", "class"],
          ["literal", ["minor", "service", "track"]],
        ],
        layout: { "line-cap": "round", "line-join": "round" },
        paint: {
          "line-color": p.roadMinor,
          "line-width": [
            "interpolate",
            ["exponential", 1.5],
            ["zoom"],
            12,
            0.8,
            15,
            3.6,
            18,
            11.5,
          ],
        },
      },
      {
        id: "road-secondary",
        type: "line",
        source: "openmaptiles",
        "source-layer": "transportation",
        filter: [
          "in",
          ["get", "class"],
          ["literal", ["secondary", "tertiary"]],
        ],
        layout: { "line-cap": "round", "line-join": "round" },
        paint: {
          "line-color": p.roadSecondary,
          "line-width": [
            "interpolate",
            ["exponential", 1.5],
            ["zoom"],
            10,
            0.9,
            14,
            5,
            18,
            19,
          ],
        },
      },
      {
        id: "road-primary",
        type: "line",
        source: "openmaptiles",
        "source-layer": "transportation",
        filter: ["==", ["get", "class"], "primary"],
        layout: { "line-cap": "round", "line-join": "round" },
        paint: {
          "line-color": p.roadPrimary,
          "line-width": [
            "interpolate",
            ["exponential", 1.5],
            ["zoom"],
            10,
            1.2,
            14,
            6,
            18,
            21,
          ],
        },
      },
      {
        id: "road-trunk",
        type: "line",
        source: "openmaptiles",
        "source-layer": "transportation",
        filter: [
          "in",
          ["get", "class"],
          ["literal", ["trunk", "motorway"]],
        ],
        layout: { "line-cap": "round", "line-join": "round" },
        paint: {
          "line-color": p.roadTrunk,
          "line-width": [
            "interpolate",
            ["exponential", 1.5],
            ["zoom"],
            9,
            1.4,
            14,
            7,
            18,
            25,
          ],
        },
      },
      // Crisp FSD lane centerlines on arterial roads at street zoom
      {
        id: "road-centerline",
        type: "line",
        source: "openmaptiles",
        "source-layer": "transportation",
        minzoom: 15,
        filter: [
          "in",
          ["get", "class"],
          ["literal", ["primary", "secondary", "trunk", "motorway"]],
        ],
        paint: {
          "line-color": p.roadCenterline,
          "line-opacity": p.roadCenterlineOpacity,
          "line-width": ["interpolate", ["linear"], ["zoom"], 15, 0.7, 18, 1.4],
          "line-dasharray": [4, 4],
        },
      },
      // Citywide 3D building context outside/under our high-detail Three.js 861-building zone
      {
        id: "citywide-buildings-3d",
        type: "fill-extrusion",
        source: "openmaptiles",
        "source-layer": "building",
        minzoom: 13.5,
        layout: {
          visibility: show3d ? "visible" : "none",
        },
        paint: {
          "fill-extrusion-color": [
            "interpolate",
            ["linear"],
            ["coalesce", ["get", "render_height"], 12],
            0,
            p.buildingExtrusionBase,
            35,
            p.buildingExtrusionTop,
          ],
          // Slightly recessed height (0.86x) so our Three.js shadow-casting Surgut buildings
          // cleanly envelop overlapping footprints with zero z-fighting.
          "fill-extrusion-height": [
            "interpolate",
            ["linear"],
            ["zoom"],
            13.5,
            0,
            14.3,
            ["*", ["coalesce", ["get", "render_height"], 10], 0.86],
          ],
          "fill-extrusion-base": [
            "coalesce",
            ["get", "render_min_height"],
            0,
          ],
          "fill-extrusion-opacity": p.buildingExtrusionOpacity,
          "fill-extrusion-vertical-gradient": true,
        },
      },
      // Labels (Cyrillic supported via Noto Sans from OpenFreeMap)
      {
        id: "water-label",
        type: "symbol",
        source: "openmaptiles",
        "source-layer": "water_name",
        minzoom: 11,
        layout: {
          "text-field": ["coalesce", ["get", "name:ru"], ["get", "name"]],
          "text-font": ["Noto Sans Regular"],
          "text-size": 12,
          "text-letter-spacing": 0.12,
        },
        paint: {
          "text-color": p.labelWater,
          "text-halo-color": p.labelWaterHalo,
          "text-halo-width": 1.6,
        },
      },
      {
        id: "road-label",
        type: "symbol",
        source: "openmaptiles",
        "source-layer": "transportation_name",
        minzoom: 13,
        layout: {
          "symbol-placement": "line",
          "text-field": ["coalesce", ["get", "name:ru"], ["get", "name"]],
          "text-font": ["Noto Sans Regular"],
          "text-size": ["interpolate", ["linear"], ["zoom"], 13, 10, 17, 13],
          "text-max-angle": 30,
          "symbol-spacing": 320,
        },
        paint: {
          "text-color": p.labelRoad,
          "text-halo-color": p.labelRoadHalo,
          "text-halo-width": 1.8,
        },
      },
      {
        id: "place-label",
        type: "symbol",
        source: "openmaptiles",
        "source-layer": "place",
        minzoom: 10,
        maxzoom: 16,
        filter: [
          "in",
          ["get", "class"],
          ["literal", ["city", "town", "suburb", "neighbourhood", "quarter"]],
        ],
        layout: {
          "text-field": ["coalesce", ["get", "name:ru"], ["get", "name"]],
          "text-font": ["Noto Sans Bold"],
          "text-size": [
            "match",
            ["get", "class"],
            "city",
            17,
            "suburb",
            13,
            11.5,
          ],
          "text-transform": "uppercase",
          "text-letter-spacing": 0.08,
        },
        paint: {
          "text-color": p.labelPlace,
          "text-halo-color": p.labelPlaceHalo,
          "text-halo-width": 2,
          "text-opacity": [
            "interpolate",
            ["linear"],
            ["zoom"],
            14,
            0.9,
            16,
            0.35,
          ],
        },
      },
    ],
  };
}

/**
 * Updates all basemap + telemetry layer colors and sky in-place with zero tile reload
 * or custom-layer teardown when switching between Day / Dusk FSD / Night FSD.
 */
export function applyAtmosphereToMap(
  map: MapLibreMap,
  preset: AtmospherePreset,
  show3dBuildings: boolean,
) {
  const p = ATMOSPHERE_PALETTES[preset];

  const setPaint = (
    layerId: string,
    prop: Parameters<MapLibreMap["setPaintProperty"]>[1],
    value: Parameters<MapLibreMap["setPaintProperty"]>[2],
  ) => {
    if (map.getLayer(layerId)) {
      map.setPaintProperty(layerId, prop, value);
    }
  };

  setPaint("background", "background-color", p.background);
  setPaint("landuse-residential", "fill-color", p.landuseResidential);
  setPaint("landuse-commercial", "fill-color", p.landuseCommercial);
  setPaint("landcover-grass", "fill-color", p.landcoverGrass);
  setPaint("landcover-wood", "fill-color", p.landcoverWood);
  setPaint("park", "fill-color", p.park);
  setPaint("water", "fill-color", p.water);
  setPaint("waterway", "line-color", p.waterway);
  setPaint("aeroway-fill", "fill-color", p.aeroway);
  setPaint("building-footprint", "fill-color", p.buildingFill);
  setPaint("road-casing-minor", "line-color", p.roadCasingMinor);
  setPaint("road-casing-major", "line-color", p.roadCasingMajor);
  setPaint("road-casing-trunk", "line-color", p.roadCasingTrunk);
  setPaint("road-rail", "line-color", p.rail);
  setPaint("road-minor", "line-color", p.roadMinor);
  setPaint("road-secondary", "line-color", p.roadSecondary);
  setPaint("road-primary", "line-color", p.roadPrimary);
  setPaint("road-trunk", "line-color", p.roadTrunk);
  setPaint("road-centerline", "line-color", p.roadCenterline);
  setPaint("road-centerline", "line-opacity", p.roadCenterlineOpacity);

  setPaint("citywide-buildings-3d", "fill-extrusion-color", [
    "interpolate",
    ["linear"],
    ["coalesce", ["get", "render_height"], 12],
    0,
    p.buildingExtrusionBase,
    35,
    p.buildingExtrusionTop,
  ]);
  setPaint(
    "citywide-buildings-3d",
    "fill-extrusion-opacity",
    p.buildingExtrusionOpacity,
  );
  if (map.getLayer("citywide-buildings-3d")) {
    map.setLayoutProperty(
      "citywide-buildings-3d",
      "visibility",
      show3dBuildings ? "visible" : "none",
    );
  }

  setPaint("water-label", "text-color", p.labelWater);
  setPaint("water-label", "text-halo-color", p.labelWaterHalo);
  setPaint("road-label", "text-color", p.labelRoad);
  setPaint("road-label", "text-halo-color", p.labelRoadHalo);
  setPaint("place-label", "text-color", p.labelPlace);
  setPaint("place-label", "text-halo-color", p.labelPlaceHalo);

  // Sync overlay route layers if already attached
  setPaint("route-casing", "line-color", p.routeCasing);
  setPaint("route-plan", "line-color", p.routePlan);
  setPaint("route-actual", "line-color", p.routeActual);
  setPaint("route-deviation", "line-color", p.routeDeviation);
  setPaint("route-traffic", "line-color", p.routeTraffic);
  setPaint("route-qa-truth", "line-color", p.routeQaTruth);
  setPaint("route-stops", "circle-color", p.stopFill);
  setPaint("route-stops", "circle-stroke-color", p.stopStroke);

  try {
    map.setSky(p.sky);
  } catch {
    /* Older contexts without sky support fail safely */
  }
}
