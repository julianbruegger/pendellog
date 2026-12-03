import { lineChart, heatmap, hhmm } from './charts.js';

const $ = (s) => document.querySelector(s);
const WD = ['', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const WEATHER = { dry: 'Dry', rain: 'Rain', snow: 'Snow', fog: 'Fog' };
const RANGES = [
  ['7', '7 days'],
  ['30', '30 days'],
  ['90', '90 days'],
  ['all', 'All'],
];

/** Tiny DOM builder. Strings become text nodes, never HTML. */
function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'value' || k === 'checked' || k === 'disabled' || k === 'hidden' || k === 'selected') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat(Infinity)) if (c != null && c !== false) el.append(c instanceof Node ? c : String(c));
  return el;
}

// ── state ──────────────────────────────────────────────────────────────
const stored = (() => {
  try {
    return JSON.parse(localStorage.getItem('pendellog.filters') || 'null');
  } catch {
    return null;
  }
})();
const state = {
  meta: null,
  direction: 'to_work',
  filters: stored || { range: 'all', days: [], weather: [], holidays: 'all', mode: 'both' },
  variants: new Map(),
  stats: null,
  now: null,
  trips: [],
  runs: [],
  emphasis: null,
  pinnedEmphasis: null,
  highlight: null,
  tables: { when: false, heat: false },
  token: localStorage.getItem('pendellog.token') || '',
  needToken: false,
};

function saveToken(token) {
  state.token = token;
  localStorage.setItem('pendellog.token', token);
  const secure = location.protocol === 'https:' ? '; Secure' : '';
  document.cookie = `pendellog_token=${encodeURIComponent(token)}; path=/; max-age=31536000; SameSite=Strict${secure}`;
}
if (state.token && !document.cookie.includes('pendellog_token=')) saveToken(state.token);

/** PRIVATE mode, no valid token yet: the page has nothing to show but this form. */
function renderLogin() {
  const input = h('input', { type: 'password', placeholder: 'ADMIN_TOKEN', autocomplete: 'current-password', 'aria-label': 'Admin token' });
  $('#notices').replaceChildren(
    h(
      'form',
      {
        class: 'notice',
        onsubmit: (e) => {
          e.preventDefault();
          saveToken(input.value.trim());
          location.reload();
        },
      },
      h('strong', {}, 'This dashboard is private.'),
      h('span', {}, 'Enter the admin token once; this browser keeps it.'),
      input,
      h('button', { class: 'btn', type: 'submit' }, 'Unlock'),
    ),
  );
  input.focus();
}

async function api(path, { method = 'GET', body } = {}) {
  const headers = {};
  if (body) headers['Content-Type'] = 'application/json';
  if (state.token) headers.Authorization = `Bearer ${state.token}`;
  const res = await fetch(path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) {
    state.needToken = true;
    if (!state.meta) {
      renderLogin();
      throw new Error('Locked');
    }
    renderNotices();
    throw new Error('This change needs the admin token (see the box at the top).');
  }
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

let toastTimer;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 3500);
}

