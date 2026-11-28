import {
  MercatorCoordinate,
  type CustomLayerInterface,
  type CustomRenderMethodInput,
  type Map as MapLibreMap,
} from "maplibre-gl";
import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import type { AtmospherePreset, SimCartography } from "@/lib/sim-types";
import type { Coordinate } from "@/lib/telemetry";
import { BusHudAtlas, type BusHudItem, type BusHudTone } from "./hud-atlas";

export const SURGUT_ORIGIN: Coordinate = [73.4398, 61.2523];
const SHELTER_COORD: Coordinate = [73.439824, 61.248417];
const MAX_BUSES = 256;

export type RenderBusState = {
  id: string;
  routeLabel: string;
  lon: number;
  lat: number;
  headingDeg: number;
  speedKmh: number;
  tone: BusHudTone;
  selected: boolean;
};

export type CorridorPayload = {
  planned: Coordinate[][];
  actual: Coordinate[][];
  deviations: Coordinate[][];
  jam: Coordinate[][];
  qaTruth: Coordinate[][];
};

type AtmosphereLighting = {
  sunColor: number;
  sunIntensity: number;
  sunDir: THREE.Vector3;
  hemiSky: number;
  hemiGround: number;
  hemiIntensity: number;
  shadowOpacity: number;
  buildingBaseColor: number;
  buildingRoughness: number;
  windowGlow: number;
  headlampEmissive: number;
  tailLampEmissive: number;
  ribbonBoost: number;
};

const LIGHTING: Record<AtmospherePreset, AtmosphereLighting> = {
  day: {
    sunColor: 0xfff5e4,
    sunIntensity: 2.35,
    sunDir: new THREE.Vector3(0.45, 0.72, 0.52).normalize(),
    hemiSky: 0xcbe4ff,
    hemiGround: 0x8b9484,
    hemiIntensity: 1.05,
    shadowOpacity: 0.24,
    buildingBaseColor: 0xe6eae3,
    buildingRoughness: 0.86,
    windowGlow: 0.0,
    headlampEmissive: 0.35,
    tailLampEmissive: 0.45,
    ribbonBoost: 0.72,
  },
  dusk: {
    sunColor: 0xff9a52,
    sunIntensity: 2.2,
    sunDir: new THREE.Vector3(-0.72, 0.34, 0.6).normalize(),
    hemiSky: 0x5677b8,
    hemiGround: 0x1b2234,
    hemiIntensity: 0.85,
    shadowOpacity: 0.42,
    buildingBaseColor: 0x2b3952,
    buildingRoughness: 0.78,
    windowGlow: 0.88,
    headlampEmissive: 2.2,
    tailLampEmissive: 2.4,
    ribbonBoost: 1.08,
  },
  night: {
    sunColor: 0x76aaf5,
    sunIntensity: 1.15,
    sunDir: new THREE.Vector3(-0.55, 0.56, 0.62).normalize(),
    hemiSky: 0x263f70,
    hemiGround: 0x0b101d,
    hemiIntensity: 0.62,
    shadowOpacity: 0.46,
    buildingBaseColor: 0x1a263c,
    buildingRoughness: 0.76,
    windowGlow: 1.25,
    headlampEmissive: 3.1,
    tailLampEmissive: 3.0,
    ribbonBoost: 1.22,
  },
};

const HALO_VERTEX = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const SELECTED_HALO_FRAGMENT = /* glsl */ `
  uniform float uTime;
  uniform vec3 uColor;
  varying vec2 vUv;

  void main() {
    vec2 p = vUv * 2.0 - 1.0;
    float r = length(p);
    if (r > 1.0) discard;

    // Crisp inner FSD ring + pulsing outer radar wave
    float innerRing = exp(-pow((r - 0.56) * 18.0, 2.0));
    float waveR = fract(uTime * 0.55);
    float pulseRing = exp(-pow((r - (0.52 + waveR * 0.46)) * 16.0, 2.0)) * (1.0 - waveR);
    float coreGlow = smoothstep(0.68, 0.0, r) * 0.24;

    // Forward heading chevron along +X (bus nose direction)
    float forwardCone = smoothstep(0.35, 0.92, p.x / max(r, 0.001)) * exp(-pow((r - 0.76) * 14.0, 2.0));

    float alpha = clamp(innerRing * 0.88 + pulseRing * 0.65 + coreGlow + forwardCone * 0.75, 0.0, 0.95);
    gl_FragColor = vec4(uColor * (1.0 + innerRing * 0.4), alpha);
  }
`;

const STATUS_RING_VERTEX = /* glsl */ `
  attribute vec3 aRingColor;
  attribute float aRingActive;
  varying vec2 vUv;
  varying vec3 vColor;
  varying float vActive;

  void main() {
    vUv = uv;
    vColor = aRingColor;
    vActive = aRingActive;
    gl_Position = projectionMatrix * modelViewMatrix * instanceMatrix * vec4(position, 1.0);
  }
`;

const STATUS_RING_FRAGMENT = /* glsl */ `
  uniform float uTime;
  varying vec2 vUv;
  varying vec3 vColor;
  varying float vActive;

  void main() {
    if (vActive < 0.5) discard;
    vec2 p = vUv * 2.0 - 1.0;
    float r = length(p);
    if (r > 1.0) discard;

    float pulse = 0.68 + 0.32 * sin(uTime * 4.5);
    float ring = exp(-pow((r - 0.62) * 14.0, 2.0));
    float glow = smoothstep(0.76, 0.15, r) * 0.28;
    float alpha = clamp((ring * 0.88 + glow) * pulse, 0.0, 0.92);
    gl_FragColor = vec4(vColor * 1.15, alpha);
  }
`;

