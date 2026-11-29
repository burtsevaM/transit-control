import assert from "node:assert/strict";
import { test } from "node:test";
import * as THREE from "three";
import { normalizeBusModelRoot } from "../lib/bus-models.ts";
import {
  compileRoutePath, distanceAtTime, resolveBusHeadwaySpacing, sampleRouteAtArcLength,
  smoothDamp, turnSignal, type BusMotionCache, type HeadwayAdjustableBus,
} from "../components/map-motion.ts";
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
