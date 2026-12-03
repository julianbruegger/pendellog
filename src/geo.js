// Small planar geometry helpers. A fixed equirectangular projection at 47°N is accurate
// to well under 1% across Switzerland, which is all the route matching needs.

const RAD = Math.PI / 180;
const R = 6371008.8;
const KX = Math.cos(47 * RAD) * RAD * R;
const KY = RAD * R;

export const project = ([lat, lon]) => [lon * KX, lat * KY];

export function distanceM(a, b) {
  const [x1, y1] = project(a);
  const [x2, y2] = project(b);
  return Math.hypot(x2 - x1, y2 - y1);
}

export function lengthM(points) {
  let d = 0;
  for (let i = 1; i < points.length; i++) d += distanceM(points[i - 1], points[i]);
  return d;
}

/**
 * Fingerprint of a route: the set of grid cells (cellM × cellM metres) the path passes through.
 * Two answers for the same road sequence produce the same set, so routes can be compared with
 * a Jaccard index regardless of how many vertices the provider returned.
 */
export function cellsOf(points, cellM = 120, stepM = 30) {
  const cells = new Set();
  const P = points.map(project);
  const add = (x, y) => cells.add(`${Math.floor(x / cellM)}:${Math.floor(y / cellM)}`);
  if (P.length === 1) add(...P[0]);
  for (let i = 1; i < P.length; i++) {
    const [x1, y1] = P[i - 1];
    const [x2, y2] = P[i];
    const steps = Math.max(1, Math.ceil(Math.hypot(x2 - x1, y2 - y1) / stepM));
    for (let s = 0; s <= steps; s++) add(x1 + ((x2 - x1) * s) / steps, y1 + ((y2 - y1) * s) / steps);
  }
  return [...cells];
}

export function jaccard(a, b) {
  const A = new Set(a);
  const B = new Set(b);
  let inter = 0;
  for (const x of B) if (A.has(x)) inter++;
  const union = A.size + B.size - inter;
  return union ? inter / union : 0;
}

function segDist(p, a, b) {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const L = dx * dx + dy * dy;
  let t = L ? ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / L : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy);
}

function distToProjected(p, P) {
  if (P.length === 1) return Math.hypot(p[0] - P[0][0], p[1] - P[0][1]);
  let m = Infinity;
  for (let i = 1; i < P.length; i++) m = Math.min(m, segDist(p, P[i - 1], P[i]));
  return m;
}

export function distToPolyline(pt, poly) {
  return distToProjected(project(pt), poly.map(project));
}

/** Douglas–Peucker simplification with a tolerance in metres. */
export function simplify(points, tolM = 10) {
  if (points.length <= 2) return points.map(round6);
  const P = points.map(project);
  const keep = new Uint8Array(points.length);
  keep[0] = keep[points.length - 1] = 1;
  const stack = [[0, points.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    let maxD = 0;
    let idx = -1;
    for (let i = a + 1; i < b; i++) {
      const d = segDist(P[i], P[a], P[b]);
      if (d > maxD) {
        maxD = d;
        idx = i;
      }
    }
    if (idx !== -1 && maxD > tolM) {
      keep[idx] = 1;
      stack.push([a, idx], [idx, b]);
    }
  }
  return points.filter((_, i) => keep[i]).map(round6);
}

function round6([lat, lon]) {
  return [Math.round(lat * 1e6) / 1e6, Math.round(lon * 1e6) / 1e6];
}

/**
 * Choose a waypoint that forces a router onto `points` rather than onto any of `others`:
 * the midpoint of the segment that lies farthest from every other route. Segment
 * midpoints sit mid-road, away from junctions, so the router snaps to the intended road.
 */
export function pickVia(points, others) {
  if (points.length < 2) throw new Error('Route has no geometry yet');
  const P = points.map(project);
  const total = lengthM(points);
  if (!others.length) {
    return [round6(points[Math.floor(points.length / 2)])];
  }
  const O = others.map((o) => o.map(project));
  let best = null;
  let along = 0;
  for (let i = 1; i < P.length; i++) {
    const segLen = Math.hypot(P[i][0] - P[i - 1][0], P[i][1] - P[i - 1][1]);
    const mid = [(P[i][0] + P[i - 1][0]) / 2, (P[i][1] + P[i - 1][1]) / 2];
    const pos = (along + segLen / 2) / total;
    along += segLen;
    if (pos < 0.05 || pos > 0.95) continue;
    const d = Math.min(...O.map((o) => distToProjected(mid, o)));
    if (!best || d > best.d) best = { d, mid: [(points[i][0] + points[i - 1][0]) / 2, (points[i][1] + points[i - 1][1]) / 2] };
  }
  if (!best || best.d < 80) {
    throw new Error('This route runs within 80 m of another route along its whole length, so no waypoint can single it out.');
  }
  return [round6(best.mid)];
}