const RIBBON_VERTEX = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const RIBBON_FRAGMENT = /* glsl */ `
  uniform float uTime;
  uniform vec3 uColor;
  uniform float uOpacity;
  uniform float uSpeed;
  uniform float uSpacing;
  uniform float uDashed;
  varying vec2 vUv;

  void main() {
    float across = abs(vUv.y - 0.5) * 2.0;
    float core = smoothstep(1.0, 0.15, across);
    float edgeGlow = exp(-across * across * 3.8);

    float phase = fract((vUv.x - uTime * uSpeed) / uSpacing);
    float pulse = smoothstep(0.0, 0.25, phase) * smoothstep(0.85, 0.35, phase);

    float dashMask = mix(1.0, step(0.32, fract(vUv.x / 18.0)), uDashed);
    float alpha = (core * 0.42 + edgeGlow * 0.25 + pulse * core * 0.52) * uOpacity * dashMask;
    vec3 col = uColor * (0.95 + pulse * 0.65);
    if (alpha < 0.01) discard;
    gl_FragColor = vec4(col, clamp(alpha, 0.0, 0.94));
  }
`;

/**
 * Exact Mercator-aligned Surgut floating-origin coordinate converter.
 * Maps [lon, lat] into local meters (X=East, Y=Up, Z=South) with zero drift vs MapLibre layers.
 */
export class SurgutProjection {
  readonly originMc: MercatorCoordinate;
  readonly meterScale: number;
  readonly originMatrix: THREE.Matrix4;

  constructor(origin: Coordinate = SURGUT_ORIGIN) {
    this.originMc = MercatorCoordinate.fromLngLat(origin, 0);
    this.meterScale = this.originMc.meterInMercatorCoordinateUnits();

    // translate(ox, oy, oz) * scale(s, -s, s) * rotateX(+PI/2)
    // Maps right-handed Three.js (X=East, Y=Up, Z=South) -> MapLibre Mercator (ox+sX, oy+sZ, oz+sY)
    const translate = new THREE.Matrix4().makeTranslation(
      this.originMc.x,
      this.originMc.y,
      this.originMc.z,
    );
    const scale = new THREE.Matrix4().makeScale(
      this.meterScale,
      -this.meterScale,
      this.meterScale,
    );
    const rotX = new THREE.Matrix4().makeRotationX(Math.PI / 2);
    this.originMatrix = translate.multiply(scale).multiply(rotX);
  }

  lngLatToLocal(lon: number, lat: number): { x: number; z: number } {
    const mc = MercatorCoordinate.fromLngLat([lon, lat], 0);
    return {
      x: (mc.x - this.originMc.x) / this.meterScale,
      z: (mc.y - this.originMc.y) / this.meterScale,
    };
  }
}

function hashSeed(x: number, z: number): number {
  const s = Math.sin(x * 12.9898 + z * 78.233) * 43758.5453;
  return s - Math.floor(s);
}

/**
 * Builds one merged, shadow-casting BufferGeometry for all 861 Surgut buildings
 * with outward normals, concave roof triangulation, wall metric UVs, and per-building seeds.
 */
function buildSurgutBuildingsGeometry(
  cartography: SimCartography,
  proj: SurgutProjection,
): THREE.BufferGeometry | null {
  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const colors: number[] = [];

  for (const b of cartography.buildings) {
    const rawRing = b.outline;
    if (!rawRing || rawRing.length < 3) continue;

    // Strip duplicate closing vertex if present
    const last = rawRing[rawRing.length - 1];
    const ringLen =
      rawRing.length > 3 &&
      rawRing[0][0] === last[0] &&
      rawRing[0][1] === last[1]
        ? rawRing.length - 1
        : rawRing.length;
    if (ringLen < 3) continue;

    const pts: { x: number; z: number }[] = new Array(ringLen);
    let cx = 0;
    let cz = 0;
    for (let i = 0; i < ringLen; i++) {
      const p = proj.lngLatToLocal(rawRing[i][0], rawRing[i][1]);
      pts[i] = p;
      cx += p.x;
      cz += p.z;
    }
    cx /= ringLen;
    cz /= ringLen;

    // Signed area in (x, z): positive means CW when viewed from +Y (sky)
    let area2 = 0;
    for (let i = 0; i < ringLen; i++) {
      const a = pts[i];
      const next = pts[(i + 1) % ringLen];
      area2 += a.x * next.z - next.x * a.z;
    }
    if (Math.abs(area2) < 1.0) continue;

    // Normalize to CW-from-above so outward normals and winding are uniform
    if (area2 < 0) pts.reverse();

    const h = Math.max(3.5, Math.min(85, b.height_m || 12));
    const seed = hashSeed(cx, cz);
    // Encode subtle architectural shade variation in R/G and per-building window seed in B
    const shade = 0.88 + seed * 0.22;

    // 1. Extrude vertical facade walls
    let distAlong = 0;
    for (let i = 0; i < ringLen; i++) {
      const a = pts[i];
      const c = pts[(i + 1) % ringLen];
      const dx = c.x - a.x;
      const dz = c.z - a.z;
      const edgeLen = Math.hypot(dx, dz);
      if (edgeLen < 0.05) continue;

      // Outward normal for CW-from-above loop
      const nx = dz / edgeLen;
      const nz = -dx / edgeLen;

      const u0 = distAlong;
      const u1 = distAlong + edgeLen;
      distAlong = u1;

      // Triangle 1: (a,0) -> (a,h) -> (c,h)
      positions.push(a.x, 0, a.z, a.x, h, a.z, c.x, h, c.z);
      normals.push(nx, 0, nz, nx, 0, nz, nx, 0, nz);
      uvs.push(u0, 0, u0, h, u1, h);
      colors.push(shade, shade, seed, shade, shade, seed, shade, shade, seed);

      // Triangle 2: (a,0) -> (c,h) -> (c,0)
      positions.push(a.x, 0, a.z, c.x, h, c.z, c.x, 0, c.z);
      normals.push(nx, 0, nz, nx, 0, nz, nx, 0, nz);
      uvs.push(u0, 0, u1, h, u1, 0);
      colors.push(shade, shade, seed, shade, shade, seed, shade, shade, seed);
    }

    // 2. Triangulate roof in standard right-handed 2D (x, -z)
    const contour2d = pts.map((p) => new THREE.Vector2(p.x, -p.z));
    // Reverse because pts is CW-from-above (CW in x,-z); triangulateShape expects CCW
    contour2d.reverse();
    const faces = THREE.ShapeUtils.triangulateShape(contour2d, []);
    const roofShade = Math.min(1.08, shade * 1.05);
    for (const [i0, i1, i2] of faces) {
      const p0 = contour2d[i0];
      const p1 = contour2d[i1];
      const p2 = contour2d[i2];
      positions.push(p0.x, h, -p0.y, p1.x, h, -p1.y, p2.x, h, -p2.y);
      normals.push(0, 1, 0, 0, 1, 0, 0, 1, 0);
      // Negative UV signals roof fragment (no windows)
      uvs.push(-1, -1, -1, -1, -1, -1);
      colors.push(
        roofShade,
        roofShade,
        seed,
        roofShade,
        roofShade,
        seed,
        roofShade,
        roofShade,
        seed,
      );
    }
  }

  if (positions.length === 0) return null;

  const geom = new THREE.BufferGeometry();
  geom.setAttribute(
    "position",
    new THREE.Float32BufferAttribute(positions, 3),
  );
  geom.setAttribute("normal", new THREE.Float32BufferAttribute(normals, 3));
  geom.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
  geom.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
  geom.computeBoundingSphere();
  return geom;
}

