const formatters = new Map();
const WEEKDAY = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };

function formatter(tz) {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
      weekday: 'short',
    });
    formatters.set(tz, f);
  }
  return f;
}

/** Wall-clock parts of `date` in time zone `tz`. weekday: 1 = Monday … 7 = Sunday. */
export function localParts(date, tz) {
  const p = {};
  for (const { type, value } of formatter(tz).formatToParts(date)) p[type] = value;
  const hour = Number(p.hour);
  const minute = Number(p.minute);
  return {
    date: `${p.year}-${p.month}-${p.day}`,
    time: `${p.hour}:${p.minute}`,
    minutes: hour * 60 + minute,
    second: Number(p.second),
    weekday: WEEKDAY[p.weekday],
  };
}

export function hhmmToMin(s) {
  const [h, m] = s.split(':').map(Number);
  return h * 60 + m;
}

export function minToHhmm(min) {
  const m = ((Math.round(min) % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

/** Directions whose schedule window has a sampling slot at this local minute. */
export function dueDirections(lp, schedule) {
  const out = [];
  for (const w of schedule.windows || []) {
    const days = w.days || schedule.days || [1, 2, 3, 4, 5];
    if (!days.includes(lp.weekday)) continue;
    const from = hhmmToMin(w.from);
    const to = hhmmToMin(w.to);
    if (lp.minutes < from || lp.minutes > to) continue;
    if ((lp.minutes - from) % w.everyMinutes !== 0) continue;
    if (!out.includes(w.direction)) out.push(w.direction);
  }
  return out;
}

/** Next scheduled sampling slot after `from` (searches up to 8 days ahead). */
export function nextSlot(schedule, tz, from = new Date()) {
  const start = Math.floor(from.getTime() / 60000) * 60000 + 60000;
  for (let i = 0; i < 8 * 1440; i++) {
    const at = new Date(start + i * 60000);
    const lp = localParts(at, tz);
    const due = dueDirections(lp, schedule);
    if (due.length) return { at: at.toISOString(), local: lp, directions: due };
  }
  return null;
}
