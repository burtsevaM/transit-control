import * as THREE from "three";
import type { AtmospherePreset } from "@/lib/sim-types";

export type BusHudTone = "normal" | "deviation" | "jam" | "gap";

export type BusHudItem = {
  id: string;
  routeLabel: string;
  speedKmh: number;
  tone: BusHudTone;
  selected: boolean;
  /** Local ENU position in meters (X=East, Y=Up, Z=South). */
  x: number;
  y: number;
  z: number;
};

const ATLAS_W = 2048;
const ATLAS_H = 1024;
const COLS = 16;
const ROWS = 16;
const SLOT_W = ATLAS_W / COLS; // 128
const SLOT_H = ATLAS_H / ROWS; // 64
export const MAX_HUD_SLOTS = COLS * ROWS; // 256

const VERTEX_SHADER = /* glsl */ `
  attribute vec3 aAnchor;
  attribute vec2 aUvOffset;
  attribute vec2 aScale;
  attribute float aOpacity;

  uniform vec3 uCamRight;
  uniform vec3 uCamUp;
  uniform vec3 uCamPos;

  varying vec2 vUv;
  varying float vOpacity;

  void main() {
    vOpacity = aOpacity;
    vUv = vec2(
      aUvOffset.x + uv.x * ${1 / COLS},
      aUvOffset.y + uv.y * ${1 / ROWS}
    );

    if (aOpacity <= 0.001) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      return;
    }

    float dist = length(aAnchor - uCamPos);
    // Keep capsules visually crisp and legible across zoom 12.5..20
    float worldW = clamp(dist * 0.145, 4.2, 260.0) * aScale.x;
    float worldH = worldW * 0.5 * aScale.y;
    float lift = clamp(dist * 0.022, 0.8, 36.0);

    vec3 center = aAnchor + vec3(0.0, lift, 0.0);
    vec3 worldPos = center
      + uCamRight * (position.x * worldW)
      + uCamUp * (position.y * worldH);

    gl_Position = projectionMatrix * viewMatrix * vec4(worldPos, 1.0);
  }
`;

const FRAGMENT_SHADER = /* glsl */ `
  uniform sampler2D uAtlas;
  varying vec2 vUv;
  varying float vOpacity;

  void main() {
    if (vOpacity <= 0.001) discard;
    vec4 tex = texture2D(uAtlas, vUv);
    float alpha = tex.a * vOpacity;
    if (alpha < 0.02) discard;
    gl_FragColor = vec4(tex.rgb, alpha);
  }
`;

function roundRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

function toneColors(tone: BusHudTone, atmosphere: AtmospherePreset) {
  const dark = atmosphere !== "day";
  switch (tone) {
    case "deviation":
      return {
        dot: "#ff4757",
        border: dark ? "rgba(255, 88, 102, 0.92)" : "rgba(224, 52, 61, 0.9)",
        sub: dark ? "#ff9aa2" : "#c82832",
        pillBg: dark ? "#681b25" : "#fde2e4",
        pillFg: dark ? "#ffd7db" : "#b91c26",
      };
    case "jam":
      return {
        dot: "#fbbf24",
        border: dark ? "rgba(251, 191, 36, 0.88)" : "rgba(217, 132, 12, 0.85)",
        sub: dark ? "#fde68a" : "#9c5c06",
        pillBg: dark ? "#5c3f0d" : "#fef0cf",
        pillFg: dark ? "#fef3c7" : "#8c4f04",
      };
    case "gap":
      return {
        dot: "#a78bfa",
        border: dark ? "rgba(167, 139, 250, 0.82)" : "rgba(116, 86, 196, 0.78)",
        sub: dark ? "#c4b5fd" : "#5e43a8",
        pillBg: dark ? "#312457" : "#ede9fe",
        pillFg: dark ? "#ddd6fe" : "#51359c",
      };
    default:
      return {
        dot: dark ? "#38bdf8" : "#10b981",
        border: dark ? "rgba(96, 165, 250, 0.65)" : "rgba(33, 98, 243, 0.45)",
        sub: dark ? "#93c5fd" : "#2e5d75",
        pillBg: dark ? "#193860" : "#e3edff",
        pillFg: dark ? "#bae6fd" : "#1855db",
      };
  }
}

