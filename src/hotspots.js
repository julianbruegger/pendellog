// Hotspots: named bottlenecks (e.g. a busy junction) whose jams are reported on their own.
// TomTom's route answers say where each jam is; a jam counts for a hotspot when its stretch of
// road comes within the hotspot's radius. Normal red-light waits without a jam are already part
// of TomTom's base travel time and don't show up here.
import { distanceM, distToPolyline } from './geo.js';

const DEFAULT_RADIUS_M = 250;

export function hotspotsOf(cfg) {
  return (cfg.car?.hotspots || [])
    .filter((h) => h && h.name && Number.isFinite(h.lat) && Number.isFinite(h.lon))
    .map((h) => ({ name: h.name, lat: h.lat, lon: h.lon, radiusM: h.radiusM || DEFAULT_RADIUS_M }));
}

function distTo(spot, points) {
  const p = [spot.lat, spot.lon];
  return points.length > 1 ? distToPolyline(p, points) : distanceM(p, points[0]);
}

/** Does a route (its geometry) drive through the hotspot? */
export function passes(spot, geometry) {
  return Array.isArray(geometry) && geometry.length > 0 && distTo(spot, geometry) <= spot.radiusM;
}

/**
 * Seconds of jam delay at the hotspot on one route, from its traffic sections.
 * null: the sections were recorded before jam locations were kept, so it can't be told.
 */
export function jamDelayAt(spot, traffic) {
  let total = 0;
  for (const t of traffic || []) {
    if (!t.points?.length) return null;
    if (distTo(spot, t.points) <= spot.radiusM) total += t.delayS || 0;
  }
  return total;
}
