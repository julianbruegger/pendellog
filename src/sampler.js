// One sampling run: weather + holidays + every route option for one direction.
import { getDb, insert, update } from './db.js';
import { localParts, dueDirections } from './time.js';
import { currentWeather } from './weather.js';
import { holidayInfo } from './holidays.js';
import { endpoints, midpoint } from './places.js';
import { tomtomRoutes } from './providers/tomtom.js';
import { fetchConnections, parseConnections } from './providers/transit.js';
import { cellsOf, jaccard } from './geo.js';
import { matchCarRoute, matchTransit, recordGeometry, touchVariant } from './variants.js';

const round3 = (x) => Math.round(x * 1000) / 1000;

export async function runSample(ctx, direction, { slot = null, trigger = 'manual' } = {}) {
  const { cfg, places } = ctx;
  const now = new Date();
  const ts = now.toISOString();
  const lp = localParts(now, cfg.timezone);
  const errors = {};

  const [wx, hol] = await Promise.all([
    cfg.weather.enabled
      ? currentWeather(midpoint(places)).catch((e) => ((errors.weather = e.message), {}))
      : {},
    cfg.holidays.enabled
      ? holidayInfo(lp.date, cfg.holidays.subdivision).catch((e) => ((errors.holidays = e.message), {}))
      : {},
  ]);

  let runId;
  try {
    runId = insert('runs', {
      ts,
      local_date: lp.date,
      local_time: lp.time,
      local_min: lp.minutes,
      weekday: lp.weekday,
      direction,
      slot,
      trigger,
      public_holiday: hol.public ?? null,
      school_holiday: hol.school ?? null,
      ...wx,
    });
  } catch (e) {
    if (slot && /UNIQUE/i.test(e.message)) return null; // slot already sampled (e.g. after a restart)
    throw e;
  }

  const counts = { car: 0, transit: 0 };
  const jobs = [];
  if (cfg.car.enabled && cfg.car.tomtomKey) {
    jobs.push(
      sampleCar(ctx, direction, runId, ts, errors)
        .then((n) => (counts.car = n))
        .catch((e) => (errors.car = e.message)),
    );
  }
  if (cfg.transit.enabled) {
    jobs.push(
      sampleTransit(ctx, direction, runId, now, ts)
        .then((n) => (counts.transit = n))
        .catch((e) => (errors.transit = e.message)),
    );
  }
  await Promise.all(jobs);
  if (Object.keys(errors).length) update('runs', runId, { errors });

  const errText = Object.entries(errors).map(([k, v]) => `${k}: ${v}`).join('; ');
  console.log(
    `[sample] ${lp.date} ${lp.time} ${direction} (${trigger}) car=${counts.car} transit=${counts.transit}` +
      `${wx.weather_class ? ` weather=${wx.weather_class}` : ''}${errText ? ` ERR ${errText}` : ''}`,
  );
  return { runId, ts, direction, counts, errors };
}

function insertCar(runId, variantId, r, source, rank, match) {
  insert('observations', {
    run_id: runId,
    variant_id: variantId,
    mode: 'car',
    provider: 'tomtom',
    source,
    rank,
    duration_s: r.durationS,
    no_traffic_s: r.noTrafficS,
    historic_s: r.historicS,
    delay_s: r.delayS,
    distance_m: r.distanceM,
    match_score: round3(match),
    extra: r.traffic.length ? { traffic: r.traffic } : null,
  });
}