// ── formatting ─────────────────────────────────────────────────────────
const tz = () => state.meta?.timezone || 'Europe/Zurich';
const localDate = (d = new Date()) => d.toLocaleDateString('sv-SE', { timeZone: tz() });
const clock = (iso) => new Date(iso).toLocaleTimeString('de-CH', { hour: '2-digit', minute: '2-digit', timeZone: tz() });
const fmtDate = (ymd) => new Date(`${ymd}T12:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
const fmtMin = (x) => (x == null ? '–' : x >= 100 ? Math.round(x).toString() : x.toFixed(1));
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

function relDay(local) {
  const today = localDate();
  const tomorrow = localDate(new Date(Date.now() + 864e5));
  if (local.date === today) return `today ${local.time}`;
  if (local.date === tomorrow) return `tomorrow ${local.time}`;
  return `${WD[local.weekday]} ${local.time}`;
}

function weatherText(w) {
  if (!w || w.code == null) return 'weather unknown';
  const c = w.code;
  const label =
    c === 0 ? 'clear' : c <= 2 ? 'partly cloudy' : c === 3 ? 'overcast' : c <= 48 ? 'fog' : c <= 57 ? 'drizzle' : c <= 67 ? 'rain' : c <= 77 ? 'snow' : c <= 82 ? 'showers' : c <= 86 ? 'snow showers' : 'thunderstorm';
  return `${Math.round(w.tempC)} °C, ${label}`;
}

function delta(d, unit = 'min') {
  if (d == null) return null;
  if (Math.abs(d) < 0.5) return h('span', { class: 'delta flat' }, `± 0 ${unit}`);
  return h('span', { class: `delta ${d > 0 ? 'up' : 'down'}` }, `${d > 0 ? '▲ +' : '▼ −'}${Math.abs(Math.round(d))} ${unit}`);
}

// ── variants ───────────────────────────────────────────────────────────
const V = (id) => state.variants.get(id);
const vName = (id) => V(id)?.name ?? `Route #${id}`;
const vColor = (id) => {
  const v = V(id);
  return v && v.slot != null ? `var(--s${v.slot})` : 'var(--other)';
};
const cssColor = (id) => {
  const v = V(id);
  const val = v && v.slot != null ? getComputedStyle(document.documentElement).getPropertyValue(`--s${v.slot}`) : '';
  return val.trim() || '#a9a499';
};
const dirVariants = (dir = state.direction) => [...state.variants.values()].filter((v) => v.direction === dir);

// ── loading ────────────────────────────────────────────────────────────
function statsQuery() {
  const f = state.filters;
  const p = new URLSearchParams({ direction: state.direction });
  if (f.range !== 'all') p.set('from', localDate(new Date(Date.now() - (Number(f.range) - 1) * 864e5)));
  if (f.days.length) p.set('days', f.days.join(','));
  if (f.weather.length) p.set('weather', f.weather.join(','));
  if (f.holidays !== 'all') p.set('holidays', f.holidays);
  if (f.mode !== 'both') p.set('mode', f.mode);
  return p;
}

async function loadMeta() {
  state.meta = await api('/api/meta');
}
async function loadVariants() {
  const list = await api('/api/variants');
  state.variants = new Map(list.map((v) => [v.id, v]));
}
async function loadNow() {
  state.now = await api(`/api/now?direction=${state.direction}`);
}
async function loadStats() {
  state.stats = await api(`/api/stats?${statsQuery()}`);
}
async function loadTrips() {
  state.trips = await api('/api/trips');
}
async function loadRuns() {
  state.runs = await api('/api/runs?limit=40');
}

async function refreshAll() {
  await Promise.all([loadMeta(), loadVariants()]);
  await Promise.all([loadNow(), loadStats(), loadTrips(), loadRuns()]);
  renderAll();
}

function renderAll() {
  renderMasthead();
  renderNotices();
  renderNow();
  renderMap();
  renderFilters();
  renderStats();
  renderTrips();
  renderRuns();
  renderFoot();
}

function renderStats() {
  renderAddRoute();
  renderWhen();
  renderHotspots();
  renderScorecard();
  renderHeat();
  renderWeather();
}

// ── masthead & notices ─────────────────────────────────────────────────
function renderMasthead() {
  const { places, counts, next } = state.meta;
  const home = places?.home?.name || 'Home';
  const work = places?.work?.name || 'Work';
  const [a, b] = state.direction === 'to_work' ? [home, work] : [work, home];
  $('#route-title').replaceChildren(a, h('span', { class: 'arrow', 'aria-hidden': 'true' }, '→'), b);
  document.title = `${a} → ${b} · Pendellog`;
  for (const btn of document.querySelectorAll('.dir-switch button')) {
    btn.setAttribute('aria-checked', String(btn.dataset.dir === state.direction));
  }
  const parts = [];
  parts.push(counts.runs ? `${plural(counts.runs, 'sample')} since ${fmtDate(counts.first)}` : 'No samples yet');
  if (next) parts.push(`next sample ${relDay(next.local)}`);
  if (state.meta.demo) parts.push('demo data');
  $('#masthead-meta').textContent = parts.join(' · ');
}

function renderNotices() {
  const m = state.meta;
  const box = $('#notices');
  box.replaceChildren();
  if (m.demo) {
    box.append(
      h('div', { class: 'notice demo' }, h('strong', {}, 'Demo data.'), 'Everything on this page is synthetic, generated to preview the dashboard. Nothing was measured.'),
    );
  }
  if (m.placesError) box.append(h('div', { class: 'notice' }, h('strong', {}, 'Location problem:'), m.placesError));
  if (m.car.enabled && !m.car.ready && !m.demo) {
    box.append(
      h(
        'div',
        { class: 'notice' },
        h('strong', {}, 'Car routes are off.'),
        h('span', {}, 'Add a free TomTom key as ', h('code', {}, 'TOMTOM_API_KEY'), ' in ', h('code', {}, '.env'), ' and restart. Public transport, weather and holidays are already being recorded.'),
        h('a', { href: 'https://developer.tomtom.com/', target: '_blank', rel: 'noopener' }, 'developer.tomtom.com'),
      ),
    );
  }
  if (!m.hasConfigFile && !m.demo) {
    box.append(
      h(
        'div',
        { class: 'notice' },
        h('strong', {}, 'Default locations in use.'),
        h('span', {}, 'Copy ', h('code', {}, 'config.example.json'), ' to ', h('code', {}, 'config.json'), ' (or set ', h('code', {}, 'CONFIG_JSON'), ') with your own home and office so car routes start at your door.'),
      ),
    );
  }
  if (state.needToken) {
    const input = h('input', { type: 'password', placeholder: 'ADMIN_TOKEN', autocomplete: 'off', value: state.token });
    const form = h(
      'form',
      {
        class: 'notice',
        onsubmit: (e) => {
          e.preventDefault();
          saveToken(input.value.trim());
          state.needToken = false;
          renderNotices();
          toast('Token saved in this browser. Try again.');
        },
      },
      h('strong', {}, 'Admin token needed for changes.'),
      input,
      h('button', { class: 'btn', type: 'submit' }, 'Save'),
    );
    box.append(form);
  }
}

// ── right now ──────────────────────────────────────────────────────────
function sampleButton() {
  return h(
    'button',
    {
      class: 'ghost',
      type: 'button',
      onclick: async (e) => {
        const b = e.currentTarget;
        b.disabled = true;
        b.textContent = 'Sampling…';
        try {
          const [r] = await api('/api/admin/sample', { method: 'POST', body: { direction: state.direction } });
          const errs = Object.values(r?.errors || {});
          toast(errs.length ? `Stored, with problems: ${errs[0]}` : `Stored: ${r.counts.car} car, ${r.counts.transit} public transport`);
          await refreshAll();
        } catch (err) {
          toast(err.message);
          b.disabled = false;
          b.textContent = 'Sample now';
        }
      },
    },
    'Sample now',
  );
}

function renderNow() {
  const body = $('#now-body');
  body.replaceChildren();
  const now = state.now;
  const next = state.meta.next;
  if (!now?.run) {
    body.append(
      h(
        'div',
        { class: 'empty' },
        h('strong', {}, 'Nothing recorded for this direction yet.'),
        next ? `Sampling runs automatically; the next one is ${relDay(next.local)}. ` : '',
        'You can also take one right now.',
      ),
      state.meta.demo ? null : h('div', { class: 'now-actions' }, sampleButton()),
    );
    return;
  }
  const r = now.run;
  const age = (Date.now() - Date.parse(r.ts)) / 60000;
  const ageText = age < 60 ? `${Math.round(age)} min ago` : age < 1440 ? `${Math.round(age / 60)} h ago` : `${Math.round(age / 1440)} d ago`;
  const extras = [r.publicHoliday, r.schoolHoliday && `${r.schoolHoliday} (school)`].filter(Boolean);
  body.append(
    h(
      'p',
      { class: 'now-when' },
      `${WD[r.weekday]} ${r.localTime} · ${weatherText(r.weather)}`,
      extras.length ? ` · ${extras.join(', ')}` : '',
      ' · ',
      h('span', { class: age > 20 ? 'stale' : '' }, ageText),
    ),
  );

  const car = now.options.filter((o) => o.mode === 'car').sort((a, b) => a.minutes - b.minutes);
  const pt = now.options.filter((o) => o.mode === 'transit');
  const best = car[0] || [...pt].sort((a, b) => a.minutes - b.minutes)[0];
  if (best) {
    body.append(h('div', { class: 'hero' }, h('span', { class: 'hero-num' }, Math.round(best.minutes)), h('span', { class: 'hero-unit' }, 'min')));
    const sub = h('p', { class: 'hero-sub' }, best.mode === 'car' ? `Fastest by car: ${vName(best.variantId)}` : `Best connection: ${vName(best.variantId)}, leave ${clock(best.leaveAt)}`);
    if (best.mode === 'car') {
      if (best.usual != null) sub.append(' ', delta(Math.round(best.minutes) - Math.round(best.usual)), h('span', { class: 'vs' }, ` vs. the usual ${Math.round(best.usual)} min around this time`));
      else sub.append(h('span', { class: 'vs' }, ' · not enough history yet to compare'));
    }
    body.append(sub);
  }

  const max = Math.max(...now.options.map((o) => o.minutes), 1);
  const row = (o, nameSmall, figSmall) =>
    h(
      'li',
      {
        class: `opt${state.highlight === o.variantId ? ' hl' : ''}`,
        dataset: { variant: o.variantId },
        onpointerenter: () => setHighlight(o.variantId),
        onpointerleave: () => setHighlight(null),
      },
      h('span', { class: 'key', style: { background: vColor(o.variantId) } }),
      h('span', { class: 'name' }, vName(o.variantId), h('small', {}, nameSmall)),
      h('span', { class: 'fig' }, h('b', {}, `${Math.round(o.minutes)} min`), figSmall ? h('small', {}, figSmall) : null),
      h('span', { class: 'bar', 'aria-hidden': 'true' }, h('i', { style: { width: `${(o.minutes / max) * 100}%`, background: vColor(o.variantId) } })),
    );

  if (car.length) {
    body.append(h('p', { class: 'options-head' }, 'Car · live traffic'));
    body.append(
      h(
        'ul',
        { class: 'options' },
        car.map((o) =>
          row(
            o,
            [
              o.distanceKm != null && `${o.distanceKm} km`,
              o.noTraffic != null && `${Math.round(o.noTraffic)} min without traffic`,
              o.incidents ? plural(o.incidents, 'traffic incident') : null,
              o.source === 'pinned' ? 'pinned' : null,
            ]
              .filter(Boolean)
              .join(' · '),
            o.usual != null ? delta(Math.round(o.minutes) - Math.round(o.usual)) : null,
          ),
        ),
      ),
    );
  }
  for (const hs of now.hotspots || []) {
    const jam = hs.known && hs.delayMin >= 1;
    body.append(
      h(
        'p',
        { class: 'hotspot-now' },
        h('strong', {}, hs.name),
        ' · ',
        !hs.known
          ? h('span', { class: 'muted' }, 'jam location not recorded in this sample')
          : jam
            ? h('span', { class: 'delta up' }, `jam +${fmtMin(hs.delayMin)} min`)
            : h('span', { class: 'delta flat' }, 'no jam'),
        jam && hs.variantId ? h('span', { class: 'muted' }, ` on ${vName(hs.variantId)}`) : null,
        h('span', { class: 'muted' }, ` · ${plural(hs.routes, 'route')} through it`),
      ),
    );
  }
  if (pt.length) {
    body.append(h('p', { class: 'options-head' }, 'Public transport · next departures, door to door'));
    body.append(
      h(
        'ul',
        { class: 'options' },
        pt.map((o) =>
          row(
            o,
            `leave ${clock(o.leaveAt)} · arrive ${clock(o.arrExpected)} · ${o.transfers === 0 ? 'direct' : plural(o.transfers, 'change')}`,
            o.depDelay > 0 ? h('span', { class: 'delta up' }, `+${o.depDelay}′ late`) : o.depDelay === 0 ? h('span', { class: 'delta flat' }, 'on time') : null,
          ),
        ),
      ),
    );
  }
  if (r.errors) {
    body.append(h('p', { class: 'err' }, Object.entries(r.errors).map(([k, v]) => `${k}: ${v}`).join(' · ')));
  }
  if (!state.meta.demo) body.append(h('div', { class: 'now-actions' }, sampleButton(), h('span', { class: 'muted' }, 'Refreshes every minute.')));
}

// ── map ────────────────────────────────────────────────────────────────
let map;
let mapLayer;
let mapKey = '';
const mapLines = new Map();

function renderMap() {
  const note = $('#map-note');
  if (!window.L) {
    note.textContent = 'Map unavailable: the map library could not be loaded.';
    return;
  }
  const places = state.meta.places;
  if (!places) return;
  const css = getComputedStyle(document.documentElement);
  const surface = css.getPropertyValue('--surface').trim();
  const ink = css.getPropertyValue('--ink').trim();
  if (!map) {
    map = L.map('map', { scrollWheelZoom: false, zoomSnap: 0.25 });
    L.tileLayer('https://wmts.geo.admin.ch/1.0.0/ch.swisstopo.pixelkarte-grau/default/current/3857/{z}/{x}/{y}.jpeg', {
      maxZoom: 18,
      attribution: '© <a href="https://www.swisstopo.admin.ch/" target="_blank" rel="noopener">swisstopo</a>',
    }).addTo(map);
    mapLayer = L.layerGroup().addTo(map);
  }
  const cars = dirVariants().filter((v) => v.mode === 'car' && !v.hidden && v.geometry?.length);
  const key = JSON.stringify([state.direction, cars.map((v) => [v.id, v.slot, v.name, v.pinned, v.geometry.length])]);
  if (key === mapKey) return;
  mapKey = key;
  mapLayer.clearLayers();
  mapLines.clear();
  const bounds = [
    [places.home.lat, places.home.lon],
    [places.work.lat, places.work.lon],
  ];
  for (const v of cars) {
    const color = cssColor(v.id);
    L.polyline(v.geometry, { color: surface, weight: 9, opacity: 0.9, interactive: false }).addTo(mapLayer);
    const line = L.polyline(v.geometry, { color, weight: 4.5, opacity: 0.95 }).addTo(mapLayer);
    line.bindTooltip(v.name, { sticky: true });
    line.on('mouseover', () => setHighlight(v.id));
    line.on('mouseout', () => setHighlight(null));
    mapLines.set(v.id, line);
    bounds.push(...v.geometry);
    if (v.pinned && v.via) {
      for (const p of v.via) {
        L.circleMarker(p, { radius: 5, color, weight: 2.5, fillColor: surface, fillOpacity: 1 })
          .bindTooltip(`Waypoint that pins “${v.name}”`)
          .addTo(mapLayer);
      }
    }
  }
  for (const p of [places.home, places.work]) {
    L.circleMarker([p.lat, p.lon], { radius: 7, color: surface, weight: 3, fillColor: ink, fillOpacity: 1 })
      .bindTooltip(p.name, { permanent: true, direction: 'top', offset: [0, -8] })
      .addTo(mapLayer);
  }
  for (const hs of state.meta.car.hotspots || []) {
    L.circle([hs.lat, hs.lon], { radius: hs.radiusM, color: ink, weight: 1.5, dashArray: '4 4', fill: false })
      .bindTooltip(`${hs.name}: bottleneck, jams reported separately`)
      .addTo(mapLayer);
  }
  if (places.workParking) {
    const p = places.workParking;
    L.circleMarker([p.lat, p.lon], { radius: 5, color: ink, weight: 2.5, fillColor: surface, fillOpacity: 1 })
      .bindTooltip(`${p.name || 'Parking'} · ${state.meta.car.parkingMinutes} min walk to the office`)
      .addTo(mapLayer);
    bounds.push([p.lat, p.lon]);
  }
  map.fitBounds(bounds, { padding: [28, 28] });
  note.textContent = cars.length
    ? `${plural(cars.length, 'car route')} recorded in this direction. Hover a route to find it in the lists.`
    : state.meta.car.ready
      ? 'Car routes appear here after the first sample.'
      : 'Car routes appear here once a TomTom key is set.';
}

function setHighlight(id) {
  state.highlight = id;
  for (const [vid, line] of mapLines) {
    line.setStyle({ weight: vid === id ? 7 : 4.5, opacity: id == null || vid === id ? 0.95 : 0.35 });
    if (vid === id) line.bringToFront();
  }
  for (const el of document.querySelectorAll('[data-variant]')) {
    el.classList.toggle('hl', id != null && Number(el.dataset.variant) === id);
  }
}

// ── filters ────────────────────────────────────────────────────────────
function saveFilters() {
  localStorage.setItem('pendellog.filters', JSON.stringify(state.filters));
}

async function applyFilters() {
  saveFilters();
  renderFilters();
  for (const id of ['#when-chart', '#scorecard', '#heat-chart', '#weather']) $(id).classList.add('loading');
  try {
    await loadStats();
    renderStats();
  } catch (e) {
    toast(e.message);
  } finally {
    for (const id of ['#when-chart', '#scorecard', '#heat-chart', '#weather']) $(id).classList.remove('loading');
  }
}

function renderFilters() {
  const f = state.filters;
  const nav = $('#filters');
  nav.replaceChildren();
  const chip = (label, pressed, onclick, title) => h('button', { type: 'button', class: 'chip', 'aria-pressed': String(pressed), onclick, title }, label);
  const scheduleDays = state.meta.schedule.days || [1, 2, 3, 4, 5];
  const dayList = [...new Set([...scheduleDays, ...f.days])].sort();

  nav.append(
    h('div', { class: 'fgroup' }, h('span', {}, 'Period'), h('div', { class: 'chips' }, RANGES.map(([k, label]) => chip(label, f.range === k, () => ((f.range = k), applyFilters()))))),
    h(
      'div',
      { class: 'fgroup' },
      h('span', {}, 'Days'),
      h(
        'div',
        { class: 'chips' },
        dayList.map((d) =>
          chip(WD[d], f.days.includes(d), () => {
            f.days = f.days.includes(d) ? f.days.filter((x) => x !== d) : [...f.days, d].sort();
            applyFilters();
          }),
        ),
      ),
    ),
    h(
      'div',
      { class: 'fgroup' },
      h('span', {}, 'Weather'),
      h(
        'div',
        { class: 'chips' },
        Object.entries(WEATHER).map(([k, label]) =>
          chip(label, f.weather.includes(k), () => {
            f.weather = f.weather.includes(k) ? f.weather.filter((x) => x !== k) : [...f.weather, k];
            applyFilters();
          }),
        ),
      ),
    ),
    h(
      'div',
      { class: 'fgroup' },
      h('span', {}, 'Holidays'),
      h(
        'div',
        { class: 'chips' },
        [
          ['all', 'Include'],
          ['exclude', 'Exclude'],
          ['only', 'Only'],
        ].map(([k, label]) => chip(label, f.holidays === k, () => ((f.holidays = k), applyFilters()), 'Public and school holidays')),
      ),
    ),
    h(
      'div',
      { class: 'fgroup' },
      h('span', {}, 'Mode'),
      h(
        'div',
        { class: 'chips' },
        [
          ['both', 'All'],
          ['car', 'Car'],
          ['transit', 'Public transport'],
        ].map(([k, label]) => chip(label, f.mode === k, () => ((f.mode = k), applyFilters()))),
      ),
    ),
    h('span', { class: 'spacer' }),
    h(
      'span',
      { class: 'count' },
      state.stats ? `${plural(state.stats.totals.runs, 'sample')} · ${plural(state.stats.totals.days, 'day')}` : '',
    ),
  );
  if (!f.days.length) for (const b of nav.querySelectorAll('.fgroup:nth-child(2) .chip')) b.title = 'No day selected = all days';
}

// ── when to leave ──────────────────────────────────────────────────────
function windowRange() {
  const ws = state.meta.schedule.windows.filter((w) => w.direction === state.direction);
  const toMin = (s) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3));
  if (!ws.length) return [6 * 60, 20 * 60];
  return [Math.min(...ws.map((w) => toMin(w.from))), Math.max(...ws.map((w) => toMin(w.to)))];
}