function shortRouteBadge(label: string): string {
  const m = label.match(/\d+[А-Яа-яA-Za-z]?/);
  if (m) return `№${m[0]}`;
  return label.slice(0, 4) || "№10";
}

function shortVehicleId(id: string): string {
  return id.length > 7 ? id.slice(0, 7) : id;
}

export class BusHudAtlas {
  readonly mesh: THREE.InstancedMesh;
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly texture: THREE.CanvasTexture;
  private readonly material: THREE.ShaderMaterial;

  private readonly anchors = new Float32Array(MAX_HUD_SLOTS * 3);
  private readonly uvOffsets = new Float32Array(MAX_HUD_SLOTS * 2);
  private readonly scales = new Float32Array(MAX_HUD_SLOTS * 2);
  private readonly opacities = new Float32Array(MAX_HUD_SLOTS);

  private readonly anchorAttr: THREE.InstancedBufferAttribute;
  private readonly uvOffsetAttr: THREE.InstancedBufferAttribute;
  private readonly scaleAttr: THREE.InstancedBufferAttribute;
  private readonly opacityAttr: THREE.InstancedBufferAttribute;

  private readonly slotHashes: string[] = new Array(MAX_HUD_SLOTS).fill("");
  private readonly idToSlot = new Map<string, number>();
  private nextSlot = 0;
  private atmosphere: AtmospherePreset = "dusk";

  constructor() {
    this.canvas = document.createElement("canvas");
    this.canvas.width = ATLAS_W;
    this.canvas.height = ATLAS_H;
    const ctx = this.canvas.getContext("2d");
    if (!ctx) {
      throw new Error("2D canvas context unavailable for HUD atlas");
    }
    this.ctx = ctx;

    this.texture = new THREE.CanvasTexture(this.canvas);
    this.texture.generateMipmaps = false;
    this.texture.minFilter = THREE.LinearFilter;
    this.texture.magFilter = THREE.LinearFilter;
    this.texture.colorSpace = THREE.SRGBColorSpace;
    this.texture.needsUpdate = true;

    const geom = new THREE.PlaneGeometry(1, 1);
    this.anchorAttr = new THREE.InstancedBufferAttribute(this.anchors, 3);
    this.uvOffsetAttr = new THREE.InstancedBufferAttribute(this.uvOffsets, 2);
    this.scaleAttr = new THREE.InstancedBufferAttribute(this.scales, 2);
    this.opacityAttr = new THREE.InstancedBufferAttribute(this.opacities, 1);

    this.anchorAttr.setUsage(THREE.DynamicDrawUsage);
    this.uvOffsetAttr.setUsage(THREE.DynamicDrawUsage);
    this.scaleAttr.setUsage(THREE.DynamicDrawUsage);
    this.opacityAttr.setUsage(THREE.DynamicDrawUsage);

    geom.setAttribute("aAnchor", this.anchorAttr);
    geom.setAttribute("aUvOffset", this.uvOffsetAttr);
    geom.setAttribute("aScale", this.scaleAttr);
    geom.setAttribute("aOpacity", this.opacityAttr);

    this.material = new THREE.ShaderMaterial({
      vertexShader: VERTEX_SHADER,
      fragmentShader: FRAGMENT_SHADER,
      uniforms: {
        uAtlas: { value: this.texture },
        uCamRight: { value: new THREE.Vector3(1, 0, 0) },
        uCamUp: { value: new THREE.Vector3(0, 1, 0) },
        uCamPos: { value: new THREE.Vector3(0, 100, 100) },
      },
      transparent: true,
      depthTest: false,
      depthWrite: false,
      side: THREE.DoubleSide,
    });

    this.mesh = new THREE.InstancedMesh(geom, this.material, MAX_HUD_SLOTS);
    this.mesh.count = 0;
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 25;
  }

