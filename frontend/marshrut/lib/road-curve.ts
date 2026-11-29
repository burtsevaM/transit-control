export type RoadPoint = { x: number; z: number };
type Curve = { points: RoadPoint[]; derivatives: RoadPoint[] };
export type CurveSpan = { curve: Curve; from: number; to: number };

export function bezier(points: RoadPoint[], t: number): RoadPoint {
  const u = 1 - t;
  const coefficients = points.length === 6
    ? [u ** 5, 5 * t * u ** 4, 10 * t ** 2 * u ** 3, 10 * t ** 3 * u ** 2, 5 * t ** 4 * u, t ** 5]
    : [u ** 4, 4 * t * u ** 3, 6 * t ** 2 * u ** 2, 4 * t ** 3 * u, t ** 4];
  let x = 0, z = 0;
  for (let i = 0; i < points.length; i++) {
    x += coefficients[i] * points[i].x;
    z += coefficients[i] * points[i].z;
  }
  return { x, z };
}

export function distanceToSegment(point: RoadPoint, a: RoadPoint, b: RoadPoint) {
  const dx = b.x - a.x, dz = b.z - a.z;
  const length2 = dx * dx + dz * dz;
  const t = length2 ? Math.min(1, Math.max(0, ((point.x - a.x) * dx + (point.z - a.z) * dz) / length2)) : 0;
  return Math.hypot(point.x - a.x - dx * t, point.z - a.z - dz * t);
}

function simplify(points: RoadPoint[], tolerance: number) {
  const keep = new Uint8Array(points.length);
  keep[0] = keep[points.length - 1] = 1;
  const ranges = [[0, points.length - 1]];
  while (ranges.length) {
    const [a, b] = ranges.pop()!;
    let max = tolerance, index = a;
    for (let i = a + 1; i < b; i++) {
      const distance = distanceToSegment(points[i], points[a], points[b]);
      if (distance > max) {
        max = distance;
        index = i;
      }
    }
    if (index > a) {
      keep[index] = 1;
      ranges.push([a, index], [index, b]);
    }
  }
  return points.filter((_, i) => keep[i]);
}

export function roundedRoadPath(
  input: RoadPoint[],
  { radius, maxCut, tolerance }: { radius: number; maxCut: number; tolerance: number },
) {
  const unique: RoadPoint[] = [];
  for (const point of input) {
    const previous = unique.at(-1);
    if (!previous || Math.hypot(point.x - previous.x, point.z - previous.z) >= 0.05) unique.push(point);
  }
  const points = simplify(unique, tolerance);
  const vertices = points.slice(0, 1);
  const spans: (CurveSpan | null)[] = [];
  function append(point: RoadPoint, span: CurveSpan | null = null) {
    const previous = vertices.at(-1)!;
    if (Math.hypot(point.x - previous.x, point.z - previous.z) < 0.005) return;
    vertices.push(point);
    spans.push(span);
  }
  for (let i = 1; i < points.length - 1; i++) {
    const a = points[i - 1], b = points[i], c = points[i + 1];
    const before = Math.hypot(b.x - a.x, b.z - a.z);
    const after = Math.hypot(c.x - b.x, c.z - b.z);
    const cos = Math.max(-1, Math.min(1, ((b.x - a.x) * (c.x - b.x) + (b.z - a.z) * (c.z - b.z)) / (before * after)));
    if (cos > 0.99985 || cos < -0.98) {
      append(b);
      continue;
    }
    const desired = radius * Math.sqrt((1 - cos) / (1 + cos));
    const cut = Math.min(before * 0.49, after * 0.49, maxCut, desired);
    if (cut < 0.16) {
      append(b);
      continue;
    }
    const along = (end: RoadPoint, length: number, factor: number): RoadPoint => ({
      x: b.x + (end.x - b.x) * cut * factor / length,
      z: b.z + (end.z - b.z) * cut * factor / length,
    });
    // Collinear end controls bring curvature to zero at both joins.
    const control = [along(a, before, 1), along(a, before, 0.73), along(a, before, 0.46),
      along(c, after, 0.46), along(c, after, 0.73), along(c, after, 1)];
    const curve = {
      points: control,
      derivatives: control.slice(1).map((p, j) => ({ x: p.x - control[j].x, z: p.z - control[j].z })),
    };
    append(control[0]);
    const steps = Math.max(5, Math.ceil(cut * 1.5));
    for (let j = 1; j <= steps; j++) {
      append(bezier(control, j / steps), { curve, from: (j - 1) / steps, to: j / steps });
    }
  }
  if (points.length > 1) append(points.at(-1)!);
  return { vertices, spans };
}
