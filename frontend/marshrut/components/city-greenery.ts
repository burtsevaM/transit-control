import * as THREE from "three";
import type { AtmospherePreset, SimCartography } from "@/lib/sim-types";
import type { Coordinate } from "@/lib/telemetry";

type Pt2 = [number, number];

type BuildingFootprint = {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  pts: Pt2[];
};

type RoadSeg = {
  ax: number;
  az: number;
  bx: number;
  bz: number;
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
};

type TreePlacement = {
  x: number;
  z: number;
  scale: number;
  yaw: number;
  species: "deciduous" | "conifer";
  shadeIdx: number;
};

const PARK_ZA_SAYMOY_COORD: Coordinate = [73.4398, 61.2484];
const PARK_SHELTER_COORD: Coordinate = [73.439824, 61.248417];

const BUILDING_BUFFER_M = 4.2;
const ROAD_HALF_BUFFER_M = 8.8;
const SHELTER_CLEAR_M = 14.0;
const TARGET_MAX_TREES = 860;

// Natural summer foliage palettes (zero neon!)
const DECIDUOUS_GREENS = [
  0x528848,
  0x5f9651,
  0x6ca25a,
  0x4a7d42,
  0x76aa61,
  0x588e4c,
];
const DECIDUOUS_BARKS = [0xd4cfc6, 0xc7c1b6, 0x877666, 0x7b6a5b];

const CONIFER_GREENS = [0x2d5837, 0x34633e, 0x294f32, 0x3c6c46, 0x305c3a];
const CONIFER_BARKS = [0x634d3d, 0x584436, 0x6c5544];

const GREENERY_TINT: Record<
  AtmospherePreset,
  { foliage: number; trunk: number }
> = {
  day: { foliage: 0xffffff, trunk: 0xffffff },
  dusk: { foliage: 0x9aa9b5, trunk: 0x969fa8 },
  night: { foliage: 0x566678, trunk: 0x555e6a },
};

function createRng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function pointInPolygon(px: number, pz: number, poly: Pt2[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i][0];
    const zi = poly[i][1];
    const xj = poly[j][0];
    const zj = poly[j][1];
    const intersect =
      zi > pz !== zj > pz &&
      px < ((xj - xi) * (pz - zi)) / (zj - zi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function pointToSegDistSq(
  px: number,
  pz: number,
  ax: number,
  az: number,
  bx: number,
  bz: number,
): number {
  const dx = bx - ax;
  const dz = bz - az;
  const lenSq = dx * dx + dz * dz;
  if (lenSq < 1e-8) {
    const ox = px - ax;
    const oz = pz - az;
    return ox * ox + oz * oz;
  }
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / lenSq));
  const ox = px - (ax + dx * t);
  const oz = pz - (az + dz * t);
  return ox * ox + oz * oz;
}

/**
 * Merges multiple sub-geometries (converted to non-indexed) with per-vertex
 * height/AO shading into a single draw-call-ready BufferGeometry.
 */
function mergeColoredParts(
  parts: Array<{ geom: THREE.BufferGeometry; shadeFn: (x: number, y: number, z: number) => number }>,
): THREE.BufferGeometry {
  const positions: number[] = [];
  const normals: number[] = [];
  const colors: number[] = [];

  for (const part of parts) {
    const nonIdx = part.geom.index ? part.geom.toNonIndexed() : part.geom;
    nonIdx.computeVertexNormals();
    const pos = nonIdx.getAttribute("position");
    const norm = nonIdx.getAttribute("normal");
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i);
      const y = pos.getY(i);
      const z = pos.getZ(i);
      positions.push(x, y, z);
      normals.push(norm.getX(i), norm.getY(i), norm.getZ(i));
      const sh = part.shadeFn(x, y, z);
      colors.push(sh, sh, sh);
    }
    if (nonIdx !== part.geom) nonIdx.dispose();
    part.geom.dispose();
  }

  const merged = new THREE.BufferGeometry();
  merged.setAttribute(
    "position",
    new THREE.Float32BufferAttribute(positions, 3),
  );
  merged.setAttribute("normal", new THREE.Float32BufferAttribute(normals, 3));
  merged.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
  merged.computeBoundingSphere();
  return merged;
}

/**
 * Organic deterministic vertex perturbation so foliage lobes look leafy, not geometric.
 */
