import fs from 'node:fs';
import path from 'node:path';

export const ROOT = path.resolve(import.meta.dirname, '..');

function isObject(v) {
  return v && typeof v === 'object' && !Array.isArray(v);
}

function deepMerge(base, over) {
  const out = { ...base };
  for (const [k, v] of Object.entries(over || {})) {
    out[k] = isObject(v) && isObject(base[k]) ? deepMerge(base[k], v) : v;
  }
  return out;
}

const DIRECTIONS = new Set(['to_work', 'to_home']);

function validate(cfg) {
  const problems = [];
  for (const who of ['home', 'work']) {
    const p = cfg[who];
    if (!p || (!(Number.isFinite(p.lat) && Number.isFinite(p.lon)) && !p.address)) {
      problems.push(`"${who}" needs either lat/lon or an address`);
    }
  }
  for (const w of cfg.schedule.windows || []) {
    if (!DIRECTIONS.has(w.direction)) problems.push(`schedule window has unknown direction "${w.direction}"`);
    if (!/^\d{2}:\d{2}$/.test(w.from) || !/^\d{2}:\d{2}$/.test(w.to)) problems.push('schedule window times must be "HH:MM"');
    if (!(w.everyMinutes >= 1)) problems.push('schedule window everyMinutes must be >= 1');
  }
  const wp = cfg.car.workParking;
  if (wp && !(Number.isFinite(wp.lat) && Number.isFinite(wp.lon)) && !wp.address) {
    problems.push('"car.workParking" needs either lat/lon or an address (or null)');
  }
  for (const h of cfg.car.hotspots || []) {
    if (!h?.name || !Number.isFinite(h.lat) || !Number.isFinite(h.lon)) problems.push('each car.hotspots entry needs name, lat and lon (radiusM optional)');
  }
  for (const p of cfg.car.pinned || []) {
    if (!p.name || !DIRECTIONS.has(p.direction) || !Array.isArray(p.via) || !p.via.length) {
      problems.push('each car.pinned entry needs name, direction ("to_work"/"to_home") and via: [[lat, lon], ...]');
    }
  }
  if (problems.length) throw new Error(`Invalid config:\n  - ${problems.join('\n  - ')}`);
}

export function loadConfig() {
  const defaults = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.example.json'), 'utf8'));
  // CONFIG_JSON (the whole config.json as one env var) suits Docker stacks without a config file.
  const inline = process.env.CONFIG_JSON?.trim();
  const file = path.resolve(ROOT, process.env.CONFIG_FILE || 'config.json');
  const hasFile = !inline && fs.existsSync(file);
  let user = {};
  if (inline) {
    try {
      user = JSON.parse(inline);
    } catch (e) {
      throw new Error(`CONFIG_JSON is not valid JSON: ${e.message}`);
    }
  } else if (hasFile) {
    user = JSON.parse(fs.readFileSync(file, 'utf8'));
  }
  const cfg = deepMerge(defaults, user);
  // A location is replaced as a whole: merging would keep the example's lat/lon next to
  // the user's address, and lat/lon win.
  for (const who of ['home', 'work']) if (user[who]) cfg[who] = user[who];

  cfg.configFile = inline ? 'CONFIG_JSON' : hasFile ? file : null;
  cfg.dataDir = path.resolve(ROOT, process.env.DATA_DIR || cfg.dataDir || 'data');
  cfg.port = Number(process.env.PORT || cfg.port || 8080);
  cfg.car.tomtomKey = process.env.TOMTOM_API_KEY || cfg.car.tomtomKey || '';
  cfg.adminToken = process.env.ADMIN_TOKEN || cfg.adminToken || '';
  cfg.demo = process.env.DEMO === '1';
  // PRIVATE=1: reading the dashboard needs the token too (it shows where you live).
  cfg.private = process.env.PRIVATE === '1' || cfg.private === true;
  if (cfg.private && !cfg.adminToken) throw new Error('PRIVATE=1 needs ADMIN_TOKEN: without it nobody could open the dashboard.');
  validate(cfg);
  return cfg;
}