/**
 * Builds a flat elevated ribbon mesh along one or more polylines with arc-length UV.x
 * for animated directional pulses in 3D.
 */
function buildRibbonGeometry(
  polylines: Coordinate[][],
  proj: SurgutProjection,
  halfWidth: number,
  elevationY: number,
): THREE.BufferGeometry | null {
  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];
  let vertexOffset = 0;

  for (const line of polylines) {
    if (line.length < 2) continue;
    const pts = line.map(([lon, lat]) => proj.lngLatToLocal(lon, lat));
    let dist = 0;

    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      if (i > 0) {
        dist += Math.hypot(p.x - pts[i - 1].x, p.z - pts[i - 1].z);
      }

      let tx = 0;
      let tz = 0;
      if (i === 0) {
        tx = pts[1].x - p.x;
        tz = pts[1].z - p.z;
      } else if (i === pts.length - 1) {
        tx = p.x - pts[i - 1].x;
        tz = p.z - pts[i - 1].z;
      } else {
        const dx1 = p.x - pts[i - 1].x;
        const dz1 = p.z - pts[i - 1].z;
        const l1 = Math.hypot(dx1, dz1) || 1;
        const dx2 = pts[i + 1].x - p.x;
        const dz2 = pts[i + 1].z - p.z;
        const l2 = Math.hypot(dx2, dz2) || 1;
        tx = dx1 / l1 + dx2 / l2;
        tz = dz1 / l1 + dz2 / l2;
      }
      const tl = Math.hypot(tx, tz) || 1;
      tx /= tl;
      tz /= tl;

      // Perpendicular in horizontal (x, z) plane
      const px = -tz * halfWidth;
      const pz = tx * halfWidth;

      positions.push(
        p.x - px,
        elevationY,
        p.z - pz,
        p.x + px,
        elevationY,
        p.z + pz,
      );
      uvs.push(dist, 0, dist, 1);

      if (i > 0) {
        const a = vertexOffset + (i - 1) * 2;
        const b = a + 1;
        const c = a + 2;
        const d = a + 3;
        indices.push(a, c, b, b, c, d);
      }
    }
    vertexOffset += pts.length * 2;
  }

  if (indices.length === 0) return null;
  const geom = new THREE.BufferGeometry();
  geom.setAttribute(
    "position",
    new THREE.Float32BufferAttribute(positions, 3),
  );
  geom.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
  geom.setIndex(indices);
  geom.computeBoundingSphere();
  return geom;
}

type InstancedBusPart = {
  mesh: THREE.InstancedMesh;
  material: THREE.MeshStandardMaterial;
  role: "headlamp" | "taillamp" | "display" | "other";
};

export class ThreeSurgutLayer implements CustomLayerInterface {
  readonly id = "surgut-three-3d";
  readonly type = "custom" as const;
  readonly renderingMode = "3d" as const;

  readonly projection = new SurgutProjection(SURGUT_ORIGIN);

  private map: MapLibreMap | null = null;
  private renderer: THREE.WebGLRenderer | null = null;
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.Camera();

  private readonly sunLight: THREE.DirectionalLight;
  private readonly hemiLight: THREE.HemisphereLight;
  private readonly shadowPlane: THREE.Mesh;
  private readonly shadowMat: THREE.ShadowMaterial;

  private buildingsMesh: THREE.Mesh | null = null;
  private buildingsMat: THREE.MeshStandardMaterial | null = null;
  private buildingsShaderUniforms = {
    uWindowGlow: { value: LIGHTING.dusk.windowGlow },
  };
  private pendingCartography: SimCartography | null = null;

  private readonly busGroup = new THREE.Group();
  private busParts: InstancedBusPart[] = [];
  private usingGlbFleet = false;

  private readonly selectedHaloMesh: THREE.Mesh;
  private readonly selectedHaloMat: THREE.ShaderMaterial;

  private readonly statusRingMesh: THREE.InstancedMesh;
  private readonly statusRingMat: THREE.ShaderMaterial;
  private readonly statusRingColors = new Float32Array(MAX_BUSES * 3);
  private readonly statusRingActive = new Float32Array(MAX_BUSES);
  private readonly statusRingColorAttr: THREE.InstancedBufferAttribute;
  private readonly statusRingActiveAttr: THREE.InstancedBufferAttribute;

