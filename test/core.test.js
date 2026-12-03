import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cellsOf, jaccard, simplify, pickVia, distToPolyline } from '../src/geo.js';
import { parseTomTom, streetLengths } from '../src/providers/tomtom.js';
import { parseConnections, lineName } from '../src/providers/transit.js';
import { dueDirections, nextSlot, localParts } from '../src/time.js';
import { classifyWeather } from '../src/weather.js';

const fixture = (f) => JSON.parse(fs.readFileSync(new URL(`./fixtures/${f}`, import.meta.url), 'utf8'));

// Two synthetic routes from home to work that share start and end but split in the middle.
function line(a, b, n = 40) {
  return Array.from({ length: n + 1 }, (_, i) => [a[0] + ((b[0] - a[0]) * i) / n, a[1] + ((b[1] - a[1]) * i) / n]);
}
const A = [47.1, 8.0];
const MID_SOUTH = [47.1064, 8.053];
const MID_NORTH = [47.1234, 8.044];
const B = [47.1316, 8.0976];
const south = [...line(A, MID_SOUTH), ...line(MID_SOUTH, B).slice(1)];
const north = [...line(A, MID_NORTH), ...line(MID_NORTH, B).slice(1)];

test('same route shape matches itself, a different route does not', () => {
  assert.equal(jaccard(cellsOf(south), cellsOf(south)), 1);
  // vertex density must barely matter (well above the 0.85 "same route" threshold)
  assert.ok(jaccard(cellsOf(south), cellsOf(simplify(south, 1))) > 0.9);
  assert.ok(jaccard(cellsOf(south), cellsOf(north)) < 0.3);
});

test('simplify keeps the shape with fewer points', () => {
  const s = simplify(south, 10);
  assert.ok(s.length < south.length);
  assert.ok(s.length >= 3);
  for (const p of south) assert.ok(distToPolyline(p, s) < 12);
});

test('pickVia chooses a point on the route that is far from the other route', () => {
  const [via] = pickVia(south, [north]);
  assert.ok(distToPolyline(via, south) < 5, 'via lies on the route');
  assert.ok(distToPolyline(via, north) > 1000, 'via is far from the other route');
  assert.throws(() => pickVia(south, [south]), /within 80 m/);
});

test('TomTom response is parsed into durations, geometry and street lengths', () => {
  const json = {
    routes: [
      {
        summary: {
          lengthInMeters: 11200,
          travelTimeInSeconds: 1080,
          trafficDelayInSeconds: 120,
          noTrafficTravelTimeInSeconds: 900,
          historicTrafficTravelTimeInSeconds: 1000,
          liveTrafficIncidentsTravelTimeInSeconds: 1080,
        },
        legs: [{ points: south.map(([latitude, longitude]) => ({ latitude, longitude })) }],
        sections: [{ sectionType: 'TRAFFIC', simpleCategory: 'JAM', delayInSeconds: 120, magnitudeOfDelay: 2, startPointIndex: 30, endPointIndex: 40, effectiveSpeedInKmh: 12 }],
        guidance: {
          instructions: [
            { routeOffsetInMeters: 0, street: 'Bahnhofstrasse' },
            { routeOffsetInMeters: 400, street: 'Luzernstrasse' },
            { routeOffsetInMeters: 7000, roadNumbers: ['2'] },
            { routeOffsetInMeters: 10000, street: 'Industriestrasse' },
          ],
        },
      },
    ],
  };
  const [r] = parseTomTom(json);
  assert.equal(r.durationS, 1080);
  assert.equal(r.noTrafficS, 900);
  assert.equal(r.delayS, 120);
  assert.equal(r.points.length, south.length);
  assert.deepEqual(r.streets[0], { name: 'Luzernstrasse', len: 6600 });
  assert.deepEqual(r.streets[1], { name: '2', len: 3000 });
  assert.equal(r.traffic[0].category, 'JAM');
  // where the jam is: its own stretch of the route
  assert.equal(r.traffic[0].speedKmh, 12);
  assert.deepEqual(r.traffic[0].points[0], south[30].map((n) => +n.toFixed(5)));
  assert.deepEqual(r.traffic[0].points.at(-1), south[40].map((n) => +n.toFixed(5)));
  assert.ok(r.traffic[0].lengthM > 0);
  assert.throws(() => parseTomTom({ routes: [] }), /no routes/);
});