  setAtmosphere(preset: AtmospherePreset) {
    if (this.atmosphere === preset) return;
    this.atmosphere = preset;
    // Invalidate all slot hashes so active capsules redraw in new palette
    this.slotHashes.fill("");
  }

  setCameraBasis(
    right: THREE.Vector3,
    up: THREE.Vector3,
    pos: THREE.Vector3,
  ) {
    this.material.uniforms.uCamRight.value.copy(right);
    this.material.uniforms.uCamUp.value.copy(up);
    this.material.uniforms.uCamPos.value.copy(pos);
  }

  private allocSlot(id: string): number {
    const existing = this.idToSlot.get(id);
    if (existing !== undefined) return existing;
    const slot = this.nextSlot % MAX_HUD_SLOTS;
    this.nextSlot++;
    // Evict previous occupant if wrapped
    for (const [k, v] of this.idToSlot) {
      if (v === slot) {
        this.idToSlot.delete(k);
        break;
      }
    }
    this.idToSlot.set(id, slot);
    this.slotHashes[slot] = "";
    return slot;
  }

  private drawSlot(
    slot: number,
    item: BusHudItem,
    compact: boolean,
  ) {
    const col = slot % COLS;
    const row = Math.floor(slot / COLS);
    const ox = col * SLOT_W;
    const oy = row * SLOT_H;
    const ctx = this.ctx;

    ctx.clearRect(ox, oy, SLOT_W, SLOT_H);

    const dark = this.atmosphere !== "day";
    const colors = toneColors(item.tone, this.atmosphere);
    const badge = shortRouteBadge(item.routeLabel);

    if (compact) {
      // Compact route pill centered inside the 128x64 slot
      const pw = 80;
      const ph = 34;
      const px = ox + (SLOT_W - pw) / 2;
      const py = oy + (SLOT_H - ph) / 2;

      roundRectPath(ctx, px, py, pw, ph, 17);
      ctx.fillStyle = dark
        ? "rgba(13, 21, 35, 0.88)"
        : "rgba(255, 255, 255, 0.94)";
      ctx.fill();
      ctx.lineWidth = item.selected ? 2.5 : 1.75;
      ctx.strokeStyle = item.selected ? "#38bdf8" : colors.border;
      ctx.stroke();

      // Status dot
      ctx.beginPath();
      ctx.arc(px + 16, py + ph / 2, 4.8, 0, Math.PI * 2);
      ctx.fillStyle = colors.dot;
      ctx.fill();

      // Route label
      ctx.fillStyle = dark ? "#f1f5f9" : "#152a38";
      ctx.font = "700 16px Inter, system-ui, -apple-system, sans-serif";
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillText(badge, px + 26, py + ph / 2 + 0.5);
      return;
    }

    // Full capsule: 122x56 inside 128x64 with 3px safe padding
    const pad = 3;
    const w = SLOT_W - pad * 2;
    const h = SLOT_H - pad * 2;
    const x = ox + pad;
    const y = oy + pad;

    roundRectPath(ctx, x, y, w, h, 14);
    ctx.fillStyle = item.selected
      ? dark
        ? "rgba(14, 29, 54, 0.95)"
        : "rgba(246, 250, 255, 0.97)"
      : dark
        ? "rgba(12, 19, 32, 0.88)"
        : "rgba(255, 255, 255, 0.93)";
    ctx.fill();

    ctx.lineWidth = item.selected ? 2.6 : 1.5;
    ctx.strokeStyle = item.selected
      ? dark
        ? "#38bdf8"
        : "#2162f3"
      : colors.border;
    ctx.stroke();

    // Top-left route pill
    roundRectPath(ctx, x + 7, y + 7, 38, 19, 7);
    ctx.fillStyle = colors.pillBg;
    ctx.fill();
    ctx.fillStyle = colors.pillFg;
    ctx.font = "700 11.5px Inter, system-ui, -apple-system, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(badge, x + 26, y + 17);

    // Status dot
    ctx.beginPath();
    ctx.arc(x + 53, y + 16.5, 3.8, 0, Math.PI * 2);
    ctx.fillStyle = colors.dot;
    ctx.fill();

    // Vehicle ID
    ctx.fillStyle = dark ? "#f1f5f9" : "#152a38";
    ctx.font = "700 12.5px Inter, system-ui, -apple-system, sans-serif";
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.fillText(shortVehicleId(item.id), x + 61, y + 17);

    // Bottom line: speed or critical status
    const spd = Math.round(Math.max(0, item.speedKmh));
    const bottomText =
      item.tone === "deviation"
        ? `СХОД · ${spd} км/ч`
        : item.tone === "gap"
          ? "НЕТ GPS"
          : item.tone === "jam"
            ? `ПРОБКА · ${spd} км/ч`
            : `${spd} км/ч`;

    ctx.fillStyle =
      item.tone === "normal"
        ? dark
          ? "#cbd5e1"
          : "#476070"
        : colors.sub;
    ctx.font = "600 13px Inter, system-ui, -apple-system, sans-serif";
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.fillText(bottomText, x + 10, y + 41);
  }

