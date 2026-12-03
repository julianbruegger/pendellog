// Aggregations for the dashboard. Everything is computed from raw observations on request,
// so filters (date range, weekdays, weather, holidays, mode) can be combined freely.
import { getDb } from './db.js';
import { hotspotsOf, jamDelayAt, passes } from './hotspots.js';

export const WEATHER_CLASSES = ['dry', 'rain', 'snow', 'fog'];

function quantile(sorted, q) {
  if (!sorted.length) return null;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

const r1 = (x) => (x == null || Number.isNaN(x) ? null : Math.round(x * 10) / 10);

export function summary(values) {
  const s = values.filter((v) => v != null).sort((a, b) => a - b);
  return {
    n: s.length,
    median: r1(quantile(s, 0.5)),
    p25: r1(quantile(s, 0.25)),
    p75: r1(quantile(s, 0.75)),
    p90: r1(quantile(s, 0.9)),
    min: r1(s[0] ?? null),
    max: r1(s.at(-1) ?? null),
  };
}

function groupBy(list, keyFn) {
  const m = new Map();
  for (const x of list) {
    const k = keyFn(x);
    const arr = m.get(k);
    if (arr) arr.push(x);
    else m.set(k, [x]);
  }
  return m;
}

/** Parses dashboard query parameters into a filter object. */
export function parseQuery(sp) {
  const list = (k) => (sp.get(k) ? sp.get(k).split(',').filter(Boolean) : []);
  return {
    direction: sp.get('direction') === 'to_home' ? 'to_home' : 'to_work',
    from: /^\d{4}-\d{2}-\d{2}$/.test(sp.get('from') || '') ? sp.get('from') : null,
    to: /^\d{4}-\d{2}-\d{2}$/.test(sp.get('to') || '') ? sp.get('to') : null,
    days: list('days').map(Number).filter((d) => d >= 1 && d <= 7),
    weather: list('weather').filter((w) => WEATHER_CLASSES.includes(w)),
    holidays: ['exclude', 'only'].includes(sp.get('holidays')) ? sp.get('holidays') : 'all',
    mode: ['car', 'transit'].includes(sp.get('mode')) ? sp.get('mode') : 'both',
    bucket: [10, 15, 20, 30].includes(Number(sp.get('bucket'))) ? Number(sp.get('bucket')) : 15,
  };
}

function whereClause(q) {
  const where = ['r.direction = ?', 'v.hidden = 0'];
  const args = [q.direction];
  if (q.from) where.push('r.local_date >= ?'), args.push(q.from);
  if (q.to) where.push('r.local_date <= ?'), args.push(q.to);
  if (q.days?.length) where.push(`r.weekday IN (${q.days.map(() => '?').join(',')})`), args.push(...q.days);
  if (q.weather?.length) where.push(`r.weather_class IN (${q.weather.map(() => '?').join(',')})`), args.push(...q.weather);
  if (q.holidays === 'exclude') where.push('r.public_holiday IS NULL AND r.school_holiday IS NULL');
  if (q.holidays === 'only') where.push('(r.public_holiday IS NOT NULL OR r.school_holiday IS NOT NULL)');
  if (q.mode && q.mode !== 'both') where.push('o.mode = ?'), args.push(q.mode);
  return { sql: where.join(' AND '), args };
}

/**
 * Observations as comparable door-to-door options.
 * Car: one per run and route, minutes = drive time with traffic + parking, leave = sample time.
 * Transit: one per actual departure (the same train shows up in several runs; the last sighting,
 * with the freshest delay, wins), minutes = walk + ride incl. delay + walk, leave = when you'd
 * have to walk out of the door.
 */
export function loadOptions(q, cfg) {
  const { sql, args } = whereClause(q);
  const rows = getDb()
    .prepare(
      `SELECT o.run_id, o.variant_id, o.mode, o.source, o.rank, o.duration_s, o.no_traffic_s, o.delay_s,
              o.distance_m, o.dep_planned, o.door_s, o.leave_local_min, o.match_score,
              r.ts, r.local_date, r.local_min, r.weekday, r.weather_class
         FROM observations o
         JOIN runs r ON r.id = o.run_id
         JOIN variants v ON v.id = o.variant_id
        WHERE ${sql}
        ORDER BY r.ts`,
    )
    .all(...args);
  const parking = cfg.car.parkingMinutes || 0;
  const car = new Map();
  const transit = new Map();
  for (const o of rows) {
    if (o.mode === 'car') {
      const k = `${o.run_id}|${o.variant_id}`;
      const prev = car.get(k);
      if (prev && (prev.rank ?? 99) <= (o.rank ?? 99)) continue;
      car.set(k, { ...o, minutes: o.duration_s / 60 + parking, leaveMin: o.local_min });
    } else if (o.door_s != null) {
      transit.set(`${o.variant_id}|${o.dep_planned}`, { ...o, minutes: o.door_s / 60, leaveMin: o.leave_local_min });
    }
  }
  return [...car.values(), ...transit.values()];
}

export function computeStats(q, cfg) {
  const B = q.bucket;
  const bucketOf = (o) => Math.floor(o.leaveMin / B) * B;
  const opts = loadOptions(q, cfg);
  const byVariant = groupBy(opts, (o) => o.variant_id);

  // Which car route was fastest in each run.
  const carRuns = groupBy(
    opts.filter((o) => o.mode === 'car'),
    (o) => o.run_id,
  );
  const wins = new Map();
  for (const list of carRuns.values()) {
    const best = list.reduce((a, b) => (b.minutes < a.minutes ? b : a));
    wins.set(best.variant_id, (wins.get(best.variant_id) || 0) + 1);
  }
  const carRunsWithChoice = [...carRuns.values()].filter((l) => l.length > 1).length;

  const scorecard = [...byVariant].map(([variantId, list]) => {
    const isCar = list[0].mode === 'car';
    const pinnedObs = list.filter((o) => o.source === 'pinned');
    return {
      variantId,
      mode: list[0].mode,
      ...summary(list.map((o) => o.minutes)),
      winShare: isCar && carRuns.size ? Math.round((1000 * (wins.get(variantId) || 0)) / carRuns.size) / 10 : null,
      noTraffic: isCar ? summary(list.map((o) => (o.no_traffic_s == null ? null : o.no_traffic_s / 60 + (cfg.car.parkingMinutes || 0)))).median : null,
      distanceKm: isCar ? r1(summary(list.map((o) => o.distance_m)).median / 1000) : null,
      pinnedDrift: pinnedObs.length ? r1((100 * pinnedObs.filter((o) => o.match_score < 0.85).length) / pinnedObs.length) : null,
      lastSeen: list.at(-1).ts,
    };
  });
  scorecard.sort((a, b) => (a.median ?? 1e9) - (b.median ?? 1e9));

  const profile = [...byVariant].map(([variantId, list]) => ({
    variantId,
    points: [...groupBy(list, bucketOf)]
      .map(([b, l]) => ({ b, ...summary(l.map((o) => o.minutes)) }))
      .sort((a, b) => a.b - b.b),
  }));

  // Fastest option per day and time slot, then the typical value per weekday × slot.
  // Only slots inside the sampling window: outside it, only timetable departures exist and
  // "best possible" would silently mean "public transport only".
  const windows = (cfg.schedule?.windows || []).filter((w) => w.direction === q.direction);
  const toMin = (s) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3));
  const inWindow = (m) => !windows.length || windows.some((w) => m >= toMin(w.from) && m <= toMin(w.to));
  const bestPerSlot = new Map();
  for (const o of opts) {
    if (!inWindow(o.leaveMin)) continue;
    const b = bucketOf(o);
    const k = `${o.local_date}|${b}`;
    const cur = bestPerSlot.get(k);
    if (!cur || o.minutes < cur.minutes) bestPerSlot.set(k, { weekday: o.weekday, b, minutes: o.minutes, variantId: o.variant_id });
  }
  const heatmap = [...groupBy([...bestPerSlot.values()], (x) => `${x.weekday}|${x.b}`)].map(([, l]) => {
    const winners = groupBy(l, (x) => x.variantId);
    const top = [...winners].sort((a, b) => b[1].length - a[1].length)[0];
    return { weekday: l[0].weekday, b: l[0].b, ...summary(l.map((x) => x.minutes)), usualWinner: top[0] };
  });

  const weather = [...byVariant].map(([variantId, list]) => ({
    variantId,
    byClass: Object.fromEntries(
      WEATHER_CLASSES.map((w) => [w, summary(list.filter((o) => o.weather_class === w).map((o) => o.minutes))]).filter(
        ([, s]) => s.n > 0,
      ),
    ),
  }));

  const dates = [...new Set(opts.map((o) => o.local_date))].sort();
  return {
    query: q,
    bucket: B,
    totals: {
      runs: new Set(opts.map((o) => o.run_id)).size,
      options: opts.length,
      days: dates.length,
      first: dates[0] ?? null,
      last: dates.at(-1) ?? null,
      carRunsWithChoice,
    },
    scorecard,
    profile,
    heatmap,
    weather,
    weatherClasses: WEATHER_CLASSES.filter((w) => opts.some((o) => o.weather_class === w)),
    hotspots: hotspotStats(q, cfg),
  };
}