function chartSeries() {
  const s = state.stats;
  const order = new Map(s.scorecard.map((x, i) => [x.variantId, i]));
  return s.profile
    .filter((p) => V(p.variantId) && V(p.variantId).slot != null)
    .sort((a, b) => order.get(a.variantId) - order.get(b.variantId))
    .map((p) => ({
      id: p.variantId,
      name: vName(p.variantId),
      color: vColor(p.variantId),
      points: p.points,
      // timetables run every 30 min: join departures up to an hour apart into one line
      maxGap: V(p.variantId).mode === 'transit' ? 60 : undefined,
    }));
}

function renderWhen() {
  const s = state.stats;
  const series = chartSeries();
  const emphasis = state.emphasis ?? state.pinnedEmphasis;
  const legend = $('#when-legend');
  legend.replaceChildren(
    ...series.map((se) =>
      h(
        'button',
        {
          type: 'button',
          'aria-pressed': String(state.pinnedEmphasis === se.id),
          class: emphasis != null && emphasis !== se.id ? 'dim' : '',
          dataset: { variant: se.id },
          onpointerenter: () => {
            state.emphasis = se.id;
            setHighlight(se.id);
            drawWhen();
          },
          onpointerleave: () => {
            state.emphasis = null;
            setHighlight(null);
            drawWhen();
          },
          onfocus: () => {
            state.emphasis = se.id;
            drawWhen();
          },
          onblur: () => {
            state.emphasis = null;
            drawWhen();
          },
          onclick: () => {
            state.pinnedEmphasis = state.pinnedEmphasis === se.id ? null : se.id;
            renderWhen();
          },
        },
        h('span', { class: 'key line', style: { background: se.color } }),
        se.name,
      ),
    ),
  );
  const hiddenCount = s.profile.filter((p) => V(p.variantId) && V(p.variantId).slot == null).length;
  if (hiddenCount) legend.append(h('span', { class: 'muted' }, `+ ${hiddenCount} more in the scorecard`));
  drawWhen();

  const table = $('#when-table');
  table.hidden = !state.tables.when;
  $('#when-chart').hidden = state.tables.when;
  if (state.tables.when) {
    const buckets = [...new Set(series.flatMap((x) => x.points.map((p) => p.b)))].sort((a, b) => a - b);
    table.replaceChildren(
      h(
        'table',
        {},
        h('thead', {}, h('tr', {}, h('th', {}, 'Leave'), series.map((x) => h('th', { class: 'num' }, x.name)))),
        h(
          'tbody',
          {},
          buckets.map((b) =>
            h(
              'tr',
              {},
              h('td', {}, `${hhmm(b)}–${hhmm(b + s.bucket)}`),
              series.map((x) => {
                const p = x.points.find((q) => q.b === b);
                return h('td', { class: 'num' }, p ? `${fmtMin(p.median)} min` : '–', p ? h('span', { class: 'muted' }, ` (${p.n}×)`) : null);
              }),
            ),
          ),
        ),
      ),
    );
  }
}

