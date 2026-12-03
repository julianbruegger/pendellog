// Route variants: car routes clustered by shape, and public transport line combinations.
import crypto from 'node:crypto';
import { getDb, insert, update } from './db.js';
import { cellsOf, distanceM, distToPolyline, jaccard, simplify, pickVia } from './geo.js';

const SLOTS = 8;
const parse = (s, fallback = null) => (s ? JSON.parse(s) : fallback);

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** Lowest colour slot not used by a visible variant of this direction. */
export function freeSlot(direction, exceptId = -1) {
  const used = new Set(
    getDb()
      .prepare('SELECT color_slot FROM variants WHERE direction = ? AND hidden = 0 AND color_slot IS NOT NULL AND id != ?')
      .all(direction, exceptId)
      .map((r) => r.color_slot),
  );
  for (let i = 0; i < SLOTS; i++) if (!used.has(i)) return i;
  return null;
}

/** Give freed colours to visible variants that had none (most-seen first). */
function refillSlots(direction) {
  const rows = getDb()
    .prepare('SELECT id FROM variants WHERE direction = ? AND hidden = 0 AND color_slot IS NULL ORDER BY seen DESC')
    .all(direction);
  for (const r of rows) {
    const slot = freeSlot(direction);
    if (slot == null) break;
    update('variants', r.id, { color_slot: slot });
  }
}

function uniqueName(direction, base) {
  const names = new Set(
    getDb()
      .prepare('SELECT COALESCE(name, auto_name) AS n FROM variants WHERE direction = ?')
      .all(direction)
      .map((r) => r.n),
  );
  if (!names.has(base)) return base;
  for (let i = 2; ; i++) if (!names.has(`${base} (${i})`)) return `${base} (${i})`;
}

/** Name a new car route after its longest road that the other routes don't use. */
export function autoCarName(streets, otherStreets, index) {
  const taken = new Set(otherStreets.flat().filter((s) => s.len >= 300).map((s) => s.name));
  const isNumber = (s) => /^[A-Z]?\d+$/i.test(s.name);
  const own = streets.filter((s) => s.len >= 300 && !taken.has(s.name));
  // Prefer a street name ("Seestrasse") over a bare road number ("10").
  const pick = own.find((s) => !isNumber(s)) || own[0] || streets.find((s) => !isNumber(s)) || streets[0];
  if (!pick) return `Route ${String.fromCharCode(65 + (index % 26))}`;
  return `via ${/^\d+$/.test(pick.name) ? `road ${pick.name}` : pick.name}`;
}

function touch(id, ts) {
  getDb().prepare('UPDATE variants SET last_seen = ?, seen = seen + 1 WHERE id = ?').run(ts, id);
}

/** Find the known car route this answer follows, or register it as a new one. */
export function matchCarRoute(direction, route, ts, threshold) {
  const cells = cellsOf(route.points);
  const rows = getDb()
    .prepare(`SELECT id, cells, streets FROM variants WHERE direction = ? AND mode = 'car'`)
    .all(direction);
  let best = null;
  for (const r of rows) {
    if (!r.cells) continue;
    const score = jaccard(cells, JSON.parse(r.cells));
    if (!best || score > best.score) best = { id: r.id, score };
  }
  if (best && best.score >= threshold) {
    touch(best.id, ts);
    // Home or parking moved in the config: keep the route, but store its new shape.
    const geom = parse(getDb().prepare('SELECT geometry FROM variants WHERE id = ?').get(best.id).geometry, []);
    const moved = geom.length >= 2 && (distanceM(geom[0], route.points[0]) > 100 || distanceM(geom.at(-1), route.points.at(-1)) > 100);
    if (moved) update('variants', best.id, { cells, geometry: simplify(route.points), streets: route.streets });
    return { ...best, created: false };
  }
  const autoName = uniqueName(
    direction,
    autoCarName(route.streets, rows.map((r) => parse(r.streets, [])), rows.length),
  );
  const id = insert('variants', {
    direction,
    mode: 'car',
    key: `car:${direction}:${crypto.randomUUID().slice(0, 8)}`,
    auto_name: autoName,
    color_slot: freeSlot(direction),
    cells,
    geometry: simplify(route.points),
    streets: route.streets,
    first_seen: ts,
    last_seen: ts,
    seen: 1,
  });
  return { id, score: 1, created: true };
}

