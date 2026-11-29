import * as THREE from "three";
import type { AtmospherePreset, SimCartography } from "@/lib/sim-types";
import type { Coordinate } from "@/lib/telemetry";
import { roundedRoadPath } from "@/lib/road-curve";

type Pt2 = [number, number];

type RoadTheme = {
  asphalt: number;
  curb: number;
  marking: number;
  markingOpacity: number;
  arrowColor: number;
  arrowOpacity: number;
};

const ROAD_THEMES: Record<AtmospherePreset, RoadTheme> = {
  day: {
    asphalt: 0x605f5b,
    curb: 0xbfbab0,
    marking: 0xf4f6f8,
    markingOpacity: 0.92,
    arrowColor: 0xf4f6f8,
    arrowOpacity: 0.9,
  },
  dusk: {
    asphalt: 0x424a55,
    curb: 0x6f7a88,
    marking: 0xd0d9e3,
    markingOpacity: 0.82,
    arrowColor: 0xcbd5e1,
    arrowOpacity: 0.78,
  },
  night: {
    asphalt: 0x303844,
    curb: 0x4c5665,
    marking: 0x9aa7b8,
    markingOpacity: 0.72,
    arrowColor: 0x95a3b5,
    arrowOpacity: 0.68,
  },
};

// Elevation stack strictly within y = 0.04..0.09m above shadowPlane (y = 0.03)
// and cleanly below route ribbons (y >= 0.14m).
const Y_ASPHALT = 0.048;
const Y_CURB = 0.054;
const Y_APRON = 0.058;
const Y_MARKINGS = 0.078;
const Y_CROSSWALK = 0.082;
const Y_ARROWS = 0.086;

const AVENUE_HALF_WIDTH = 6.0; // 12.0 m wide avenues / route corridors
const STREET_HALF_WIDTH = 4.25; // 8.5 m wide connecting streets
const CURB_WIDTH = 0.4;
const SIDEWALK_WIDTH = 2.6;

/**
 * Chaikin corner-rounding algorithm preserving exact start and end coordinates.
 * Eliminates sharp jagged bends on route polylines and road geometry.
 */
export function smoothPolyline(
  coords: Coordinate[],
  iterations = 2,
  cornerRatio = 0.25,
): Coordinate[] {
  if (coords.length <= 2 || iterations <= 0) {
    return coords.map((pt) => [pt[0], pt[1]]);
  }

  // Deduplicate consecutive identical points to keep tangents well-defined
  let current: Coordinate[] = [[coords[0][0], coords[0][1]]];
  for (let i = 1; i < coords.length; i++) {
    const prev = current[current.length - 1];
    const next = coords[i];
    if (
      Math.abs(next[0] - prev[0]) > 1e-11 ||
      Math.abs(next[1] - prev[1]) > 1e-11
    ) {
      current.push([next[0], next[1]]);
    }
  }
  if (current.length <= 2) return current;

  const r = Math.min(0.49, Math.max(0.01, cornerRatio));
  const inv = 1 - r;
  const startPt: Coordinate = [current[0][0], current[0][1]];
  const endPt: Coordinate = [
    current[current.length - 1][0],
    current[current.length - 1][1],
  ];

  for (let iter = 0; iter < iterations; iter++) {
    const next: Coordinate[] = [[startPt[0], startPt[1]]];
    for (let i = 0; i < current.length - 1; i++) {
      const a = current[i];
      const b = current[i + 1];
      const qx = inv * a[0] + r * b[0];
      const qy = inv * a[1] + r * b[1];
      const rx = r * a[0] + inv * b[0];
      const ry = r * a[1] + inv * b[1];

      const last = next[next.length - 1];
      if (Math.hypot(qx - last[0], qy - last[1]) > 1e-11) {
        next.push([qx, qy]);
      }
      if (Math.hypot(rx - qx, ry - qy) > 1e-11) {
        next.push([rx, ry]);
      }
    }
    const last = next[next.length - 1];
    if (Math.hypot(endPt[0] - last[0], endPt[1] - last[1]) > 1e-11) {
      next.push([endPt[0], endPt[1]]);
    } else {
      next[next.length - 1] = [endPt[0], endPt[1]];
    }
    current = next;
  }

  return current;
}

/**
 * Push a horizontal triangle with guaranteed upward (+Y) normal winding.
 */
function pushHorizontalTri(
  positions: number[],
  normals: number[],
  uvs: number[],
  ax: number,
  az: number,
  au: number,
  av: number,
  bx: number,
  bz: number,
  bu: number,
  bv: number,
  cx: number,
  cz: number,
  cu: number,
  cv: number,
  y: number,
) {
  // Cross product (b - a) x (c - a) Y-component = (bz - az)*(cx - ax) - (bx - ax)*(cz - az)
  const crossY = (bz - az) * (cx - ax) - (bx - ax) * (cz - az);
  if (crossY >= 0) {
    positions.push(ax, y, az, bx, y, bz, cx, y, cz);
    uvs.push(au, av, bu, bv, cu, cv);
  } else {
    positions.push(ax, y, az, cx, y, cz, bx, y, bz);
    uvs.push(au, av, cu, cv, bu, bv);
  }
  normals.push(0, 1, 0, 0, 1, 0, 0, 1, 0);
}

function pushHorizontalQuad(
  positions: number[],
  normals: number[],
  uvs: number[],
  ax: number,
  az: number,
  au: number,
  av: number,
  bx: number,
  bz: number,
  bu: number,
  bv: number,
  cx: number,
  cz: number,
  cu: number,
  cv: number,
  dx: number,
  dz: number,
  du: number,
  dv: number,
  y: number,
) {
  pushHorizontalTri(
    positions,
    normals,
    uvs,
    ax,
    az,
    au,
    av,
    bx,
    bz,
    bu,
    bv,
    cx,
    cz,
    cu,
    cv,
    y,
  );
  pushHorizontalTri(
    positions,
    normals,
    uvs,
    ax,
    az,
    au,
    av,
    cx,
    cz,
    cu,
    cv,
    dx,
    dz,
    du,
    dv,
    y,
  );
}

function makeBufferGeometry(
  positions: number[],
  normals: number[],
  uvs: number[],
): THREE.BufferGeometry | null {
  if (positions.length === 0) return null;
  const geom = new THREE.BufferGeometry();
  geom.setAttribute(
    "position",
    new THREE.Float32BufferAttribute(positions, 3),
  );
  geom.setAttribute("normal", new THREE.Float32BufferAttribute(normals, 3));
  geom.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
  geom.computeBoundingSphere();
  return geom;
}

