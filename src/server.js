import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ROOT } from './config.js';
import { createContext } from './context.js';
import { getDb, kvGet } from './db.js';
import { hotspotsOf } from './hotspots.js';
import { nextSlot } from './time.js';
import { runSample, startScheduler } from './sampler.js';
import { computeStats, exportCsv, nowView, parseQuery, recentRuns } from './stats.js';
import { createPinnedRoute, deleteVariant, listVariants, setVariant, HttpError } from './variants.js';
import { endpoints, geocodeCached } from './places.js';
import { tomtomRoutes } from './providers/tomtom.js';
import { addTrip, deleteTrip, defaultDirection, hookTrip, listTrips, setTrip } from './trips.js';

const ctx = await createContext();
const { cfg } = ctx;
const demo = cfg.demo || kvGet('demo') === true;
if (!demo) startScheduler(ctx);

const PUBLIC = path.join(ROOT, 'public');
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
};

function send(res, status, body, type = 'application/json; charset=utf-8', headers = {}) {
  const payload = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', ...headers });
  res.end(payload);
}

async function readJson(req) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > 64 * 1024) throw new HttpError(413, 'Body too large');
    chunks.push(c);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'Body must be JSON');
  }
}

function authorized(req, url) {
  if (!cfg.adminToken) return true;
  const h = req.headers.authorization || '';
  // The dashboard also keeps the token in a SameSite cookie, so plain links (CSV export) work.
  const cookie = /(?:^|;\s*)pendellog_token=([^;]*)/.exec(req.headers.cookie || '');
  let fromCookie = '';
  try {
    fromCookie = cookie ? decodeURIComponent(cookie[1]) : '';
  } catch {
    /* malformed cookie: ignore */
  }
  const given = h.startsWith('Bearer ') ? h.slice(7) : req.headers['x-admin-token'] || url.searchParams.get('token') || fromCookie;
  const a = Buffer.from(String(given));
  const b = Buffer.from(cfg.adminToken);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function meta() {
  const counts = getDb()
    .prepare(
      `SELECT (SELECT COUNT(*) FROM runs) AS runs, (SELECT COUNT(*) FROM observations) AS observations,
              (SELECT COUNT(*) FROM trips) AS trips, (SELECT MIN(local_date) FROM runs) AS first`,
    )
    .get();
  return {
    places: ctx.places,
    placesError: ctx.placesError,
    timezone: cfg.timezone,
    schedule: cfg.schedule,
    car: {
      enabled: cfg.car.enabled,
      ready: !!cfg.car.tomtomKey,
      provider: cfg.car.provider,
      alternatives: cfg.car.alternatives,
      parkingMinutes: cfg.car.parkingMinutes,
      hotspots: hotspotsOf(cfg),
    },
    transit: cfg.transit.enabled ? { ...cfg.transit, enabled: true } : { enabled: false },
    weather: cfg.weather.enabled,
    holidays: cfg.holidays.enabled ? cfg.holidays.subdivision : null,
    next: demo ? null : nextSlot(cfg.schedule, cfg.timezone),
    counts,
    demo,
    writeProtected: !!cfg.adminToken,
    private: cfg.private,
    hasConfigFile: !!cfg.configFile,
    defaultDirection: defaultDirection(cfg),
  };
}

const dir = (v) => (v === 'to_home' ? 'to_home' : 'to_work');

/**
 * Track a car route through places (or points), given in driving order to work; the way home
 * uses them in reverse. Each direction is routed once right away so it shows on the map.
 */
async function addRoute(body) {
  if (!ctx.places) throw new HttpError(503, `Home/work location not resolved yet: ${ctx.placesError}`);
  const dirs = body.direction === 'both' ? ['to_work', 'to_home'] : [dir(body.direction)];
  const isPoint = (p) => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite);
  let via = Array.isArray(body.via) && body.via.every(isPoint) ? body.via : null;
  const names = [];
  if (!via) {
    const places = (Array.isArray(body.places) ? body.places : String(body.places || '').split(/[;\n]/))
      .map((s) => String(s).trim())
      .filter(Boolean);
    if (!places.length || places.length > 5) throw new HttpError(400, 'Give 1 to 5 places the route should pass, in driving order to work.');
    if (places.some((p) => p.includes('�'))) throw new HttpError(400, 'Place names arrived garbled: send them as UTF-8.');
    via = [];
    for (const p of places) {
      let hit;
      try {
        hit = await geocodeCached(p);
      } catch (e) {
        throw new HttpError(400, e.message);
      }
      via.push([hit.lat, hit.lon]);
      names.push(p.split(',')[0].replace(/\s+\d+\w?$/, '').trim());
    }
  }
  if (!via.length || via.length > 5) throw new HttpError(400, 'Give 1 to 5 waypoints.');
  const name = String(body.name || '').trim().slice(0, 60) || (names.length ? `via ${names.join(' & ')}` : 'Custom route');
  const ts = new Date().toISOString();
  const routes = [];
  for (const d of dirs) {
    const pts = d === 'to_work' ? via : [...via].reverse();
    const [from, to] = endpoints(ctx.places, d);
    let route = null;
    if (cfg.car.tomtomKey) {
      try {
        [route] = await tomtomRoutes({ key: cfg.car.tomtomKey, points: [from, ...pts, to] });
      } catch {
        /* shape comes with the next sample */
      }
    }
    routes.push({
      ...createPinnedRoute({ direction: d, name, via: pts, route, ts, threshold: cfg.car.sameRouteThreshold }),
      minutes: route ? Math.round((10 * route.durationS) / 60) / 10 + (cfg.car.parkingMinutes || 0) : null,
    });
  }
  return { routes };
}

