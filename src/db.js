import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT);

-- One row per sampling moment and direction: the context (time, weather, holidays).
CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY,
  ts TEXT NOT NULL,                -- UTC ISO timestamp
  local_date TEXT NOT NULL,        -- YYYY-MM-DD in the configured time zone
  local_time TEXT NOT NULL,        -- HH:MM
  local_min INTEGER NOT NULL,      -- minutes after midnight
  weekday INTEGER NOT NULL,        -- 1 = Monday … 7 = Sunday
  direction TEXT NOT NULL,         -- to_work | to_home
  slot TEXT,                       -- schedule slot key (NULL for manual samples)
  trigger TEXT NOT NULL,           -- schedule | manual | cli | demo
  public_holiday TEXT,
  school_holiday TEXT,
  temp_c REAL, precip_mm REAL, rain_mm REAL, snow_cm REAL, weather_code INTEGER,
  wind_kmh REAL, cloud_pct REAL, visibility_m REAL, is_day INTEGER,
  weather_class TEXT,              -- dry | rain | snow | fog
  errors TEXT                      -- JSON object, provider -> message
);
CREATE INDEX IF NOT EXISTS runs_dir_ts ON runs(direction, ts);
CREATE UNIQUE INDEX IF NOT EXISTS runs_slot ON runs(slot) WHERE slot IS NOT NULL;

-- A route variant: a car route shape (clustered by geometry) or a public transport line combination.
CREATE TABLE IF NOT EXISTS variants (
  id INTEGER PRIMARY KEY,
  direction TEXT NOT NULL,
  mode TEXT NOT NULL,              -- car | transit
  key TEXT NOT NULL UNIQUE,
  name TEXT,                       -- user-given name
  auto_name TEXT NOT NULL,
  color_slot INTEGER,              -- 0..7, stable per variant; NULL = no colour (hidden / overflow)
  hidden INTEGER NOT NULL DEFAULT 0,
  pinned INTEGER NOT NULL DEFAULT 0,
  via TEXT,                        -- JSON [[lat, lon], ...] waypoints used when pinned
  cells TEXT,                      -- JSON grid-cell fingerprint used for matching
  geometry TEXT,                   -- JSON simplified [[lat, lon], ...]
  streets TEXT,                    -- JSON [{name, len}] longest streets
  first_seen TEXT NOT NULL,
  last_seen TEXT NOT NULL,
  seen INTEGER NOT NULL DEFAULT 0
);

-- One measured option within a run.
CREATE TABLE IF NOT EXISTS observations (
  id INTEGER PRIMARY KEY,
  run_id INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  variant_id INTEGER NOT NULL REFERENCES variants(id),
  mode TEXT NOT NULL,
  provider TEXT NOT NULL,
  source TEXT NOT NULL,            -- suggested | pinned | timetable
  rank INTEGER,                    -- position in the provider's answer (0 = its first choice)
  duration_s INTEGER NOT NULL,     -- car: drive time with live traffic; transit: planned ride time
  no_traffic_s INTEGER,
  historic_s INTEGER,
  delay_s INTEGER,
  distance_m INTEGER,
  dep_planned TEXT,                -- transit only (UTC ISO)
  dep_delay_min INTEGER,
  arr_planned TEXT,
  arr_expected TEXT,
  transfers INTEGER,
  door_s INTEGER,                  -- transit: walk + ride incl. delay + walk
  leave_local_min INTEGER,         -- transit: when you would leave the door (minutes after midnight)
  occupancy INTEGER,               -- transit: 1 low … 3 high (2nd class), when known
  match_score REAL,                -- car: geometric similarity to the variant (1 = identical)
  extra TEXT                       -- JSON
);
CREATE INDEX IF NOT EXISTS obs_run ON observations(run_id);
CREATE INDEX IF NOT EXISTS obs_variant ON observations(variant_id);

-- Trips you actually made (logged by hand or by a webhook).
CREATE TABLE IF NOT EXISTS trips (
  id INTEGER PRIMARY KEY,
  direction TEXT NOT NULL,
  mode TEXT NOT NULL,
  variant_id INTEGER REFERENCES variants(id) ON DELETE SET NULL,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  note TEXT,
  source TEXT NOT NULL DEFAULT 'manual'
);

CREATE TABLE IF NOT EXISTS holidays (
  subdivision TEXT NOT NULL,
  year INTEGER NOT NULL,
  kind TEXT NOT NULL,              -- public | school
  start TEXT NOT NULL,
  end TEXT NOT NULL,
  name TEXT
);
`;

let db;

export function openDb(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  db = new DatabaseSync(path.join(dataDir, 'commuter.db'));
  db.exec(SCHEMA);
  return db;
}

export function getDb() {
  if (!db) throw new Error('Database not opened');
  return db;
}

function norm(v) {
  if (v === undefined) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (v !== null && typeof v === 'object') return JSON.stringify(v);
  return v;
}

export function insert(table, row) {
  const keys = Object.keys(row).filter((k) => row[k] !== undefined);
  const sql = `INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`;
  return Number(getDb().prepare(sql).run(...keys.map((k) => norm(row[k]))).lastInsertRowid);
}

export function update(table, id, row) {
  const keys = Object.keys(row).filter((k) => row[k] !== undefined);
  if (!keys.length) return;
  const sql = `UPDATE ${table} SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`;
  getDb().prepare(sql).run(...keys.map((k) => norm(row[k])), id);
}

export function kvGet(k) {
  const r = getDb().prepare('SELECT v FROM kv WHERE k = ?').get(k);
  return r ? JSON.parse(r.v) : undefined;
}

export function kvSet(k, v) {
  getDb().prepare('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(k, JSON.stringify(v));
}

export function transaction(fn) {
  const d = getDb();
  d.exec('BEGIN');
  try {
    const out = fn();
    d.exec('COMMIT');
    return out;
  } catch (e) {
    d.exec('ROLLBACK');
    throw e;
  }
}