function createAsphaltTexture(): THREE.CanvasTexture | null {
  if (typeof document === "undefined") return null;
  const size = 256;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  const img = ctx.createImageData(size, size);
  const data = img.data;
  // Deterministic fine mineral asphalt aggregate grain
  let state = 0x51a7c3d9;
  const nextRand = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;
      const r1 = nextRand();
      const r2 = nextRand();
      const micro = (r1 - 0.5) * 26 + (r2 - 0.5) * 14;
      // Subtle aggregate flecks
      const fleck = r1 > 0.965 ? 24 : r1 < 0.035 ? -20 : 0;
      const u = 2 * Math.PI * x / size;
      const v0 = 2 * Math.PI * y / size;
      const aggregate = 4 * Math.cos(3 * u + 2 * v0) + 3 * Math.sin(4 * v0 - u) + 3 * Math.sin(9 * u + 11 * v0);
      const v = Math.max(175, Math.min(255, Math.round(222 + micro + fleck + aggregate)));
      data[idx] = v;
      data[idx + 1] = v;
      data[idx + 2] = Math.min(255, v + 3);
      data[idx + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);

  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Generates a crisp painted road arrow texture (Russian GOST 1.18 style).
 * Arrow points along -V (forward along local +X when rotated onto lane).
 */
function createLaneArrowTexture(): THREE.CanvasTexture | null {
  if (typeof document === "undefined") return null;
  const w = 256;
  const h = 512;
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = "#ffffff";

  // Elongated crisp painted straight arrow pointing UP (toward y=0 -> +Z/-Z mapped cleanly)
  ctx.beginPath();
  // Arrow tip
  ctx.moveTo(w * 0.5, h * 0.05);
  // Right barb
  ctx.lineTo(w * 0.84, h * 0.36);
  ctx.lineTo(w * 0.65, h * 0.36);
  // Right shaft
  ctx.lineTo(w * 0.61, h * 0.95);
  // Bottom shaft
  ctx.lineTo(w * 0.39, h * 0.95);
  // Left shaft
  ctx.lineTo(w * 0.35, h * 0.36);
  // Left barb
  ctx.lineTo(w * 0.16, h * 0.36);
  ctx.closePath();
  ctx.fill();

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  tex.needsUpdate = true;
  return tex;
}

function pointToSegDistSq(
  px: number,
  pz: number,
  ax: number,
  az: number,
  bx: number,
  bz: number,
): { distSq: number; t: number; projX: number; projZ: number } {
  const dx = bx - ax;
  const dz = bz - az;
  const lenSq = dx * dx + dz * dz;
  if (lenSq < 1e-8) {
    const ox = px - ax;
    const oz = pz - az;
    return { distSq: ox * ox + oz * oz, t: 0, projX: ax, projZ: az };
  }
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / lenSq));
  const projX = ax + dx * t;
  const projZ = az + dz * t;
  const ox = px - projX;
  const oz = pz - projZ;
  return { distSq: ox * ox + oz * oz, t, projX, projZ };
}

type DeduplicatedSeg = {
  id: number;
  aKey: string;
  bKey: string;
  a: Pt2;
  b: Pt2;
  isAvenue: boolean;
};

type RoadChain = {
  pts: Pt2[];
  cumLen: number[];
  totalLen: number;
  isAvenue: boolean;
  startIsJunction: boolean;
  endIsJunction: boolean;
};

/**
 * Sample point + unit tangent along a polyline with precomputed cumulative lengths.
 */
function samplePolylineAt(
  pts: Pt2[],
  cumLen: number[],
  dist: number,
): { x: number; z: number; tx: number; tz: number } {
  const total = cumLen[cumLen.length - 1];
  const clamped = Math.max(0, Math.min(total, dist));
  let lo = 0;
  let hi = cumLen.length - 2;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (cumLen[mid + 1] < clamped) lo = mid + 1;
    else hi = mid;
  }
  const segStart = cumLen[lo];
  const segLen = Math.max(1e-6, cumLen[lo + 1] - segStart);
  const f = (clamped - segStart) / segLen;
  const a = pts[lo];
  const b = pts[lo + 1];
  const dx = b[0] - a[0];
  const dz = b[1] - a[1];
  const l = Math.hypot(dx, dz) || 1;
  return {
    x: a[0] + dx * f,
    z: a[1] + dz * f,
    tx: dx / l,
    tz: dz / l,
  };
}

/**
 * Append a flat oriented strip (ribbon) between `offsetL` and `offsetR` (perpendicular to tangent)
 * along a polyline sub-range [startDist, endDist].
 */
function appendOffsetRibbon(
  positions: number[],
  normals: number[],
  uvs: number[],
  pts: Pt2[],
  cumLen: number[],
  startDist: number,
  endDist: number,
  offsetL: number,
  offsetR: number,
  y: number,
  worldUvScale: number,
) {
  if (endDist - startDist < 0.25) return;

  // Gather sample distances: startDist, any interior polyline vertices in range, endDist
  const samplePts: Pt2[] = [];
  const s0 = samplePolylineAt(pts, cumLen, startDist);
  samplePts.push([s0.x, s0.z]);
  for (let i = 1; i < pts.length - 1; i++) {
    const d = cumLen[i];
    if (d > startDist + 0.2 && d < endDist - 0.2) {
      samplePts.push(pts[i]);
    }
  }
  const s1 = samplePolylineAt(pts, cumLen, endDist);
  samplePts.push([s1.x, s1.z]);

  if (samplePts.length < 2) return;

  const leftPts: Pt2[] = new Array(samplePts.length);
  const rightPts: Pt2[] = new Array(samplePts.length);

  for (let i = 0; i < samplePts.length; i++) {
    const p = samplePts[i];
    let tx = 0;
    let tz = 0;
    let miterScale = 1;

    if (i === 0) {
      tx = samplePts[1][0] - p[0];
      tz = samplePts[1][1] - p[1];
      const l = Math.hypot(tx, tz) || 1;
      tx /= l;
      tz /= l;
    } else if (i === samplePts.length - 1) {
      tx = p[0] - samplePts[i - 1][0];
      tz = p[1] - samplePts[i - 1][1];
      const l = Math.hypot(tx, tz) || 1;
      tx /= l;
      tz /= l;
    } else {
      const dx1 = p[0] - samplePts[i - 1][0];
      const dz1 = p[1] - samplePts[i - 1][1];
      const l1 = Math.hypot(dx1, dz1) || 1;
      const dx2 = samplePts[i + 1][0] - p[0];
      const dz2 = samplePts[i + 1][1] - p[1];
      const l2 = Math.hypot(dx2, dz2) || 1;
      const t1x = dx1 / l1;
      const t1z = dz1 / l1;
      const t2x = dx2 / l2;
      const t2z = dz2 / l2;
      tx = t1x + t2x;
      tz = t1z + t2z;
      const tl = Math.hypot(tx, tz);
      if (tl < 1e-4) {
        tx = t1x;
        tz = t1z;
      } else {
        tx /= tl;
        tz /= tl;
        // Miter length clamped to prevent spikes on sharp bends
        const dot = Math.max(0.55, tx * t1x + tz * t1z);
        miterScale = Math.min(1.45, 1 / dot);
      }
    }

    // Right-hand perpendicular in (X=East, Z=South) horizontal plane: (-tz, tx)
    const rx = -tz * miterScale;
    const rz = tx * miterScale;

    leftPts[i] = [p[0] + rx * offsetL, p[1] + rz * offsetL];
    rightPts[i] = [p[0] + rx * offsetR, p[1] + rz * offsetR];
  }

  for (let i = 0; i < samplePts.length - 1; i++) {
    const l0 = leftPts[i];
    const r0 = rightPts[i];
    const l1 = leftPts[i + 1];
    const r1 = rightPts[i + 1];
    pushHorizontalQuad(
      positions,
      normals,
      uvs,
      l0[0],
      l0[1],
      l0[0] * worldUvScale,
      l0[1] * worldUvScale,
      r0[0],
      r0[1],
      r0[0] * worldUvScale,
      r0[1] * worldUvScale,
      r1[0],
      r1[1],
      r1[0] * worldUvScale,
      r1[1] * worldUvScale,
      l1[0],
      l1[1],
      l1[0] * worldUvScale,
      l1[1] * worldUvScale,
      y,
    );
  }
}

/**
 * Push a crisp oriented rectangle centered at (cx, cz) aligned with unit tangent (tx, tz).
 */