  private shelterGroup: THREE.Object3D | null = null;
  private readonly corridorGroup = new THREE.Group();
  private corridorMaterials: THREE.ShaderMaterial[] = [];

  private readonly hudAtlas = new BusHudAtlas();

  private atmosphere: AtmospherePreset = "dusk";
  private mode3d = true;
  private buses: RenderBusState[] = [];
  private disposed = false;

  // Reusable scratch objects (zero per-frame allocations)
  private readonly mvpMat = new THREE.Matrix4();
  private readonly invMvpMat = new THREE.Matrix4();
  private readonly camWorldMat = new THREE.Matrix4();
  private readonly camEye = new THREE.Vector3();
  private readonly camRight = new THREE.Vector3(1, 0, 0);
  private readonly camUp = new THREE.Vector3(0, 1, 0);
  private readonly camFwd = new THREE.Vector3(0, 0, -1);
  private readonly camBack = new THREE.Vector3(0, 0, 1);
  private readonly scratchW0 = new THREE.Vector3();
  private readonly scratchWR = new THREE.Vector3();
  private readonly scratchWF = new THREE.Vector3();
  private readonly dummyObj = new THREE.Object3D();
  private readonly hudScratch: BusHudItem[] = [];

  constructor() {
    this.camera.matrixAutoUpdate = false;

    const cfg = LIGHTING[this.atmosphere];

    this.hemiLight = new THREE.HemisphereLight(
      cfg.hemiSky,
      cfg.hemiGround,
      cfg.hemiIntensity,
    );
    this.scene.add(this.hemiLight);

    this.sunLight = new THREE.DirectionalLight(cfg.sunColor, cfg.sunIntensity);
    this.sunLight.castShadow = true;
    this.sunLight.shadow.mapSize.set(2048, 2048);
    this.sunLight.shadow.bias = -0.00045;
    this.sunLight.shadow.normalBias = 0.08;
    const frustum = 360;
    this.sunLight.shadow.camera.near = 20;
    this.sunLight.shadow.camera.far = 1500;
    this.sunLight.shadow.camera.left = -frustum;
    this.sunLight.shadow.camera.right = frustum;
    this.sunLight.shadow.camera.top = frustum;
    this.sunLight.shadow.camera.bottom = -frustum;
    this.sunLight.shadow.camera.updateProjectionMatrix();
    this.scene.add(this.sunLight);
    this.scene.add(this.sunLight.target);

    // Transparent shadow-catching ground plane right above the MapLibre road surface
    this.shadowMat = new THREE.ShadowMaterial({
      color: 0x050a14,
      opacity: cfg.shadowOpacity,
      depthWrite: false,
    });
    const groundGeom = new THREE.PlaneGeometry(2600, 2600);
    groundGeom.rotateX(-Math.PI / 2);
    this.shadowPlane = new THREE.Mesh(groundGeom, this.shadowMat);
    this.shadowPlane.position.y = 0.03;
    this.shadowPlane.receiveShadow = true;
    this.shadowPlane.frustumCulled = false;
    this.shadowPlane.renderOrder = 1;
    this.scene.add(this.shadowPlane);

    // Corridors group
    this.scene.add(this.corridorGroup);

    // Selected bus animated FSD halo ring
    const haloGeom = new THREE.PlaneGeometry(17.5, 17.5);
    haloGeom.rotateX(-Math.PI / 2);
    this.selectedHaloMat = new THREE.ShaderMaterial({
      vertexShader: HALO_VERTEX,
      fragmentShader: SELECTED_HALO_FRAGMENT,
      uniforms: {
        uTime: { value: 0 },
        uColor: { value: new THREE.Color(0x38bdf8) },
      },
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    this.selectedHaloMesh = new THREE.Mesh(haloGeom, this.selectedHaloMat);
    this.selectedHaloMesh.visible = false;
    this.selectedHaloMesh.renderOrder = 8;
    this.selectedHaloMesh.frustumCulled = false;
    this.scene.add(this.selectedHaloMesh);

    // Instanced status rings for deviations / jams / GPS gaps
    const ringGeom = new THREE.PlaneGeometry(15.5, 15.5);
    ringGeom.rotateX(-Math.PI / 2);
    this.statusRingColorAttr = new THREE.InstancedBufferAttribute(
      this.statusRingColors,
      3,
    );
    this.statusRingActiveAttr = new THREE.InstancedBufferAttribute(
      this.statusRingActive,
      1,
    );
    this.statusRingColorAttr.setUsage(THREE.DynamicDrawUsage);
    this.statusRingActiveAttr.setUsage(THREE.DynamicDrawUsage);
    ringGeom.setAttribute("aRingColor", this.statusRingColorAttr);
    ringGeom.setAttribute("aRingActive", this.statusRingActiveAttr);

    this.statusRingMat = new THREE.ShaderMaterial({
      vertexShader: STATUS_RING_VERTEX,
      fragmentShader: STATUS_RING_FRAGMENT,
      uniforms: {
        uTime: { value: 0 },
      },
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    this.statusRingMesh = new THREE.InstancedMesh(
      ringGeom,
      this.statusRingMat,
      MAX_BUSES,
    );
    this.statusRingMesh.count = 0;
    this.statusRingMesh.frustumCulled = false;
    this.statusRingMesh.renderOrder = 7;
    this.scene.add(this.statusRingMesh);

    // Build instant procedural fallback fleet until GLB finishes loading
    this.buildFallbackFleet();
    this.scene.add(this.busGroup);

    // Single-draw-call GPU HUD billboards
    this.scene.add(this.hudAtlas.mesh);
  }

  onAdd(map: MapLibreMap, gl: WebGL2RenderingContext) {
    this.map = map;
    this.disposed = false;

    this.renderer = new THREE.WebGLRenderer({
      canvas: map.getCanvas(),
      context: gl,
      antialias: true,
    });
    this.renderer.autoClear = false;
    this.renderer.setPixelRatio(1);
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.08;

    this.loadGlbAssets();

    if (this.pendingCartography) {
      this.rebuildBuildings(this.pendingCartography);
    }
  }

  onRemove() {
    this.disposed = true;
    this.disposeFleetParts();
    if (this.buildingsMesh) {
      this.buildingsMesh.geometry.dispose();
      this.buildingsMat?.dispose();
      this.buildingsMesh = null;
      this.buildingsMat = null;
    }
    this.clearCorridors();
    this.selectedHaloMesh.geometry.dispose();
    this.selectedHaloMat.dispose();
    this.statusRingMesh.geometry.dispose();
    this.statusRingMat.dispose();
    this.shadowPlane.geometry.dispose();
    this.shadowMat.dispose();
    this.hudAtlas.dispose();
    this.renderer?.dispose();
    this.renderer = null;
    this.map = null;
  }

  setAtmosphere(preset: AtmospherePreset) {
    this.atmosphere = preset;
    const cfg = LIGHTING[preset];

    this.sunLight.color.setHex(cfg.sunColor);
    this.sunLight.intensity = cfg.sunIntensity;
    this.hemiLight.color.setHex(cfg.hemiSky);
    this.hemiLight.groundColor.setHex(cfg.hemiGround);
    this.hemiLight.intensity = cfg.hemiIntensity;
    this.shadowMat.opacity = cfg.shadowOpacity;

    this.buildingsShaderUniforms.uWindowGlow.value = cfg.windowGlow;
    if (this.buildingsMat) {
      this.buildingsMat.color.setHex(cfg.buildingBaseColor);
      this.buildingsMat.roughness = cfg.buildingRoughness;
    }

    for (const part of this.busParts) {
      if (part.role === "headlamp") {
        part.material.emissiveIntensity = cfg.headlampEmissive;
      } else if (part.role === "taillamp") {
        part.material.emissiveIntensity = cfg.tailLampEmissive;
      } else if (part.role === "display") {
        part.material.emissiveIntensity = preset === "day" ? 0.55 : 1.75;
      }
    }

    this.selectedHaloMat.uniforms.uColor.value.setHex(
      preset === "day" ? 0x2162f3 : 0x38bdf8,
    );
    this.hudAtlas.setAtmosphere(preset);
    this.map?.triggerRepaint();
  }

  setMode3D(mode3d: boolean) {
    this.mode3d = mode3d;
    if (this.buildingsMesh) {
      this.buildingsMesh.visible = mode3d;
    }
    if (this.shelterGroup) {
      this.shelterGroup.visible = mode3d;
    }
    this.shadowPlane.visible = mode3d;
    this.map?.triggerRepaint();
  }

  setCartography(cartography: SimCartography | null) {
    this.pendingCartography = cartography;
    if (!this.map) return;
    this.rebuildBuildings(cartography);
  }

  setBuses(buses: RenderBusState[]) {
    this.buses = buses;
    this.syncBusInstances();
  }

  setCorridors(corridors: CorridorPayload) {
    this.clearCorridors();
    const boost = LIGHTING[this.atmosphere].ribbonBoost;

    const specs: Array<{
      lines: Coordinate[][];
      color: number;
      halfWidth: number;
      y: number;
      opacity: number;
      speed: number;
      spacing: number;
      dashed: number;
      renderOrder: number;
    }> = [
      {
        lines: corridors.planned,
        color: this.atmosphere === "night" ? 0x38bdf8 : 0x2563eb,
        halfWidth: 3.1,
        y: 0.16,
        opacity: 0.58 * boost,
        speed: 38,
        spacing: 90,
        dashed: 0,
        renderOrder: 2,
      },
      {
        lines: corridors.actual,
        color: this.atmosphere === "day" ? 0x0d7d8a : 0x22d3ee,
        halfWidth: 2.0,
        y: 0.24,
        opacity: 0.72 * boost,
        speed: 26,
        spacing: 65,
        dashed: 0,
        renderOrder: 3,
      },
      {
        lines: corridors.jam,
        color: 0xfbbf24,
        halfWidth: 4.0,
        y: 0.32,
        opacity: 0.85 * boost,
        speed: 14,
        spacing: 45,
        dashed: 0,
        renderOrder: 4,
      },
      {
        lines: corridors.deviations,
        color: 0xff3b4e,
        halfWidth: 3.4,
        y: 0.4,
        opacity: 0.92 * boost,
        speed: 44,
        spacing: 52,
        dashed: 0,
        renderOrder: 5,
      },
      {
        lines: corridors.qaTruth,
        color: 0x34d399,
        halfWidth: 1.6,
        y: 0.48,
        opacity: 0.82 * boost,
        speed: 20,
        spacing: 50,
        dashed: 1,
        renderOrder: 6,
      },
    ];

    for (const s of specs) {
      if (!s.lines.length) continue;
      const geom = buildRibbonGeometry(
        s.lines,
        this.projection,
        s.halfWidth,
        s.y,
      );
      if (!geom) continue;
      const mat = new THREE.ShaderMaterial({
        vertexShader: RIBBON_VERTEX,
        fragmentShader: RIBBON_FRAGMENT,
        uniforms: {
          uTime: { value: 0 },
          uColor: { value: new THREE.Color(s.color) },
          uOpacity: { value: s.opacity },
          uSpeed: { value: s.speed },
          uSpacing: { value: s.spacing },
          uDashed: { value: s.dashed },
        },
        transparent: true,
        depthWrite: false,
        side: THREE.DoubleSide,
        blending:
          this.atmosphere === "day"
            ? THREE.NormalBlending
            : THREE.AdditiveBlending,
      });
      const mesh = new THREE.Mesh(geom, mat);
      mesh.renderOrder = s.renderOrder;
      mesh.frustumCulled = false;
      this.corridorGroup.add(mesh);
      this.corridorMaterials.push(mat);
    }

    this.map?.triggerRepaint();
  }

  private clearCorridors() {
    while (this.corridorGroup.children.length > 0) {
      const child = this.corridorGroup.children[0] as THREE.Mesh;
      this.corridorGroup.remove(child);
      child.geometry.dispose();
    }
    for (const m of this.corridorMaterials) m.dispose();
    this.corridorMaterials = [];
  }

  private rebuildBuildings(cartography: SimCartography | null) {
    if (this.buildingsMesh) {
      this.scene.remove(this.buildingsMesh);
      this.buildingsMesh.geometry.dispose();
      this.buildingsMat?.dispose();
      this.buildingsMesh = null;
      this.buildingsMat = null;
    }
    if (!cartography) return;

    const geom = buildSurgutBuildingsGeometry(cartography, this.projection);
    if (!geom) return;

    const cfg = LIGHTING[this.atmosphere];
    const mat = new THREE.MeshStandardMaterial({
      color: cfg.buildingBaseColor,
      roughness: cfg.buildingRoughness,
      metalness: 0.08,
      vertexColors: true,
    });

    const glowUniform = this.buildingsShaderUniforms.uWindowGlow;
    mat.onBeforeCompile = (shader) => {
      shader.uniforms.uWindowGlow = glowUniform;

      shader.vertexShader = shader.vertexShader
        .replace(
          "#include <common>",
          `#include <common>
           varying vec2 vBuildUv;
           varying float vBuildShade;
           varying float vBuildSeed;`,
        )
        .replace(
          "#include <begin_vertex>",
          `#include <begin_vertex>
           vBuildUv = uv;
           vBuildShade = color.r;
           vBuildSeed = color.b;`,
        );

      shader.fragmentShader = shader.fragmentShader
        .replace(
          "#include <common>",
          `#include <common>
           uniform float uWindowGlow;
           varying vec2 vBuildUv;
           varying float vBuildShade;
           varying float vBuildSeed;

           float winHash(vec2 p) {
             return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
           }`,
        )
        .replace(
          "#include <color_fragment>",
          `#include <color_fragment>
           float heightGrad = vBuildUv.x < 0.0 ? 1.06 : mix(0.82, 1.04, clamp(vBuildUv.y / 24.0, 0.0, 1.0));
           diffuseColor.rgb = diffuse * (vBuildShade * heightGrad);`,
        )
        .replace(
          "#include <emissivemap_fragment>",
          `#include <emissivemap_fragment>
           if (uWindowGlow > 0.01 && vBuildUv.x >= 0.0 && vBuildUv.y > 2.4) {
             vec2 grid = vec2(vBuildUv.x / 2.5, vBuildUv.y / 3.1);
             vec2 cell = floor(grid);
             vec2 f = fract(grid);
             float pane = step(0.18, f.x) * step(f.x, 0.82) * step(0.26, f.y) * step(f.y, 0.78);
             float rnd = winHash(cell + vec2(vBuildSeed * 53.0, vBuildSeed * 17.0));
             float lit = step(0.56, rnd);
             float warmMix = step(0.72, fract(rnd * 13.7));
             vec3 winColor = mix(vec3(1.0, 0.78, 0.44), vec3(0.74, 0.90, 1.0), warmMix);
             totalEmissiveRadiance += winColor * pane * lit * uWindowGlow * (0.55 + 0.45 * fract(rnd * 29.1));
           }`,
        );
    };

    const mesh = new THREE.Mesh(geom, mat);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.frustumCulled = false;
    mesh.visible = this.mode3d;
    mesh.renderOrder = 2;

    this.buildingsMat = mat;
    this.buildingsMesh = mesh;
    this.scene.add(mesh);
    this.map?.triggerRepaint();
  }

  private disposeFleetParts() {
    for (const part of this.busParts) {
      this.busGroup.remove(part.mesh);
      part.mesh.geometry.dispose();
      part.material.dispose();
    }
    this.busParts = [];
  }

  private buildFallbackFleet() {
    this.disposeFleetParts();
    const cfg = LIGHTING[this.atmosphere];

    const addPart = (
      geom: THREE.BufferGeometry,
      mat: THREE.MeshStandardMaterial,
      role: InstancedBusPart["role"] = "other",
    ) => {
      const im = new THREE.InstancedMesh(geom, mat, MAX_BUSES);
      im.count = 0;
      im.castShadow = true;
      im.receiveShadow = true;
      im.frustumCulled = false;
      im.renderOrder = 10;
      this.busGroup.add(im);
      this.busParts.push({ mesh: im, material: mat, role });
    };

    // Main ivory body (12m x 2.2m x 2.55m, +X front)
    const body = new THREE.BoxGeometry(11.8, 2.25, 2.55);
    body.translate(0, 1.65, 0);
    addPart(
      body,
      new THREE.MeshStandardMaterial({
        color: 0xf4f5ef,
        roughness: 0.42,
        metalness: 0.1,
      }),
    );

    // Surgut turquoise lower livery band
    const band = new THREE.BoxGeometry(11.86, 0.72, 2.58);
    band.translate(0, 0.82, 0);
    addPart(
      band,
      new THREE.MeshStandardMaterial({
        color: 0x0f9aa7,
        roughness: 0.35,
        metalness: 0.15,
      }),
    );

    // Tinted panoramic windscreen & side glazing
    const glass = new THREE.BoxGeometry(11.4, 1.12, 2.6);
    glass.translate(0.18, 2.02, 0);
    addPart(
      glass,
      new THREE.MeshStandardMaterial({
        color: 0x1a2c3d,
        roughness: 0.12,
        metalness: 0.45,
      }),
    );

    // Headlamps (+X)
    const lamps = new THREE.BoxGeometry(0.18, 0.24, 1.9);
    lamps.translate(5.92, 0.85, 0);
    addPart(
      lamps,
      new THREE.MeshStandardMaterial({
        color: 0xfff8e1,
        emissive: 0xffeec2,
        emissiveIntensity: cfg.headlampEmissive,
        roughness: 0.2,
      }),
      "headlamp",
    );

    // Tail lamps (-X)
    const tail = new THREE.BoxGeometry(0.16, 0.28, 1.86);
    tail.translate(-5.92, 0.95, 0);
    addPart(
      tail,
      new THREE.MeshStandardMaterial({
        color: 0xe62938,
        emissive: 0xff2233,
        emissiveIntensity: cfg.tailLampEmissive,
        roughness: 0.2,
      }),
      "taillamp",
    );
  }

  private loadGlbAssets() {
    const loader = new GLTFLoader();

    // 1. Real Surgut low-floor bus GLB -> converted into InstancedMesh fleet (256 capacity)
    loader.load(
      "/models/surgut-bus.glb",
      (gltf) => {
        if (this.disposed) return;
        const cfg = LIGHTING[this.atmosphere];
        const nextParts: InstancedBusPart[] = [];

        gltf.scene.updateMatrixWorld(true);
        gltf.scene.traverse((obj) => {
          if (!(obj instanceof THREE.Mesh)) return;
          const rawGeom = obj.geometry;
          if (!rawGeom) return;

          const geom = rawGeom.clone();
          geom.applyMatrix4(obj.matrixWorld);

          const srcMat = Array.isArray(obj.material)
            ? obj.material[0]
            : obj.material;
          const name = (srcMat?.name || obj.name || "").toLowerCase();

          let mat: THREE.MeshStandardMaterial;
          if (srcMat instanceof THREE.MeshStandardMaterial) {
            mat = srcMat.clone();
          } else {
            mat = new THREE.MeshStandardMaterial({
              color: 0xe8ece8,
              roughness: 0.5,
            });
          }

          let role: InstancedBusPart["role"] = "other";
          if (name.includes("headlamp")) {
            role = "headlamp";
            mat.emissive = new THREE.Color(0xfff1c9);
            mat.emissiveIntensity = cfg.headlampEmissive;
          } else if (name.includes("tail")) {
            role = "taillamp";
            mat.emissive = new THREE.Color(0xff2536);
            mat.emissiveIntensity = cfg.tailLampEmissive;
          } else if (name.includes("destination") || name.includes("display")) {
            role = "display";
            mat.emissive = new THREE.Color(0xffb830);
            mat.emissiveIntensity = this.atmosphere === "day" ? 0.55 : 1.75;
          } else if (name.includes("glazing") || name.includes("windscreen")) {
            mat.roughness = 0.14;
            mat.metalness = 0.35;
          }

          const im = new THREE.InstancedMesh(geom, mat, MAX_BUSES);
          im.count = 0;
          im.castShadow = true;
          im.receiveShadow = true;
          im.frustumCulled = false;
          im.renderOrder = 10;
          nextParts.push({ mesh: im, material: mat, role });
        });

        if (nextParts.length > 0) {
          this.disposeFleetParts();
          for (const part of nextParts) {
            this.busGroup.add(part.mesh);
          }
          this.busParts = nextParts;
          this.usingGlbFleet = true;
          this.syncBusInstances();
          this.map?.triggerRepaint();
        }
      },
      undefined,
      () => {
        /* Fallback stylized 3D bus fleet remains active seamlessly */
      },
    );

    // 2. Real Park za Saymoy 3D bus shelter GLB
    loader.load(
      "/models/park-za-saymoy-shelter.glb",
      (gltf) => {
        if (this.disposed) return;
        const root = gltf.scene;
        const pos = this.projection.lngLatToLocal(
          SHELTER_COORD[0],
          SHELTER_COORD[1],
        );
        root.position.set(pos.x, 0.035, pos.z);
        root.rotation.y = (-76 * Math.PI) / 180;
        root.visible = this.mode3d;
        root.traverse((obj) => {
          if (obj instanceof THREE.Mesh) {
            obj.castShadow = true;
            obj.receiveShadow = true;
            obj.renderOrder = 9;
          }
        });
        this.shelterGroup = root;
        this.scene.add(root);
        this.map?.triggerRepaint();
      },
      undefined,
      () => {
        /* Shelter is optional visual landmark */
      },
    );
  }

  private syncBusInstances() {
    const count = Math.min(this.buses.length, MAX_BUSES);
    let ringCount = 0;
    let foundSelected = false;
    this.hudScratch.length = 0;

    for (let i = 0; i < count; i++) {
      const bus = this.buses[i];
      const local = this.projection.lngLatToLocal(bus.lon, bus.lat);
      const rotY = ((90 - bus.headingDeg) * Math.PI) / 180;

      this.dummyObj.position.set(local.x, 0.05, local.z);
      this.dummyObj.rotation.set(0, rotY, 0);
      this.dummyObj.scale.set(1, 1, 1);
      this.dummyObj.updateMatrix();

      for (let p = 0; p < this.busParts.length; p++) {
        this.busParts[p].mesh.setMatrixAt(i, this.dummyObj.matrix);
      }

      if (bus.selected) {
        foundSelected = true;
        this.selectedHaloMesh.visible = true;
        this.selectedHaloMesh.position.set(local.x, 0.1, local.z);
        this.selectedHaloMesh.rotation.set(0, rotY, 0);
      }

      if (bus.tone !== "normal") {
        this.dummyObj.position.set(local.x, 0.085, local.z);
        this.dummyObj.rotation.set(0, 0, 0);
        this.dummyObj.updateMatrix();
        this.statusRingMesh.setMatrixAt(ringCount, this.dummyObj.matrix);
        if (bus.tone === "deviation") {
          this.statusRingColors[ringCount * 3] = 1.0;
          this.statusRingColors[ringCount * 3 + 1] = 0.24;
          this.statusRingColors[ringCount * 3 + 2] = 0.3;
        } else if (bus.tone === "jam") {
          this.statusRingColors[ringCount * 3] = 0.98;
          this.statusRingColors[ringCount * 3 + 1] = 0.72;
          this.statusRingColors[ringCount * 3 + 2] = 0.14;
        } else {
          this.statusRingColors[ringCount * 3] = 0.65;
          this.statusRingColors[ringCount * 3 + 1] = 0.54;
          this.statusRingColors[ringCount * 3 + 2] = 0.98;
        }
        this.statusRingActive[ringCount] = 1.0;
        ringCount++;
      }

      this.hudScratch.push({
        id: bus.id,
        routeLabel: bus.routeLabel,
        speedKmh: bus.speedKmh,
        tone: bus.tone,
        selected: bus.selected,
        x: local.x,
        y: 0.05,
        z: local.z,
      });
    }

    if (!foundSelected) {
      this.selectedHaloMesh.visible = false;
    }

    for (let p = 0; p < this.busParts.length; p++) {
      const im = this.busParts[p].mesh;
      im.count = count;
      im.instanceMatrix.needsUpdate = true;
    }

    this.statusRingMesh.count = ringCount;
    this.statusRingMesh.instanceMatrix.needsUpdate = true;
    this.statusRingColorAttr.needsUpdate = true;
    this.statusRingActiveAttr.needsUpdate = true;
  }

  get isGlbLoaded() {
    return this.usingGlbFleet;
  }

  private syncCameraFromMapLibre(options: CustomRenderMethodInput) {
    // Float64 matrix multiply: P_mercator_f64 * M_origin_f64 -> zero Float32 jitter at zoom 18-20
    const mainMatrix = options.defaultProjectionData.mainMatrix;
    this.mvpMat.fromArray(mainMatrix as unknown as number[]);
    this.mvpMat.multiply(this.projection.originMatrix);

    // Exact camera pose decomposition so PBR speculars, shadows, and HUD billboards are physically accurate
    this.invMvpMat.copy(this.mvpMat).invert();
    const e = this.invMvpMat.elements;
    const wEye = e[11];

    if (Math.abs(wEye) > 1e-12 && Number.isFinite(wEye)) {
      this.camEye.set(e[8] / wEye, e[9] / wEye, e[10] / wEye);
      this.scratchW0.set(0, 0, 0).applyMatrix4(this.invMvpMat);
      this.scratchWR.set(0.2, 0, 0).applyMatrix4(this.invMvpMat);
      this.scratchWF.set(0, 0, 0.5).applyMatrix4(this.invMvpMat);

      this.camFwd.subVectors(this.scratchWF, this.camEye).normalize();
      this.camRight.subVectors(this.scratchWR, this.scratchW0).normalize();
      this.camUp.crossVectors(this.camRight, this.camFwd).normalize();
      this.camBack.copy(this.camFwd).negate();
      this.camRight.crossVectors(this.camUp, this.camBack).normalize();

      this.camWorldMat
        .makeBasis(this.camRight, this.camUp, this.camBack)
        .setPosition(this.camEye);

      this.camera.position.copy(this.camEye);
      this.camera.matrixWorld.copy(this.camWorldMat);
      this.camera.matrixWorldInverse.copy(this.camWorldMat).invert();
      this.camera.projectionMatrix.multiplyMatrices(
        this.mvpMat,
        this.camWorldMat,
      );
      this.camera.projectionMatrixInverse
        .copy(this.camera.projectionMatrix)
        .invert();
    } else {
      this.camera.matrixWorld.identity();
      this.camera.matrixWorldInverse.identity();
      this.camera.projectionMatrix.copy(this.mvpMat);
      this.camera.projectionMatrixInverse.copy(this.invMvpMat);
    }
  }

  private syncSunShadowBox() {
    if (!this.map) return;
    const center = this.map.getCenter();
    const local = this.projection.lngLatToLocal(center.lng, center.lat);
    // Quantize shadow box target to 2m grid to eliminate shadow edge shimmer while panning
    const tx = Math.round(local.x / 2) * 2;
    const tz = Math.round(local.z / 2) * 2;

    const dir = LIGHTING[this.atmosphere].sunDir;
    this.sunLight.target.position.set(tx, 0, tz);
    this.sunLight.target.updateMatrixWorld();
    this.sunLight.position.set(tx + dir.x * 560, dir.y * 560, tz + dir.z * 560);

    this.shadowPlane.position.set(tx, 0.03, tz);
  }

  render(gl: WebGL2RenderingContext, options: CustomRenderMethodInput) {
    if (!this.renderer || !this.map || this.disposed) return;

    const nowSec = performance.now() * 0.001;
    this.selectedHaloMat.uniforms.uTime.value = nowSec;
    this.statusRingMat.uniforms.uTime.value = nowSec;
    for (let i = 0; i < this.corridorMaterials.length; i++) {
      this.corridorMaterials[i].uniforms.uTime.value = nowSec;
    }

    this.syncCameraFromMapLibre(options);
    this.syncSunShadowBox();

    // Update GPU billboard HUD atlas (1 draw call, semantic zoom LOD)
    this.hudAtlas.setCameraBasis(this.camRight, this.camUp, this.camEye);
    this.hudAtlas.update(this.hudScratch, this.map.getZoom(), this.camEye);

    this.renderer.resetState();
    this.renderer.setViewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);
    this.renderer.render(this.scene, this.camera);
    gl.bindVertexArray(null);
  }
}