test('auto names prefer street names over road numbers', async () => {
  const { autoCarName } = await import('../src/variants.js');
  const real = [{ name: '10', len: 5990 }, { name: 'Seestrasse', len: 3153 }, { name: 'Dorfstrasse', len: 530 }];
  assert.equal(autoCarName(real, [], 0), 'via Seestrasse');
  assert.equal(autoCarName([{ name: '10', len: 5000 }], [], 0), 'via road 10');
  assert.equal(autoCarName([{ name: 'A2', len: 5000 }], [], 0), 'via A2');
  assert.equal(autoCarName([], [], 1), 'Route B');
});

test('streetLengths sorts by distance and ignores unnamed segments', () => {
  const s = streetLengths([{ routeOffsetInMeters: 0 }, { routeOffsetInMeters: 100, street: 'A' }], 600);
  assert.deepEqual(s, [{ name: 'A', len: 500 }]);
});

test('transport.opendata.ch connections become door-to-door options (real response)', () => {
  const conns = parseConnections(fixture('transit-connections.json'), { walkBeforeMin: 5, walkAfterMin: 2 });
  assert.equal(conns.length, 4);
  const c = conns[0];
  assert.equal(c.label, 'RE7 → S1 · Central');
  assert.equal(c.transfers, 1);
  assert.equal(c.depDelayMin, 1);
  assert.equal(c.rideS, 33 * 60);
  // planned 20:52 → 21:26 (34 min incl. the timetable's final walk) + 5 + 2 walking; the API's
  // own "duration" (33 min) counts from the delayed departure, door-to-door must not.
  assert.equal(c.doorS, 41 * 60);
  assert.equal(c.leaveMs, Date.parse('2026-12-03T20:47:00+01:00'));
  assert.equal(conns[1].label, 'S6 → Bus 40 · Westend');
  assert.notEqual(conns[0].key, conns[1].key);
  assert.equal(conns[0].key, conns[3].key, 'same lines and transfer = same variant');
});

test('line names', () => {
  assert.equal(lineName({ category: 'B', number: '40' }), 'Bus 40');
  assert.equal(lineName({ category: 'S', number: '1' }), 'S1');
  assert.equal(lineName({ category: 'IR', number: '2345' }), 'IR');
});

test('schedule slots and next sample', () => {
  const schedule = {
    days: [1, 2, 3, 4, 5],
    windows: [
      { direction: 'to_work', from: '06:00', to: '09:30', everyMinutes: 10 },
      { direction: 'to_home', from: '15:30', to: '19:30', everyMinutes: 10 },
    ],
  };
  const at = (weekday, hhmm) => ({ weekday, minutes: Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3)) });
  assert.deepEqual(dueDirections(at(1, '06:00'), schedule), ['to_work']);
  assert.deepEqual(dueDirections(at(1, '06:05'), schedule), []);
  assert.deepEqual(dueDirections(at(1, '09:30'), schedule), ['to_work']);
  assert.deepEqual(dueDirections(at(1, '09:40'), schedule), []);
  assert.deepEqual(dueDirections(at(5, '17:20'), schedule), ['to_home']);
  assert.deepEqual(dueDirections(at(6, '07:00'), schedule), []);
  // Friday 20:00 Zurich → next slot is Monday 06:00
  const next = nextSlot(schedule, 'Europe/Zurich', new Date('2026-12-04T19:00:00Z'));
  assert.equal(next.local.date, '2026-12-07');
  assert.equal(next.local.time, '06:00');
  assert.deepEqual(next.directions, ['to_work']);
});

test('local time across DST', () => {
  assert.equal(localParts(new Date('2026-07-01T05:30:00Z'), 'Europe/Zurich').time, '07:30');
  assert.equal(localParts(new Date('2026-12-01T06:30:00Z'), 'Europe/Zurich').time, '07:30');
  assert.equal(localParts(new Date('2026-12-07T06:30:00Z'), 'Europe/Zurich').weekday, 1);
});

