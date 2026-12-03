// npm run demo — fills ./demo-data with eight weeks of SYNTHETIC samples and starts the
// dashboard on it (scheduler off), so you can see what the statistics will look like.
// Nothing here is measured; the routes and numbers are made up.
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from '../src/config.js';

const dir = path.join(ROOT, 'demo-data');
fs.rmSync(dir, { recursive: true, force: true });
process.env.DATA_DIR = dir;
process.env.DEMO = '1';
process.env.CONFIG_FILE = path.join(ROOT, 'config.example.json');

const { openDb, insert, kvSet, transaction } = await import('../src/db.js');
const { matchCarRoute, matchTransit } = await import('../src/variants.js');
const { localParts } = await import('../src/time.js');
const { classifyWeather } = await import('../src/weather.js');

openDb(dir);
kvSet('demo', true);
// example config's home address, pre-geocoded so the demo also runs offline
kvSet('geocode:Bahnhofstrasse 1, 6210 Sursee', { lat: 47.1706, lon: 8.1109, label: 'Bahnhofstrasse 1 6210 Sursee' });

const TZ = 'Europe/Zurich';
let seed = 42;
const rnd = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-9)) * Math.cos(2 * Math.PI * rnd());

function utcFor(date, minutes) {
  const [y, m, d] = date.split('-').map(Number);
  let t = Date.UTC(y, m - 1, d, 0, minutes) - 3600e3;
  if (localParts(new Date(t), TZ).minutes !== minutes) t -= 3600e3;
  return new Date(t);
}

// Three made-up car routes between the example home and office (rough shapes only).
const HOME = [47.1706, 8.1109];
const WORK = [47.050168, 8.310229];
const path3 = (...pts) => {
  const out = [];
  for (let i = 1; i < pts.length; i++) for (let s = 0; s < 12; s++) out.push([pts[i - 1][0] + ((pts[i][0] - pts[i - 1][0]) * s) / 12, pts[i - 1][1] + ((pts[i][1] - pts[i - 1][1]) * s) / 12]);
  out.push(pts.at(-1));
  return out;
};
// a point at fraction t along home→work, pushed sideways by `side` (in degrees)
const along = (t, side) => [HOME[0] + (WORK[0] - HOME[0]) * t + side * 0.75, HOME[1] + (WORK[1] - HOME[1]) * t + side];
const ROUTES = {
  valley: { pts: path3(HOME, along(0.25, 0.004), along(0.5, 0.006), along(0.75, 0.004), WORK), streets: [{ name: 'Valley road (demo)', len: 14000 }], base: 21, peak: 11 },
  hills: { pts: path3(HOME, along(0.25, 0.03), along(0.5, 0.045), along(0.75, 0.03), WORK), streets: [{ name: 'Valley road (demo)', len: 2000 }, { name: 'Hill road (demo)', len: 13000 }], base: 24, peak: 4 },
  motorway: { pts: path3(HOME, along(0.25, -0.03), along(0.5, -0.04), along(0.75, -0.025), WORK), streets: [{ name: 'Valley road (demo)', len: 3000 }, { name: 'Motorway (demo)', len: 15000 }], base: 23, peak: 7 },
};
const reversed = (r) => ({ ...r, pts: [...r.pts].reverse() });

const peak = (min, center) => Math.exp(-(((min - center) / 38) ** 2));
const WEEKDAY_FACTOR = { 1: 1.08, 2: 1, 3: 0.97, 4: 1.03, 5: 0.82 };

const today = new Date();
const days = [];
for (let i = 56; i >= 1; i--) {
  const d = new Date(today.getTime() - i * 864e5);
  const lp = localParts(d, TZ);
  if (lp.weekday <= 5) days.push({ date: lp.date, weekday: lp.weekday, idx: days.length });
}
const holidayWeek = new Set(days.slice(15, 20).map((d) => d.date));