function perturbGeometry(
  geom: THREE.BufferGeometry,
  amp: number,
  seed: number,
): THREE.BufferGeometry {
  const pos = geom.getAttribute("position");
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const y = pos.getY(i);
    const z = pos.getZ(i);
    const n =
      Math.sin(x * 3.7 + y * 5.1 + seed) *
      Math.cos(z * 4.3 - y * 2.9 + seed * 1.7);
    const factor = 1 + n * amp;
    pos.setXYZ(i, x * factor, y * (1 + n * amp * 0.65), z * factor);
  }
  pos.needsUpdate = true;
  geom.computeVertexNormals();
  return geom;
}

/**
 * Species A: Siberian Birch / Poplar (deciduous)
 * Tapered trunk + 2 fork branches + 5 organically offset/scaled icosahedral foliage clusters.
 */
function createDeciduousTreeGeometries(): {
  trunk: THREE.BufferGeometry;
  foliage: THREE.BufferGeometry;
} {
  // Trunk + 2 upper fork branches
  const mainTrunk = new THREE.CylinderGeometry(0.14, 0.27, 3.6, 7, 1);
  mainTrunk.translate(0, 1.8, 0);

  const branchA = new THREE.CylinderGeometry(0.06, 0.11, 1.5, 5, 1);
  branchA.rotateZ(0.42);
  branchA.translate(-0.34, 3.3, 0.12);

  const branchB = new THREE.CylinderGeometry(0.06, 0.1, 1.35, 5, 1);
  branchB.rotateZ(-0.38);
  branchB.rotateY(1.1);
  branchB.translate(0.28, 3.45, -0.18);

  const trunk = mergeColoredParts([
    {
      geom: mainTrunk,
      shadeFn: (_x, y) => 0.78 + Math.min(0.26, (y / 3.8) * 0.26),
    },
    { geom: branchA, shadeFn: () => 0.92 },
    { geom: branchB, shadeFn: () => 0.9 },
  ]);

  // 5 organically offset & scaled icosahedral foliage lobes
  const lobeSpecs: Array<{
    r: number;
    ox: number;
    oy: number;
    oz: number;
    sx: number;
    sy: number;
    sz: number;
    seed: number;
  }> = [
    { r: 1.65, ox: 0.0, oy: 5.55, oz: 0.0, sx: 1.12, sy: 0.96, sz: 1.08, seed: 1.1 },
    { r: 1.35, ox: 1.05, oy: 4.55, oz: 0.45, sx: 1.08, sy: 0.88, sz: 0.98, seed: 2.3 },
    { r: 1.3, ox: -0.98, oy: 4.7, oz: -0.38, sx: 1.04, sy: 0.9, sz: 1.06, seed: 3.7 },
    { r: 1.22, ox: -0.22, oy: 4.35, oz: 1.02, sx: 1.05, sy: 0.85, sz: 0.96, seed: 4.9 },
    { r: 1.18, ox: 0.35, oy: 6.45, oz: -0.35, sx: 0.95, sy: 0.86, sz: 0.95, seed: 6.1 },
  ];

  const foliageParts = lobeSpecs.map((l) => {
    const g = new THREE.IcosahedronGeometry(l.r, 1);
    perturbGeometry(g, 0.14, l.seed);
    g.scale(l.sx, l.sy, l.sz);
    g.translate(l.ox, l.oy, l.oz);
    return {
      geom: g,
      // Subtle ambient occlusion: darker underside, sunlit upper canopy
      shadeFn: (_x: number, y: number) =>
        0.72 + Math.max(0, Math.min(0.36, ((y - 3.2) / 4.2) * 0.36)),
    };
  });

  const foliage = mergeColoredParts(foliageParts);
  return { trunk, foliage };
}

/**
 * Build one irregular organic pine whorl tier (NOT a plain smooth cone).
 */
function createPineWhorlTier(
  radiusBottom: number,
  radiusTop: number,
  height: number,
  yBase: number,
  radialSegs: number,
  seed: number,
): THREE.BufferGeometry {
  const g = new THREE.CylinderGeometry(
    radiusTop,
    radiusBottom,
    height,
    radialSegs,
    2,
    false,
  );
  const pos = g.getAttribute("position");
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const y = pos.getY(i);
    const z = pos.getZ(i);
    const r = Math.hypot(x, z);
    if (r > 0.05) {
      const ang = Math.atan2(z, x);
      // Irregular alternating bough projections + subtle organic droop on lower rim
      const bough =
        1 +
        0.18 * Math.sin(ang * (radialSegs * 0.5) + seed) +
        0.09 * Math.cos(ang * 3 + seed * 1.9);
      const isBottom = y < -height * 0.2;
      const droop = isBottom ? -0.14 * Math.abs(Math.sin(ang * 4 + seed)) : 0;
      pos.setXYZ(i, x * bough, y + droop, z * bough);
    }
  }
  pos.needsUpdate = true;
  g.translate(0, yBase + height * 0.5, 0);
  g.computeVertexNormals();
  return g;
}

