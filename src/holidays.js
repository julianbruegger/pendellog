// Public and school holidays per canton from https://openholidaysapi.org (no key), cached per year.
import { fetchJson } from './http.js';
import { getDb, kvGet, kvSet, transaction } from './db.js';

const lastAttempt = new Map();

async function ensureYear(subdivision, year) {
  const key = `holidays:${subdivision}:${year}`;
  if (kvGet(key)) return;
  const prev = lastAttempt.get(key);
  if (prev && Date.now() - prev < 60 * 60 * 1000) throw new Error('holiday data unavailable (retrying hourly)');
  lastAttempt.set(key, Date.now());

  const q = new URLSearchParams({
    countryIsoCode: subdivision.split('-')[0],
    subdivisionCode: subdivision,
    languageIsoCode: 'DE',
    validFrom: `${year}-01-01`,
    validTo: `${year}-12-31`,
  });
  const [pub, school] = await Promise.all([
    fetchJson(`https://openholidaysapi.org/PublicHolidays?${q}`),
    fetchJson(`https://openholidaysapi.org/SchoolHolidays?${q}`),
  ]);
  const name = (h) => h.name?.find((n) => n.language === 'DE')?.text ?? h.name?.[0]?.text ?? null;
  const db = getDb();
  transaction(() => {
    db.prepare('DELETE FROM holidays WHERE subdivision = ? AND year = ?').run(subdivision, year);
    const ins = db.prepare('INSERT INTO holidays (subdivision, year, kind, start, end, name) VALUES (?, ?, ?, ?, ?, ?)');
    for (const h of pub) ins.run(subdivision, year, 'public', h.startDate, h.endDate, name(h));
    for (const h of school) ins.run(subdivision, year, 'school', h.startDate, h.endDate, name(h));
  });
  kvSet(key, { fetchedAt: new Date().toISOString(), public: pub.length, school: school.length });
}

/** { public: name|null, school: name|null } for a local date (YYYY-MM-DD). */
export async function holidayInfo(date, subdivision) {
  const year = Number(date.slice(0, 4));
  await ensureYear(subdivision, year);
  const rows = getDb()
    .prepare('SELECT kind, name FROM holidays WHERE subdivision = ? AND year = ? AND start <= ? AND end >= ?')
    .all(subdivision, year, date, date);
  return {
    public: rows.find((r) => r.kind === 'public')?.name ?? null,
    school: rows.find((r) => r.kind === 'school')?.name ?? null,
  };
}
