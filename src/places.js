// Resolves the configured home/work locations; addresses are geocoded once with the
// Swiss federal geocoder (api3.geo.admin.ch, no key) and cached in the database.
import { fetchJson } from './http.js';
import { kvGet, kvSet } from './db.js';

export async function geocode(text) {
  const q = new URLSearchParams({ searchText: text, type: 'locations', sr: '4326', limit: '1' });
  const j = await fetchJson(`https://api3.geo.admin.ch/rest/services/api/SearchServer?${q}`);
  const hit = j.results?.[0]?.attrs;
  if (!hit) throw new Error(`Address not found: "${text}"`);
  return { lat: hit.lat, lon: hit.lon, label: hit.label.replace(/<[^>]+>/g, '') };
}

async function resolve(p) {
  if (Number.isFinite(p.lat) && Number.isFinite(p.lon)) return { name: p.name, lat: p.lat, lon: p.lon, label: p.address || null };
  const key = `geocode:${p.address}`;
  let hit = kvGet(key);
  if (!hit) {
    hit = await geocode(p.address);
    kvSet(key, hit);
  }
  return { name: p.name, lat: hit.lat, lon: hit.lon, label: hit.label };
}

/** Geocode once, then answer from the cache (kv). */
export async function geocodeCached(text) {
  const key = `geocode:${text}`;
  let hit = kvGet(key);
  if (!hit) {
    hit = await geocode(text);
    kvSet(key, hit);
  }
  return hit;
}

export async function resolvePlaces(cfg) {
  const [home, work, workParking] = await Promise.all([
    resolve(cfg.home),
    resolve(cfg.work),
    cfg.car?.workParking ? resolve(cfg.car.workParking) : null,
  ]);
  return { home, work, workParking };
}

/** [from, to] coordinates of a car trip: the work end is the parking spot when one is set. */
export function endpoints(places, direction) {
  const h = [places.home.lat, places.home.lon];
  const end = places.workParking || places.work;
  const w = [end.lat, end.lon];
  return direction === 'to_work' ? [h, w] : [w, h];
}

export function midpoint(places) {
  return [(places.home.lat + places.work.lat) / 2, (places.home.lon + places.work.lon) / 2];
}
