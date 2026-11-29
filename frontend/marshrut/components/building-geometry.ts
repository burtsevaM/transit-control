import * as THREE from "three";
import type { AtmospherePreset, SimCartography } from "@/lib/sim-types";

export type RealisticBuildingsHandle = {
  group: THREE.Group;
  setAtmosphere(preset: AtmospherePreset): void;
  dispose(): void;
};

type Pt2 = { x: number; z: number };

type MeshBuffers = {
  positions: number[];
  normals: number[];
  uvs: number[];
  colors: number[];
};

function createBuffers(): MeshBuffers {
  return { positions: [], normals: [], uvs: [], colors: [] };
}

function pushTri(
  buf: MeshBuffers,
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
  cx: number,
  cy: number,
  cz: number,
  nx: number,
  ny: number,
  nz: number,
  u0: number,
  v0: number,
  u1: number,
  v1: number,
  u2: number,
  v2: number,
  r: number,
  g: number,
  b: number,
) {
  buf.positions.push(ax, ay, az, bx, by, bz, cx, cy, cz);
  buf.normals.push(nx, ny, nz, nx, ny, nz, nx, ny, nz);
  buf.uvs.push(u0, v0, u1, v1, u2, v2);
  buf.colors.push(r, g, b, r, g, b, r, g, b);
}

function pushQuad(
  buf: MeshBuffers,
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
  cx: number,
  cy: number,
  cz: number,
  dx: number,
  dy: number,
  dz: number,
  nx: number,
  ny: number,
  nz: number,
  ua: number,
  va: number,
  ub: number,
  vb: number,
  uc: number,
  vc: number,
  ud: number,
  vd: number,
  r: number,
  g: number,
  b: number,
) {
  // Quad vertices in CCW order as viewed from +normal: A -> B -> C -> D
  pushTri(
    buf,
    ax,
    ay,
    az,
    bx,
    by,
    bz,
    cx,
    cy,
    cz,
    nx,
    ny,
    nz,
    ua,
    va,
    ub,
    vb,
    uc,
    vc,
    r,
    g,
    b,
  );
  pushTri(
    buf,
    ax,
    ay,
    az,
    cx,
    cy,
    cz,
    dx,
    dy,
    dz,
    nx,
    ny,
    nz,
    ua,
    va,
    uc,
    vc,
    ud,
    vd,
    r,
    g,
    b,
  );
}

function buildGeometryFromBuffers(buf: MeshBuffers): THREE.BufferGeometry | null {
  if (buf.positions.length === 0) return null;
  const geom = new THREE.BufferGeometry();
  geom.setAttribute(
    "position",
    new THREE.Float32BufferAttribute(buf.positions, 3),
  );
  geom.setAttribute(
    "normal",
    new THREE.Float32BufferAttribute(buf.normals, 3),
  );
  geom.setAttribute("uv", new THREE.Float32BufferAttribute(buf.uvs, 2));
  geom.setAttribute("color", new THREE.Float32BufferAttribute(buf.colors, 3));
  geom.computeBoundingSphere();
  return geom;
}

function hash2(x: number, z: number): number {
  const s = Math.sin(x * 12.9898 + z * 78.233) * 43758.5453123;
  return s - Math.floor(s);
}

/**
 * Calm, natural Siberian residential & civic architectural wall tints.
 * Zero garish or neon colors.
 */
const WALL_PALETTE_HEX = [
  0xe6dfd3, // warm cream plaster
  0xded4c4, // pale sand brick
  0xd8dde2, // soft Nordic light-gray
  0xd8c7b8, // muted terracotta-beige
  0xe3ddd3, // light warm limestone
  0xd4dadf, // cool architectural concrete-white
];

const PLINTH_PALETTE_HEX = [0x9ca3a8, 0x8f969c, 0x999890, 0x939aa0];
const ROOF_DECK_PALETTE_HEX = [0x596069, 0x525861, 0x606770, 0x565d66];
const PARAPET_WALL_HEX = 0xc3c8ce;
const PARAPET_CAP_HEX = 0xd2d6dc;
const PARAPET_INNER_HEX = 0x8b929a;
const PENTHOUSE_PALETTE_HEX = [0xbcc2c9, 0xb2b9c2, 0xc3bdb4];

function hexToRgb(hex: number, shade = 1): [number, number, number] {
  const r = Math.min(1, (((hex >> 16) & 0xff) / 255) * shade);
  const g = Math.min(1, (((hex >> 8) & 0xff) / 255) * shade);
  const b = Math.min(1, ((hex & 0xff) / 255) * shade);
  return [r, g, b];
}

/**
 * Offsets a CW-from-above polygon ring by `offset` meters along mitered outward normals
 * (`offset > 0` expands outward; `offset < 0` insets inward).
 * Clamps miter length to prevent spikes on sharp corners.
 */
function offsetPolygonRing(pts: Pt2[], offset: number): Pt2[] {
  const n = pts.length;
  const result: Pt2[] = new Array(n);
  const maxMiter = Math.abs(offset) * 1.95;

  for (let i = 0; i < n; i++) {
    const prev = pts[(i - 1 + n) % n];
    const curr = pts[i];
    const next = pts[(i + 1) % n];

    const dx1 = curr.x - prev.x;
    const dz1 = curr.z - prev.z;
    const l1 = Math.hypot(dx1, dz1) || 1;
    const n1x = dz1 / l1;
    const n1z = -dx1 / l1;

    const dx2 = next.x - curr.x;
    const dz2 = next.z - curr.z;
    const l2 = Math.hypot(dx2, dz2) || 1;
    const n2x = dz2 / l2;
    const n2z = -dx2 / l2;

    let mx = n1x + n2x;
    let mz = n1z + n2z;
    const mLen = Math.hypot(mx, mz);

    if (mLen < 1e-4) {
      result[i] = { x: curr.x + n1x * offset, z: curr.z + n1z * offset };
      continue;
    }

    mx /= mLen;
    mz /= mLen;
    const dot = Math.max(0.38, mx * n1x + mz * n1z);
    const rawDist = offset / dot;
    const clampedDist =
      Math.sign(rawDist) * Math.min(Math.abs(rawDist), maxMiter);

    result[i] = {
      x: curr.x + mx * clampedDist,
      z: curr.z + mz * clampedDist,
    };
  }
  return result;
}

