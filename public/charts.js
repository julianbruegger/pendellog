// Hand-rolled SVG/HTML charts: thin marks, hairline grid, one tooltip per chart.
const NS = 'http://www.w3.org/2000/svg';

export function svgEl(tag, attrs = {}, parent) {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null) continue;
    // CSS variables only resolve in style, not in SVG presentation attributes
    if ((k === 'fill' || k === 'stroke') && String(v).includes('var(')) e.style.setProperty(k, v);
    else e.setAttribute(k, v);
  }
  if (parent) parent.appendChild(e);
  return e;
}

export function hhmm(min) {
  const m = ((Math.round(min) % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

export function niceTicks(lo, hi, count = 5) {
  const span = hi - lo || 1;
  const raw = span / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => span / s <= count) || 10 * mag;
  const start = Math.floor(lo / step) * step;
  const end = Math.ceil(hi / step) * step;
  const ticks = [];
  for (let v = start; v <= end + step / 2; v += step) ticks.push(Math.round(v * 100) / 100);
  return ticks;
}

/** Tooltip owned by a positioned container. Rows: [{ color, value, label }] — value leads. */
export function makeTooltip(container) {
  const el = document.createElement('div');
  el.className = 'tooltip';
  el.hidden = true;
  container.appendChild(el);
  return {
    show(x, y, title, rows) {
      el.replaceChildren();
      if (title) {
        const t = document.createElement('div');
        t.className = 'tt-title';
        t.textContent = title;
        el.appendChild(t);
      }
      for (const r of rows) {
        const row = document.createElement('div');
        row.className = 'tt-row';
        const key = document.createElement('i');
        key.className = 'key line';
        key.style.background = r.color || 'var(--ink-2)';
        const b = document.createElement('b');
        b.textContent = r.value;
        const s = document.createElement('span');
        s.textContent = r.label;
        row.append(key, b, s);
        el.appendChild(row);
      }
      el.hidden = false;
      const cw = container.clientWidth;
      const w = el.offsetWidth;
      const h = el.offsetHeight;
      let left = x + 14;
      if (left + w > cw - 4) left = Math.max(4, x - w - 14);
      el.style.left = `${left}px`;
      el.style.top = `${Math.max(4, y - h / 2)}px`;
    },
    hide() {
      el.hidden = true;
    },
  };
}

/**
 * Multi-series line chart over time of day.
 * series: [{ id, name, color, points: [{ b, median, p25, p75, n }] }] (b = bucket start, minutes)
 */
export function lineChart(el, { series, xMin, xMax, bucket, emphasis = null, unit = 'min', height = 300, empty = 'No data for these filters yet.' }) {
  el.replaceChildren();
  const pts = series.flatMap((s) => s.points);
  if (!pts.length) {
    const p = document.createElement('div');
    p.className = 'chart-empty';
    p.textContent = empty;
    el.appendChild(p);
    return;
  }
  const W = Math.max(320, el.clientWidth - 8);
  const directLabels = series.length <= 4 && W > 560;
  const m = { l: 54, r: directLabels ? 150 : 18, t: 12, b: 30 };
  const iw = W - m.l - m.r;
  const ih = height - m.t - m.b;
  const mid = (b) => b + bucket / 2;

  const emph = series.find((s) => s.id === emphasis);
  const vals = pts.map((p) => p.median);
  if (emph) for (const p of emph.points) vals.push(p.p25, p.p75);
  const lo = Math.min(...vals);
  const hi = Math.max(...vals);
  const pad = Math.max(1, (hi - lo) * 0.08);
  const yt = niceTicks(Math.max(0, lo - pad), hi + pad, 5);
  const y0 = yt[0];
  const y1 = yt.at(-1);
  const x0 = Math.min(xMin, ...pts.map((p) => p.b));
  const x1 = Math.max(xMax, ...pts.map((p) => p.b + bucket));
  const X = (v) => m.l + ((v - x0) / (x1 - x0)) * iw;
  const Y = (v) => m.t + ih - ((v - y0) / (y1 - y0)) * ih;

  const svg = svgEl('svg', { viewBox: `0 0 ${W} ${height}`, height, tabindex: 0, role: 'img' }, el);
  svg.setAttribute('aria-label', `Line chart: typical ${unit} by departure time for ${series.length} route(s). Use arrow keys to step through times.`);

  // grid + axes
  const grid = svgEl('g', { class: 'grid' }, svg);
  const yAxis = svgEl('g', { class: 'axis' }, svg);
  for (const t of yt) {
    svgEl('line', { x1: m.l, x2: m.l + iw, y1: Y(t), y2: Y(t) }, grid);
    const tx = svgEl('text', { x: m.l - 8, y: Y(t) + 4, 'text-anchor': 'end' }, yAxis);
    tx.textContent = t === yt.at(-1) ? `${t} ${unit}` : t;
  }
  svgEl('line',{ class: 'baseline', x1: m.l, x2: m.l + iw, y1: m.t + ih, y2: m.t + ih }, svg);
  const xAxis = svgEl('g', { class: 'axis' }, svg);
  const span = x1 - x0;
  const step = iw / (span / 30) >= 46 ? 30 : iw / (span / 60) >= 40 ? 60 : 120;
  for (let t = Math.ceil(x0 / step) * step; t <= x1; t += step) {
    const tx = svgEl('text', { x: X(t), y: m.t + ih + 19, 'text-anchor': 'middle' }, xAxis);
    tx.textContent = hhmm(t);
  }

  // band for the emphasised series
  if (emph && emph.points.length > 1) {
    for (const run of runs(emph.points, emph.maxGap || bucket)) {
      if (run.length < 2) continue;
      const top = run.map((p) => `${X(mid(p.b))},${Y(p.p75)}`);
      const bot = run.map((p) => `${X(mid(p.b))},${Y(p.p25)}`).reverse();
      svgEl('polygon', { points: [...top, ...bot].join(' '), fill: emph.color, 'fill-opacity': 0.12 }, svg);
    }
  }

  // lines (emphasised one last so it sits on top)
  const order = [...series].sort((a, b) => (a.id === emphasis) - (b.id === emphasis));
  for (const s of order) {
    const dim = emphasis != null && s.id !== emphasis;
    const color = dim ? 'var(--muted)' : s.color;
    for (const run of runs(s.points, s.maxGap || bucket)) {
      if (run.length === 1) {
        const p = run[0];
        svgEl('circle', { cx: X(mid(p.b)), cy: Y(p.median), r: 4, fill: color, stroke: 'var(--surface)', 'stroke-width': 2 }, svg);
        continue;
      }
      svgEl(
        'polyline',
        {
          points: run.map((p) => `${X(mid(p.b))},${Y(p.median)}`).join(' '),
          fill: 'none',
          stroke: color,
          'stroke-width': s.id === emphasis ? 2.5 : 2,
          'stroke-linejoin': 'round',
          'stroke-linecap': 'round',
        },
        svg,
      );
    }
  }

  // direct end labels, only when they don't collide
  if (directLabels) {
    const ends = series
      .map((s) => ({ s, p: s.points.at(-1) }))
      .filter((e) => e.p)
      .map((e) => ({ ...e, y: Y(e.p.median), x: X(mid(e.p.b)) }))
      .sort((a, b) => a.y - b.y);
    const collide = ends.some((e, i) => i && e.y - ends[i - 1].y < 15);
    if (!collide) {
      for (const e of ends) {
        svgEl('circle', { cx: e.x, cy: e.y, r: 4, fill: emphasis != null && e.s.id !== emphasis ? 'var(--muted)' : e.s.color, stroke: 'var(--surface)', 'stroke-width': 2 }, svg);
        const t = svgEl('text', { class: 'endlabel', x: m.l + iw + 10, y: e.y + 4 }, svg);
        const v = svgEl('tspan', { class: 'v' }, t);
        v.textContent = `${Math.round(e.p.median)} `;
        const n = svgEl('tspan', {}, t);
        n.textContent = e.s.name.length > 18 ? `${e.s.name.slice(0, 17)}…` : e.s.name;
      }
    }
  }

  // hover / keyboard layer
  const buckets = [...new Set(pts.map((p) => p.b))].sort((a, b) => a - b);
  const cross = svgEl('line', { class: 'crosshair', y1: m.t, y2: m.t + ih, visibility: 'hidden' }, svg);
  const dots = svgEl('g', {}, svg);
  const tip = makeTooltip(el);
  let idx = -1;
  const showAt = (i) => {
    idx = Math.max(0, Math.min(buckets.length - 1, i));
    const b = buckets[idx];
    const cx = X(mid(b));
    cross.setAttribute('x1', cx);
    cross.setAttribute('x2', cx);
    cross.setAttribute('visibility', 'visible');
    dots.replaceChildren();
    const rows = [];
    for (const s of series) {
      const p = s.points.find((q) => q.b === b);
      if (!p) continue;
      svgEl('circle', { cx, cy: Y(p.median), r: 4.5, fill: s.color, stroke: 'var(--surface)', 'stroke-width': 2 }, dots);
      rows.push({ color: s.color, value: `${p.median.toFixed(1)} ${unit}`, label: `${s.name} · ${p.n}×`, v: p.median });
    }
    rows.sort((a, b2) => a.v - b2.v);
    const minY = Math.min(...rows.map((r) => Y(r.v)));
    tip.show((cx / W) * el.clientWidth, Math.max(30, (minY / height) * el.clientHeight), `Leave ${hhmm(b)}–${hhmm(b + bucket)}`, rows);
  };
  const hide = () => {
    cross.setAttribute('visibility', 'hidden');
    dots.replaceChildren();
    tip.hide();
  };
  const hit = svgEl('rect', { x: m.l, y: m.t, width: iw, height: ih, fill: 'transparent' }, svg);
  hit.addEventListener('pointermove', (ev) => {
    const r = svg.getBoundingClientRect();
    const px = ((ev.clientX - r.left) / r.width) * W;
    const minute = x0 + ((px - m.l) / iw) * (x1 - x0);
    let best = 0;
    for (let i = 1; i < buckets.length; i++) if (Math.abs(mid(buckets[i]) - minute) < Math.abs(mid(buckets[best]) - minute)) best = i;
    showAt(best);
  });
  hit.addEventListener('pointerleave', hide);
  svg.addEventListener('keydown', (ev) => {
    if (ev.key === 'ArrowRight') showAt(idx + 1), ev.preventDefault();
    else if (ev.key === 'ArrowLeft') showAt(idx < 0 ? buckets.length - 1 : idx - 1), ev.preventDefault();
    else if (ev.key === 'Escape') hide();
  });
  svg.addEventListener('focus', () => showAt(idx < 0 ? 0 : idx));
  svg.addEventListener('blur', hide);
}

/** Split points into runs of consecutive buckets so gaps in the data show as gaps. */
function runs(points, bucket) {
  const out = [];
  let cur = [];
  for (const p of [...points].sort((a, b) => a.b - b.b)) {
    if (cur.length && p.b - cur.at(-1).b > bucket) {
      out.push(cur);
      cur = [];
    }
    cur.push(p);
  }
  if (cur.length) out.push(cur);
  return out;
}

const RAMP = ['--q0', '--q1', '--q2', '--q3', '--q4', '--q5', '--q6'];

/**
 * Weekday × time heatmap (sequential blue, darker = slower).
 * rows: [{ key, label }], cols: [b], cells: Map(`${row}|${b}` → { median, n, winner })
 */
export function heatmap(el, { rows, cols, cells, bucket, unit = 'min' }) {
  el.replaceChildren();
  const values = [...cells.values()].map((c) => c.median);
  if (!values.length) {
    const p = document.createElement('div');
    p.className = 'chart-empty';
    p.textContent = 'No data for these filters yet.';
    el.appendChild(p);
    return;
  }
  const lo = Math.min(...values);
  const hi = Math.max(...values);
  const step = (v) => (hi - lo < 0.05 ? 3 : Math.min(6, Math.floor(((v - lo) / (hi - lo)) * 7)));
  const grid = document.createElement('div');
  grid.className = 'heat';
  grid.style.gridTemplateColumns = `40px repeat(${cols.length}, minmax(18px, 1fr))`;
  const wrap = document.createElement('div');
  wrap.style.position = 'relative';
  wrap.appendChild(grid);
  el.appendChild(wrap);
  const tip = makeTooltip(wrap);
  const dark = matchMedia('(prefers-color-scheme: dark)').matches && document.documentElement.dataset.theme !== 'light';

  for (const r of rows) {
    const label = document.createElement('div');
    label.className = 'rl';
    label.textContent = r.label;
    grid.appendChild(label);
    const rowCells = cols.map((b) => cells.get(`${r.key}|${b}`));
    const rowMin = Math.min(...rowCells.filter(Boolean).map((c) => c.median));
    cols.forEach((b, i) => {
      const c = rowCells[i];
      const cell = document.createElement('div');
      cell.className = 'cell';
      if (!c) {
        cell.classList.add('na');
      } else {
        const s = step(c.median);
        cell.style.background = `var(${RAMP[s]})`;
        // label colour by fill luminance (light steps → dark ink)
        cell.style.color = (dark ? s >= 4 : s <= 2) ? '#0b0b0b' : '#ffffff';
        cell.tabIndex = 0;
        if (c.median === rowMin) {
          cell.classList.add('best');
          cell.textContent = Math.round(c.median);
        }
        const show = () => {
          const rect = cell.getBoundingClientRect();
          const wr = wrap.getBoundingClientRect();
          tip.show(rect.left - wr.left + rect.width / 2, rect.top - wr.top + rect.height / 2, `${r.label} ${hhmm(b)}–${hhmm(b + bucket)}`, [
            { color: `var(${RAMP[s]})`, value: `${c.median.toFixed(1)} ${unit}`, label: `best option, ${c.n} day${c.n === 1 ? '' : 's'}` },
            ...(c.winner ? [{ color: c.winnerColor, value: 'usually', label: c.winner }] : []),
          ]);
        };
        cell.addEventListener('pointerenter', show);
        cell.addEventListener('focus', show);
        cell.addEventListener('pointerleave', () => tip.hide());
        cell.addEventListener('blur', () => tip.hide());
      }
      grid.appendChild(cell);
    });
  }
  grid.appendChild(document.createElement('div'));
  const every = cols.length > 16 ? 4 : cols.length > 8 ? 2 : 1;
  cols.forEach((b, i) => {
    const l = document.createElement('div');
    l.className = 'cl';
    l.textContent = i % every === 0 ? hhmm(b) : '';
    grid.appendChild(l);
  });

  const scale = document.createElement('div');
  scale.className = 'scale';
  const a = document.createElement('span');
  a.textContent = `${lo.toFixed(0)} ${unit}`;
  const steps = document.createElement('span');
  steps.className = 'steps';
  for (const v of RAMP) {
    const i = document.createElement('i');
    i.style.background = `var(${v})`;
    steps.appendChild(i);
  }
  const z = document.createElement('span');
  z.textContent = `${hi.toFixed(0)} ${unit}`;
  scale.append(a, steps, z);
  el.appendChild(scale);
}