function drawWhen() {
  if (state.tables.when) return;
  const [xMin, xMax] = windowRange();
  for (const b of document.querySelectorAll('#when-legend button')) {
    const em = state.emphasis ?? state.pinnedEmphasis;
    b.classList.toggle('dim', em != null && Number(b.dataset.variant) !== em);
  }
  lineChart($('#when-chart'), {
    series: chartSeries(),
    xMin,
    xMax,
    bucket: state.stats.bucket,
    emphasis: state.emphasis ?? state.pinnedEmphasis,
    empty: state.meta.counts.runs ? 'No samples match these filters.' : 'The chart fills in as samples come in during your commute windows.',
  });
}

// ── bottlenecks ────────────────────────────────────────────────────────
function hotspotSentence(hs) {
  if (!hs.samples) return `No sample with a route through ${hs.name} yet (jam locations are recorded from now on).`;
  if (hs.samples < 5) return `${plural(hs.samples, 'sample')} so far, too few to tell when it jams.`;
  const out = [`Jam of a minute or more in ${hs.jamShare}% of ${plural(hs.samples, 'sample')}.`];
  if (hs.worst && hs.worst.median >= 0.5) {
    out.push(`Worst when leaving ${hhmm(hs.worst.b)}–${hhmm(hs.worst.b + state.stats.bucket)}: typically +${fmtMin(hs.worst.median)} min.`);
  } else {
    out.push('No departure time where it typically jams.');
  }
  return out.join(' ');
}

