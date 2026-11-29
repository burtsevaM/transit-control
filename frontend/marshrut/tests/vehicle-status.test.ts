import assert from "node:assert/strict";
import { test } from "node:test";
import * as THREE from "three";
import { normalizeBusModelRoot } from "../lib/bus-models.ts";
import {
  compileRoutePath, distanceAtTime, extractForwardPath, resolveBusHeadwaySpacing, sampleRouteAtArcLength,
  sampleSmoothSimBusPose, smoothDamp, turnSignal, type BusMotionCache, type HeadwayAdjustableBus,
} from "../components/map-motion.ts";
import type { SimBusTrip } from "../lib/sim-types.ts";
import { meters } from "../lib/telemetry.ts";
import { classifyStatus } from "../lib/vehicle-status.ts";

const path = compileRoutePath([[73.400, 61.25], [73.402, 61.25], [73.402, 61.251]])!;

test("поворот сохраняет плавность курса кадр за кадром", () => {
  let last = sampleRouteAtArcLength(path, 0, 4.35);
  for (let s = 0.1; s <= path.totalLength; s += 0.1) {
    const next = sampleRouteAtArcLength(path, s, 4.35);
    assert.ok(Math.abs((next.headingDeg - last.headingDeg + 540) % 360 - 180) < 3);
    assert.ok(Math.hypot(next.x - last.x, next.z - last.z) < 0.3);
    last = next;
  }
});

test("лента на внутренней стороне поворота сохраняет 45 метров по полосе", () => {
  const points = extractForwardPath(path, 84, 45, 2.25, 4.35);
  const length = points.slice(1).reduce((sum, next, i) => sum + meters(points[i], next), 0);
  assert.ok(Math.abs(length - 45) < 0.02);
});

test("автобус не перескакивает при переходе с плана на объезд", () => {
  const main = compileRoutePath([[73.40, 61.25], [73.41, 61.25]])!;
  const alternate = compileRoutePath([[73.401, 61.25], [73.401, 61.252]])!;
  const bus = {
    mx: [0, 7, 14], rx: [0, 7, 14], lon: [73.4005, 73.401, 73.401],
    lat: [61.25, 61.25, 61.2505], spd: [25, 25, 25], hdg: [90, 90, 0],
    outside: [], flg: [0, 0, 0], end_s: 40,
  } as unknown as SimBusTrip;
  const sample = (time: number) => sampleSmoothSimBusPose(bus, time, 20, main, 4.35, [alternate])!;
  const before = sample(6.999), after = sample(7.001);
  assert.ok(meters([before.lon, before.lat], [after.lon, after.lat]) < 0.05);
});

test("интегратор пути сохраняет скорости на концах и строго двигается вперёд", () => {
  const dt = 0.00001;
  const at = (t: number) => distanceAtTime(90, 10, 4, 12, t);
  assert.ok(Math.abs(at(dt) / dt - 4) < 0.001);
  assert.ok(Math.abs((at(10) - at(10 - dt)) / dt - 12) < 0.001);
  for (let t = dt; t <= 10; t += 0.05) assert.ok(at(t) >= at(t - dt));
});

test("расстояние в очереди не требует сдавать назад при сближении и отпускании", () => {
  const memory: BusMotionCache = new Map();
  const make = (id: string, s: number, departure: number): HeadwayAdjustableBus => ({
    id, ...sampleRouteAtArcLength(path, s, 4.35), speedKmh: 30,
    routePath: path, routeS: s, laneOffset: 4.35, tripId: id, departure,
  });
  let former = -1;
  for (let t = 0; t <= 6; t += 1 / 60) {
    const leader = make("first", 40 + Math.max(0, t - 2) * 8, 0);
    const rear = make("rear", 21 + 7 * t, 1);
    resolveBusHeadwaySpacing([leader, rear], 1 / 60, memory);
    assert.ok(!rear.hidden);
    assert.ok(rear.routeS! >= former);
    assert.ok(leader.routeS! - rear.routeS! >= 17.4999);
    former = rear.routeS!;
  }
});

test("критическое демпфирование подходит к цели без перерегулирования", () => {
  const state = { value: 0, velocity: 0 };
  let last = 0;
  for (let i = 0; i < 180; i++) {
    const next = smoothDamp(state, 90, 0.4, 1 / 60);
    assert.ok(next >= last && next <= 90);
    last = next;
  }
  assert.ok(last > 89.99);
});

test("пропуск GPS не получает статус опоздания", () => {
  assert.equal(classifyStatus("Нет GPS", null, 123).tone, "neutral");
});

test("GLB: длинная ось, знак носа и посадка нормализуются к +X и y = 0", () => {
  const root = new THREE.Group();
  const body = new THREE.Mesh(new THREE.BoxGeometry(2.55, 3.15, 12), new THREE.MeshBasicMaterial());
  body.position.set(5, 6, 9);
  root.add(body);
  const headlamp = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.12, 0.12), body.material);
  headlamp.name = "front headlamp";
  headlamp.position.set(5, 5, 3.1);
  root.add(headlamp);
  const box = new THREE.Box3().setFromObject(normalizeBusModelRoot(root).children[0], true);
  assert.ok(Math.abs(box.min.y) < 1e-8);
  assert.ok(Math.abs(box.max.x - box.min.x - 12) < 1e-8);
  assert.ok(headlamp.getWorldPosition(new THREE.Vector3()).x > 5);
});

test("перед поворотом указатель мигает в правильную сторону", () => {
  const s = 96;
  const pose = { ...sampleRouteAtArcLength(path, s, 4.35), speedKmh: 24, routePath: path,
    routeS: s, laneOffset: 4.35, quality: "estimated" as const, outside: false, braking: false };
  assert.equal(turnSignal(pose, 20), -1);
  assert.equal(turnSignal(pose, 20.55), 0);
});