test('weather classes', () => {
  assert.equal(classifyWeather({ weather_code: 0, precip_mm: 0, snow_cm: 0 }), 'dry');
  assert.equal(classifyWeather({ weather_code: 61, precip_mm: 0.4, snow_cm: 0 }), 'rain');
  assert.equal(classifyWeather({ weather_code: 3, precip_mm: 0.2, snow_cm: 0 }), 'rain');
  assert.equal(classifyWeather({ weather_code: 73, precip_mm: 0.3, snow_cm: 0.5 }), 'snow');
  assert.equal(classifyWeather({ weather_code: 45, precip_mm: 0, snow_cm: 0 }), 'fog');
});

test('car routes cluster into variants; stats compare them', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'commuter-test-'));
  const { openDb, insert, getDb } = await import('../src/db.js');
  const { matchCarRoute, setVariant, listVariants } = await import('../src/variants.js');
  const { computeStats } = await import('../src/stats.js');
  openDb(dir);
  const cfg = { car: { parkingMinutes: 2 } };
  const route = (points, streets) => ({ points, streets });
  const southR = route(south, [{ name: 'Hauptstrasse', len: 6000 }]);
  const northR = route(north, [{ name: 'Hauptstrasse', len: 3000 }, { name: 'Bergstrasse', len: 4000 }]);

  let t = Date.parse('2026-12-07T06:00:00Z');
  for (let i = 0; i < 6; i++, t += 600000) {
    const ts = new Date(t).toISOString();
    const runId = insert('runs', {
      ts, local_date: '2026-12-07', local_time: '07:00', local_min: 420 + i * 10, weekday: 1,
      direction: 'to_work', trigger: 'test', weather_class: i < 3 ? 'dry' : 'rain',
    });
    const a = matchCarRoute('to_work', southR, ts, 0.85);
    const b = matchCarRoute('to_work', northR, ts, 0.85);
    insert('observations', { run_id: runId, variant_id: a.id, mode: 'car', provider: 't', source: 'suggested', rank: 0, duration_s: 900 + i * 60, match_score: a.score });
    insert('observations', { run_id: runId, variant_id: b.id, mode: 'car', provider: 't', source: 'suggested', rank: 1, duration_s: 1080, match_score: b.score });
  }
  const variants = listVariants('to_work');
  assert.equal(variants.length, 2, 'six runs × two shapes = two variants');
  assert.equal(variants[0].name, 'via Hauptstrasse');
  assert.equal(variants[1].name, 'via Bergstrasse', 'named after the road the other route lacks');
  assert.deepEqual(variants.map((v) => v.slot), [0, 1]);

  const s = computeStats({ direction: 'to_work', days: [], weather: [], holidays: 'all', mode: 'both', bucket: 15 }, cfg);
  const sc = Object.fromEntries(s.scorecard.map((x) => [x.variantId, x]));
  assert.equal(sc[variants[0].id].n, 6);
  assert.equal(sc[variants[0].id].median, 17.5 + 2); // 15..20 min + 2 parking
  assert.equal(sc[variants[1].id].median, 18 + 2);
  // south is faster in runs 0-2 (15,16,17 < 18), tie at 18 goes to the first seen, slower after
  assert.equal(sc[variants[0].id].winShare, 66.7);
  const w = Object.fromEntries(s.weather.map((x) => [x.variantId, x.byClass]));
  assert.equal(w[variants[0].id].dry.median, 18);
  assert.equal(w[variants[0].id].rain.median, 21);

  const hidden = setVariant(variants[1].id, { hidden: true });
  assert.equal(hidden.slot, null);
  const s2 = computeStats({ direction: 'to_work', days: [], weather: ['rain'], holidays: 'all', mode: 'car', bucket: 15 }, cfg);
  assert.equal(s2.scorecard.length, 1);
  assert.equal(s2.scorecard[0].n, 3);
  getDb().close();
});