/**
 * Per hotspot and sample: the jam delay on the worst of the visible car routes that drive through
 * it, then typical values per departure slot. Samples whose jam locations weren't recorded
 * (before this was added) are left out.
 */
function hotspotStats(q, cfg) {
  const spots = hotspotsOf(cfg);
  if (!spots.length || (q.mode && q.mode === 'transit')) return [];
  const { sql, args } = whereClause({ ...q, mode: 'car' });
  const rows = getDb()
    .prepare(
      `SELECT o.run_id, o.variant_id, o.extra, r.local_min, v.geometry
         FROM observations o JOIN runs r ON r.id = o.run_id JOIN variants v ON v.id = o.variant_id
        WHERE ${sql}`,
    )
    .all(...args);
  const geom = new Map();
  const geometryOf = (o) => {
    if (!geom.has(o.variant_id)) geom.set(o.variant_id, o.geometry ? JSON.parse(o.geometry) : null);
    return geom.get(o.variant_id);
  };
  const B = q.bucket;
  return spots.map((spot) => {
    const perRun = new Map();
    for (const o of rows) {
      if (!passes(spot, geometryOf(o))) continue;
      const d = jamDelayAt(spot, o.extra ? JSON.parse(o.extra).traffic : []);
      if (d == null) continue;
      const cur = perRun.get(o.run_id);
      if (!cur || d > cur.delayS) perRun.set(o.run_id, { delayS: d, variantId: o.variant_id, localMin: o.local_min });
    }
    const list = [...perRun.values()];
    const jammed = (l) => Math.round((100 * l.filter((x) => x.delayS >= 60).length) / Math.max(1, l.length));
    const slots = [...groupBy(list, (x) => Math.floor(x.localMin / B) * B)]
      .map(([b, l]) => ({ b, ...summary(l.map((x) => x.delayS / 60)), jamShare: jammed(l) }))
      .sort((a, b) => a.b - b.b);
    const worst = slots.filter((s) => s.n >= 2).sort((a, b) => b.median - a.median || b.jamShare - a.jamShare)[0] || null;
    return { ...spot, samples: list.length, jamShare: jammed(list), slots, worst };
  });
}