function appendOrientedRect(
  positions: number[],
  normals: number[],
  uvs: number[],
  cx: number,
  cz: number,
  tx: number,
  tz: number,
  halfLen: number,
  halfWidth: number,
  y: number,
) {
  const rx = -tz;
  const rz = tx;
  const ax = cx - tx * halfLen - rx * halfWidth;
  const az = cz - tz * halfLen - rz * halfWidth;
  const bx = cx - tx * halfLen + rx * halfWidth;
  const bz = cz - tz * halfLen + rz * halfWidth;
  const ddx = cx + tx * halfLen + rx * halfWidth;
  const ddz = cz + tz * halfLen + rz * halfWidth;
  const ex = cx + tx * halfLen - rx * halfWidth;
  const ez = cz + tz * halfLen - rz * halfWidth;
  pushHorizontalQuad(
    positions,
    normals,
    uvs,
    ax,
    az,
    0,
    0,
    bx,
    bz,
    1,
    0,
    ddx,
    ddz,
    1,
    1,
    ex,
    ez,
    0,
    1,
    y,
  );
}

function junctionEdges([x, z]: Pt2, arms: { end: Pt2; halfWidth: number }[]) {
  const approaches = arms.map(({ end, halfWidth }) => {
    const dx = end[0] - x, dz = end[1] - z;
    const length = Math.hypot(dx, dz);
    return { x: dx / length, z: dz / length, angle: Math.atan2(dz, dx), w: halfWidth, reach: Math.min(length, halfWidth + 6.5) };
  }).sort((a, b) => a.angle - b.angle);
  return approaches.map((before, i) => {
    const after = approaches[(i + 1) % approaches.length];
    const ax = x - before.z * before.w;
    const az = z + before.x * before.w;
    const bx = x + after.z * after.w;
    const bz = z - after.x * after.w;
    const cross = before.x * after.z - before.z * after.x;
    const tA = cross > 0.18 ? ((bx - ax) * after.z - (bz - az) * after.x) / cross : 0;
    const tB = cross > 0.18 ? ((bx - ax) * before.z - (bz - az) * before.x) / cross : 0;
    const reachA = Math.min(before.reach, Math.max(0, tA) + 4.5);
    const reachB = Math.min(after.reach, Math.max(0, tB) + 4.5);
    const a: Pt2 = [ax + reachA * before.x, az + reachA * before.z];
    const b: Pt2 = [bx + reachB * after.x, bz + reachB * after.z];
    if (cross <= 0.18 || tA < 0 || tB < 0 || tA >= reachA || tB >= reachB) return [a, b];
    const corner = [ax + tA * before.x, az + tA * before.z];
    return Array.from({ length: 13 }, (_, j): Pt2 => {
      const t = j / 12, u = 1 - t;
      return [u * u * a[0] + 2 * u * t * corner[0] + t * t * b[0],
        u * u * a[1] + 2 * u * t * corner[1] + t * t * b[1]];
    });
  });
}

/**
 * Builds realistic 3D asphalt roads, curb borders, intersection aprons,
 * white dashed lane markings, double solid centerlines, zebra crosswalks,
 * stop lines, and painted directional lane arrows in local ENU meters.
 */
function enclosedInNeighborhood(
  x: number, z: number, cartography: SimCartography,
  toEnu: (lon: number, lat: number) => [number, number],
) {
  return cartography.detail_bounds?.some(([west, south, east, north]) => {
    const [left, bottom] = toEnu(west, south);
    const [right, top] = toEnu(east, north);
    return x >= left && x <= right && z >= top && z <= bottom;
  }) ?? false;
}

