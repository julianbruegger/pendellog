// Swiss public transport timetable with real-time delays, via https://transport.opendata.ch (no key).
import { fetchJson } from '../http.js';
import { localParts } from '../time.js';

export async function fetchConnections({ from, to, at, tz, limit = 4 }) {
  const lp = localParts(at, tz);
  const q = new URLSearchParams({ from, to, date: lp.date, time: lp.time, limit: String(limit) });
  return fetchJson(`https://transport.opendata.ch/v1/connections?${q}`);
}

const isoFix = (s) => (s ? s.replace(/([+-]\d{2})(\d{2})$/, '$1:$2') : null);

function delayMin(checkpoint, field) {
  if (!checkpoint) return null;
  if (checkpoint.delay != null) return checkpoint.delay;
  const planned = isoFix(checkpoint[field]);
  const expected = isoFix(checkpoint.prognosis?.[field]);
  if (!planned || !expected) return null;
  return Math.round((Date.parse(expected) - Date.parse(planned)) / 60000);
}

function parseDuration(d) {
  const m = /^(\d+)d(\d+):(\d+):(\d+)$/.exec(d || '');
  return m ? ((Number(m[1]) * 24 + Number(m[2])) * 60 + Number(m[3])) * 60 + Number(m[4]) : null;
}

export function lineName(journey) {
  const cat = (journey.category || '').trim();
  const num = (journey.number || '').trim();
  if (/^(B|BUS|NFB|KB|EXB)$/i.test(cat)) return `Bus ${num}`.trim();
  if (/^(T|TRAM|NFT)$/i.test(cat)) return `Tram ${num}`.trim();
  // Long numbers are train numbers, not line numbers.
  return num && !/^\d{4,}$/.test(num) ? `${cat}${num}` : cat || journey.name || '?';
}

/**
 * Turns the API answer into door-to-door options.
 * walkBeforeMin: door → first stop. walkAfterMin: last stop → door.
 */
export function parseConnections(json, { walkBeforeMin = 0, walkAfterMin = 0 } = {}) {
  return (json?.connections || []).flatMap((c) => {
    const legs = (c.sections || []).filter((s) => s.journey);
    if (!legs.length || !c.from?.departureTimestamp || !c.to?.arrivalTimestamp) return [];
    const lines = legs.map((s) => lineName(s.journey));
    const via = legs.slice(1).map((s) => s.departure?.station?.name).filter(Boolean);
    // "Kriens, Zentrum" → "Kriens" for display; the key keeps full names.
    const viaShort = [...new Set(via.map((n) => n.split(',')[0].trim()))];
    const depMs = c.from.departureTimestamp * 1000;
    const depDelayMin = delayMin(c.from, 'departure');
    const arrMs = c.to.arrivalTimestamp * 1000;
    const last = legs.at(-1);
    const arrDelay = delayMin(last.arrival, 'arrival') ?? delayMin(c.to, 'arrival') ?? 0;
    const arrExpectedMs = arrMs + arrDelay * 60000;
    return [
      {
        key: `${lines.join('>')}@${via.join('+')}`,
        label: lines.join(' → ') + (viaShort.length ? ` · ${viaShort.join(', ')}` : ''),
        lines,
        via,
        depPlanned: new Date(depMs).toISOString(),
        depDelayMin,
        depExpectedMs: depMs + (depDelayMin || 0) * 60000,
        arrPlanned: new Date(arrMs).toISOString(),
        arrExpected: new Date(arrExpectedMs).toISOString(),
        rideS: parseDuration(c.duration) ?? Math.round((arrMs - depMs) / 1000),
        transfers: c.transfers ?? legs.length - 1,
        doorS: Math.round((arrExpectedMs - depMs) / 1000) + (walkBeforeMin + walkAfterMin) * 60,
        leaveMs: depMs - walkBeforeMin * 60000,
        occupancy: c.capacity2nd ?? null,
        platform: c.from.platform || null,
      },
    ];
  });
}