function renderHotspots() {
  const list = state.stats.hotspots || [];
  $('#hotspots-block').hidden = !list.length;
  const box = $('#hotspots');
  box.replaceChildren();
  const [xMin, xMax] = windowRange();
  for (const hs of list) {
    const chart = h('div', { class: 'chart' });
    box.append(h('h3', { class: 'hotspot-name' }, hs.name), h('p', { class: 'sub' }, hotspotSentence(hs)), chart);
    lineChart(chart, {
      series: [{ id: `hs-${hs.name}`, name: 'Jam delay', color: 'var(--ink)', points: hs.slots }],
      xMin,
      xMax,
      bucket: state.stats.bucket,
      height: 200,
      empty: 'The chart fills in as samples with jam locations come in.',
    });
  }
}

// ── track a route through places ───────────────────────────────────────
function renderAddRoute() {
  const d = $('#add-route');
  if (d.childElementCount || state.meta.demo || !state.meta.car.ready) return;
  const through = h('input', { name: 'through', required: true, size: 42, placeholder: 'Erlenstrasse, Emmenbrücke; Sonnenplatz, Emmenbrücke' });
  const name = h('input', { name: 'name', size: 22, placeholder: 'automatic' });
  const dirSel = h(
    'select',
    { name: 'direction' },
    h('option', { value: 'both' }, 'Both directions'),
    h('option', { value: 'to_work' }, 'To work only'),
    h('option', { value: 'to_home' }, 'Home only'),
  );
  const btn = h('button', { class: 'btn', type: 'submit' }, 'Track it');
  const form = h(
    'form',
    {
      class: 'trip-form',
      onsubmit: async (e) => {
        e.preventDefault();
        btn.disabled = true;
        try {
          const out = await api('/api/admin/routes', { method: 'POST', body: { places: through.value, name: name.value, direction: dirSel.value } });
          const msg = out.routes
            .map((r) => `${r.name} (${r.direction === 'to_work' ? 'to work' : 'home'}${r.minutes != null ? `, ${Math.round(r.minutes)} min now` : ''}${r.merged ? ', known route now pinned' : ''})`)
            .join(' · ');
          toast(`Tracked on every sample: ${msg}`);
          through.value = '';
          name.value = '';
          await refreshAll();
        } catch (err) {
          toast(err.message);
        } finally {
          btn.disabled = false;
        }
      },
    },
    h('label', {}, 'Through (in order to work, separated by ;)', through),
    h('label', {}, 'Name', name),
    h('label', {}, 'Direction', dirSel),
    btn,
  );
  d.append(
    h('summary', {}, 'Track a route through places'),
    h('p', { class: 'muted' }, 'For a way TomTom does not suggest by itself. It is measured on every sample; the way home uses the places in reverse. If a known route already has that shape, that one is pinned instead.'),
    form,
  );
}

// ── scorecard ──────────────────────────────────────────────────────────
function startRename(span, v) {
  const input = h('input', { type: 'text', value: v.name, maxlength: '60', 'aria-label': 'Route name' });
  let done = false;
  const finish = async (save) => {
    if (done) return;
    done = true;
    if (save && input.value.trim() !== v.name) {
      try {
        await api(`/api/admin/variants/${v.id}`, { method: 'POST', body: { name: input.value } });
        await loadVariants();
        mapKey = '';
        renderAll();
        return;
      } catch (e) {
        toast(e.message);
      }
    }
    input.replaceWith(span);
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') finish(true);
    if (e.key === 'Escape') finish(false);
  });
  input.addEventListener('blur', () => finish(true));
  span.replaceWith(input);
  input.focus();
  input.select();
}

async function patchVariant(v, body, okMsg) {
  try {
    await api(`/api/admin/variants/${v.id}`, { method: 'POST', body });
    toast(okMsg);
    await loadVariants();
    await loadStats();
    mapKey = '';
    renderAll();
  } catch (e) {
    toast(e.message);
  }
}

function routeCell(v) {
  const span = h('span', { class: 'rn', tabindex: '0', role: 'button', title: 'Rename' }, v.name);
  span.addEventListener('click', () => startRename(span, v));
  span.addEventListener('keydown', (e) => e.key === 'Enter' && startRename(span, v));
  return h(
    'div',
    { class: 'route-cell' },
    h('span', { class: 'key', style: { background: vColor(v.id) } }),
    h('span', {}, span, h('span', { class: 'tag' }, v.mode === 'car' ? 'car' : 'pt'), v.pinned ? h('span', { class: 'tag' }, 'pinned') : null),
  );
}

function actions(v) {
  return h(
    'div',
    { class: 'row-actions' },
    v.mode === 'car' && !v.hidden
      ? h(
          'button',
          {
            type: 'button',
            class: 'link',
            title: v.pinned ? 'Stop measuring this route when TomTom does not suggest it' : 'Measure this route on every sample, via a waypoint on its distinctive section',
            onclick: () => patchVariant(v, { pinned: !v.pinned }, v.pinned ? 'Unpinned' : 'Pinned: measured on every sample from now on'),
          },
          v.pinned ? 'Unpin' : 'Pin',
        )
      : null,
    h(
      'button',
      {
        type: 'button',
        class: 'link',
        title: v.hidden
          ? 'Show this route again'
          : v.mode === 'car'
            ? 'Impossible or never taken: left out of all statistics, and TomTom is asked for one more alternative instead (data is kept)'
            : 'Hide from charts and lists (data is kept)',
        onclick: () => patchVariant(v, { hidden: !v.hidden }, v.hidden ? 'Shown again' : 'Hidden'),
      },
      v.hidden ? 'Show' : 'Hide',
    ),
    v.removable
      ? h(
          'button',
          {
            type: 'button',
            class: 'link',
            title: 'Not measured yet: delete this route',
            onclick: () => removeVariant(v),
          },
          'Remove',
        )
      : null,
  );
}