const PASS_M = 150; // a known route 'passes' a waypoint within this distance

/**
 * A route the user asked to track through given points, measured on every sample. If a known
 * route already has that shape and passes every point, it is pinned (and renamed) instead of
 * adding a twin. (A short detour to a point can leave the shape almost unchanged, so the shape
 * alone would wrongly take over another route.)
 */
export function createPinnedRoute({ direction, name, via, route, ts, threshold }) {
  const db = getDb();
  if (route?.points?.length > 1) {
    const cells = cellsOf(route.points);
    let best = null;
    const rows = db.prepare(`SELECT id, cells, geometry FROM variants WHERE direction = ? AND mode = 'car' AND cells IS NOT NULL AND geometry IS NOT NULL`).all(direction);
    for (const r of rows) {
      const geometry = JSON.parse(r.geometry);
      if (!via.every((p) => distToPolyline(p, geometry) <= PASS_M)) continue;
      const score = jaccard(cells, JSON.parse(r.cells));
      if (!best || score > best.score) best = { id: r.id, score };
    }
    if (best && best.score >= threshold) {
      const v = db.prepare('SELECT * FROM variants WHERE id = ?').get(best.id);
      update('variants', v.id, {
        pinned: true,
        via,
        hidden: false,
        name: name || v.name,
        color_slot: v.color_slot ?? freeSlot(direction, v.id),
      });
      return { ...toApi(db.prepare('SELECT * FROM variants WHERE id = ?').get(v.id)), merged: true };
    }
  }
  const id = insert('variants', {
    direction,
    mode: 'car',
    key: `custom:${direction}:${crypto.randomUUID().slice(0, 8)}`,
    auto_name: uniqueName(direction, name),
    pinned: 1,
    via,
    color_slot: freeSlot(direction),
    first_seen: ts,
    last_seen: ts,
    seen: 0,
  });
  if (route?.points?.length > 1) recordGeometry(id, route, ts);
  return { ...toApi(db.prepare('SELECT * FROM variants WHERE id = ?').get(id)), merged: false };
}

/** A pinned route from the config gets its shape from its first measurement. */
export function recordGeometry(id, route, ts) {
  update('variants', id, {
    cells: cellsOf(route.points),
    geometry: simplify(route.points),
    streets: route.streets,
    last_seen: ts,
  });
}

export function touchVariant(id, ts) {
  touch(id, ts);
}

export function matchTransit(direction, conn, ts) {
  const key = `transit:${direction}:${conn.key}`;
  const row = getDb().prepare('SELECT id FROM variants WHERE key = ?').get(key);
  if (row) {
    touch(row.id, ts);
    return row.id;
  }
  return insert('variants', {
    direction,
    mode: 'transit',
    key,
    auto_name: uniqueName(direction, conn.label),
    color_slot: freeSlot(direction),
    first_seen: ts,
    last_seen: ts,
    seen: 1,
  });
}

/** Keep variants for config-defined pinned routes in step with config.json. */
export function syncConfigPins(cfg) {
  const db = getDb();
  const ts = new Date().toISOString();
  const keys = new Set();
  for (const p of cfg.car.pinned || []) {
    const key = `pin:${p.direction}:${p.name}`;
    keys.add(key);
    const row = db.prepare('SELECT id, via FROM variants WHERE key = ?').get(key);
    if (row) {
      if (row.via !== JSON.stringify(p.via)) update('variants', row.id, { via: p.via, cells: null, geometry: null });
      update('variants', row.id, { pinned: 1 });
    } else {
      insert('variants', {
        direction: p.direction,
        mode: 'car',
        key,
        auto_name: uniqueName(p.direction, p.name),
        pinned: 1,
        via: p.via,
        color_slot: freeSlot(p.direction),
        first_seen: ts,
        last_seen: ts,
        seen: 0,
      });
    }
  }
  for (const r of db.prepare(`SELECT id, key FROM variants WHERE key LIKE 'pin:%' AND pinned = 1`).all()) {
    if (!keys.has(r.key)) update('variants', r.id, { pinned: 0 });
  }
}

