// Current weather from Open-Meteo (no key; uses MeteoSwiss models for Switzerland).
import { fetchJson } from './http.js';

const FIELDS = 'temperature_2m,precipitation,rain,snowfall,weather_code,wind_speed_10m,cloud_cover,visibility,is_day';

export async function currentWeather([lat, lon]) {
  const q = new URLSearchParams({ latitude: lat.toFixed(4), longitude: lon.toFixed(4), current: FIELDS, timezone: 'UTC' });
  const j = await fetchJson(`https://api.open-meteo.com/v1/forecast?${q}`);
  const c = j.current || {};
  const w = {
    temp_c: c.temperature_2m ?? null,
    precip_mm: c.precipitation ?? null,
    rain_mm: c.rain ?? null,
    snow_cm: c.snowfall ?? null,
    weather_code: c.weather_code ?? null,
    wind_kmh: c.wind_speed_10m ?? null,
    cloud_pct: c.cloud_cover ?? null,
    visibility_m: c.visibility ?? null,
    is_day: c.is_day ?? null,
  };
  w.weather_class = classifyWeather(w);
  return w;
}

/** dry | rain | snow | fog — coarse classes that are useful for grouping commute times. */
export function classifyWeather({ weather_code: code, precip_mm, snow_cm, visibility_m }) {
  if (code == null && precip_mm == null) return null;
  if (snow_cm > 0 || [71, 73, 75, 77, 85, 86].includes(code)) return 'snow';
  if (precip_mm >= 0.1 || (code >= 51 && code <= 67) || (code >= 80 && code <= 82) || code >= 95) return 'rain';
  if (code === 45 || code === 48 || (visibility_m != null && visibility_m < 1000)) return 'fog';
  return 'dry';
}
