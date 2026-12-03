import { loadConfig } from './config.js';
import { openDb } from './db.js';
import { resolvePlaces } from './places.js';
import { syncConfigPins } from './variants.js';

/** Loads config, opens the database and resolves home/work (retrying if the geocoder is down). */
export async function createContext({ retry = true } = {}) {
  const cfg = loadConfig();
  openDb(cfg.dataDir);
  syncConfigPins(cfg);
  const ctx = { cfg, places: null, placesError: null };
  const attempt = async () => {
    try {
      ctx.places = await resolvePlaces(cfg);
      ctx.placesError = null;
      return true;
    } catch (e) {
      ctx.placesError = e.message;
      console.error(`[places] ${e.message}`);
      return false;
    }
  };
  if (!(await attempt()) && retry) {
    const timer = setInterval(async () => {
      if (await attempt()) clearInterval(timer);
    }, 60000);
    timer.unref();
  }
  return ctx;
}