export function buildRoadInfrastructure(
  cartography: SimCartography,
  routeLines: Coordinate[][],
  stops: Coordinate[],
  _origin: Coordinate,
  toEnu: (lon: number, lat: number) => [number, number],
): {
  group: THREE.Group;
  setAtmosphere(preset: AtmospherePreset): void;
  dispose(): void;
} {
  const group = new THREE.Group();
  group.name = "surgut-road-infrastructure";

  // 1. Build a fast 2D spatial grid of routeLines segments to identify 12m avenues vs 8.5m streets
  const ROUTE_CELL = 24;
  const routeGrid = new Map<string, Array<[number, number, number, number]>>();
  for (const line of routeLines) {
    if (line.length < 2) continue;
    for (let i = 0; i < line.length - 1; i++) {
      const a = toEnu(line[i][0], line[i][1]);
      const b = toEnu(line[i + 1][0], line[i + 1][1]);
      const pad = 20;
      const minCx = Math.floor((Math.min(a[0], b[0]) - pad) / ROUTE_CELL);
      const maxCx = Math.floor((Math.max(a[0], b[0]) + pad) / ROUTE_CELL);
      const minCz = Math.floor((Math.min(a[1], b[1]) - pad) / ROUTE_CELL);
      const maxCz = Math.floor((Math.max(a[1], b[1]) + pad) / ROUTE_CELL);
      const seg: [number, number, number, number] = [a[0], a[1], b[0], b[1]];
      for (let cx = minCx; cx <= maxCx; cx++) {
        for (let cz = minCz; cz <= maxCz; cz++) {
          const key = `${cx},${cz}`;
          let bucket = routeGrid.get(key);
          if (!bucket) {
            bucket = [];
            routeGrid.set(key, bucket);
          }
          bucket.push(seg);
        }
      }
    }
  }

  const isNearRoute = (x: number, z: number): boolean => {
    if (routeGrid.size === 0) return false;
    const cx = Math.floor(x / ROUTE_CELL);
    const cz = Math.floor(z / ROUTE_CELL);
    const bucket = routeGrid.get(`${cx},${cz}`);
    if (!bucket) return false;
    const threshSq = 18 * 18;
    for (const [ax, az, bx, bz] of bucket) {
      if (pointToSegDistSq(x, z, ax, az, bx, bz).distSq <= threshSq) {
        return true;
      }
    }
    return false;
  };

  // 2. Deduplicate overlapping bi-directional road segments via spatial quantization
  const QUANT = 3.2; // meters
  const quantKey = (p: Pt2) =>
    `${Math.round(p[0] / QUANT)},${Math.round(p[1] / QUANT)}`;

  const nodeAccum = new Map<string, { sx: number; sz: number; n: number }>();
  const touchNode = (key: string, p: Pt2) => {
    const acc = nodeAccum.get(key);
    if (acc) {
      acc.sx += p[0];
      acc.sz += p[1];
      acc.n += 1;
    } else {
      nodeAccum.set(key, { sx: p[0], sz: p[1], n: 1 });
    }
  };

  const edgeMap = new Map<
    string,
    { aKey: string; bKey: string; hits: number; nearRoute: boolean }
  >();

  for (const road of [...cartography.roads, ...(cartography.street_roads ?? [])]) {
    if (road.length < 2) continue;
    const enuPts: Pt2[] = road.map(([lon, lat]) => toEnu(lon, lat));
    for (let i = 0; i < enuPts.length - 1; i++) {
      const p0 = enuPts[i];
      const p1 = enuPts[i + 1];
      if (Math.hypot(p1[0] - p0[0], p1[1] - p0[1]) < 0.8) continue;

      const k0 = quantKey(p0);
      const k1 = quantKey(p1);
      if (k0 === k1) continue;

      touchNode(k0, p0);
      touchNode(k1, p1);

      const aKey = k0 < k1 ? k0 : k1;
      const bKey = k0 < k1 ? k1 : k0;
      const edgeKey = `${aKey}|${bKey}`;
      const existing = edgeMap.get(edgeKey);
      const mx = (p0[0] + p1[0]) * 0.5;
      const mz = (p0[1] + p1[1]) * 0.5;
      const near = isNearRoute(mx, mz);

      if (existing) {
        existing.hits += 1;
        if (near) existing.nearRoute = true;
      } else {
        edgeMap.set(edgeKey, {
          aKey,
          bKey,
          hits: 1,
          nearRoute: near,
        });
      }
    }
  }

  const nodePos = new Map<string, Pt2>();
  for (const [k, acc] of nodeAccum) {
    nodePos.set(k, [acc.sx / acc.n, acc.sz / acc.n]);
  }

  // Secondary parallel-overlap filter to eliminate tightly parallel duplicate carriageways
  const segList: DeduplicatedSeg[] = [];
  const segMidGrid = new Map<string, DeduplicatedSeg[]>();
  const MID_CELL = 12;

  let nextSegId = 0;
  for (const e of edgeMap.values()) {
    const a = nodePos.get(e.aKey);
    const b = nodePos.get(e.bKey);
    if (!a || !b) continue;
    const dx = b[0] - a[0];
    const dz = b[1] - a[1];
    const len = Math.hypot(dx, dz);
    if (len < 1.0) continue;

    const isAvenue = e.nearRoute || e.hits >= 2;
    const mx = (a[0] + b[0]) * 0.5;
    const mz = (a[1] + b[1]) * 0.5;
    const ux = dx / len;
    const uz = dz / len;

    // Check nearby midpoints for nearly-identical overlapping segments
    let duplicate = false;
    const mcx = Math.floor(mx / MID_CELL);
    const mcz = Math.floor(mz / MID_CELL);
    for (let gx = mcx - 1; gx <= mcx + 1 && !duplicate; gx++) {
      for (let gz = mcz - 1; gz <= mcz + 1 && !duplicate; gz++) {
        const bucket = segMidGrid.get(`${gx},${gz}`);
        if (!bucket) continue;
        for (const other of bucket) {
          const omx = (other.a[0] + other.b[0]) * 0.5;
          const omz = (other.a[1] + other.b[1]) * 0.5;
          if (Math.hypot(mx - omx, mz - omz) > 4.2) continue;
          const odx = other.b[0] - other.a[0];
          const odz = other.b[1] - other.a[1];
          const olen = Math.hypot(odx, odz) || 1;
          const cosAng = Math.abs((ux * odx + uz * odz) / olen);
          if (cosAng > 0.94 && Math.abs(len - olen) < Math.max(6, len * 0.35)) {
            if (isAvenue) other.isAvenue = true;
            duplicate = true;
            break;
          }
        }
      }
    }
    if (duplicate) continue;

    const seg: DeduplicatedSeg = {
      id: nextSegId++,
      aKey: e.aKey,
      bKey: e.bKey,
      a,
      b,
      isAvenue,
    };
    segList.push(seg);
    const cellKey = `${mcx},${mcz}`;
    let bucket = segMidGrid.get(cellKey);
    if (!bucket) {
      bucket = [];
      segMidGrid.set(cellKey, bucket);
    }
    bucket.push(seg);
  }

  // 3. Build undirected adjacency graph to detect true intersections (degree >= 3)
  //    and chain degree-2 segments into smooth continuous polylines
  const adj = new Map<string, DeduplicatedSeg[]>();
  const addAdj = (k: string, seg: DeduplicatedSeg) => {
    let list = adj.get(k);
    if (!list) {
      list = [];
      adj.set(k, list);
    }
    list.push(seg);
  };
  for (const seg of segList) {
    addAdj(seg.aKey, seg);
    addAdj(seg.bKey, seg);
  }

  const junctionNodes = new Map<string, Pt2[][]>();
  for (const [k, incident] of adj) {
    if (incident.length >= 3) {
      const pos = nodePos.get(k);
      if (!pos) continue;
      junctionNodes.set(k, junctionEdges(pos, incident.map((segment) => ({
        end: segment.aKey === k ? segment.b : segment.a,
        halfWidth: segment.isAvenue ? AVENUE_HALF_WIDTH : STREET_HALF_WIDTH,
      }))));
    }
  }

  const visited = new Uint8Array(segList.length);
  const chains: RoadChain[] = [];

  const isStopNode = (k: string): boolean => {
    const inc = adj.get(k);
    if (!inc || inc.length !== 2) return true;
    // Also break chain if road class changes between avenue and street
    return inc[0].isAvenue !== inc[1].isAvenue;
  };

  const buildChainFrom = (startKey: string, firstSeg: DeduplicatedSeg) => {
    const rawPts: Pt2[] = [];
    const startPos = nodePos.get(startKey);
    if (!startPos) return;
    rawPts.push(startPos);

    let currKey = startKey;
    let currSeg: DeduplicatedSeg | undefined = firstSeg;
    const isAvenue = firstSeg.isAvenue;

    while (currSeg) {
      visited[currSeg.id] = 1;
      const nextKey = currSeg.aKey === currKey ? currSeg.bKey : currSeg.aKey;
      const nextPos = nodePos.get(nextKey);
      if (nextPos) rawPts.push(nextPos);
      currKey = nextKey;

      if (isStopNode(currKey)) break;
      const inc = adj.get(currKey)!;
      const candidate: DeduplicatedSeg =
        inc[0].id === currSeg.id ? inc[1] : inc[0];
      if (visited[candidate.id]) break;
      currSeg = candidate;
    }

    if (rawPts.length < 2) return;
    const pts: Pt2[] = roundedRoadPath(rawPts.map(([x, z]) => ({ x, z })),
      { radius: isAvenue ? 21 : 16, maxCut: isAvenue ? 21 : 14, tolerance: 0.55 }).vertices.map(({ x, z }) => [x, z]);
    const cumLen: number[] = new Array(pts.length);
    cumLen[0] = 0;
    for (let i = 1; i < pts.length; i++) {
      cumLen[i] =
        cumLen[i - 1] +
        Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
    }
    const totalLen = cumLen[cumLen.length - 1];
    if (totalLen < 1.5) return;

    chains.push({
      pts,
      cumLen,
      totalLen,
      isAvenue,
      startIsJunction: junctionNodes.has(startKey),
      endIsJunction: junctionNodes.has(currKey),
    });
  };

  // Start chains from non-degree-2 / class-change nodes first
  for (const [k, inc] of adj) {
    if (!isStopNode(k)) continue;
    for (const seg of inc) {
      if (!visited[seg.id]) buildChainFrom(k, seg);
    }
  }
  // Then any remaining closed loops
  for (const seg of segList) {
    if (!visited[seg.id]) buildChainFrom(seg.aKey, seg);
  }

  // 4. Build merged geometries: asphalt, concrete curbs, intersection aprons,
  //    lane markings, crosswalks + stop-lines, and instanced directional lane arrows
  const asphaltPos: number[] = [];
  const asphaltNorm: number[] = [];
  const asphaltUv: number[] = [];

  const curbPos: number[] = [];
  const curbNorm: number[] = [];
  const curbUv: number[] = [];

  const sidewalkPos: number[] = [];
  const sidewalkNorm: number[] = [];
  const sidewalkUv: number[] = [];
  const shelters: { x: number; z: number; yaw: number }[] = [];
  const signals: { x: number; z: number; yaw: number }[] = [];
  const lamps: { x: number; z: number; yaw: number }[] = [];
  const apronPos: number[] = [];
  const apronNorm: number[] = [];
  const apronUv: number[] = [];

  const markPos: number[] = [];
  const markNorm: number[] = [];
  const markUv: number[] = [];

  const crossPos: number[] = [];
  const crossNorm: number[] = [];
  const crossUv: number[] = [];

  const arrowTransforms: Array<{
    x: number;
    z: number;
    tx: number;
    tz: number;
  }> = [];

  const crosswalkCenters: Pt2[] = [];
  const ASPHALT_UV_SCALE = 0.14;
  const CURB_UV_SCALE = 0.2;

  const hasNearbyCrosswalk = (x: number, z: number, minDist: number) => {
    const minSq = minDist * minDist;
    for (const cw of crosswalkCenters) {
      const dx = cw[0] - x;
      const dz = cw[1] - z;
      if (dx * dx + dz * dz < minSq) return true;
    }
    return false;
  };

  const addCrosswalk = (
    cx: number,
    cz: number,
    tx: number,
    tz: number,
    halfW: number,
  ) => {
    crosswalkCenters.push([cx, cz]);
    const rx = -tz;
    const rz = tx;
    const span = halfW - 0.65;
    const stripePitch = 1.05; // 0.52m white stripe + 0.53m asphalt gap
    const stripeHalfW = 0.26;
    const stripeHalfLen = 1.75; // 3.5m zebra length along carriageway

    for (let off = -span + 0.45; off <= span - 0.45; off += stripePitch) {
      const sx = cx + rx * off;
      const sz = cz + rz * off;
      appendOrientedRect(
        crossPos,
        crossNorm,
        crossUv,
        sx,
        sz,
        tx,
        tz,
        stripeHalfLen,
        stripeHalfW,
        Y_CROSSWALK,
      );
    }
  };

  const addStopLine = (
    cx: number,
    cz: number,
    tx: number,
    tz: number,
    halfW: number,
    rightSideSign: number,
  ) => {
    // Painted white stop-line across the right-hand approach half of the carriageway
    const rx = -tz * rightSideSign;
    const rz = tx * rightSideSign;
    const lineHalfWidth = (halfW - 0.8) * 0.5;
    const centerOff = 0.35 + lineHalfWidth;
    const sx = cx + rx * centerOff;
    const sz = cz + rz * centerOff;
    appendOrientedRect(
      crossPos,
      crossNorm,
      crossUv,
      sx,
      sz,
      tx,
      tz,
      0.24,
      lineHalfWidth,
      Y_CROSSWALK,
    );
  };

  const groundCellSize = 24;
  const roadCells = new Map<string, DeduplicatedSeg[]>();
  for (const segment of segList) {
    const radius = (segment.isAvenue ? AVENUE_HALF_WIDTH : STREET_HALF_WIDTH) + 1;
    const left = Math.floor((Math.min(segment.a[0], segment.b[0]) - radius) / groundCellSize);
    const right = Math.floor((Math.max(segment.a[0], segment.b[0]) + radius) / groundCellSize);
    const front = Math.floor((Math.min(segment.a[1], segment.b[1]) - radius) / groundCellSize);
    const back = Math.floor((Math.max(segment.a[1], segment.b[1]) + radius) / groundCellSize);
    for (let x = left; x <= right; x++) for (let z = front; z <= back; z++) {
      const cell = x + "," + z;
      const local = roadCells.get(cell) ?? [];
      local.push(segment);
      roadCells.set(cell, local);
    }
  }
  function onCarriageway(x: number, z: number) {
    const cell = Math.floor(x / groundCellSize) + "," + Math.floor(z / groundCellSize);
    return roadCells.get(cell)?.some(({ a, b, isAvenue }) =>
      pointToSegDistSq(x, z, a[0], a[1], b[0], b[1]).distSq <
        ((isAvenue ? AVENUE_HALF_WIDTH : STREET_HALF_WIDTH) + 0.45) ** 2);
  }

  for (const chain of chains) {
    const halfW = chain.isAvenue ? AVENUE_HALF_WIDTH : STREET_HALF_WIDTH;
    // Trim slightly inside junction aprons so incident ribbons never fight each other
    const trimStart =
      chain.startIsJunction && chain.totalLen > 14 ? halfW * 0.55 : 0;
    const trimEnd =
      chain.endIsJunction && chain.totalLen > 14 ? halfW * 0.55 : 0;

    // 4a. Asphalt carriageway ribbon
    appendOffsetRibbon(
      asphaltPos,
      asphaltNorm,
      asphaltUv,
      chain.pts,
      chain.cumLen,
      trimStart,
      chain.totalLen - trimEnd,
      -halfW,
      halfW,
      Y_ASPHALT,
      ASPHALT_UV_SCALE,
    );

    // 4b. Left & right concrete sidewalk curb edges (non-overlapping outside asphalt!)
    appendOffsetRibbon(
      curbPos,
      curbNorm,
      curbUv,
      chain.pts,
      chain.cumLen,
      trimStart,
      chain.totalLen - trimEnd,
      -halfW - CURB_WIDTH,
      -halfW,
      Y_CURB,
      CURB_UV_SCALE,
    );
    appendOffsetRibbon(
      curbPos,
      curbNorm,
      curbUv,
      chain.pts,
      chain.cumLen,
      trimStart,
      chain.totalLen - trimEnd,
      halfW,
      halfW + CURB_WIDTH,
      Y_CURB,
      CURB_UV_SCALE,
    );

    if (chain.totalLen > 18) {
      for (const side of [-1, 1]) {
        const from = side * (halfW + CURB_WIDTH);
        const to = side * (halfW + SIDEWALK_WIDTH);
        const start = chain.startIsJunction ? halfW + 4.6 : trimStart;
        const end = chain.totalLen - (chain.endIsJunction ? halfW + 4.6 : trimEnd);
        if (end - start < 3) continue;
        let freeFrom = start;
        for (let at = start; at <= end + 3.2; at += 3.2) {
          const along = Math.min(at, end);
          const p = samplePolylineAt(chain.pts, chain.cumLen, along);
          const inner = (from + 0.60 * side);
          const blocked = onCarriageway(p.x - p.tz * inner, p.z + p.tx * inner);
          if (blocked || along === end) {
            const last = blocked ? Math.max(freeFrom, along - 3.2) : along;
            if (last - freeFrom > 2) {
              appendOffsetRibbon(sidewalkPos, sidewalkNorm, sidewalkUv, chain.pts, chain.cumLen,
                freeFrom, last, Math.min(from, to), Math.max(from, to), 0.13, CURB_UV_SCALE);
            }
            freeFrom = along + 3.2;
          }
        }
      }
    }

    // 4c. Lane markings (keep clear of intersection approaches & crosswalk zones)
    const markStart = chain.startIsJunction ? Math.min(chain.totalLen * 0.45, 13.5) : 1.0;
    const markEnd =
      chain.totalLen -
      (chain.endIsJunction ? Math.min(chain.totalLen * 0.45, 13.5) : 1.0);

    if (markEnd - markStart > 4.0) {
      if (chain.isAvenue) {
        // Double solid centerline (-0.17m and +0.17m)
        appendOffsetRibbon(
          markPos,
          markNorm,
          markUv,
          chain.pts,
          chain.cumLen,
          markStart,
          markEnd,
          -0.24,
          -0.11,
          Y_MARKINGS,
          0.25,
        );
        appendOffsetRibbon(
          markPos,
          markNorm,
          markUv,
          chain.pts,
          chain.cumLen,
          markStart,
          markEnd,
          0.11,
          0.24,
          Y_MARKINGS,
          0.25,
        );

        // Crisp white outer edge lines
        appendOffsetRibbon(
          markPos,
          markNorm,
          markUv,
          chain.pts,
          chain.cumLen,
          markStart,
          markEnd,
          -halfW + 0.36,
          -halfW + 0.48,
          Y_MARKINGS,
          0.25,
        );
        appendOffsetRibbon(
          markPos,
          markNorm,
          markUv,
          chain.pts,
          chain.cumLen,
          markStart,
          markEnd,
          halfW - 0.48,
          halfW - 0.36,
          Y_MARKINGS,
          0.25,
        );

        // White dashed lane dividers at -3.0m and +3.0m
        const dashLen = 3.4;
        const dashPitch = 9.0;
        for (let d = markStart + 1.5; d + dashLen < markEnd; d += dashPitch) {
          const s = samplePolylineAt(chain.pts, chain.cumLen, d + dashLen * 0.5);
          const rx = -s.tz;
          const rz = s.tx;
          appendOrientedRect(
            markPos,
            markNorm,
            markUv,
            s.x - rx * 3.0,
            s.z - rz * 3.0,
            s.tx,
            s.tz,
            dashLen * 0.5,
            0.075,
            Y_MARKINGS,
          );
          appendOrientedRect(
            markPos,
            markNorm,
            markUv,
            s.x + rx * 3.0,
            s.z + rz * 3.0,
            s.tx,
            s.tz,
            dashLen * 0.5,
            0.075,
            Y_MARKINGS,
          );
        }
      } else {
        // Connecting street: white dashed centerline + subtle edge lines
        appendOffsetRibbon(
          markPos,
          markNorm,
          markUv,
          chain.pts,
          chain.cumLen,
          markStart,
          markEnd,
          -halfW + 0.3,
          -halfW + 0.4,
          Y_MARKINGS,
          0.25,
        );
        appendOffsetRibbon(
          markPos,
          markNorm,
          markUv,
          chain.pts,
          chain.cumLen,
          markStart,
          markEnd,
          halfW - 0.4,
          halfW - 0.3,
          Y_MARKINGS,
          0.25,
        );
        const dashLen = 2.8;
        const dashPitch = 7.8;
        for (let d = markStart + 1.5; d + dashLen < markEnd; d += dashPitch) {
          const s = samplePolylineAt(chain.pts, chain.cumLen, d + dashLen * 0.5);
          appendOrientedRect(
            markPos,
            markNorm,
            markUv,
            s.x,
            s.z,
            s.tx,
            s.tz,
            dashLen * 0.5,
            0.075,
            Y_MARKINGS,
          );
        }
      }
    }

    // 4d. Crosswalks, stop-lines, and approach lane arrows near junctions
    if (chain.startIsJunction && chain.totalLen >= 22) {
      const cwDist = halfW + 4.4;
      const cw = samplePolylineAt(chain.pts, chain.cumLen, cwDist);
      if (!hasNearbyCrosswalk(cw.x, cw.z, 12)) {
        addCrosswalk(cw.x, cw.z, cw.tx, cw.tz, halfW);
      }
      // Approach INTO start junction travels along (-tx, -tz), so right-hand side is +1 for (-tx,-tz) = -1 for (tx,tz)
      const sl = samplePolylineAt(chain.pts, chain.cumLen, cwDist + 3.1);
      addStopLine(sl.x, sl.z, -sl.tx, -sl.tz, halfW, 1);

      if (chain.totalLen >= 34) {
        const ar = samplePolylineAt(chain.pts, chain.cumLen, cwDist + 9.0);
        const atx = -ar.tx;
        const atz = -ar.tz;
        const rx = -atz;
        const rz = atx;
        if (chain.isAvenue) {
          arrowTransforms.push({
            x: ar.x + rx * 1.5,
            z: ar.z + rz * 1.5,
            tx: atx,
            tz: atz,
          });
          arrowTransforms.push({
            x: ar.x + rx * 4.35,
            z: ar.z + rz * 4.35,
            tx: atx,
            tz: atz,
          });
        } else {
          arrowTransforms.push({
            x: ar.x + rx * 2.0,
            z: ar.z + rz * 2.0,
            tx: atx,
            tz: atz,
          });
        }
      }
    }

    if (chain.endIsJunction && chain.totalLen >= 22) {
      const cwDist = chain.totalLen - (halfW + 4.4);
      const cw = samplePolylineAt(chain.pts, chain.cumLen, cwDist);
      if (!hasNearbyCrosswalk(cw.x, cw.z, 12)) {
        addCrosswalk(cw.x, cw.z, cw.tx, cw.tz, halfW);
      }
      // Approach INTO end junction travels along (+tx, +tz)
      const sl = samplePolylineAt(chain.pts, chain.cumLen, cwDist - 3.1);
      addStopLine(sl.x, sl.z, sl.tx, sl.tz, halfW, 1);

      if (chain.totalLen >= 34) {
        const ar = samplePolylineAt(chain.pts, chain.cumLen, cwDist - 9.0);
        const rx = -ar.tz;
        const rz = ar.tx;
        if (chain.isAvenue) {
          arrowTransforms.push({
            x: ar.x + rx * 1.5,
            z: ar.z + rz * 1.5,
            tx: ar.tx,
            tz: ar.tz,
          });
          arrowTransforms.push({
            x: ar.x + rx * 4.35,
            z: ar.z + rz * 4.35,
            tx: ar.tx,
            tz: ar.tz,
          });
        } else {
          arrowTransforms.push({
            x: ar.x + rx * 2.0,
            z: ar.z + rz * 2.0,
            tx: ar.tx,
            tz: ar.tz,
          });
        }
      }
    }

    // 4e. Periodic mid-block directional arrows along long avenues (both directions)
    if (chain.isAvenue && markEnd - markStart >= 75) {
      const step = 95;
      for (let d = markStart + 36; d < markEnd - 30; d += step) {
        const s = samplePolylineAt(chain.pts, chain.cumLen, d);
        const rx = -s.tz;
        const rz = s.tx;
        // Forward direction (+tx, +tz), right-hand lane
        arrowTransforms.push({
          x: s.x + rx * 1.65,
          z: s.z + rz * 1.65,
          tx: s.tx,
          tz: s.tz,
        });
        arrowTransforms.push({
          x: s.x + rx * 4.35,
          z: s.z + rz * 4.35,
          tx: s.tx,
          tz: s.tz,
        });
        // Reverse direction (-tx, -tz), its right-hand lane is (-rx, -rz)
        arrowTransforms.push({
          x: s.x - rx * 1.65,
          z: s.z - rz * 1.65,
          tx: -s.tx,
          tz: -s.tz,
        });
        arrowTransforms.push({
          x: s.x - rx * 4.35,
          z: s.z - rz * 4.35,
          tx: -s.tx,
          tz: -s.tz,
        });
      }
    }
  }

  for (const [key, edges] of junctionNodes) {
    const [x, z] = nodePos.get(key)!;
    const ring = edges.flat();
    for (let i = 0; i < ring.length; i++) {
      const [ax, az] = ring[i], [bx, bz] = ring[(i + 1) % ring.length];
      pushHorizontalTri(apronPos, apronNorm, apronUv, x, z, x * ASPHALT_UV_SCALE, z * ASPHALT_UV_SCALE,
        ax, az, ax * ASPHALT_UV_SCALE, az * ASPHALT_UV_SCALE, bx, bz, bx * ASPHALT_UV_SCALE, bz * ASPHALT_UV_SCALE, Y_APRON);
    }
    for (const edge of edges) {
      if (edge.length < 3) continue;
      const lengths = [0];
      for (let i = 1; i < edge.length; i++) lengths.push(lengths[i - 1] +
        Math.hypot(edge[i][0] - edge[i - 1][0], edge[i][1] - edge[i - 1][1]));
      appendOffsetRibbon(curbPos, curbNorm, curbUv, edge, lengths, 0, lengths.at(-1)!,
        -CURB_WIDTH, 0, Y_APRON + 0.006, CURB_UV_SCALE);
    }
  }

  function nearestStreet(position: Coordinate, maxMeters: number) {
    const [x, z] = toEnu(...position);
    let best = maxMeters * maxMeters;
    let match: { chain: RoadChain; along: number; x: number; z: number } | undefined;
    for (const chain of chains) {
      for (let i = 1; i < chain.pts.length; i++) {
        const a = chain.pts[i - 1], b = chain.pts[i];
        const candidate = pointToSegDistSq(x, z, a[0], a[1], b[0], b[1]);
        if (candidate.distSq >= best) continue;
        best = candidate.distSq;
        const along = chain.cumLen[i - 1] + candidate.t * (chain.cumLen[i] - chain.cumLen[i - 1]);
        match = { chain, along, x, z };
      }
    }
    return match;
  }

  for (const stop of stops) {
    const match = nearestStreet(stop, 25);
    if (!match || match.chain.totalLen < 26) continue;
    const { chain, along, x, z } = match;
    const halfW = chain.isAvenue ? AVENUE_HALF_WIDTH : STREET_HALF_WIDTH;
    let stall = samplePolylineAt(chain.pts, chain.cumLen, along);
    const side = (z - stall.z) * stall.tx - (x - stall.x) * stall.tz < 0 ? -1 : 1;
    const shelterX = stall.x - side * stall.tz * (halfW + 2.2);
    const shelterZ = stall.z + side * stall.tx * (halfW + 2.2);
    const inBuilding = cartography.buildings.some((building) => {
      const [lon, lat] = building.outline[0];
      if (Math.abs(lon - stop[0]) > 0.001 || Math.abs(lat - stop[1]) > 0.0005) return false;
      const xy = building.outline.map(([lng, lat]) => toEnu(lng, lat));
      const xs = xy.map((point) => point[0]), zs = xy.map((point) => point[1]);
      return shelterX > Math.min(...xs) - 3 && shelterX < Math.max(...xs) + 3 &&
        shelterZ > Math.min(...zs) - 3 && shelterZ < Math.max(...zs) + 3;
    });
    if (!inBuilding && !shelters.some((point) => Math.hypot(point.x - shelterX, point.z - shelterZ) < 16)) {
      shelters.push({ x: shelterX, z: shelterZ, yaw: Math.atan2(-stall.tz * side, stall.tx * side) });
    }
    for (let offset = -11; offset <= 11; offset += 3.6) {
      stall = samplePolylineAt(chain.pts, chain.cumLen, Math.min(chain.totalLen, Math.max(0, along + offset)));
      const bay = side * (halfW - 0.75);
      appendOrientedRect(markPos, markNorm, markUv, stall.x - stall.tz * bay, stall.z + stall.tx * bay,
        stall.tx, stall.tz, 1.2, 0.08, Y_MARKINGS);
    }
  }

  for (const crossing of cartography.crossings ?? []) {
    const item = nearestStreet(crossing, 5);
    if (!item) continue;
    const { chain, along } = item;
    const p = samplePolylineAt(chain.pts, chain.cumLen, along);
    if (hasNearbyCrosswalk(p.x, p.z, 10)) continue;
    addCrosswalk(p.x, p.z, p.tx, p.tz, chain.isAvenue ? AVENUE_HALF_WIDTH : STREET_HALF_WIDTH);
  }
  for (const location of cartography.signals ?? []) {
    const item = nearestStreet(location, 8);
    if (!item) continue;
    const { chain, along } = item;
    const p = samplePolylineAt(chain.pts, chain.cumLen, along);
    const curb = (chain.isAvenue ? AVENUE_HALF_WIDTH : STREET_HALF_WIDTH) + 1;
    for (const side of [-1, 1]) {
      const x = p.x - p.tz * curb * side;
      const z = p.z + p.tx * curb * side;
      if (signals.some((point) => Math.hypot(point.x - x, point.z - z) < 5)) continue;
      signals.push({ x, z, yaw: Math.atan2(-p.tx * side, -p.tz * side) });
    }
  }
  for (const chain of chains) {
    if (!chain.isAvenue || chain.totalLen < 70) continue;
    for (let along = 29; along < chain.totalLen - 26; along += 52) {
      const p = samplePolylineAt(chain.pts, chain.cumLen, along);
      if (!enclosedInNeighborhood(p.x, p.z, cartography, toEnu)) continue;
      lamps.push({ x: p.x - p.tz * 8.1, z: p.z + p.tx * 8.1, yaw: Math.atan2(-p.tz, p.tx) });
    }
  }

  // 7. Create materials & meshes
  const asphaltTex = createAsphaltTexture();
  const arrowTex = createLaneArrowTexture();

  const dayTheme = ROAD_THEMES.day;

  const asphaltMat = new THREE.MeshStandardMaterial({
    color: dayTheme.asphalt,
    map: asphaltTex,
    roughness: 0.92,
    metalness: 0.02,
  });

  const apronMat = new THREE.MeshStandardMaterial({
    color: dayTheme.asphalt,
    map: asphaltTex,
    roughness: 0.92,
    metalness: 0.02,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
  });

  const curbMat = new THREE.MeshStandardMaterial({
    color: dayTheme.curb,
    roughness: 0.88,
    metalness: 0.02,
  });

  const markingMat = new THREE.MeshStandardMaterial({
    color: dayTheme.marking,
    roughness: 0.78,
    metalness: 0.0,
    transparent: true,
    opacity: dayTheme.markingOpacity,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });

  const crosswalkMat = new THREE.MeshStandardMaterial({
    color: dayTheme.marking,
    roughness: 0.76,
    metalness: 0.0,
    transparent: true,
    opacity: dayTheme.markingOpacity,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -3,
    polygonOffsetUnits: -3,
  });

  const arrowMat = new THREE.MeshStandardMaterial({
    color: dayTheme.arrowColor,
    map: arrowTex,
    roughness: 0.76,
    metalness: 0.0,
    transparent: true,
    opacity: dayTheme.arrowOpacity,
    alphaTest: 0.08,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -4,
    polygonOffsetUnits: -4,
  });

  const geometries: THREE.BufferGeometry[] = [];
  const materials: THREE.Material[] = [
    asphaltMat,
    apronMat,
    curbMat,
    markingMat,
    crosswalkMat,
    arrowMat,
  ];
  const textures: THREE.Texture[] = [];
  if (asphaltTex) textures.push(asphaltTex);
  if (arrowTex) textures.push(arrowTex);

  const addStaticMesh = (
    geom: THREE.BufferGeometry | null,
    mat: THREE.Material,
    renderOrder: number,
    name: string,
  ) => {
    if (!geom) return;
    geometries.push(geom);
    const mesh = new THREE.Mesh(geom, mat);
    mesh.name = name;
    mesh.castShadow = false;
    mesh.receiveShadow = true;
    mesh.frustumCulled = false;
    mesh.renderOrder = renderOrder;
    group.add(mesh);
  };

  addStaticMesh(
    makeBufferGeometry(asphaltPos, asphaltNorm, asphaltUv),
    asphaltMat,
    1,
    "road-asphalt",
  );
  addStaticMesh(
    makeBufferGeometry(curbPos, curbNorm, curbUv),
    curbMat,
    1,
    "road-curbs",
  );
  addStaticMesh(
    makeBufferGeometry(apronPos, apronNorm, apronUv),
    apronMat,
    2,
    "road-aprons",
  );
  addStaticMesh(
    makeBufferGeometry(markPos, markNorm, markUv),
    markingMat,
    2,
    "road-lane-markings",
  );
  addStaticMesh(
    makeBufferGeometry(crossPos, crossNorm, crossUv),
    crosswalkMat,
    3,
    "road-crosswalks",
  );

  const sidewalkMat = curbMat.clone();
  sidewalkMat.color.setHex(0xd0cbc0);
  materials.push(sidewalkMat);
  addStaticMesh(makeBufferGeometry(sidewalkPos, sidewalkNorm, sidewalkUv), sidewalkMat, 1, "road-sidewalks");

  const metal = new THREE.MeshStandardMaterial({ color: 0x47595a, roughness: 0.67 });
  const dark = new THREE.MeshStandardMaterial({ color: 0x333737, roughness: 0.75 });
  const roof = new THREE.MeshStandardMaterial({ color: 0x839897, roughness: 0.76 });
  const glass = new THREE.MeshStandardMaterial({ color: 0xb6c8c8, transparent: true, opacity: 0.58, depthWrite: false, roughness: 0.32 });
  const seat = new THREE.MeshStandardMaterial({ color: 0x87715c, roughness: 0.85 });
  const sign = new THREE.MeshStandardMaterial({ color: 0x285880, roughness: 0.72 });
  const tactile = new THREE.MeshStandardMaterial({ color: 0xb99a54, roughness: 0.85 });
  const lampLens = new THREE.MeshStandardMaterial({ color: 0xf1e3c1, emissive: 0xe5bb75, emissiveIntensity: 0 });
  materials.push(metal, dark, roof, glass, seat, sign, tactile, lampLens);

  function furniture(
    entries: typeof shelters, geometry: THREE.BufferGeometry, material: THREE.Material,
    offset: [number, number, number],
  ) {
    geometries.push(geometry);
    geometry.translate(...offset);
    if (!entries.length) return;
    const mesh = new THREE.InstancedMesh(geometry, material, entries.length);
    const object = new THREE.Object3D();
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      object.position.set(entry.x, 0.1, entry.z);
      object.rotation.y = entry.yaw;
      object.updateMatrix();
      mesh.setMatrixAt(i, object.matrix);
    }
    mesh.castShadow = !material.transparent;
    mesh.receiveShadow = true;
    mesh.instanceMatrix.needsUpdate = true;
    group.add(mesh);
  }
  furniture(shelters, new THREE.BoxGeometry(5.1, 0.16, 1.65), sign, [0, 2.48, 0]);
  furniture(shelters, new THREE.BoxGeometry(4.8, 1.75, 0.055), glass, [0, 1.36, -0.66]);
  furniture(shelters, new THREE.BoxGeometry(3.2, 0.12, 0.45), seat, [0, 0.49, -0.38]);
  furniture(shelters, new THREE.BoxGeometry(5.8, 0.10, 2.5), roof, [0, 0.025, 0.05]);
  furniture(shelters, new THREE.BoxGeometry(4.9, 0.016, 0.30), tactile, [0, 0.086, 1.08]);
  furniture(shelters, new THREE.BoxGeometry(0.42, 0.33, 0.08), sign, [2.15, 2.24, 0.81]);
  furniture(shelters, new THREE.BoxGeometry(0.42, 0.64, 0.04), roof, [1.94, 1.65, -0.618]);
  for (const x of [-2.36, 2.36]) {
    furniture(shelters, new THREE.BoxGeometry(0.10, 2.45, 0.1), metal, [x, 1.225, -0.63]);
    furniture(shelters, new THREE.BoxGeometry(0.055, 1.75, 1.04), glass, [x, 1.36, -0.13]);
  }
  furniture(signals, new THREE.CylinderGeometry(0.062, 0.087, 3.8, 10), metal, [0, 1.9, 0]);
  furniture(signals, new THREE.BoxGeometry(0.31, 0.8, 0.27), dark, [0, 3.55, 0]);
  for (const [i, color] of [0x952b28, 0x8c692d, 0x4d8e62].entries()) {
    const lens = new THREE.MeshStandardMaterial({ color, roughness: 0.58 });
    materials.push(lens);
    furniture(signals, new THREE.SphereGeometry(0.087, 10, 6), lens, [0, 3.78 - 0.23 * i, 0.13]);
  }
  furniture(lamps, new THREE.CylinderGeometry(0.05, 0.092, 7.3, 10), metal, [0, 3.65, 0]);
  furniture(lamps, new THREE.BoxGeometry(0.08, 0.1, 1.4), metal, [0, 7.22, -0.65]);
  furniture(lamps, new THREE.BoxGeometry(0.34, 0.17, 0.66), roof, [0, 7.16, -1.33]);
  furniture(lamps, new THREE.BoxGeometry(0.29, 0.025, 0.52), lampLens, [0, 7.066, -1.33]);
  const poolGeometry = new THREE.PlaneGeometry(15, 12);
  poolGeometry.rotateX(-Math.PI / 2);
  geometries.push(poolGeometry);
  const poolMaterial = new THREE.ShaderMaterial({
    uniforms: { strength: { value: 0 } },
    vertexShader: `
      varying vec2 uvLight;
      void main() {
        uvLight = uv;
        gl_Position = projectionMatrix * modelViewMatrix * instanceMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: `
      uniform float strength;
      varying vec2 uvLight;
      void main() {
        float fade = 1.0 - smoothstep(0.08, 0.5, length(uvLight - 0.5));
        gl_FragColor = vec4(0.95, 0.72, 0.43, strength * fade * fade);
      }`,
    transparent: true, blending: THREE.AdditiveBlending, depthWrite: false,
  });
  materials.push(poolMaterial);
  const pools = new THREE.InstancedMesh(poolGeometry, poolMaterial, lamps.length);
  const lampTransform = new THREE.Object3D();
  for (const [i, lamp] of lamps.entries()) {
    lampTransform.rotation.y = lamp.yaw;
    lampTransform.position.set(lamp.x - 4.1 * Math.sin(lamp.yaw), 0.072, lamp.z - 4.1 * Math.cos(lamp.yaw));
    lampTransform.updateMatrix();
    pools.setMatrixAt(i, lampTransform.matrix);
  }
  pools.renderOrder = 2;
  pools.visible = false;
  group.add(pools);

  // 8. Instanced directional lane arrows
  if (arrowTransforms.length > 0) {
    // PlaneGeometry(width=1.45m, height=4.2m) rotated flat to XZ plane:
    // After rotateX(-PI/2), canvas top (v=1) points toward -Z.
    const arrowGeom = new THREE.PlaneGeometry(1.45, 4.2);
    arrowGeom.rotateX(-Math.PI / 2);
    geometries.push(arrowGeom);

    const arrowInstanced = new THREE.InstancedMesh(
      arrowGeom,
      arrowMat,
      arrowTransforms.length,
    );
    arrowInstanced.name = "road-lane-arrows";
    arrowInstanced.castShadow = false;
    arrowInstanced.receiveShadow = true;
    arrowInstanced.frustumCulled = false;
    arrowInstanced.renderOrder = 3;

    const dummy = new THREE.Object3D();
    for (let i = 0; i < arrowTransforms.length; i++) {
      const a = arrowTransforms[i];
      // Local forward (-Z) rotated by yaw around +Y becomes (-sin(yaw), -cos(yaw)).
      // Match to (tx, tz): yaw = atan2(-tx, -tz).
      dummy.position.set(a.x, Y_ARROWS, a.z);
      dummy.rotation.set(0, Math.atan2(-a.tx, -a.tz), 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      arrowInstanced.setMatrixAt(i, dummy.matrix);
    }
    arrowInstanced.instanceMatrix.needsUpdate = true;
    group.add(arrowInstanced);
  }

  const setAtmosphere = (preset: AtmospherePreset) => {
    const t = ROAD_THEMES[preset];
    asphaltMat.color.setHex(t.asphalt);
    apronMat.color.setHex(t.asphalt);
    curbMat.color.setHex(t.curb);
    sidewalkMat.color.setHex(preset === "day" ? 0xd0cbc0 : t.curb);
    markingMat.color.setHex(t.marking);
    markingMat.opacity = t.markingOpacity;
    crosswalkMat.color.setHex(t.marking);
    crosswalkMat.opacity = t.markingOpacity;
    for (const paint of [markingMat, crosswalkMat]) {
      paint.emissive.setHex(0x92a6ba);
      paint.emissiveIntensity = preset === "night" ? 0.13 : preset === "dusk" ? 0.035 : 0;
    }
    arrowMat.color.setHex(t.arrowColor);
    arrowMat.opacity = t.arrowOpacity;
    lampLens.emissiveIntensity = preset === "day" ? 0 : preset === "dusk" ? 0.8 : 1.3;
    poolMaterial.uniforms.strength.value = preset === "day" ? 0 : preset === "dusk" ? 0.09 : 0.19;
    pools.visible = preset !== "day";
  };

  const dispose = () => {
    for (const g of geometries) g.dispose();
    for (const m of materials) m.dispose();
    for (const tex of textures) tex.dispose();
    group.clear();
  };

  return { group, setAtmosphere, dispose };
}