function pointInPolygon(x: number, z: number, pts: Pt2[]): boolean {
  let inside = false;
  const n = pts.length;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = pts[i].x;
    const zi = pts[i].z;
    const xj = pts[j].x;
    const zj = pts[j].z;
    const intersect =
      zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function addOrientedBox(
  buf: MeshBuffers,
  cx: number,
  cz: number,
  y0: number,
  y1: number,
  halfW: number,
  halfD: number,
  angleRad: number,
  sideColor: [number, number, number],
  topColor: [number, number, number],
) {
  const cos = Math.cos(angleRad);
  const sin = Math.sin(angleRad);

  // Local corners in CW-from-above order
  const local: [number, number][] = [
    [-halfW, -halfD],
    [halfW, -halfD],
    [halfW, halfD],
    [-halfW, halfD],
  ];
  const world: Pt2[] = local.map(([lx, lz]) => ({
    x: cx + lx * cos - lz * sin,
    z: cz + lx * sin + lz * cos,
  }));

  const [sr, sg, sb] = sideColor;
  const [tr, tg, tb] = topColor;

  for (let i = 0; i < 4; i++) {
    const a = world[i];
    const b = world[(i + 1) % 4];
    const dx = b.x - a.x;
    const dz = b.z - a.z;
    const len = Math.hypot(dx, dz) || 1;
    const nx = dz / len;
    const nz = -dx / len;
    pushQuad(
      buf,
      a.x,
      y0,
      a.z,
      a.x,
      y1,
      a.z,
      b.x,
      y1,
      b.z,
      b.x,
      y0,
      b.z,
      nx,
      0,
      nz,
      0,
      0,
      0,
      1,
      1,
      1,
      1,
      0,
      sr,
      sg,
      sb,
    );
  }

  // Top face (CCW from +Y: world[0] -> world[3] -> world[2] -> world[1])
  pushQuad(
    buf,
    world[0].x,
    y1,
    world[0].z,
    world[3].x,
    y1,
    world[3].z,
    world[2].x,
    y1,
    world[2].z,
    world[1].x,
    y1,
    world[1].z,
    0,
    1,
    0,
    0,
    0,
    0,
    1,
    1,
    1,
    1,
    0,
    tr,
    tg,
    tb,
  );
}

type FacadeTextureSet = {
  map: THREE.CanvasTexture;
  roughnessMap: THREE.CanvasTexture;
  bumpMap: THREE.CanvasTexture;
  emissiveMap: THREE.CanvasTexture;
  plinthMap: THREE.CanvasTexture;
};

/**
 * Generates a crisp 1024x1024 procedural PBR texture set representing a 4x4 grid
 * of Siberian apartment/office bays (each bay = 2.8m wide x 3.0m tall).
 *
 * Columns 0..3 and rows 0..3 feature subtle architectural variety (2-pane windows,
 * 3-pane wide windows, loggia alcoves) with recessed top lintel shadows, crisp
 * sills, thin light mullions, and soft sky-blue reflective glass panes.
 */
function createFacadePbrTextures(): FacadeTextureSet | null {
  if (typeof document === "undefined") return null;

  const SIZE = 1024;
  const CELLS = 4;
  const CELL = SIZE / CELLS; // 256px per bay

  const diffCanvas = document.createElement("canvas");
  diffCanvas.width = SIZE;
  diffCanvas.height = SIZE;
  const dCtx = diffCanvas.getContext("2d");

  const roughCanvas = document.createElement("canvas");
  roughCanvas.width = SIZE;
  roughCanvas.height = SIZE;
  const rCtx = roughCanvas.getContext("2d");

  const bumpCanvas = document.createElement("canvas");
  bumpCanvas.width = SIZE;
  bumpCanvas.height = SIZE;
  const bCtx = bumpCanvas.getContext("2d");

  const emisCanvas = document.createElement("canvas");
  emisCanvas.width = SIZE;
  emisCanvas.height = SIZE;
  const eCtx = emisCanvas.getContext("2d");

  if (!dCtx || !rCtx || !bCtx || !eCtx) return null;

  // 1. Base neutral plaster wall (tinted per building via vertex colors)
  dCtx.fillStyle = "#f7f5f1";
  dCtx.fillRect(0, 0, SIZE, SIZE);

  // Matte plaster roughness (~0.88 -> 225/255)
  rCtx.fillStyle = "rgb(225, 225, 225)";
  rCtx.fillRect(0, 0, SIZE, SIZE);

  // Wall surface elevation in bump map (proud surface = 198)
  bCtx.fillStyle = "rgb(198, 198, 198)";
  bCtx.fillRect(0, 0, SIZE, SIZE);

  // Emissive map starts completely black
  eCtx.fillStyle = "#000000";
  eCtx.fillRect(0, 0, SIZE, SIZE);

  // Subtle stucco/precast texture grain on walls
  for (let i = 0; i < 4200; i++) {
    const gx = Math.floor(hash2(i * 1.13, i * 0.71) * SIZE);
    const gy = Math.floor(hash2(i * 2.37, i * 1.91) * SIZE);
    const gw = 2 + (i % 5);
    const gh = 2 + (i % 3);
    const bright = i % 2 === 0;
    dCtx.fillStyle = bright
      ? "rgba(255, 255, 255, 0.09)"
      : "rgba(95, 90, 82, 0.055)";
    dCtx.fillRect(gx, gy, gw, gh);
    bCtx.fillStyle = bright ? "rgb(204, 204, 204)" : "rgb(191, 191, 191)";
    bCtx.fillRect(gx, gy, gw, gh);
  }

  // Horizontal precast floor slab joints & subtle shadow bands
  for (let row = 0; row < CELLS; row++) {
    const yJoint = row * CELL;
    dCtx.fillStyle = "rgba(85, 88, 94, 0.16)";
    dCtx.fillRect(0, yJoint, SIZE, 4);
    dCtx.fillStyle = "rgba(255, 255, 255, 0.25)";
    dCtx.fillRect(0, yJoint + 4, SIZE, 2);

    bCtx.fillStyle = "rgb(162, 162, 162)";
    bCtx.fillRect(0, yJoint, SIZE, 4);
  }

  // Faint vertical concrete panel joints along bay edges
  for (let col = 0; col < CELLS; col++) {
    const xJoint = col * CELL;
    dCtx.fillStyle = "rgba(90, 94, 100, 0.10)";
    dCtx.fillRect(xJoint, 0, 2, SIZE);
    bCtx.fillStyle = "rgb(176, 176, 176)";
    bCtx.fillRect(xJoint, 0, 2, SIZE);
  }

  // Realistic ~30% lit windows mask for dusk/night (5 of 16 cells)
  const litCells = new Set([
    "0,1",
    "1,3",
    "2,0",
    "3,2",
    "2,2",
  ]);

  // 2. Paint recessed sky-blue windows across the 4x4 grid
  for (let row = 0; row < CELLS; row++) {
    for (let col = 0; col < CELLS; col++) {
      const cx = col * CELL;
      const cy = row * CELL;
      const cellSeed = hash2(col * 17.3 + 5.1, row * 29.7 + 11.4);

      // Keep outer 38px on left & right strictly solid plaster so corner piers
      // (mapped to u in [0.004, 0.032]) stay 100% pure wall with zero windows!
      const isWideBay = col === 2 && row % 2 === 0;
      const padX = isWideBay ? 42 : 48;
      const winX = cx + padX;
      const winW = CELL - padX * 2; // 160..172px
      const winY = cy + 38;
      const winH = 156;

      // Soft ambient occlusion halo around recessed window opening
      dCtx.fillStyle = "rgba(62, 68, 76, 0.14)";
      dCtx.fillRect(winX - 4, winY - 4, winW + 8, winH + 10);

      // Deep recessed reveal cavity (lintel shadow at top + side reveals)
      dCtx.fillStyle = "#4d5661";
      dCtx.fillRect(winX, winY, winW, winH);

      // Lighter left/right inner jamb depth
      dCtx.fillStyle = "#7a838e";
      dCtx.fillRect(winX + 5, winY + 12, winW - 10, winH - 12);

      // Bump: recessed alcove depth (dark = recessed)
      bCtx.fillStyle = "rgb(48, 48, 48)";
      bCtx.fillRect(winX, winY, winW, winH);

      // Roughness on alcove reveals
      rCtx.fillStyle = "rgb(205, 205, 205)";
      rCtx.fillRect(winX, winY, winW, winH);

      // Crisp white/light-gray PVC outer window frame inset inside alcove
      const fX = winX + 8;
      const fY = winY + 11;
      const fW = winW - 16;
      const fH = winH - 16;

      dCtx.fillStyle = "#e6eaef";
      dCtx.fillRect(fX, fY, fW, fH);
      bCtx.fillStyle = "rgb(112, 112, 112)";
      bCtx.fillRect(fX, fY, fW, fH);
      rCtx.fillStyle = "rgb(148, 148, 148)";
      rCtx.fillRect(fX, fY, fW, fH);

      // Inner glass area
      const gX = fX + 6;
      const gY = fY + 6;
      const gW = fW - 12;
      const gH = fH - 12;

      // Soft sky-blue tinted glass gradient (tuned so vertex-color tinting lands
      // right on natural #7ba9cc -> #a1c8e4 reflective Siberian sky glass!)
      const skyGrad = dCtx.createLinearGradient(gX, gY, gX, gY + gH);
      if (cellSeed < 0.35) {
        skyGrad.addColorStop(0, "#6fa5d4");
        skyGrad.addColorStop(0.55, "#8ec1e8");
        skyGrad.addColorStop(1, "#b4daf5");
      } else if (cellSeed < 0.72) {
        skyGrad.addColorStop(0, "#75addb");
        skyGrad.addColorStop(0.5, "#94c6ec");
        skyGrad.addColorStop(1, "#badff7");
      } else {
        skyGrad.addColorStop(0, "#689ec9");
        skyGrad.addColorStop(0.55, "#87b9e0");
        skyGrad.addColorStop(1, "#add5f0");
      }
      dCtx.fillStyle = skyGrad;
      dCtx.fillRect(gX, gY, gW, gH);

      // Subtle diagonal sky / cloud sheen across glass panes
      dCtx.save();
      dCtx.beginPath();
      dCtx.rect(gX, gY, gW, gH);
      dCtx.clip();

      const sheen = dCtx.createLinearGradient(gX, gY, gX + gW, gY + gH);
      sheen.addColorStop(0, "rgba(255, 255, 255, 0.0)");
      sheen.addColorStop(0.38, "rgba(235, 248, 255, 0.24)");
      sheen.addColorStop(0.54, "rgba(255, 255, 255, 0.05)");
      sheen.addColorStop(0.76, "rgba(220, 240, 255, 0.16)");
      sheen.addColorStop(1, "rgba(255, 255, 255, 0.0)");
      dCtx.fillStyle = sheen;
      dCtx.fillRect(gX, gY, gW, gH);

      // Subtle dark interior depth shadow near top of glass pane (under lintel)
      const topShade = dCtx.createLinearGradient(gX, gY, gX, gY + 34);
      topShade.addColorStop(0, "rgba(24, 42, 62, 0.42)");
      topShade.addColorStop(1, "rgba(24, 42, 62, 0.0)");
      dCtx.fillStyle = topShade;
      dCtx.fillRect(gX, gY, gW, 34);

      // Hint of light curtains / blinds on some apartments
      if (cellSeed > 0.58) {
        dCtx.fillStyle = "rgba(235, 240, 246, 0.20)";
        dCtx.fillRect(gX, gY, gW * 0.22, gH);
        dCtx.fillRect(gX + gW * 0.78, gY, gW * 0.22, gH);
      }
      dCtx.restore();

      // Low glass roughness (~0.14 -> 36/255) for crisp sunlight glints
      rCtx.fillStyle = "rgb(36, 36, 36)";
      rCtx.fillRect(gX, gY, gW, gH);

      // Deepest bump for glass pane
      bCtx.fillStyle = "rgb(28, 28, 28)";
      bCtx.fillRect(gX, gY, gW, gH);

      // Warm interior emissive glow on ~30% of windows (used in dusk/night only)
      const isLit = litCells.has(`${col},${row}`);
      if (isLit) {
        const warmGrad = eCtx.createLinearGradient(gX, gY, gX, gY + gH);
        if (cellSeed < 0.45) {
          warmGrad.addColorStop(0, "#f5be6b");
          warmGrad.addColorStop(0.65, "#ffd99a");
          warmGrad.addColorStop(1, "#e8aa54");
        } else {
          warmGrad.addColorStop(0, "#e8b468");
          warmGrad.addColorStop(0.55, "#ffdfb0");
          warmGrad.addColorStop(1, "#d99e4e");
        }
        eCtx.fillStyle = warmGrad;
        eCtx.fillRect(gX, gY, gW, gH);
      }

      // Crisp thin white/light-gray mullions & transom bar
      const drawMullion = (mx: number, my: number, mw: number, mh: number) => {
        dCtx.fillStyle = "#e2e7ec";
        dCtx.fillRect(mx, my, mw, mh);
        rCtx.fillStyle = "rgb(155, 155, 155)";
        rCtx.fillRect(mx, my, mw, mh);
        bCtx.fillStyle = "rgb(120, 120, 120)";
        bCtx.fillRect(mx, my, mw, mh);
        // Mullions block interior light cleanly in silhouette
        eCtx.fillStyle = "#000000";
        eCtx.fillRect(mx, my, mw, mh);
      };

      if (isWideBay) {
        // 3-pane Siberian apartment window
        const p1 = Math.round(gX + gW / 3);
        const p2 = Math.round(gX + (gW * 2) / 3);
        drawMullion(p1 - 2, gY, 5, gH);
        drawMullion(p2 - 2, gY, 5, gH);
        drawMullion(gX, gY + Math.round(gH * 0.28), gW, 4);
      } else {
        // Classic 2-pane + upper transom window
        const midX = Math.round(gX + gW * 0.5);
        drawMullion(midX - 2, gY, 5, gH);
        drawMullion(gX, gY + Math.round(gH * 0.27), gW, 4);
      }

      // Projecting concrete window sill ledge below the window + soft drop shadow
      const sillX = winX - 6;
      const sillY = winY + winH - 2;
      const sillW = winW + 12;
      const sillH = 11;

      // Drop shadow under sill
      dCtx.fillStyle = "rgba(48, 54, 62, 0.24)";
      dCtx.fillRect(sillX + 2, sillY + sillH, sillW - 4, 8);

      // Bright top bevel of sill
      dCtx.fillStyle = "#eef1f4";
      dCtx.fillRect(sillX, sillY, sillW, 5);
      dCtx.fillStyle = "#c9cfd6";
      dCtx.fillRect(sillX, sillY + 5, sillW, sillH - 5);

      bCtx.fillStyle = "rgb(246, 246, 246)";
      bCtx.fillRect(sillX, sillY, sillW, sillH);
      rCtx.fillStyle = "rgb(212, 212, 212)";
      rCtx.fillRect(sillX, sillY, sillW, sillH);
    }
  }

  // 3. Procedural concrete/stone plinth texture (512x256)
  const plinthCanvas = document.createElement("canvas");
  plinthCanvas.width = 512;
  plinthCanvas.height = 256;
  const pCtx = plinthCanvas.getContext("2d");
  if (pCtx) {
    pCtx.fillStyle = "#e6e8ea";
    pCtx.fillRect(0, 0, 512, 256);

    // Subtle stone/concrete block coursing
    for (let row = 0; row < 4; row++) {
      const y = row * 64;
      pCtx.fillStyle = "rgba(55, 60, 68, 0.14)";
      pCtx.fillRect(0, y, 512, 3);
      const offset = (row % 2) * 64;
      for (let col = 0; col < 4; col++) {
        const x = (col * 128 + offset) % 512;
        pCtx.fillStyle = "rgba(55, 60, 68, 0.11)";
        pCtx.fillRect(x, y, 2, 64);
      }
    }
    // Slight ground-level weathering gradient at bottom of plinth
    const wGrad = pCtx.createLinearGradient(0, 160, 0, 256);
    wGrad.addColorStop(0, "rgba(42, 48, 54, 0.0)");
    wGrad.addColorStop(1, "rgba(42, 48, 54, 0.24)");
    pCtx.fillStyle = wGrad;
    pCtx.fillRect(0, 160, 512, 96);

    // Fine stone speckles
    for (let i = 0; i < 1600; i++) {
      const sx = Math.floor(hash2(i * 1.7, i * 0.9) * 512);
      const sy = Math.floor(hash2(i * 2.9, i * 1.3) * 256);
      pCtx.fillStyle =
        i % 2 === 0 ? "rgba(255,255,255,0.08)" : "rgba(40,45,52,0.08)";
      pCtx.fillRect(sx, sy, 2, 2);
    }
  }

  const configureTex = (
    canvas: HTMLCanvasElement,
    srgb: boolean,
  ): THREE.CanvasTexture => {
    const tex = new THREE.CanvasTexture(canvas);
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.anisotropy = 8;
    tex.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    tex.needsUpdate = true;
    return tex;
  };

  return {
    map: configureTex(diffCanvas, true),
    roughnessMap: configureTex(roughCanvas, false),
    bumpMap: configureTex(bumpCanvas, false),
    emissiveMap: configureTex(emisCanvas, true),
    plinthMap: configureTex(plinthCanvas, true),
  };
}

const BAY_WIDTH_M = 2.8;
const FLOOR_HEIGHT_M = 3.0;
const CELLS_PER_TILE = 4;
const SOLID_U0 = 0.004;
const SOLID_U1 = 0.032;

/**
 * Builds realistic multi-tier 3D architectural buildings for Surgut:
 *  - Ground plinth / socle (`цоколь`) with proud concrete ledge
 *  - Main wall facades with recessed sky-blue glass windows (1024x1024 PBR set)
 *  - Roofline parapet rim (`парапет кровли`) + recessed flat roof deck
 *  - Rooftop mechanical/elevator penthouse boxes on buildings >= 14m
 */
export function buildRealisticBuildings(
  cartography: SimCartography,
  toEnu: (lon: number, lat: number) => [number, number],
): RealisticBuildingsHandle {
  const plinthBuf = createBuffers();
  const facadeBuf = createBuffers();
  const roofBuf = createBuffers();
  const penthouseBuf = createBuffers();

  for (const building of cartography.buildings) {
    const rawRing = building.outline;
    if (!rawRing || rawRing.length < 3) continue;

    // Strip closing duplicate vertex
    const last = rawRing[rawRing.length - 1];
    const rawLen =
      rawRing.length > 3 &&
      rawRing[0][0] === last[0] &&
      rawRing[0][1] === last[1]
        ? rawRing.length - 1
        : rawRing.length;
    if (rawLen < 3) continue;

    // Convert to ENU meters & collapse tiny consecutive duplicate vertices
    const pts: Pt2[] = [];
    for (let i = 0; i < rawLen; i++) {
      const [x, z] = toEnu(rawRing[i][0], rawRing[i][1]);
      if (!Number.isFinite(x) || !Number.isFinite(z)) continue;
      const prev = pts[pts.length - 1];
      if (prev && Math.hypot(x - prev.x, z - prev.z) < 0.15) continue;
      pts.push({ x, z });
    }
    if (
      pts.length > 3 &&
      Math.hypot(
        pts[0].x - pts[pts.length - 1].x,
        pts[0].z - pts[pts.length - 1].z,
      ) < 0.15
    ) {
      pts.pop();
    }
    const ringLen = pts.length;
    if (ringLen < 3) continue;

    // Signed area in (x, z): positive = CW when viewed from +Y
    let area2 = 0;
    let cx = 0;
    let cz = 0;
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;

    for (let i = 0; i < ringLen; i++) {
      const a = pts[i];
      const b = pts[(i + 1) % ringLen];
      area2 += a.x * b.z - b.x * a.z;
      cx += a.x;
      cz += a.z;
      if (a.x < minX) minX = a.x;
      if (a.x > maxX) maxX = a.x;
      if (a.z < minZ) minZ = a.z;
      if (a.z > maxZ) maxZ = a.z;
    }
    const areaSqM = Math.abs(area2) * 0.5;
    if (areaSqM < 4.0) continue;

    // Normalize to CW-from-above
    if (area2 < 0) pts.reverse();
    cx /= ringLen;
    cz /= ringLen;

    const h = Math.max(4.5, Math.min(85, building.height_m || 12));
    const plinthH = Math.min(2.0, h * 0.3);
    const parapetH = 0.55;
    const minSpan = Math.min(maxX - minX, maxZ - minZ);
    const parapetThick = Math.min(0.45, Math.max(0.18, minSpan * 0.12));

    const seed1 = hash2(cx, cz);
    const seed2 = hash2(cx * 0.37 + 19.1, cz * 0.61 - 7.3);
    const shade = 0.94 + seed2 * 0.11;

    const wallHex =
      WALL_PALETTE_HEX[Math.floor(seed1 * WALL_PALETTE_HEX.length)];
    const [wr, wg, wb] = hexToRgb(wallHex, shade);

    const plinthHex =
      PLINTH_PALETTE_HEX[Math.floor(seed2 * PLINTH_PALETTE_HEX.length)];
    const [pr, pg, pb] = hexToRgb(plinthHex, 0.96 + seed1 * 0.08);
    const [plCapR, plCapG, plCapB] = hexToRgb(plinthHex, 1.08);

    const roofHex =
      ROOF_DECK_PALETTE_HEX[Math.floor(seed1 * ROOF_DECK_PALETTE_HEX.length)];
    const [rr, rg, rb] = hexToRgb(roofHex, 0.95 + seed2 * 0.1);

    const [parOutR, parOutG, parOutB] = hexToRgb(PARAPET_WALL_HEX, shade);
    const [parCapR, parCapG, parCapB] = hexToRgb(PARAPET_CAP_HEX, shade);
    const [parInR, parInG, parInB] = hexToRgb(PARAPET_INNER_HEX, shade);

    // -----------------------------------------------------------------------
    // A. Ground plinth / socle (`цоколь`, y = 0 .. plinthH) slightly proud (+0.10m)
    // -----------------------------------------------------------------------
    const plinthRing = offsetPolygonRing(pts, 0.1);
    for (let i = 0; i < ringLen; i++) {
      const pa = plinthRing[i];
      const pbPt = plinthRing[(i + 1) % ringLen];
      const wa = pts[i];
      const wbPt = pts[(i + 1) % ringLen];

      const dx = pbPt.x - pa.x;
      const dz = pbPt.z - pa.z;
      const edgeLen = Math.hypot(dx, dz);
      if (edgeLen < 0.05) continue;
      const nx = dz / edgeLen;
      const nz = -dx / edgeLen;
      const uLen = edgeLen / 4.0;

      // Outer vertical plinth face
      pushQuad(
        plinthBuf,
        pa.x,
        0,
        pa.z,
        pa.x,
        plinthH,
        pa.z,
        pbPt.x,
        plinthH,
        pbPt.z,
        pbPt.x,
        0,
        pbPt.z,
        nx,
        0,
        nz,
        0,
        0,
        0,
        1,
        uLen,
        1,
        uLen,
        0,
        pr,
        pg,
        pb,
      );

      // Top plinth ledge cap bridging proud plinth back to main facade wall
      pushQuad(
        plinthBuf,
        pa.x,
        plinthH,
        pa.z,
        wa.x,
        plinthH,
        wa.z,
        wbPt.x,
        plinthH,
        wbPt.z,
        pbPt.x,
        plinthH,
        pbPt.z,
        0,
        1,
        0,
        0,
        0,
        0,
        0.15,
        uLen,
        0.15,
        uLen,
        0,
        plCapR,
        plCapG,
        plCapB,
      );
    }

    // -----------------------------------------------------------------------
    // B. Main wall facades with recessed sky-blue windows (`y = plinthH .. h`)
    //    Integer floor count + clean top frieze band + solid corner piers
    // -----------------------------------------------------------------------
    const wallSpanH = Math.max(2.0, h - plinthH);
    const minFriezeH = 0.55;
    const nFloors = Math.max(
      1,
      Math.floor((wallSpanH - minFriezeH) / FLOOR_HEIGHT_M),
    );
    const winTopY = Math.min(h - 0.35, plinthH + nFloors * FLOOR_HEIGHT_M);
    const vColOffset = Math.floor(seed1 * CELLS_PER_TILE) / CELLS_PER_TILE;
    const vRowOffset = Math.floor(seed2 * CELLS_PER_TILE) / CELLS_PER_TILE;
    const winVTop = vRowOffset + (winTopY - plinthH) / (FLOOR_HEIGHT_M * CELLS_PER_TILE);
    const friezeVTop = vRowOffset + (h - winTopY) / (FLOOR_HEIGHT_M * CELLS_PER_TILE);

    let longestEdgeLen = 0;
    let longestEdgeAngle = 0;

    for (let i = 0; i < ringLen; i++) {
      const a = pts[i];
      const b = pts[(i + 1) % ringLen];
      const dx = b.x - a.x;
      const dz = b.z - a.z;
      const edgeLen = Math.hypot(dx, dz);
      if (edgeLen < 0.05) continue;

      if (edgeLen > longestEdgeLen) {
        longestEdgeLen = edgeLen;
        longestEdgeAngle = Math.atan2(dz, dx);
      }

      const nx = dz / edgeLen;
      const nz = -dx / edgeLen;
      const dirX = dx / edgeLen;
      const dirZ = dz / edgeLen;

      // Subtle directional ambient shading (north-facing faces very slightly cooler)
      const faceShade = 0.96 + Math.max(0, -nz * 0.02 + nx * 0.02);
      const fr = Math.min(1, wr * faceShade);
      const fg = Math.min(1, wg * faceShade);
      const fb = Math.min(1, wb * faceShade);

      // Top solid attic frieze band above top window row (zero clipped windows!)
      if (h - winTopY > 0.05) {
        pushQuad(
          facadeBuf,
          a.x,
          winTopY,
          a.z,
          a.x,
          h,
          a.z,
          b.x,
          h,
          b.z,
          b.x,
          winTopY,
          b.z,
          nx,
          0,
          nz,
          SOLID_U0,
          vRowOffset,
          SOLID_U0,
          friezeVTop,
          SOLID_U1,
          friezeVTop,
          SOLID_U1,
          vRowOffset,
          fr,
          fg,
          fb,
        );
      }

      // Truly narrow chamfers (< 1.75m): solid architectural pilaster strip
      if (edgeLen < 1.75) {
        pushQuad(
          facadeBuf,
          a.x,
          plinthH,
          a.z,
          a.x,
          winTopY,
          a.z,
          b.x,
          winTopY,
          b.z,
          b.x,
          plinthH,
          b.z,
          nx,
          0,
          nz,
          SOLID_U0,
          vRowOffset,
          SOLID_U0,
          winVTop,
          SOLID_U1,
          winVTop,
          SOLID_U1,
          vRowOffset,
          fr,
          fg,
          fb,
        );
        continue;
      }

      // Compute integer bays so narrower walls (>= 1.75m / >= 2.8m) get crisp
      // centered sky-blue window bays instead of blank gray walls
      const nBays = Math.max(1, Math.floor((edgeLen - 0.2) / 2.55));
      const baySpan = Math.min(edgeLen - 0.24, nBays * BAY_WIDTH_M);
      const margin = (edgeLen - baySpan) * 0.5;

      const p1x = a.x + dirX * margin;
      const p1z = a.z + dirZ * margin;
      const p2x = a.x + dirX * (edgeLen - margin);
      const p2z = a.z + dirZ * (edgeLen - margin);

      // Left solid corner pier
      if (margin > 0.05) {
        pushQuad(
          facadeBuf,
          a.x,
          plinthH,
          a.z,
          a.x,
          winTopY,
          a.z,
          p1x,
          winTopY,
          p1z,
          p1x,
          plinthH,
          p1z,
          nx,
          0,
          nz,
          SOLID_U0,
          vRowOffset,
          SOLID_U0,
          winVTop,
          SOLID_U1,
          winVTop,
          SOLID_U1,
          vRowOffset,
          fr,
          fg,
          fb,
        );
      }

      // Central windowed span: exact integer nBays mapped cleanly to cell grid
      const uStart = vColOffset + ((i % CELLS_PER_TILE) / CELLS_PER_TILE);
      const uEnd = uStart + nBays / CELLS_PER_TILE;
      pushQuad(
        facadeBuf,
        p1x,
        plinthH,
        p1z,
        p1x,
        winTopY,
        p1z,
        p2x,
        winTopY,
        p2z,
        p2x,
        plinthH,
        p2z,
        nx,
        0,
        nz,
        uStart,
        vRowOffset,
        uStart,
        winVTop,
        uEnd,
        winVTop,
        uEnd,
        vRowOffset,
        fr,
        fg,
        fb,
      );

      // Right solid corner pier
      if (margin > 0.05) {
        pushQuad(
          facadeBuf,
          p2x,
          plinthH,
          p2z,
          p2x,
          winTopY,
          p2z,
          b.x,
          winTopY,
          b.z,
          b.x,
          plinthH,
          b.z,
          nx,
          0,
          nz,
          SOLID_U0,
          vRowOffset,
          SOLID_U0,
          winVTop,
          SOLID_U1,
          winVTop,
          SOLID_U1,
          vRowOffset,
          fr,
          fg,
          fb,
        );
      }
    }

    // -----------------------------------------------------------------------
    // C. Roofline parapet rim (`парапет кровли`, y = h .. h + 0.55m)
    //    + recessed flat roof membrane (`y = h`)
    // -----------------------------------------------------------------------
    const parapetOuter = offsetPolygonRing(pts, 0.06);
    const parapetInner = offsetPolygonRing(pts, -parapetThick);
    const topY = h + parapetH;

    for (let i = 0; i < ringLen; i++) {
      const oa = parapetOuter[i];
      const ob = parapetOuter[(i + 1) % ringLen];
      const ia = parapetInner[i];
      const ib = parapetInner[(i + 1) % ringLen];

      const dx = ob.x - oa.x;
      const dz = ob.z - oa.z;
      const edgeLen = Math.hypot(dx, dz);
      if (edgeLen < 0.05) continue;
      const nx = dz / edgeLen;
      const nz = -dx / edgeLen;

      // Outer parapet face
      pushQuad(
        roofBuf,
        oa.x,
        h,
        oa.z,
        oa.x,
        topY,
        oa.z,
        ob.x,
        topY,
        ob.z,
        ob.x,
        h,
        ob.z,
        nx,
        0,
        nz,
        0,
        0,
        0,
        1,
        1,
        1,
        1,
        0,
        parOutR,
        parOutG,
        parOutB,
      );

      // Subtle cornice underside soffit (bridges +0.06m overhang)
      const wa = pts[i];
      const wbPt = pts[(i + 1) % ringLen];
      pushQuad(
        roofBuf,
        wa.x,
        h,
        wa.z,
        oa.x,
        h,
        oa.z,
        ob.x,
        h,
        ob.z,
        wbPt.x,
        h,
        wbPt.z,
        0,
        -1,
        0,
        0,
        0,
        0,
        1,
        1,
        1,
        1,
        0,
        parInR,
        parInG,
        parInB,
      );

      // Top parapet coping cap
      pushQuad(
        roofBuf,
        oa.x,
        topY,
        oa.z,
        ia.x,
        topY,
        ia.z,
        ib.x,
        topY,
        ib.z,
        ob.x,
        topY,
        ob.z,
        0,
        1,
        0,
        0,
        0,
        0,
        1,
        1,
        1,
        1,
        0,
        parCapR,
        parCapG,
        parCapB,
      );

      // Inner parapet wall dropping down to recessed roof membrane (reversed winding)
      pushQuad(
        roofBuf,
        ib.x,
        h,
        ib.z,
        ib.x,
        topY,
        ib.z,
        ia.x,
        topY,
        ia.z,
        ia.x,
        h,
        ia.z,
        -nx,
        0,
        -nz,
        0,
        0,
        0,
        1,
        1,
        1,
        1,
        0,
        parInR,
        parInG,
        parInB,
      );
    }

    // Recessed flat roof membrane deck (triangulated in standard 2D CCW (x, -z))
    const contour2d = pts.map((p) => new THREE.Vector2(p.x, -p.z));
    contour2d.reverse();
    const roofFaces = THREE.ShapeUtils.triangulateShape(contour2d, []);

    let bestTriArea = 0;
    let bestTriCx = cx;
    let bestTriCz = cz;

    for (const [i0, i1, i2] of roofFaces) {
      const p0 = contour2d[i0];
      const p1 = contour2d[i1];
      const p2 = contour2d[i2];

      const x0 = p0.x;
      const z0 = -p0.y;
      const x1 = p1.x;
      const z1 = -p1.y;
      const x2 = p2.x;
      const z2 = -p2.y;

      pushTri(
        roofBuf,
        x0,
        h,
        z0,
        x1,
        h,
        z1,
        x2,
        h,
        z2,
        0,
        1,
        0,
        0,
        0,
        1,
        0,
        0,
        1,
        rr,
        rg,
        rb,
      );

      const triArea = Math.abs(
        (x1 - x0) * (z2 - z0) - (x2 - x0) * (z1 - z0),
      ) * 0.5;
      if (triArea > bestTriArea) {
        bestTriArea = triArea;
        bestTriCx = (x0 + x1 + x2) / 3;
        bestTriCz = (z0 + z1 + z2) / 3;
      }
    }

    // -----------------------------------------------------------------------
    // D. Rooftop mechanical / elevator penthouse boxes (`height_m >= 14m`)
    //    Strictly verified inside concave building footprints!
    // -----------------------------------------------------------------------
    if (h >= 14 && bestTriArea > 18) {
      const pHex =
        PENTHOUSE_PALETTE_HEX[
          Math.floor(seed2 * PENTHOUSE_PALETTE_HEX.length)
        ];
      const pSide = hexToRgb(pHex, 0.96);
      const pTop = hexToRgb(0x6c737c, 1.0);
      const pCapSide = hexToRgb(0x889099, 1.0);

      const boxH = 2.2 + seed1 * 0.8; // 2.2 .. 3.0m
      const desiredHalfW = Math.min(2.8, Math.max(1.5, Math.sqrt(bestTriArea) * 0.24));
      const desiredHalfD = Math.min(2.2, Math.max(1.25, desiredHalfW * 0.78));

      // Verify all 4 corners (with 0.85m clearance from parapet) lie strictly inside footprint
      const cos = Math.cos(longestEdgeAngle);
      const sin = Math.sin(longestEdgeAngle);
      const fitsInside = (px: number, pz: number, hw: number, hd: number) => {
        const pad = 0.85;
        const corners: [number, number][] = [
          [-(hw + pad), -(hd + pad)],
          [hw + pad, -(hd + pad)],
          [hw + pad, hd + pad],
          [-(hw + pad), hd + pad],
        ];
        for (const [lx, lz] of corners) {
          const wx = px + lx * cos - lz * sin;
          const wz = pz + lx * sin + lz * cos;
          if (!pointInPolygon(wx, wz, pts)) return false;
        }
        return true;
      };

      let placedW = 0;
      let placedD = 0;
      if (fitsInside(bestTriCx, bestTriCz, desiredHalfW, desiredHalfD)) {
        placedW = desiredHalfW;
        placedD = desiredHalfD;
      } else if (fitsInside(bestTriCx, bestTriCz, 1.5, 1.2)) {
        placedW = 1.5;
        placedD = 1.2;
      }

      if (placedW > 0) {
        // Main elevator/mechanical machine room
        addOrientedBox(
          penthouseBuf,
          bestTriCx,
          bestTriCz,
          h,
          h + boxH,
          placedW,
          placedD,
          longestEdgeAngle,
          pSide,
          pTop,
        );
        // Roof coping cap on penthouse
        addOrientedBox(
          penthouseBuf,
          bestTriCx,
          bestTriCz,
          h + boxH,
          h + boxH + 0.16,
          placedW + 0.08,
          placedD + 0.08,
          longestEdgeAngle,
          pCapSide,
          pTop,
        );

        // Secondary ventilation unit beside machine room on larger apartment blocks
        if (areaSqM > 360) {
          const off = placedW + 2.1;
          const vx = bestTriCx + off * cos;
          const vz = bestTriCz + off * sin;
          if (fitsInside(vx, vz, 0.95, 0.75)) {
            addOrientedBox(
              penthouseBuf,
              vx,
              vz,
              h,
              h + 1.25,
              0.95,
              0.75,
              longestEdgeAngle,
              hexToRgb(0xa4acb5, 1.0),
              hexToRgb(0x7c848e, 1.0),
            );
          }
        }
      }
    }
  }

  const group = new THREE.Group();
  group.name = "surgut-realistic-buildings";

  const textures = createFacadePbrTextures();
  const geometries: THREE.BufferGeometry[] = [];
  const materials: THREE.MeshStandardMaterial[] = [];

  const plinthMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    map: textures?.plinthMap ?? null,
    roughness: 0.9,
    metalness: 0.04,
    vertexColors: true,
    transparent: false,
    opacity: 1,
    depthWrite: true,
  });
  materials.push(plinthMat);

  const facadeMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    map: textures?.map ?? null,
    roughnessMap: textures?.roughnessMap ?? null,
    roughness: 1.0, // Driven by roughnessMap: matte walls ~0.88, reflective glass ~0.14
    metalness: 0.14,
    bumpMap: textures?.bumpMap ?? null,
    bumpScale: 0.42,
    emissive: new THREE.Color(0xffe1b0),
    emissiveMap: textures?.emissiveMap ?? null,
    emissiveIntensity: 0.0,
    vertexColors: true,
    transparent: false,
    opacity: 1,
    depthWrite: true,
  });
  materials.push(facadeMat);

  const roofMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    roughness: 0.93,
    metalness: 0.04,
    vertexColors: true,
    transparent: false,
    opacity: 1,
    depthWrite: true,
  });
  materials.push(roofMat);

  const penthouseMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    roughness: 0.84,
    metalness: 0.08,
    vertexColors: true,
    transparent: false,
    opacity: 1,
    depthWrite: true,
  });
  materials.push(penthouseMat);

  const addMergedMesh = (
    name: string,
    buf: MeshBuffers,
    mat: THREE.MeshStandardMaterial,
  ) => {
    const geom = buildGeometryFromBuffers(buf);
    if (!geom) return;
    geometries.push(geom);
    const mesh = new THREE.Mesh(geom, mat);
    mesh.name = name;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.frustumCulled = false;
    mesh.renderOrder = 2;
    group.add(mesh);
  };

  addMergedMesh("buildings-plinth", plinthBuf, plinthMat);
  addMergedMesh("buildings-facades", facadeBuf, facadeMat);
  addMergedMesh("buildings-roofs-parapets", roofBuf, roofMat);
  addMergedMesh("buildings-penthouses", penthouseBuf, penthouseMat);

  const setAtmosphere = (preset: AtmospherePreset) => {
    if (preset === "day") {
      facadeMat.color.setHex(0xffffff);
      facadeMat.emissiveIntensity = 0.0;
      plinthMat.color.setHex(0xffffff);
      roofMat.color.setHex(0xffffff);
      penthouseMat.color.setHex(0xffffff);
    } else if (preset === "dusk") {
      facadeMat.color.setHex(0x9aa8be);
      facadeMat.emissiveIntensity = 0.72;
      plinthMat.color.setHex(0x8d99ad);
      roofMat.color.setHex(0x8590a3);
      penthouseMat.color.setHex(0x95a2b8);
    } else {
      facadeMat.color.setHex(0x5c6b82);
      facadeMat.emissiveIntensity = 1.15;
      plinthMat.color.setHex(0x525e73);
      roofMat.color.setHex(0x4b5568);
      penthouseMat.color.setHex(0x5a687e);
    }
  };

  const dispose = () => {
    for (const g of geometries) g.dispose();
    for (const m of materials) m.dispose();
    if (textures) {
      textures.map.dispose();
      textures.roughnessMap.dispose();
      textures.bumpMap.dispose();
      textures.emissiveMap.dispose();
      textures.plinthMap.dispose();
    }
  };

  return { group, setAtmosphere, dispose };
}