async function removeVariant(v) {
  try {
    await api(`/api/admin/variants/${v.id}`, { method: 'DELETE' });
    toast(`Removed ${v.name}`);
    await loadVariants();
    await loadStats();
    mapKey = '';
    renderAll();
  } catch (e) {
    toast(e.message);
  }
}

function renderScorecard() {
  const s = state.stats;
  const el = $('#scorecard');
  const all = dirVariants();
  const scored = s.scorecard.filter((x) => V(x.variantId));
  const ids = new Set(scored.map((x) => x.variantId));
  const idle = all.filter((v) => !v.hidden && !ids.has(v.id) && (state.filters.mode === 'both' || v.mode === state.filters.mode));
  const hidden = all.filter((v) => v.hidden);
  if (!scored.length && !idle.length && !hidden.length) {
    el.replaceChildren(h('p', { class: 'empty' }, 'Routes show up here after the first samples.'));
    return;
  }
  const rows = scored.map((x) => {
    const v = V(x.variantId);
    return h(
      'tr',
      { dataset: { variant: v.id }, onpointerenter: () => setHighlight(v.id), onpointerleave: () => setHighlight(null) },
      h('td', {}, routeCell(v), x.pinnedDrift > 30 ? h('div', { class: 'muted', style: { fontSize: '0.8rem', marginTop: '2px' } }, `Waypoint drifts in ${x.pinnedDrift}% of pinned samples; unpin and pin again.`) : null),
      h('td', { class: 'num' }, h('b', {}, fmtMin(x.median)), ' min'),
      h('td', { class: 'num muted' }, `${fmtMin(x.p25)}–${fmtMin(x.p75)}`),
      h('td', { class: 'num' }, fmtMin(x.p90)),
      h(
        'td',
        { class: 'num' },
        x.winShare == null
          ? h('span', { class: 'muted', title: 'Only car routes measured at the same moment are compared' }, '–')
          : h('span', { class: 'share' }, h('span', { class: 'track' }, h('i', { style: { width: `${x.winShare}%` } })), `${Math.round(x.winShare)}%`),
      ),
      h('td', { class: 'num' }, x.n),
      h('td', {}, actions(v)),
    );
  });
  const idleRows = idle.map((v) =>
    h(
      'tr',
      { dataset: { variant: v.id } },
      h('td', {}, routeCell(v)),
      h('td', { class: 'num muted', colspan: '5' }, 'no samples in this selection'),
      h('td', {}, actions(v)),
    ),
  );
  const hiddenRows = hidden.map((v) =>
    h('tr', { class: 'is-hidden' }, h('td', {}, routeCell(v)), h('td', { class: 'num', colspan: '5' }, `hidden · ${plural(v.seen, 'sighting')}`), h('td', {}, actions(v))),
  );
  el.replaceChildren(
    h(
      'table',
      {},
      h(
        'thead',
        {},
        h(
          'tr',
          {},
          h('th', {}, 'Route'),
          h('th', { class: 'num', title: 'Median door-to-door minutes' }, 'Typical'),
          h('th', { class: 'num', title: 'Middle half of all samples (25th–75th percentile)' }, 'Usual range'),
          h('th', { class: 'num', title: '90th percentile: one in ten trips is slower' }, 'Bad day'),
          h('th', { class: 'num', title: 'Share of samples in which this was the fastest car route' }, 'Fastest'),
          h('th', { class: 'num' }, 'Samples'),
          h('th', {}, ''),
        ),
      ),
      h('tbody', {}, rows, idleRows, hiddenRows),
    ),
  );
}

// ── heatmap ────────────────────────────────────────────────────────────
function renderHeat() {
  const s = state.stats;
  const days = (state.filters.days.length ? state.filters.days : state.meta.schedule.days || [1, 2, 3, 4, 5]).slice().sort();
  const [xMin, xMax] = windowRange();
  const B = s.bucket;
  const colSet = new Set();
  for (let b = Math.floor(xMin / B) * B; b <= xMax; b += B) colSet.add(b);
  for (const c of s.heatmap) colSet.add(c.b);
  const cols = [...colSet].sort((a, b) => a - b);
  const cells = new Map(
    s.heatmap.map((c) => [`${c.weekday}|${c.b}`, { median: c.median, n: c.n, winner: V(c.usualWinner) ? vName(c.usualWinner) : null, winnerColor: vColor(c.usualWinner) }]),
  );
  const rows = days.map((d) => ({ key: d, label: WD[d] }));
  const chart = $('#heat-chart');
  const table = $('#heat-table');
  chart.hidden = state.tables.heat;
  table.hidden = !state.tables.heat;
  if (!state.tables.heat) {
    heatmap(chart, { rows, cols, cells, bucket: B });
  } else {
    const used = cols.filter((b) => rows.some((r) => cells.has(`${r.key}|${b}`)));
    table.replaceChildren(
      h(
        'table',
        {},
        h('thead', {}, h('tr', {}, h('th', {}, 'Leave'), rows.map((r) => h('th', { class: 'num' }, r.label)))),
        h(
          'tbody',
          {},
          used.map((b) =>
            h(
              'tr',
              {},
              h('td', {}, hhmm(b)),
              rows.map((r) => {
                const c = cells.get(`${r.key}|${b}`);
                return h('td', { class: 'num' }, c ? fmtMin(c.median) : '–');
              }),
            ),
          ),
        ),
      ),
    );
  }
}

// ── weather ────────────────────────────────────────────────────────────
function renderWeather() {
  const s = state.stats;
  const el = $('#weather');
  const classes = s.weatherClasses;
  const rows = s.scorecard.map((x) => s.weather.find((w) => w.variantId === x.variantId)).filter((w) => w && V(w.variantId));
  if (!classes.length || !rows.length) {
    el.replaceChildren(h('p', { class: 'empty' }, 'Weather comparisons appear once there are samples in different weather.'));
    return;
  }
  el.replaceChildren(
    h(
      'table',
      {},
      h('thead', {}, h('tr', {}, h('th', {}, 'Route'), classes.map((c) => h('th', { class: 'num' }, WEATHER[c])))),
      h(
        'tbody',
        {},
        rows.map((w) => {
          const dry = w.byClass.dry?.median;
          return h(
            'tr',
            { dataset: { variant: w.variantId } },
            h('td', {}, h('div', { class: 'route-cell', style: { minWidth: '140px' } }, h('span', { class: 'key', style: { background: vColor(w.variantId) } }), vName(w.variantId))),
            classes.map((c) => {
              const x = w.byClass[c];
              if (!x) return h('td', { class: 'num muted' }, '–');
              const d = c !== 'dry' && dry != null ? x.median - dry : null;
              return h(
                'td',
                { class: 'num', title: `${x.n} samples` },
                h('b', {}, fmtMin(x.median)),
                d != null && Math.abs(d) >= 0.5 ? h('span', { class: 'muted' }, ` ${d > 0 ? '+' : '−'}${Math.abs(d).toFixed(1)}`) : null,
                h('div', { class: 'muted', style: { fontSize: '0.78rem' } }, `${x.n}×`),
              );
            }),
          );
        }),
      ),
    ),
  );
}

