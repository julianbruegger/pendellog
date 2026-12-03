// TomTom Routing API — car travel times with live traffic.
// https://developer.tomtom.com/routing-api/documentation/tomtom-maps/calculate-route
import { fetchJson } from '../http.js';
import { lengthM, simplify } from '../geo.js';

const BASE = 'https://api.tomtom.com/routing/1/calculateRoute';

/**
 * Routes between points[0] and points[last], passing through any points in between.
 * With exactly two points and alternatives > 0, TomTom also returns alternative routes.
 */
export async function tomtomRoutes({ key, points, alternatives = 0, language = 'de-DE' }) {
  const locs = points.map(([lat, lon]) => `${lat.toFixed(6)},${lon.toFixed(6)}`).join(':');
  const q = new URLSearchParams({
    key,
    traffic: 'true',
    travelMode: 'car',
    routeType: 'fastest',
    computeTravelTimeFor: 'all',
    routeRepresentation: 'polyline',
    instructionsType: 'text',
    language,
    sectionType: 'traffic',
  });
  if (alternatives > 0 && points.length === 2) q.set('maxAlternatives', String(alternatives));
  const json = await fetchJson(`${BASE}/${locs}/json?${q}`, {
    redact: (s) => s.split(key).join('***'),
  });
  return parseTomTom(json);
}

export function parseTomTom(json) {
  if (!Array.isArray(json?.routes) || !json.routes.length) throw new Error('TomTom returned no routes');
  return json.routes.map((r) => {
    const s = r.summary || {};
    const points = (r.legs || []).flatMap((l) => (l.points || []).map((p) => [p.latitude, p.longitude]));
    return {
      durationS: s.travelTimeInSeconds,
      noTrafficS: s.noTrafficTravelTimeInSeconds ?? null,
      historicS: s.historicTrafficTravelTimeInSeconds ?? null,
      delayS: s.trafficDelayInSeconds ?? null,
      distanceM: s.lengthInMeters,
      points,
      streets: streetLengths(r.guidance?.instructions || [], s.lengthInMeters),
      traffic: (r.sections || [])
        .filter((x) => x.sectionType === 'TRAFFIC')
        .map((x) => {
          // Where the jam is: its stretch of the route, simplified (also tells hotspots apart).
          const stretch = points.slice(x.startPointIndex ?? 0, (x.endPointIndex ?? x.startPointIndex ?? 0) + 1);
          return {
            category: x.simpleCategory ?? null,
            delayS: x.delayInSeconds ?? null,
            magnitude: x.magnitudeOfDelay ?? null,
            speedKmh: x.effectiveSpeedInKmh ?? null,
            lengthM: stretch.length > 1 ? Math.round(lengthM(stretch)) : null,
            points: stretch.length ? simplify(stretch, 15).map(([a, b]) => [+a.toFixed(5), +b.toFixed(5)]) : null,
          };
        }),
    };
  });
}

/**
 * Metres driven on each named road, from the guidance instructions. Each instruction names
 * the road taken after its manoeuvre; that road lasts until the next instruction.
 */
export function streetLengths(instructions, totalM) {
  const byName = new Map();
  const ins = [...instructions].sort((a, b) => a.routeOffsetInMeters - b.routeOffsetInMeters);
  for (let i = 0; i < ins.length; i++) {
    const name = ins[i].street || ins[i].roadNumbers?.[0];
    const end = i + 1 < ins.length ? ins[i + 1].routeOffsetInMeters : totalM;
    const len = end - ins[i].routeOffsetInMeters;
    if (!name || !(len > 0)) continue;
    byName.set(name, (byName.get(name) || 0) + len);
  }
  return [...byName]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([name, len]) => ({ name, len: Math.round(len) }));
}
