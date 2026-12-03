// npm run check            — test every data source without storing anything
// npm run sample [to_work|to_home] — take one real sample now and store it
import { createContext } from './context.js';
import { endpoints, midpoint } from './places.js';
import { localParts } from './time.js';
import { currentWeather } from './weather.js';
import { holidayInfo } from './holidays.js';
import { tomtomRoutes } from './providers/tomtom.js';
import { fetchConnections, parseConnections } from './providers/transit.js';
import { runSample } from './sampler.js';

const [cmd, arg] = process.argv.slice(2);
const ok = (label, text) => console.log(`  ✔ ${label.padEnd(18)} ${text}`);
const bad = (label, text) => console.log(`  ✘ ${label.padEnd(18)} ${text}`);
const hhmm = (iso, tz) => localParts(new Date(iso), tz).time;

async function check() {
  const ctx = await createContext({ retry: false });
  const { cfg, places } = ctx;
  console.log(`\nConfig: ${cfg.configFile || 'config.example.json defaults (no config.json or CONFIG_JSON yet)'}`);
  console.log(`Data:   ${cfg.dataDir}\n`);
  if (!places) return bad('places', ctx.placesError);
  ok('home', `${places.home.name}  ${places.home.lat.toFixed(5)}, ${places.home.lon.toFixed(5)}${places.home.label ? `  (${places.home.label})` : ''}`);
  ok('work', `${places.work.name}  ${places.work.lat.toFixed(5)}, ${places.work.lon.toFixed(5)}${places.work.label ? `  (${places.work.label})` : ''}`);

  const now = new Date();
  const lp = localParts(now, cfg.timezone);
  await currentWeather(midpoint(places)).then(
    (w) => ok('weather', `${w.temp_c} °C, ${w.weather_class} (code ${w.weather_code}, ${w.precip_mm} mm)`),
    (e) => bad('weather', e.message),
  );
  await holidayInfo(lp.date, cfg.holidays.subdivision).then(
    (h) => ok('holidays', `${cfg.holidays.subdivision} today: ${h.public || h.school || 'regular day'}`),
    (e) => bad('holidays', e.message),
  );

  if (cfg.transit.enabled) {
    const t = cfg.transit;
    try {
      const json = await fetchConnections({ from: t.homeStop, to: t.workStop, at: now, tz: cfg.timezone, limit: t.connections });
      const conns = parseConnections(json, { walkBeforeMin: t.walkHomeMinutes, walkAfterMin: t.walkWorkMinutes });
      ok('public transport', `${json.from?.name} → ${json.to?.name}: ${conns.length} connections`);
      for (const c of conns) console.log(`      ${hhmm(c.depPlanned, cfg.timezone)}  ${c.label.padEnd(30)} ${(c.doorS / 60).toFixed(0)} min door to door`);
    } catch (e) {
      bad('public transport', e.message);
    }
  }

  if (cfg.car.enabled) {
    if (!cfg.car.tomtomKey) {
      bad('car (TomTom)', 'no API key: set TOMTOM_API_KEY in .env (free at developer.tomtom.com)');
    } else {
      try {
        const routes = await tomtomRoutes({ key: cfg.car.tomtomKey, points: endpoints(places, 'to_work'), alternatives: cfg.car.alternatives });
        ok('car (TomTom)', `${routes.length} route(s) to work right now`);
        for (const r of routes) {
          console.log(
            `      ${(r.durationS / 60).toFixed(1).padStart(5)} min (no traffic ${(r.noTrafficS / 60).toFixed(1)})  ${(r.distanceM / 1000).toFixed(1)} km  ${r.streets.slice(0, 3).map((s) => s.name).join(' · ')}`,
          );
        }
      } catch (e) {
        bad('car (TomTom)', e.message);
      }
    }
  }
  console.log('');
}

async function sample() {
  const ctx = await createContext({ retry: false });
  if (!ctx.places) throw new Error(ctx.placesError);
  const dirs = arg ? [arg === 'to_home' ? 'to_home' : 'to_work'] : ['to_work', 'to_home'];
  for (const d of dirs) await runSample(ctx, d, { trigger: 'cli' });
}

try {
  if (cmd === 'check') await check();
  else if (cmd === 'sample') await sample();
  else console.log('usage: node src/cli.js check | sample [to_work|to_home]');
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
}