// ── trips ──────────────────────────────────────────────────────────────
const toLocalInput = (d) => {
  const off = d.getTimezoneOffset() * 60000;
  return new Date(d.getTime() - off).toISOString().slice(0, 16);
};

function routeOptions(direction, mode, selected) {
  return [
    h('option', { value: '' }, '—'),
    ...dirVariants(direction)
      .filter((v) => v.mode === (mode === 'transit' ? 'transit' : 'car') && !v.hidden)
      .map((v) => h('option', { value: String(v.id), selected: v.id === selected }, v.name)),
  ];
}

function renderTripForm() {
  const form = $('#trip-form');
  const dir = h('select', { name: 'direction' }, h('option', { value: 'to_work' }, 'To work'), h('option', { value: 'to_home' }, 'Home'));
  dir.value = state.direction;
  const mode = h('select', { name: 'mode' }, ['car', 'transit', 'bike', 'other'].map((m) => h('option', { value: m }, m === 'transit' ? 'public transport' : m)));
  const route = h('select', { name: 'variantId' }, routeOptions(dir.value, mode.value));
  const refresh = () => route.replaceChildren(...routeOptions(dir.value, mode.value));
  dir.addEventListener('change', refresh);
  mode.addEventListener('change', refresh);
  const now = new Date();
  const left = h('input', { type: 'datetime-local', name: 'startedAt', required: true, value: toLocalInput(new Date(now.getTime() - 25 * 60000)) });
  const arrived = h('input', { type: 'datetime-local', name: 'endedAt', value: toLocalInput(now) });
  const note = h('input', { type: 'text', name: 'note', placeholder: 'optional', maxlength: '200' });
  form.replaceChildren(
    h('label', {}, 'Direction', dir),
    h('label', {}, 'Mode', mode),
    h('label', {}, 'Route', route),
    h('label', {}, 'Left', left),
    h('label', {}, 'Arrived', arrived),
    h('label', {}, 'Note', note),
    h('button', { class: 'btn', type: 'submit' }, 'Log trip'),
  );
  form.onsubmit = async (e) => {
    e.preventDefault();
    try {
      await api('/api/admin/trips', {
        method: 'POST',
        body: {
          direction: dir.value,
          mode: mode.value,
          variantId: route.value || null,
          startedAt: new Date(left.value).toISOString(),
          endedAt: arrived.value ? new Date(arrived.value).toISOString() : null,
          note: note.value,
        },
      });
      toast('Trip logged');
      await loadTrips();
      renderTrips();
    } catch (err) {
      toast(err.message);
    }
  };
}

function renderTrips() {
  if (!$('#trip-form').childElementCount) renderTripForm();
  const el = $('#trips');
  const trips = state.trips;
  if (!trips.length) {
    el.replaceChildren(h('p', { class: 'empty' }, 'No trips logged yet. Log one above, or let Home Assistant do it (see below).'));
  } else {
    const compared = trips.filter((t) => t.minutes != null && t.predicted != null);
    const bias = compared.length >= 3 ? compared.reduce((a, t) => a + (t.minutes - t.predicted), 0) / compared.length : null;
    el.replaceChildren(
      bias != null
        ? h('p', { class: 'sub', style: { marginBottom: '8px' } }, `Over ${compared.length} car trips you took on average `, h('b', {}, `${Math.abs(bias).toFixed(1)} min ${bias >= 0 ? 'longer' : 'less'}`), ' than TomTom predicted when you left.')
        : null,
      h(
        'table',
        {},
        h(
          'thead',
          {},
          h('tr', {}, h('th', {}, 'Day'), h('th', {}, 'Direction'), h('th', {}, 'Left'), h('th', {}, 'Arrived'), h('th', { class: 'num' }, 'Took'), h('th', { class: 'num' }, 'Predicted'), h('th', {}, 'Route'), h('th', {}, 'Note'), h('th', {}, '')),
        ),
        h(
          'tbody',
          {},
          trips.map((t) => {
            const sel = h('select', { 'aria-label': 'Route taken' }, routeOptions(t.direction, t.mode, t.variantId));
            sel.value = t.variantId ? String(t.variantId) : '';
            sel.addEventListener('change', async () => {
              try {
                await api(`/api/admin/trips/${t.id}`, { method: 'POST', body: { variantId: sel.value || null } });
                await loadTrips();
                renderTrips();
              } catch (e) {
                toast(e.message);
              }
            });
            const day = new Date(t.startedAt);
            return h(
              'tr',
              {},
              h('td', {}, `${day.toLocaleDateString('en-GB', { weekday: 'short', timeZone: tz() })} ${day.toLocaleDateString('de-CH', { timeZone: tz() })}`),
              h('td', {}, t.direction === 'to_work' ? 'to work' : 'home', h('span', { class: 'muted' }, ` · ${t.mode === 'transit' ? 'PT' : t.mode}`)),
              h('td', {}, clock(t.startedAt)),
              h(
                'td',
                {},
                t.endedAt
                  ? clock(t.endedAt)
                  : h(
                      'button',
                      {
                        type: 'button',
                        class: 'link',
                        onclick: async () => {
                          try {
                            await api(`/api/admin/trips/${t.id}`, { method: 'POST', body: { endedAt: new Date().toISOString() } });
                            await loadTrips();
                            renderTrips();
                          } catch (e) {
                            toast(e.message);
                          }
                        },
                      },
                      'arrived now',
                    ),
              ),
              h('td', { class: 'num' }, t.minutes != null ? h('b', {}, `${fmtMin(t.minutes)} min`) : '–'),
              h('td', { class: 'num' }, t.predicted != null ? [`${fmtMin(t.predicted)} min `, t.minutes != null ? delta(t.minutes - t.predicted) : null] : h('span', { class: 'muted' }, '–')),
              h('td', {}, t.mode === 'car' || t.mode === 'transit' ? sel : '–'),
              h('td', { class: 'muted' }, t.note || (t.source === 'webhook' ? 'via webhook' : '')),
              h(
                'td',
                {},
                h(
                  'button',
                  {
                    type: 'button',
                    class: 'link',
                    'aria-label': 'Delete trip',
                    onclick: async () => {
                      try {
                        await api(`/api/admin/trips/${t.id}`, { method: 'DELETE' });
                        await loadTrips();
                        renderTrips();
                      } catch (e) {
                        toast(e.message);
                      }
                    },
                  },
                  'Delete',
                ),
              ),
            );
          }),
        ),
      ),
    );
  }
  renderHowto();
}