async function sampleCar({ cfg, places }, direction, runId, ts, errors) {
  const [from, to] = endpoints(places, direction);
  const key = cfg.car.tomtomKey;
  // Hidden routes (impossible or never taken) still come back from TomTom: ask for one more
  // alternative per hidden route, so the usual number of usable routes remains.
  const hiddenRoutes = getDb()
    .prepare(`SELECT COUNT(*) AS n FROM variants WHERE direction = ? AND mode = 'car' AND hidden = 1`)
    .get(direction).n;
  const alternatives = Math.min(5, cfg.car.alternatives + hiddenRoutes);
  const routes = await tomtomRoutes({ key, points: [from, to], alternatives });
  const seen = new Set();
  let n = 0;
  routes.forEach((r, rank) => {
    if (r.points.length < 2) return;
    const m = matchCarRoute(direction, r, ts, cfg.car.sameRouteThreshold);
    if (seen.has(m.id)) return; // two alternatives that are effectively the same road
    seen.add(m.id);
    insertCar(runId, m.id, r, 'suggested', rank, m.score);
    n++;
  });

  // Pinned routes that TomTom didn't suggest this time are measured through their waypoint.
  const pinned = getDb()
    .prepare(`SELECT id, via, cells FROM variants WHERE direction = ? AND mode = 'car' AND pinned = 1 AND hidden = 0 AND via IS NOT NULL`)
    .all(direction);
  const failed = [];
  for (const p of pinned) {
    if (seen.has(p.id)) continue;
    try {
      const [r] = await tomtomRoutes({ key, points: [from, ...JSON.parse(p.via), to] });
      let score = 1;
      if (p.cells) {
        score = jaccard(cellsOf(r.points), JSON.parse(p.cells));
        touchVariant(p.id, ts);
      } else {
        recordGeometry(p.id, r, ts);
      }
      insertCar(runId, p.id, r, 'pinned', null, score);
      n++;
    } catch (e) {
      failed.push(e.message);
    }
  }
  if (failed.length) errors.pinned = `${failed.length} pinned route(s) failed: ${failed[0]}`;
  return n;
}

async function sampleTransit({ cfg }, direction, runId, now, ts) {
  const t = cfg.transit;
  const toWork = direction === 'to_work';
  const walkBeforeMin = toWork ? t.walkHomeMinutes : t.walkWorkMinutes;
  const walkAfterMin = toWork ? t.walkWorkMinutes : t.walkHomeMinutes;
  const json = await fetchConnections({
    from: toWork ? t.homeStop : t.workStop,
    to: toWork ? t.workStop : t.homeStop,
    at: new Date(now.getTime() + walkBeforeMin * 60000),
    tz: cfg.timezone,
    limit: t.connections,
  });
  // The API also lists departures a few minutes before the requested time; drop those you
  // could no longer reach on foot.
  const conns = parseConnections(json, { walkBeforeMin, walkAfterMin }).filter(
    (c) => c.depExpectedMs - walkBeforeMin * 60000 >= now.getTime() - 60000,
  );
  conns.forEach((c, rank) => {
    const variantId = matchTransit(direction, c, ts);
    insert('observations', {
      run_id: runId,
      variant_id: variantId,
      mode: 'transit',
      provider: 'transport.opendata.ch',
      source: 'timetable',
      rank,
      duration_s: c.rideS,
      dep_planned: c.depPlanned,
      dep_delay_min: c.depDelayMin,
      arr_planned: c.arrPlanned,
      arr_expected: c.arrExpected,
      transfers: c.transfers,
      door_s: c.doorS,
      leave_local_min: localParts(new Date(c.leaveMs), cfg.timezone).minutes,
      occupancy: c.occupancy,
      extra: c.platform ? { platform: c.platform } : null,
    });
  });
  return conns.length;
}

/** Checks the schedule every 15 s and samples each slot once. */
export function startScheduler(ctx) {
  const done = new Set();
  const tick = () => {
    const lp = localParts(new Date(), ctx.cfg.timezone);
    for (const direction of dueDirections(lp, ctx.cfg.schedule)) {
      const slot = `${lp.date}T${lp.time}|${direction}`;
      if (done.has(slot)) continue;
      done.add(slot);
      runSample(ctx, direction, { slot, trigger: 'schedule' }).catch((e) =>
        console.error(`[sample] ${slot} failed:`, e.message),
      );
    }
    if (done.size > 200) for (const k of [...done].slice(0, 100)) done.delete(k);
  };
  tick();
  return setInterval(tick, 15000);
}
