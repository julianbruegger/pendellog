// Trips you actually made — the ground truth to check the predictions against.
import { getDb, insert, update } from './db.js';
import { HttpError } from './variants.js';
import { localParts } from './time.js';

const DIRS = ['to_work', 'to_home'];
const MODES = ['car', 'transit', 'bike', 'other'];

function iso(v, field) {
  const t = Date.parse(v);
  if (Number.isNaN(t)) throw new HttpError(400, `${field} must be a date/time`);
  return new Date(t).toISOString();
}

export function defaultDirection(cfg, date = new Date()) {
  return localParts(date, cfg.timezone).minutes < 12 * 60 ? 'to_work' : 'to_home';
}

export function addTrip(body) {
  const direction = DIRS.includes(body.direction) ? body.direction : null;
  if (!direction) throw new HttpError(400, 'direction must be to_work or to_home');
  const mode = MODES.includes(body.mode) ? body.mode : 'car';
  const started = iso(body.startedAt, 'startedAt');
  const ended = body.endedAt ? iso(body.endedAt, 'endedAt') : null;
  if (ended && ended <= started) throw new HttpError(400, 'Arrival must be after departure');
  return insert('trips', {
    direction,
    mode,
    variant_id: Number(body.variantId) || null,
    started_at: started,
    ended_at: ended,
    note: typeof body.note === 'string' ? body.note.slice(0, 200) : null,
    source: body.source || 'manual',
  });
}

export function setTrip(id, body) {
  const t = getDb().prepare('SELECT id FROM trips WHERE id = ?').get(id);
  if (!t) throw new HttpError(404, 'No such trip');
  const changes = {};
  if ('variantId' in body) changes.variant_id = Number(body.variantId) || null;
  if (typeof body.note === 'string') changes.note = body.note.slice(0, 200);
  if (body.endedAt) changes.ended_at = iso(body.endedAt, 'endedAt');
  if (MODES.includes(body.mode)) changes.mode = body.mode;
  update('trips', id, changes);
}

export function deleteTrip(id) {
  getDb().prepare('DELETE FROM trips WHERE id = ?').run(id);
}

/** Webhook: action=start opens a trip now, action=end closes the latest open one. */
export function hookTrip(cfg, { action, direction, mode }) {
  const now = new Date().toISOString();
  if (action === 'start') {
    const id = addTrip({
      direction: DIRS.includes(direction) ? direction : defaultDirection(cfg),
      mode: mode || 'car',
      startedAt: now,
      source: 'webhook',
    });
    return { ok: true, id, started_at: now };
  }
  if (action === 'end') {
    const open = getDb()
      .prepare(
        `SELECT id, started_at FROM trips WHERE ended_at IS NULL AND started_at >= ? ORDER BY started_at DESC LIMIT 1`,
      )
      .get(new Date(Date.now() - 3 * 3600e3).toISOString());
    if (!open) throw new HttpError(404, 'No open trip started in the last 3 hours');
    update('trips', open.id, { ended_at: now });
    return { ok: true, id: open.id, minutes: Math.round((Date.parse(now) - Date.parse(open.started_at)) / 6000) / 10 };
  }
  throw new HttpError(400, 'action must be start or end');
}

/** Recent trips with the travel time the sampler predicted closest to their departure. */
export function listTrips(cfg, limit = 60) {
  const db = getDb();
  const parking = cfg.car.parkingMinutes || 0;
  const nearestRun = db.prepare(
    `SELECT id, ts FROM runs WHERE direction = ? AND ts BETWEEN ? AND ?
      ORDER BY ABS(julianday(ts) - julianday(?)) LIMIT 1`,
  );
  const obsFor = db.prepare(`SELECT MIN(duration_s) AS d FROM observations WHERE run_id = ? AND variant_id = ? AND mode = 'car'`);
  const bestCar = db.prepare(`SELECT MIN(duration_s) AS d FROM observations WHERE run_id = ? AND mode = 'car'`);
  return db
    .prepare('SELECT * FROM trips ORDER BY started_at DESC LIMIT ?')
    .all(limit)
    .map((t) => {
      const minutes = t.ended_at ? Math.round((Date.parse(t.ended_at) - Date.parse(t.started_at)) / 6000) / 10 : null;
      let predicted = null;
      if (t.mode === 'car') {
        const s = Date.parse(t.started_at);
        const run = nearestRun.get(
          t.direction,
          new Date(s - 12 * 60000).toISOString(),
          new Date(s + 12 * 60000).toISOString(),
          t.started_at,
        );
        if (run) {
          const d = (t.variant_id ? obsFor.get(run.id, t.variant_id)?.d : null) ?? bestCar.get(run.id)?.d;
          if (d != null) predicted = Math.round((d / 60 + parking) * 10) / 10;
        }
      }
      return {
        id: t.id,
        direction: t.direction,
        mode: t.mode,
        variantId: t.variant_id,
        startedAt: t.started_at,
        endedAt: t.ended_at,
        minutes,
        predicted,
        note: t.note,
        source: t.source,
      };
    });
}