/**
 * Species B: Siberian Spruce / Pine (conifer)
 * Tapered trunk + 4 tiered irregular organic pine whorls + natural crown tuft.
 */
function createConiferTreeGeometries(): {
  trunk: THREE.BufferGeometry;
  foliage: THREE.BufferGeometry;
} {
  const mainTrunk = new THREE.CylinderGeometry(0.09, 0.25, 4.4, 7, 1);
  mainTrunk.translate(0, 2.2, 0);
  const trunk = mergeColoredParts([
    {
      geom: mainTrunk,
      shadeFn: (_x, y) => 0.76 + Math.min(0.24, (y / 4.4) * 0.24),
    },
  ]);

  const tiers = [
    createPineWhorlTier(2.15, 0.72, 2.15, 1.55, 10, 0.7),
    createPineWhorlTier(1.78, 0.56, 1.95, 3.1, 10, 2.1),
    createPineWhorlTier(1.36, 0.36, 1.75, 4.5, 9, 3.9),
    createPineWhorlTier(0.92, 0.08, 1.65, 5.75, 8, 5.4),
  ];

  const foliage = mergeColoredParts(
    tiers.map((g) => ({
      geom: g,
      shadeFn: (_x: number, y: number) =>
        0.7 + Math.max(0, Math.min(0.38, ((y - 1.5) / 6.0) * 0.38)),
    })),
  );

  return { trunk, foliage };
}

/**
 * Builds ~450-700 realistic instanced 3D city trees across Surgut corridors,
 * Park Za Saymoy, avenue boulevards, and residential courtyards, with strict
 * spatial clearance against every building outline (4m buffer) and road segment (8.5m buffer).
 */