test('car trips use the work parking spot when one is set', async () => {
  const { endpoints } = await import('../src/places.js');
  const home = { lat: 47.17, lon: 8.11 };
  const work = { lat: 47.05, lon: 8.31 };
  const parking = { lat: 47.052, lon: 8.307 };
  assert.deepEqual(endpoints({ home, work, workParking: parking }, 'to_work'), [[47.17, 8.11], [47.052, 8.307]]);
  assert.deepEqual(endpoints({ home, work, workParking: parking }, 'to_home'), [[47.052, 8.307], [47.17, 8.11]]);
  assert.deepEqual(endpoints({ home, work, workParking: null }, 'to_work'), [[47.17, 8.11], [47.05, 8.31]]);
});

test('hotspots: jams count where their stretch reaches the spot', async () => {
  const { hotspotsOf, passes, jamDelayAt } = await import('../src/hotspots.js');
  const [spot] = hotspotsOf({ car: { hotspots: [{ name: 'Junction', lat: 47.1, lon: 8.1 }, { name: 'broken' }] } });
  assert.equal(spot.radiusM, 250);
  const through = [[47.09, 8.1], [47.11, 8.1]];
  const away = [[47.09, 8.12], [47.11, 8.12]]; // ~1.5 km east
  assert.ok(passes(spot, through));
  assert.ok(!passes(spot, away));
  const jamHere = { delayS: 180, points: [[47.098, 8.1], [47.1, 8.1]] };
  const jamElsewhere = { delayS: 300, points: [[47.05, 8.1], [47.06, 8.1]] };
  assert.equal(jamDelayAt(spot, [jamHere, jamElsewhere]), 180);
  assert.equal(jamDelayAt(spot, []), 0);
  assert.equal(jamDelayAt(spot, [{ delayS: 60 }]), null, 'recorded before jam locations were kept');
});

test('a route tracked through places takes over a known route only if that one passes them', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'commuter-test-'));
  const { openDb, insert, getDb } = await import('../src/db.js');
  const { matchCarRoute, createPinnedRoute, deleteVariant, listVariants } = await import('../src/variants.js');
  openDb(dir);
  const ts = '2026-12-07T06:00:00.000Z';
  const known = matchCarRoute('to_work', { points: south, streets: [{ name: 'Hauptstrasse', len: 6000 }] }, ts, 0.85);

  // A 300 m spur off the known route: nearly the same shape, but the known route never gets there.
  const off = [MID_SOUTH[0] - 0.0027, MID_SOUTH[1]];
  const spurRoute = [...line(A, MID_SOUTH), ...line(MID_SOUTH, off, 6).slice(1), ...line(off, MID_SOUTH, 6).slice(1), ...line(MID_SOUTH, B).slice(1)];
  assert.ok(jaccard(cellsOf(spurRoute), cellsOf(south)) >= 0.85, 'the shapes alone would match');
  const spur = createPinnedRoute({ direction: 'to_work', name: 'via the spur', via: [off], route: { points: spurRoute, streets: [] }, ts, threshold: 0.85 });
  assert.equal(spur.merged, false, 'the known route does not pass the point, so it is not taken over');
  assert.equal(listVariants('to_work').find((v) => v.id === known.id).name, 'via Hauptstrasse');

  const same = createPinnedRoute({ direction: 'to_work', name: 'my way', via: [MID_SOUTH], route: { points: south, streets: [] }, ts, threshold: 0.85 });
  assert.equal(same.merged, true);
  assert.equal(same.id, known.id);
  assert.equal(same.name, 'my way');

  // Never measured: can be removed. Measured: must be hidden instead.
  const runId = insert('runs', { ts, local_date: '2026-12-07', local_time: '07:00', local_min: 420, weekday: 1, direction: 'to_work', trigger: 'test' });
  insert('observations', { run_id: runId, variant_id: known.id, mode: 'car', provider: 't', source: 'pinned', rank: 0, duration_s: 900, match_score: 1 });
  const byId = Object.fromEntries(listVariants('to_work').map((v) => [v.id, v]));
  assert.equal(byId[spur.id].removable, true);
  assert.equal(byId[known.id].removable, false);
  assert.throws(() => deleteVariant(known.id), /hide it instead/);
  deleteVariant(spur.id);
  assert.deepEqual(listVariants('to_work').map((v) => v.id), [known.id]);
  getDb().close();
});