export function toApi(v) {
  return {
    id: v.id,
    direction: v.direction,
    mode: v.mode,
    name: v.name || v.auto_name,
    autoName: v.auto_name,
    customName: v.name || null,
    slot: v.color_slot,
    hidden: !!v.hidden,
    pinned: !!v.pinned,
    fromConfig: v.key.startsWith('pin:'),
    via: parse(v.via),
    geometry: parse(v.geometry),
    streets: parse(v.streets, []),
    firstSeen: v.first_seen,
    lastSeen: v.last_seen,
    seen: v.seen,
    removable: v.unused === 1 && !v.key.startsWith('pin:'),
  };
}

export function listVariants(direction) {
  const sql = `SELECT v.*, NOT EXISTS (SELECT 1 FROM observations o WHERE o.variant_id = v.id) AS unused FROM variants v`;
  const rows = direction
    ? getDb().prepare(`${sql} WHERE v.direction = ? ORDER BY v.id`).all(direction)
    : getDb().prepare(`${sql} ORDER BY v.id`).all();
  return rows.map(toApi);
}

/** Delete a route that has never been measured (e.g. one added by mistake). Measured ones are hidden instead. */
export function deleteVariant(id) {
  const db = getDb();
  const v = db.prepare('SELECT * FROM variants WHERE id = ?').get(id);
  if (!v) throw new HttpError(404, 'No such route');
  if (v.key.startsWith('pin:')) throw new HttpError(400, 'This route comes from the config file; remove it there.');
  if (db.prepare('SELECT 1 FROM observations WHERE variant_id = ? LIMIT 1').get(id)) {
    throw new HttpError(409, 'This route has measurements; hide it instead (the data is kept).');
  }
  db.prepare('DELETE FROM variants WHERE id = ?').run(id);
  refillSlots(v.direction);
}

/** Rename, hide/unhide, pin/unpin a variant. */
export function setVariant(id, patch) {
  const db = getDb();
  const v = db.prepare('SELECT * FROM variants WHERE id = ?').get(id);
  if (!v) throw new HttpError(404, 'No such route');
  const changes = {};
  if (typeof patch.name === 'string') changes.name = patch.name.trim().slice(0, 60) || null;
  if (typeof patch.hidden === 'boolean' && patch.hidden !== !!v.hidden) {
    changes.hidden = patch.hidden;
    changes.color_slot = patch.hidden ? null : freeSlot(v.direction, v.id);
    if (patch.hidden) changes.pinned = false;
  }
  if (typeof patch.pinned === 'boolean' && !patch.hidden) {
    if (v.mode !== 'car') throw new HttpError(400, 'Only car routes can be pinned; public transport options are always recorded.');
    if (patch.pinned) {
      if (!v.key.startsWith('pin:')) {
        const others = db
          .prepare(`SELECT geometry FROM variants WHERE direction = ? AND mode = 'car' AND hidden = 0 AND id != ? AND geometry IS NOT NULL`)
          .all(v.direction, v.id)
          .map((r) => JSON.parse(r.geometry));
        try {
          changes.via = pickVia(parse(v.geometry, []), others);
        } catch (e) {
          throw new HttpError(400, e.message);
        }
      }
      changes.pinned = true;
    } else {
      changes.pinned = false;
    }
  }
  update('variants', id, changes);
  if (changes.hidden === true) refillSlots(v.direction);
  return toApi(db.prepare('SELECT * FROM variants WHERE id = ?').get(id));
}