/** The most recent run of a direction with every option, compared with what is usual at that time. */
export function nowView(direction, cfg) {
  const db = getDb();
  const run = db.prepare('SELECT * FROM runs WHERE direction = ? ORDER BY ts DESC LIMIT 1').get(direction);
  if (!run) return { run: null, options: [] };
  const parking = cfg.car.parkingMinutes || 0;
  const obs = db
    .prepare(
      `SELECT o.* FROM observations o JOIN variants v ON v.id = o.variant_id
        WHERE o.run_id = ? AND v.hidden = 0 ORDER BY o.mode, o.rank`,
    )
    .all(run.id);
  const usualStmt = db.prepare(
    `SELECT o.duration_s FROM observations o JOIN runs r ON r.id = o.run_id
      WHERE o.variant_id = ? AND r.id != ? AND ABS(r.local_min - ?) <= 15
        AND ((? <= 5 AND r.weekday <= 5) OR (? > 5 AND r.weekday > 5))`,
  );
  const seenCar = new Set();
  const options = [];
  for (const o of obs) {
    if (o.mode === 'car') {
      if (seenCar.has(o.variant_id)) continue;
      seenCar.add(o.variant_id);
      const usual = summary(
        usualStmt.all(o.variant_id, run.id, run.local_min, run.weekday, run.weekday).map((r) => r.duration_s / 60 + parking),
      );
      const extra = o.extra ? JSON.parse(o.extra) : {};
      options.push({
        variantId: o.variant_id,
        mode: 'car',
        source: o.source,
        rank: o.rank,
        minutes: r1(o.duration_s / 60 + parking),
        noTraffic: o.no_traffic_s == null ? null : r1(o.no_traffic_s / 60 + parking),
        delay: o.delay_s == null ? null : r1(o.delay_s / 60),
        distanceKm: o.distance_m == null ? null : r1(o.distance_m / 1000),
        usual: usual.n >= 3 ? usual.median : null,
        usualN: usual.n,
        incidents: (extra.traffic || []).length,
        matchScore: o.match_score,
      });
    } else {
      options.push({
        variantId: o.variant_id,
        mode: 'transit',
        minutes: r1(o.door_s / 60),
        depPlanned: o.dep_planned,
        depDelay: o.dep_delay_min,
        arrExpected: o.arr_expected,
        leaveAt: new Date(Date.parse(o.dep_planned) - walkBefore(cfg, direction) * 60000).toISOString(),
        transfers: o.transfers,
        occupancy: o.occupancy,
      });
    }
  }
  const geometryOf = db.prepare('SELECT geometry FROM variants WHERE id = ?');
  const hotspots = hotspotsOf(cfg)
    .map((spot) => {
      let worst = null;
      let through = 0;
      for (const o of obs) {
        if (o.mode !== 'car') continue;
        const g = geometryOf.get(o.variant_id)?.geometry;
        if (!passes(spot, g ? JSON.parse(g) : null)) continue;
        through++;
        const d = jamDelayAt(spot, o.extra ? JSON.parse(o.extra).traffic : []);
        if (d != null && (!worst || d > worst.delayS)) worst = { delayS: d, variantId: o.variant_id };
      }
      if (!through) return null;
      return { name: spot.name, routes: through, known: !!worst, delayMin: worst ? r1(worst.delayS / 60) : null, variantId: worst?.variantId ?? null };
    })
    .filter(Boolean);
  return {
    hotspots,
    run: {
      id: run.id,
      ts: run.ts,
      localTime: run.local_time,
      localDate: run.local_date,
      weekday: run.weekday,
      trigger: run.trigger,
      weather: {
        cls: run.weather_class,
        tempC: run.temp_c,
        precipMm: run.precip_mm,
        snowCm: run.snow_cm,
        code: run.weather_code,
        isDay: run.is_day,
      },
      publicHoliday: run.public_holiday,
      schoolHoliday: run.school_holiday,
      errors: run.errors ? JSON.parse(run.errors) : null,
    },
    options,
  };
}