  /**
   * Updates all active HUD billboards in a single instanced draw call.
   * Implements semantic zoom LOD:
   *  - zoom < 12.5: hidden (except selected bus)
   *  - 12.5 <= zoom < 14.8: compact route pill (full capsule for selected bus)
   *  - zoom >= 14.8: full capsule (or compact for distant buses in 100-bus mode)
   */
  update(items: BusHudItem[], zoom: number, camPos: THREE.Vector3) {
    let count = 0;
    let atlasDirty = false;
    const denseFleet = items.length > 16;

    for (let i = 0; i < items.length && count < MAX_HUD_SLOTS; i++) {
      const item = items[i];
      let opacity = 1;
      let compact = false;

      if (!item.selected) {
        if (zoom < 12.5) {
          continue;
        } else if (zoom < 14.8) {
          compact = true;
          opacity = Math.min(1, (zoom - 12.5) / 0.6);
        } else {
          const dx = item.x - camPos.x;
          const dz = item.z - camPos.z;
          const distSq = dx * dx + dz * dz;
          if (denseFleet && distSq > 450 * 450) {
            compact = true;
            opacity = distSq > 1400 * 1400 ? 0.55 : 0.85;
          }
        }
      }

      const slot = this.allocSlot(item.id);
      const roundedSpeed = Math.round(item.speedKmh);
      const hash = `${this.atmosphere}|${compact ? 1 : 0}|${item.selected ? 1 : 0}|${item.tone}|${item.routeLabel}|${roundedSpeed}`;

      if (this.slotHashes[slot] !== hash) {
        this.drawSlot(slot, item, compact);
        this.slotHashes[slot] = hash;
        atlasDirty = true;
      }

      const col = slot % COLS;
      const row = Math.floor(slot / COLS);

      this.anchors[count * 3] = item.x;
      this.anchors[count * 3 + 1] = item.y + 4.35;
      this.anchors[count * 3 + 2] = item.z;

      this.uvOffsets[count * 2] = col / COLS;
      this.uvOffsets[count * 2 + 1] = (ROWS - 1 - row) / ROWS;

      const s = item.selected ? 1.18 : compact ? 0.82 : 0.96;
      this.scales[count * 2] = s;
      this.scales[count * 2 + 1] = 1.0;

      this.opacities[count] = opacity;
      count++;
    }

    this.mesh.count = count;
    this.anchorAttr.needsUpdate = true;
    this.uvOffsetAttr.needsUpdate = true;
    this.scaleAttr.needsUpdate = true;
    this.opacityAttr.needsUpdate = true;
    if (atlasDirty) {
      this.texture.needsUpdate = true;
    }
  }

  dispose() {
    this.mesh.geometry.dispose();
    this.material.dispose();
    this.texture.dispose();
  }
}