// [method, pattern, handler(req, url, match), needsToken]
const routes = [
  ['GET', /^\/api\/meta$/, () => meta()],
  ['GET', /^\/api\/now$/, (req, url) => nowView(dir(url.searchParams.get('direction')), cfg)],
  ['GET', /^\/api\/stats$/, (req, url) => computeStats(parseQuery(url.searchParams), cfg)],
  ['GET', /^\/api\/variants$/, (req, url) => listVariants(url.searchParams.get('direction') && dir(url.searchParams.get('direction')))],
  ['GET', /^\/api\/runs$/, (req, url) => recentRuns(Math.min(200, Number(url.searchParams.get('limit')) || 40))],
  ['GET', /^\/api\/trips$/, () => listTrips(cfg)],
  [
    'GET',
    /^\/api\/export\.csv$/,
    (req, url, m, res) => {
      const excel = url.searchParams.get('excel') === '1';
      const stamp = new Date().toISOString().slice(0, 10);
      send(res, 200, exportCsv(excel ? ';' : ','), 'text/csv; charset=utf-8', {
        'Content-Disposition': `attachment; filename="commute-${stamp}${excel ? '-excel' : ''}.csv"`,
      });
    },
  ],
  [
    'POST',
    /^\/api\/admin\/sample$/,
    async (req) => {
      if (!ctx.places) throw new HttpError(503, `Home/work location not resolved yet: ${ctx.placesError}`);
      const body = await readJson(req);
      const dirs = body.direction === 'both' ? ['to_work', 'to_home'] : [dir(body.direction)];
      const out = [];
      for (const d of dirs) out.push(await runSample(ctx, d, { trigger: 'manual' }));
      return out;
    },
    true,
  ],
  ['POST', /^\/api\/admin\/variants\/(\d+)$/, async (req, url, m) => setVariant(Number(m[1]), await readJson(req)), true],
  ['POST', /^\/api\/admin\/routes$/, async (req) => addRoute(await readJson(req)), true],
  ['POST', /^\/api\/admin\/trips$/, async (req) => ({ id: addTrip(await readJson(req)) }), true],
  ['POST', /^\/api\/admin\/trips\/(\d+)$/, async (req, url, m) => (setTrip(Number(m[1]), await readJson(req)), { ok: true }), true],
  ['DELETE', /^\/api\/admin\/variants\/(\d+)$/, (req, url, m) => (deleteVariant(Number(m[1])), { ok: true }), true],
  ['DELETE', /^\/api\/admin\/trips\/(\d+)$/, (req, url, m) => (deleteTrip(Number(m[1])), { ok: true }), true],
  [
    'POST',
    /^\/api\/hook\/trip$/,
    async (req, url) => {
      const body = await readJson(req);
      const p = (k) => body[k] ?? url.searchParams.get(k) ?? undefined;
      return hookTrip(cfg, { action: p('action'), direction: p('direction'), mode: p('mode') });
    },
    true,
  ],
];

function serveStatic(res, pathname) {
  const rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '');
  const file = path.resolve(PUBLIC, rel);
  if (!file.startsWith(PUBLIC + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    return send(res, 404, 'Not found', 'text/plain; charset=utf-8');
  }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
  fs.createReadStream(file).pipe(res);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (!url.pathname.startsWith('/api/')) {
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'Method not allowed' });
      return serveStatic(res, url.pathname);
    }
    // Liveness for Docker's health check: open even in PRIVATE mode, reveals nothing.
    if (url.pathname === '/api/health') return send(res, 200, { ok: true });
    for (const [method, re, handler, needsToken] of routes) {
      const m = re.exec(url.pathname);
      if (!m || method !== req.method) continue;
      if ((needsToken || cfg.private) && !authorized(req, url)) throw new HttpError(401, 'Admin token required');
      const out = await handler(req, url, m, res);
      if (!res.headersSent) send(res, 200, out ?? { ok: true });
      return;
    }
    throw new HttpError(404, 'Unknown API route');
  } catch (e) {
    const status = e.status || 500;
    if (status >= 500) console.error(e);
    if (!res.headersSent) send(res, status, { error: e.message });
  }
});

server.listen(cfg.port, () => {
  console.log(`[commuter] dashboard on http://localhost:${cfg.port}${demo ? '  (DEMO data, scheduler off)' : ''}`);
  console.log(`[commuter] data: ${cfg.dataDir}`);
  if (!cfg.configFile) console.log('[commuter] no config.json or CONFIG_JSON found, using config.example.json defaults');
  if (cfg.car.enabled && !cfg.car.tomtomKey) console.log('[commuter] car routes disabled until TOMTOM_API_KEY is set');
  if (!demo) {
    const n = nextSlot(cfg.schedule, cfg.timezone);
    if (n) console.log(`[commuter] next sample ${n.local.date} ${n.local.time} (${n.directions.join(', ')})`);
  }
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    server.close();
    try {
      getDb().close();
    } catch {
      /* already closed */
    }
    process.exit(0);
  });
}