function renderHowto() {
  const d = $('#ha-howto');
  if (d.childElementCount) return;
  const origin = location.origin;
  const yaml = `# configuration.yaml — ${state.meta.writeProtected ? 'secrets.yaml: pendellog_auth: "Bearer <ADMIN_TOKEN>"' : 'no ADMIN_TOKEN set, so no header needed'}
rest_command:
  pendellog_trip:
    url: "${origin}/api/hook/trip?action={{ action }}&direction={{ direction }}&mode=car"
    method: post${state.meta.writeProtected ? `
    headers:
      authorization: !secret pendellog_auth` : ''}

# automations.yaml — your phone leaving/entering the home and work zones
- alias: Pendellog – trip starts
  triggers:
    - trigger: zone
      entity_id: person.me
      zone: zone.home
      event: leave
    - trigger: zone
      entity_id: person.me
      zone: zone.work
      event: leave
  conditions:
    - condition: time
      weekday: [mon, tue, wed, thu, fri]
  actions:
    - action: rest_command.pendellog_trip
      data:
        action: start
        direction: "{{ 'to_work' if trigger.zone.entity_id == 'zone.home' else 'to_home' }}"

- alias: Pendellog – trip ends
  triggers:
    - trigger: zone
      entity_id: person.me
      zone: zone.work
      event: enter
    - trigger: zone
      entity_id: person.me
      zone: zone.home
      event: enter
  actions:
    - action: rest_command.pendellog_trip
      data:
        action: end
        direction: ""`;
  d.append(
    h('summary', {}, 'Log trips automatically with Home Assistant'),
    h(
      'p',
      { class: 'sub' },
      'The webhook ',
      h('code', {}, 'POST /api/hook/trip?action=start|end'),
      ' opens a trip when you leave and closes the latest open one (within 3 h) when you arrive. Afterwards, pick the route you took in the table above. Replace person.me and zone.work with your own entities.',
    ),
    h('pre', {}, yaml),
  );
}

// ── log & footer ───────────────────────────────────────────────────────
function renderRuns() {
  const el = $('#runs');
  if (!state.runs.length) {
    el.replaceChildren(h('p', { class: 'empty' }, 'No samples yet.'));
    return;
  }
  el.replaceChildren(
    h(
      'table',
      {},
      h('thead', {}, h('tr', {}, h('th', {}, 'When'), h('th', {}, 'Direction'), h('th', {}, 'Trigger'), h('th', { class: 'num' }, 'Car'), h('th', { class: 'num' }, 'PT'), h('th', {}, 'Weather'), h('th', {}, 'Problems'))),
      h(
        'tbody',
        {},
        state.runs.map((r) =>
          h(
            'tr',
            {},
            h('td', {}, `${WD[r.weekday]} ${r.local_date.slice(8, 10)}.${r.local_date.slice(5, 7)}. ${r.local_time}`),
            h('td', {}, r.direction === 'to_work' ? 'to work' : 'home'),
            h('td', { class: 'muted' }, r.trigger),
            h('td', { class: 'num' }, r.car),
            h('td', { class: 'num' }, r.transit),
            h('td', {}, r.weather_class ? `${WEATHER[r.weather_class]}${r.temp_c != null ? `, ${Math.round(r.temp_c)} °C` : ''}` : '–', r.public_holiday || r.school_holiday ? h('span', { class: 'muted' }, ` · ${r.public_holiday || r.school_holiday}`) : null),
            h('td', { class: r.errors ? 'err' : 'muted' }, r.errors ? Object.entries(r.errors).map(([k, v]) => `${k}: ${v}`).join(' · ') : '–'),
          ),
        ),
      ),
    ),
  );
}

function renderFoot() {
  const m = state.meta;
  $('#foot-links').replaceChildren(
    h('a', { href: '/api/export.csv' }, 'Download CSV'),
    ' · ',
    h('a', { href: '/api/export.csv?excel=1', title: 'Semicolon-separated, opens directly in Excel with Swiss settings' }, 'CSV for Excel'),
    ` · ${plural(m.counts.observations, 'measurement')} in ${plural(m.counts.runs, 'sample')}`,
    m.car.enabled ? ` · car: TomTom${m.car.ready ? '' : ' (no key)'}` : '',
    m.transit.enabled ? ` · public transport: ${m.transit.homeStop} ⇄ ${m.transit.workStop}` : '',
    m.holidays ? ` · holidays: ${m.holidays}` : '',
  );
}

// ── wiring ─────────────────────────────────────────────────────────────
for (const btn of document.querySelectorAll('.dir-switch button')) {
  btn.addEventListener('click', async () => {
    if (state.direction === btn.dataset.dir) return;
    state.direction = btn.dataset.dir;
    state.emphasis = state.pinnedEmphasis = null;
    renderMasthead();
    for (const id of ['#now-body', '#when-chart', '#scorecard', '#heat-chart', '#weather']) $(id).classList.add('loading');
    try {
      await Promise.all([loadNow(), loadStats()]);
      renderAll();
    } finally {
      for (const id of ['#now-body', '#when-chart', '#scorecard', '#heat-chart', '#weather']) $(id).classList.remove('loading');
    }
  });
}

for (const btn of document.querySelectorAll('[data-table-toggle]')) {
  btn.setAttribute('aria-pressed', 'false');
  btn.addEventListener('click', () => {
    const k = btn.dataset.tableToggle;
    state.tables[k] = !state.tables[k];
    btn.setAttribute('aria-pressed', String(state.tables[k]));
    btn.textContent = state.tables[k] ? 'Chart' : 'Table';
    if (k === 'when') renderWhen();
    else renderHeat();
  });
}

let resizeTimer;
let lastWidth = 0;
new ResizeObserver((entries) => {
  const w = Math.round(entries[0].contentRect.width);
  if (w === lastWidth) return;
  lastWidth = w;
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => state.stats && (drawWhen(), renderHeat(), renderHotspots()), 120);
}).observe($('.page'));

async function poll() {
  try {
    const before = state.meta.counts.runs;
    await loadMeta();
    if (state.meta.counts.runs !== before) {
      await loadVariants();
      await Promise.all([loadNow(), loadStats(), loadRuns()]);
      renderAll();
    } else {
      renderMasthead();
      renderNow();
    }
  } catch {
    /* offline; try again next minute */
  }
}

(async function init() {
  try {
    await loadMeta();
    state.direction = state.meta.defaultDirection;
    await refreshAll();
    setInterval(poll, 60000);
  } catch (e) {
    if (state.needToken && !state.meta) $('#now-body').replaceChildren(h('p', { class: 'muted' }, 'Locked.'));
    else $('#now-body').replaceChildren(h('p', { class: 'err' }, `Could not load data: ${e.message}`));
  }
})();