let runs = 0;
transaction(() => {
  for (const day of days) {
    const dayWeather = rnd();
    for (const [direction, from, to, center] of [
      ['to_work', 360, 570, 450],
      ['to_home', 930, 1170, 1035],
    ]) {
      // weather per half-day
      const r = rnd();
      const cls = dayWeather < 0.1 ? 'snow' : r < 0.28 ? 'rain' : r < 0.34 ? 'fog' : 'dry';
      const code = { dry: 1, rain: 61, snow: 73, fog: 45 }[cls];
      const wx = {
        temp_c: Math.round((cls === 'snow' ? -1.5 : 4) + gauss() * 3),
        precip_mm: cls === 'rain' ? 0.6 : cls === 'snow' ? 0.4 : 0,
        rain_mm: cls === 'rain' ? 0.6 : 0,
        snow_cm: cls === 'snow' ? 0.5 : 0,
        weather_code: code,
        wind_kmh: Math.round(5 + rnd() * 15),
        cloud_pct: cls === 'dry' ? 30 : 100,
        visibility_m: cls === 'fog' ? 600 : 20000,
      };
      wx.weather_class = classifyWeather(wx);
      const school = holidayWeek.has(day.date) ? 'Herbstferien (demo)' : null;
      const incident = rnd() < 0.06 ? Object.keys(ROUTES)[Math.floor(rnd() * 3)] : null;

      for (let min = from; min <= to; min += 10) {
        const at = utcFor(day.date, min);
        const ts = at.toISOString();
        const runId = insert('runs', {
          ts, local_date: day.date, local_time: `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`,
          local_min: min, weekday: day.weekday, direction, trigger: 'demo', school_holiday: school, is_day: min > 450 && min < 990 ? 1 : 0, ...wx,
        });
        runs++;
        const congestion = WEEKDAY_FACTOR[day.weekday] * (school ? 0.55 : 1) * (cls === 'rain' ? 1.35 : cls === 'snow' ? 1.8 : 1);
        const measured = Object.entries(ROUTES)
          .map(([name, R]) => {
            const extra = (cls === 'snow' ? 4 : cls === 'rain' ? 0.8 : 0) + (incident === name && Math.abs(min - center) < 60 ? 9 : 0);
            const minutes = R.base + R.peak * peak(min, center) * congestion + extra + gauss() * 0.7;
            const jamS = 60 * 0.35 * R.peak * peak(min, center) * congestion;
            return { name, R: direction === 'to_work' ? R : reversed(R), minutes, jamS };
          })
          .sort((a, b) => a.minutes - b.minutes);
        measured.forEach((m, rank) => {
          const v = matchCarRoute(direction, { points: m.R.pts, streets: m.R.streets }, ts, 0.85);
          insert('observations', {
            run_id: runId, variant_id: v.id, mode: 'car', provider: 'demo', source: 'suggested', rank,
            duration_s: Math.round(m.minutes * 60), no_traffic_s: Math.round(m.R.base * 60 * 0.92), delay_s: Math.round((m.minutes - m.R.base) * 60),
            distance_m: Math.round(10500 + rank * 900), match_score: 1,
            // a made-up queue into the example bottleneck (Seetalplatz) at peak times
            extra: m.jamS >= 30 ? { traffic: [{ category: 'JAM', delayS: Math.round(m.jamS), magnitude: 2, points: [[47.0725, 8.2775], [47.0691, 8.281]] }] } : null,
          });
        });
        // public transport: two lines, half-hourly each
        const options = [];
        for (const [label, key, offset, ride] of [
          ['IR · direct', 'ir', 22, 24],
          ['S1 → Bus 6 · Emmen', 's1', 1, 31],
        ]) {
          for (let dep = Math.ceil((min + 5 - offset) / 30) * 30 + offset; options.filter((o) => o.key === key).length < 2; dep += 30) {
            if (dep < min + 5) continue;
            const delayMin = Math.max(0, Math.round(gauss() * (cls === 'snow' ? 3 : 1) + (cls === 'snow' ? 2 : 0.3)));
            options.push({ label, key, dep, ride, delayMin });
          }
        }
        options.sort((a, b) => a.dep - b.dep).slice(0, 3).forEach((o, rank) => {
          const vid = matchTransit(direction, { key: `${o.key}`, label: direction === 'to_work' ? o.label : o.label.split(' · ')[0].split(' → ').reverse().join(' → ') + ' · ' + o.label.split(' · ')[1] }, ts);
          const depAt = utcFor(day.date, o.dep);
          const arr = new Date(depAt.getTime() + (o.ride + o.delayMin) * 60000);
          insert('observations', {
            run_id: runId, variant_id: vid, mode: 'transit', provider: 'demo', source: 'timetable', rank,
            duration_s: o.ride * 60, dep_planned: depAt.toISOString(), dep_delay_min: o.delayMin,
            arr_planned: new Date(depAt.getTime() + o.ride * 60000).toISOString(), arr_expected: arr.toISOString(),
            transfers: 1, door_s: (o.ride + o.delayMin + 7) * 60, leave_local_min: o.dep - 5, occupancy: 1 + Math.floor(rnd() * 3),
          });
        });
      }
    }
  }

  // a few logged trips
  for (const day of days.slice(-8)) {
    const start = utcFor(day.date, 440 + Math.floor(rnd() * 30));
    const mins = 17 + rnd() * 8;
    insert('trips', { direction: 'to_work', mode: 'car', variant_id: 1, started_at: start.toISOString(), ended_at: new Date(start.getTime() + mins * 60000).toISOString(), source: 'manual' });
  }
});

console.log(`[demo] ${runs} synthetic samples over ${days.length} weekdays written to ${dir}`);
await import('../src/server.js');