function walkBefore(cfg, direction) {
  return direction === 'to_work' ? cfg.transit.walkHomeMinutes : cfg.transit.walkWorkMinutes;
}

export function recentRuns(limit = 40) {
  return getDb()
    .prepare(
      `SELECT r.id, r.ts, r.local_date, r.local_time, r.weekday, r.direction, r.trigger, r.weather_class, r.temp_c,
              r.public_holiday, r.school_holiday, r.errors,
              SUM(o.mode = 'car') AS car, SUM(o.mode = 'transit') AS transit
         FROM runs r LEFT JOIN observations o ON o.run_id = r.id
        GROUP BY r.id ORDER BY r.ts DESC LIMIT ?`,
    )
    .all(limit)
    .map((r) => ({ ...r, car: r.car || 0, transit: r.transit || 0, errors: r.errors ? JSON.parse(r.errors) : null }));
}

const CSV_COLUMNS = [
  ['run_id', 'r.id'],
  ['ts_utc', 'r.ts'],
  ['local_date', 'r.local_date'],
  ['local_time', 'r.local_time'],
  ['weekday', 'r.weekday'],
  ['direction', 'r.direction'],
  ['trigger', 'r.trigger'],
  ['mode', 'o.mode'],
  ['route_id', 'v.id'],
  ['route', 'COALESCE(v.name, v.auto_name)'],
  ['source', 'o.source'],
  ['rank', 'o.rank'],
  ['minutes', 'ROUND(o.duration_s / 60.0, 2)'],
  ['no_traffic_minutes', 'ROUND(o.no_traffic_s / 60.0, 2)'],
  ['historic_minutes', 'ROUND(o.historic_s / 60.0, 2)'],
  ['traffic_delay_minutes', 'ROUND(o.delay_s / 60.0, 2)'],
  ['distance_km', 'ROUND(o.distance_m / 1000.0, 2)'],
  ['route_match', 'o.match_score'],
  ['dep_planned_utc', 'o.dep_planned'],
  ['dep_delay_min', 'o.dep_delay_min'],
  ['arr_expected_utc', 'o.arr_expected'],
  ['transfers', 'o.transfers'],
  ['door_to_door_minutes', 'ROUND(o.door_s / 60.0, 2)'],
  ['occupancy', 'o.occupancy'],
  ['weather', 'r.weather_class'],
  ['temp_c', 'r.temp_c'],
  ['precip_mm', 'r.precip_mm'],
  ['snow_cm', 'r.snow_cm'],
  ['weather_code', 'r.weather_code'],
  ['wind_kmh', 'r.wind_kmh'],
  ['visibility_m', 'r.visibility_m'],
  ['is_day', 'r.is_day'],
  ['public_holiday', 'r.public_holiday'],
  ['school_holiday', 'r.school_holiday'],
];

export function exportCsv(sep = ',') {
  const rows = getDb()
    .prepare(
      `SELECT ${CSV_COLUMNS.map(([name, expr]) => `${expr} AS ${name}`).join(', ')}
         FROM observations o JOIN runs r ON r.id = o.run_id JOIN variants v ON v.id = o.variant_id
        ORDER BY r.ts, o.mode, o.rank`,
    )
    .all();
  const esc = (v) => {
    if (v == null) return '';
    const s = String(v);
    return s.includes(sep) || s.includes('"') || s.includes('\n') ? `"${s.replaceAll('"', '""')}"` : s;
  };
  const lines = [CSV_COLUMNS.map(([n]) => n).join(sep)];
  for (const r of rows) lines.push(CSV_COLUMNS.map(([n]) => esc(r[n])).join(sep));
  return '﻿' + lines.join('\r\n') + '\r\n';
}