export function buildCityGreenery(
  cartography: SimCartography,
  _origin: Coordinate,
  toEnu: (lon: number, lat: number) => [number, number],
): {
  group: THREE.Group;
  setAtmosphere(preset: AtmospherePreset): void;
  dispose(): void;
} {
  const group = new THREE.Group();
  group.name = "surgut-city-greenery";

  // 1. Build fast 2D spatial hash grids for ALL buildings (with 4m+ buffer)
  //    and ALL road segments (with 8.5m+ buffer)
  const GRID_CELL = 32;

  const buildingGrid = new Map<string, BuildingFootprint[]>();
  const buildingCenters: Array<{
    cx: number;
    cz: number;
    radius: number;
  }> = [];

  for (const b of cartography.buildings) {
    const raw = b.outline;
    if (!raw || raw.length < 3) continue;
    const pts: Pt2[] = [];
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    let sx = 0;
    let sz = 0;

    for (let i = 0; i < raw.length; i++) {
      const p = toEnu(raw[i][0], raw[i][1]);
      if (
        i === raw.length - 1 &&
        pts.length > 0 &&
        Math.hypot(p[0] - pts[0][0], p[1] - pts[0][1]) < 0.05
      ) {
        continue;
      }
      pts.push(p);
      if (p[0] < minX) minX = p[0];
      if (p[0] > maxX) maxX = p[0];
      if (p[1] < minZ) minZ = p[1];
      if (p[1] > maxZ) maxZ = p[1];
      sx += p[0];
      sz += p[1];
    }
    if (pts.length < 3) continue;

    const fp: BuildingFootprint = {
      minX: minX - BUILDING_BUFFER_M,
      maxX: maxX + BUILDING_BUFFER_M,
      minZ: minZ - BUILDING_BUFFER_M,
      maxZ: maxZ + BUILDING_BUFFER_M,
      pts,
    };

    const minCx = Math.floor(fp.minX / GRID_CELL);
    const maxCx = Math.floor(fp.maxX / GRID_CELL);
    const minCz = Math.floor(fp.minZ / GRID_CELL);
    const maxCz = Math.floor(fp.maxZ / GRID_CELL);
    for (let cx = minCx; cx <= maxCx; cx++) {
      for (let cz = minCz; cz <= maxCz; cz++) {
        const key = `${cx},${cz}`;
        let bucket = buildingGrid.get(key);
        if (!bucket) {
          bucket = [];
          buildingGrid.set(key, bucket);
        }
        bucket.push(fp);
      }
    }

    const cx = sx / pts.length;
    const cz = sz / pts.length;
    const radius = Math.hypot((maxX - minX) * 0.5, (maxZ - minZ) * 0.5);
    buildingCenters.push({ cx, cz, radius });
  }

  const roadGrid = new Map<string, RoadSeg[]>();
  const allRoadSegs: RoadSeg[] = [];

  for (const road of cartography.roads) {
    if (road.length < 2) continue;
    for (let i = 0; i < road.length - 1; i++) {
      const a = toEnu(road[i][0], road[i][1]);
      const b = toEnu(road[i + 1][0], road[i + 1][1]);
      if (Math.hypot(b[0] - a[0], b[1] - a[1]) < 0.5) continue;
      const seg: RoadSeg = {
        ax: a[0],
        az: a[1],
        bx: b[0],
        bz: b[1],
        minX: Math.min(a[0], b[0]) - ROAD_HALF_BUFFER_M,
        maxX: Math.max(a[0], b[0]) + ROAD_HALF_BUFFER_M,
        minZ: Math.min(a[1], b[1]) - ROAD_HALF_BUFFER_M,
        maxZ: Math.max(a[1], b[1]) + ROAD_HALF_BUFFER_M,
      };
      allRoadSegs.push(seg);

      const minCx = Math.floor(seg.minX / GRID_CELL);
      const maxCx = Math.floor(seg.maxX / GRID_CELL);
      const minCz = Math.floor(seg.minZ / GRID_CELL);
      const maxCz = Math.floor(seg.maxZ / GRID_CELL);
      for (let cx = minCx; cx <= maxCx; cx++) {
        for (let cz = minCz; cz <= maxCz; cz++) {
          const key = `${cx},${cz}`;
          let bucket = roadGrid.get(key);
          if (!bucket) {
            bucket = [];
            roadGrid.set(key, bucket);
          }
          bucket.push(seg);
        }
      }
    }
  }

  const [parkX, parkZ] = toEnu(PARK_ZA_SAYMOY_COORD[0], PARK_ZA_SAYMOY_COORD[1]);
  const [shelterX, shelterZ] = toEnu(
    PARK_SHELTER_COORD[0],
    PARK_SHELTER_COORD[1],
  );

  // Spatial grid for already-placed trees so canopies don't collide
  const TREE_CELL = 12;
  const treeGrid = new Map<string, Pt2[]>();
  const placements: TreePlacement[] = [];

  const bBufSq = BUILDING_BUFFER_M * BUILDING_BUFFER_M;
  const rBufSq = ROAD_HALF_BUFFER_M * ROAD_HALF_BUFFER_M;
  const shelterSq = SHELTER_CLEAR_M * SHELTER_CLEAR_M;

  const isSpotClear = (x: number, z: number, minTreeSpacing: number): boolean => {
    // 1. Keep park shelter clearing open
    const dsx = x - shelterX;
    const dsz = z - shelterZ;
    if (dsx * dsx + dsz * dsz < shelterSq) return false;

    const gcx = Math.floor(x / GRID_CELL);
    const gcz = Math.floor(z / GRID_CELL);

    // 2. Strict road segment clearance (8.5m+ half-width buffer)
    const rBucket = roadGrid.get(`${gcx},${gcz}`);
    if (rBucket) {
      for (const s of rBucket) {
        if (x < s.minX || x > s.maxX || z < s.minZ || z > s.maxZ) continue;
        if (pointToSegDistSq(x, z, s.ax, s.az, s.bx, s.bz) < rBufSq) {
          return false;
        }
      }
    }

    // 3. Strict building footprint clearance (inside polygon OR within 4m buffer)
    const bBucket = buildingGrid.get(`${gcx},${gcz}`);
    if (bBucket) {
      for (const b of bBucket) {
        if (x < b.minX || x > b.maxX || z < b.minZ || z > b.maxZ) continue;
        if (pointInPolygon(x, z, b.pts)) return false;
        const pts = b.pts;
        for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
          if (
            pointToSegDistSq(
              x,
              z,
              pts[j][0],
              pts[j][1],
              pts[i][0],
              pts[i][1],
            ) < bBufSq
          ) {
            return false;
          }
        }
      }
    }

    // 4. Neighbor tree spacing
    const tcx = Math.floor(x / TREE_CELL);
    const tcz = Math.floor(z / TREE_CELL);
    const minSpSq = minTreeSpacing * minTreeSpacing;
    for (let gx = tcx - 1; gx <= tcx + 1; gx++) {
      for (let gz = tcz - 1; gz <= tcz + 1; gz++) {
        const tb = treeGrid.get(`${gx},${gz}`);
        if (!tb) continue;
        for (const p of tb) {
          const dx = p[0] - x;
          const dz = p[1] - z;
          if (dx * dx + dz * dz < minSpSq) return false;
        }
      }
    }

    return true;
  };

  const rng = createRng(61252373);

  const tryPlaceTree = (
    x: number,
    z: number,
    minSpacing: number,
    coniferChance: number,
    scaleMin: number,
    scaleMax: number,
  ): boolean => {
    if (placements.length >= TARGET_MAX_TREES) return false;
    if (!isSpotClear(x, z, minSpacing)) return false;

    const species: "deciduous" | "conifer" =
      rng() < coniferChance ? "conifer" : "deciduous";
    const scale = scaleMin + rng() * (scaleMax - scaleMin);
    const yaw = rng() * Math.PI * 2;
    const shadeIdx = Math.floor(rng() * 1000);

    placements.push({ x, z, scale, yaw, species, shadeIdx });
    const tKey = `${Math.floor(x / TREE_CELL)},${Math.floor(z / TREE_CELL)}`;
    let tb = treeGrid.get(tKey);
    if (!tb) {
      tb = [];
      treeGrid.set(tKey, tb);
    }
    tb.push([x, z]);
    return true;
  };

  // 2A. Park Za Saymoy lush natural groves (~180 trees around [73.4398, 61.2484])
  const parkTarget = 180;
  for (let attempt = 0; attempt < 980 && placements.length < parkTarget; attempt++) {
    const angle = rng() * Math.PI * 2;
    // Stratified radius concentrating groves around Park Za Saymoy (18m..280m)
    const r = 18 + Math.sqrt(rng()) * 270;
    const x = parkX + Math.cos(angle) * r;
    const z = parkZ + Math.sin(angle) * r;
    tryPlaceTree(x, z, 7.0, 0.42, 0.88, 1.38);
  }

  // 2B. Lush street-side avenue boulevards along Surgut corridors (пр. Ленина, ул. 30 лет Победы, ул. Юности, etc.)
  const boulevardCap = placements.length + 450;
  for (
    let i = 0;
    i < allRoadSegs.length && placements.length < boulevardCap;
    i++
  ) {
    const s = allRoadSegs[i];
    const dx = s.bx - s.ax;
    const dz = s.bz - s.az;
    const len = Math.hypot(dx, dz);
    if (len < 10) continue;

    const tx = dx / len;
    const tz = dz / len;
    const rx = -tz;
    const rz = tx;

    const spacingAlong = 18;
    for (
      let d = 5 + rng() * 7;
      d < len - 4 && placements.length < boulevardCap;
      d += spacingAlong
    ) {
      const bx = s.ax + tx * d;
      const bz = s.az + tz * d;
      for (const side of [-1, 1]) {
        if (rng() > 0.86) continue;
        // Try primary curb-side strip (9.6m..13.2m from centerline), then deeper boulevard setback (13.4m..17.2m)
        const lat1 = (9.6 + rng() * 3.6) * side;
        const placed = tryPlaceTree(
          bx + rx * lat1,
          bz + rz * lat1,
          8.2,
          0.22,
          0.86,
          1.28,
        );
        if (!placed) {
          const lat2 = (13.4 + rng() * 3.8) * side;
          tryPlaceTree(
            bx + rx * lat2,
            bz + rz * lat2,
            8.2,
            0.22,
            0.84,
            1.25,
          );
        }
      }
    }
  }

  // 2C. Residential courtyards among the 861 buildings (fills up to ~850-860 trees)
  for (
    let attempt = 0;
    attempt < buildingCenters.length * 3 && placements.length < TARGET_MAX_TREES;
    attempt++
  ) {
    const b = buildingCenters[Math.floor(rng() * buildingCenters.length)];
    if (!b) break;
    const ang = rng() * Math.PI * 2;
    const dist = b.radius + BUILDING_BUFFER_M + 3.2 + rng() * 14;
    const x = b.cx + Math.cos(ang) * dist;
    const z = b.cz + Math.sin(ang) * dist;
    tryPlaceTree(x, z, 8.8, 0.28, 0.8, 1.24);
  }

  // 3. Build InstancedMeshes for Species A (deciduous) and Species B (conifer)
  const deciduousList = placements.filter((p) => p.species === "deciduous");
  const coniferList = placements.filter((p) => p.species === "conifer");

  const decGeom = createDeciduousTreeGeometries();
  const conGeom = createConiferTreeGeometries();

  const decTrunkMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    roughness: 0.92,
    metalness: 0.0,
    vertexColors: true,
  });
  const decFoliageMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    roughness: 0.86,
    metalness: 0.0,
    vertexColors: true,
  });
  const conTrunkMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    roughness: 0.94,
    metalness: 0.0,
    vertexColors: true,
  });
  const conFoliageMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    roughness: 0.88,
    metalness: 0.0,
    vertexColors: true,
  });

  const dummy = new THREE.Object3D();
  const tmpColor = new THREE.Color();

  const populateSpecies = (
    list: TreePlacement[],
    trunkGeom: THREE.BufferGeometry,
    foliageGeom: THREE.BufferGeometry,
    trunkMat: THREE.MeshStandardMaterial,
    foliageMat: THREE.MeshStandardMaterial,
    barkPalette: number[],
    leafPalette: number[],
    tag: string,
  ) => {
    if (list.length === 0) return;

    const trunkMesh = new THREE.InstancedMesh(trunkGeom, trunkMat, list.length);
    const foliageMesh = new THREE.InstancedMesh(
      foliageGeom,
      foliageMat,
      list.length,
    );

    trunkMesh.name = `trees-${tag}-trunks`;
    foliageMesh.name = `trees-${tag}-foliage`;

    for (const m of [trunkMesh, foliageMesh]) {
      m.castShadow = true;
      m.receiveShadow = true;
      m.frustumCulled = false;
      m.renderOrder = 3;
    }

    for (let i = 0; i < list.length; i++) {
      const p = list[i];
      // Slight organic horizontal vs vertical proportion jitter
      const sx = p.scale * (0.94 + ((p.shadeIdx * 17) % 13) * 0.01);
      const sy = p.scale * (0.95 + ((p.shadeIdx * 31) % 15) * 0.01);
      const sz = p.scale * (0.94 + ((p.shadeIdx * 23) % 13) * 0.01);

      dummy.position.set(p.x, 0, p.z);
      dummy.rotation.set(0, p.yaw, 0);
      dummy.scale.set(sx, sy, sz);
      dummy.updateMatrix();
      trunkMesh.setMatrixAt(i, dummy.matrix);
      foliageMesh.setMatrixAt(i, dummy.matrix);

      tmpColor.setHex(barkPalette[p.shadeIdx % barkPalette.length]);
      trunkMesh.setColorAt(i, tmpColor);

      tmpColor.setHex(leafPalette[p.shadeIdx % leafPalette.length]);
      foliageMesh.setColorAt(i, tmpColor);
    }

    trunkMesh.instanceMatrix.needsUpdate = true;
    foliageMesh.instanceMatrix.needsUpdate = true;
    if (trunkMesh.instanceColor) trunkMesh.instanceColor.needsUpdate = true;
    if (foliageMesh.instanceColor) foliageMesh.instanceColor.needsUpdate = true;

    group.add(trunkMesh);
    group.add(foliageMesh);
  };

  populateSpecies(
    deciduousList,
    decGeom.trunk,
    decGeom.foliage,
    decTrunkMat,
    decFoliageMat,
    DECIDUOUS_BARKS,
    DECIDUOUS_GREENS,
    "deciduous",
  );
  populateSpecies(
    coniferList,
    conGeom.trunk,
    conGeom.foliage,
    conTrunkMat,
    conFoliageMat,
    CONIFER_BARKS,
    CONIFER_GREENS,
    "conifer",
  );

  const setAtmosphere = (preset: AtmospherePreset) => {
    const tint = GREENERY_TINT[preset];
    decFoliageMat.color.setHex(tint.foliage);
    conFoliageMat.color.setHex(tint.foliage);
    decTrunkMat.color.setHex(tint.trunk);
    conTrunkMat.color.setHex(tint.trunk);
  };

  const dispose = () => {
    decGeom.trunk.dispose();
    decGeom.foliage.dispose();
    conGeom.trunk.dispose();
    conGeom.foliage.dispose();
    decTrunkMat.dispose();
    decFoliageMat.dispose();
    conTrunkMat.dispose();
    conFoliageMat.dispose();
    group.clear();
  };

  return { group, setAtmosphere, dispose };
}
