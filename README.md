# Pendellog — commute logger

Records how long the commute takes **by car (live traffic, every route alternative)** and **by public
transport (door to door, with real delays)**, every 10 minutes during commute hours, together with the
**weather, weekday, time and public/school holidays**. A dashboard turns it into answers:
which route, and when to leave.

Zero dependencies: Node ≥ 22.13 (built-in SQLite, fetch, HTTP). Runs on a PC, a NAS or in Docker.

## Data sources

| What | Source | Key |
|---|---|---|
| Car travel time with live traffic, up to 3 routes per sample | [TomTom Routing API](https://developer.tomtom.com/routing-api/documentation/tomtom-maps/calculate-route) | free key, 2,500 requests/day, no credit card |
| Public transport connections + delays | [transport.opendata.ch](https://transport.opendata.ch) | none |
| Weather at the time of the sample | [Open-Meteo](https://open-meteo.com) (MeteoSwiss models) | none |
| Public + school holidays of your canton | [OpenHolidays API](https://openholidaysapi.org) | none |
| Address → coordinates | geo.admin.ch (swisstopo) | none |

Waze is not used: its routing endpoint now refuses non-browser clients.

## Start

```bash
cp config.example.json config.json   # set your home address (see below)
cp .env.example .env                 # paste TOMTOM_API_KEY
npm run check                        # tests every source, stores nothing
npm start                            # dashboard on http://localhost:8080 + scheduler
```

`npm run sample` takes one sample of both directions right now. `npm run demo` starts the dashboard on
**synthetic** data in `demo-data/` to preview the statistics (`PORT=8091 npm run demo` for another port).
`npm test` runs the unit tests.

### On a home server: Docker + Cloudflare Tunnel (Portainer)

Update later: Portainer → the stack → *Pull and redeploy* (or `docker compose pull && docker compose up -d`).

`docker-compose.yml` runs Pendellog plus a `cloudflared` container, so no port has to be opened.

1. **Tunnel**: Cloudflare Zero Trust → Networks → Tunnels → *Create a tunnel* (Cloudflared). Copy the
   token from the install command. Public hostname: e.g. `pendeln.example.com` → service
   `HTTP` · `pendellog:8080`.
2. **Privacy**: the stack sets `PRIVATE=1`, so the whole dashboard asks for `ADMIN_TOKEN` once per
   browser. It shows where you live and when you leave. Optionally add Cloudflare Access (Zero Trust →
   Access → Applications → *Self-hosted*, same hostname) as a second layer.
3. **Stack**: Portainer → Stacks → *Add stack* → *Upload* (or *Web editor*) with `docker-compose.yml`.
   It pulls `ghcr.io/julianbruegger/pendellog:latest`, which GitHub Actions builds on every push.
   Environment variables (*Load variables from .env file* takes a file with all four):

   | Variable | Value |
   |---|---|
   | `TOMTOM_API_KEY` | your TomTom key |
   | `ADMIN_TOKEN` | a long random string: unlocks the dashboard (`PRIVATE=1`) and all changes |
   | `CONFIG_JSON` | your config in one line, see below |
   | `TUNNEL_TOKEN` | the tunnel token from step 1 |

   ```json
   {"home":{"name":"Home","address":"Musterweg 1, 6000 Luzern"},"work":{"name":"Office","address":"Seestrasse 2, 6000 Luzern"},"car":{"workParking":{"name":"Car park","lat":47.05,"lon":8.31},"parkingMinutes":4},"transit":{"homeStop":"Luzern, Musterweg","workStop":"Luzern, Seestrasse"}}
   ```

Data lives in the `pendellog-data` volume (`/data/commuter.db`); back it up like any volume. To move
existing data, copy `data/commuter.db` into the volume before the first start. Without Portainer:
put the four variables into `.env` and run `docker compose up -d`.

## Configuration (`config.json`)

| Key | Meaning |
|---|---|
| `home`, `work` | `{ "name", "address" }` (geocoded once via geo.admin.ch, Swiss addresses) or `{ "name", "lat", "lon" }`. Car routes start at home, so use your address, not the station. |
| `schedule.windows` | When to sample: direction, `from`, `to`, `everyMinutes`. Default Mon–Fri 06:00–09:30 to work, 15:30–19:30 home, every 10 min. Optional `days` per window. |
| `car.alternatives` | Alternatives TomTom should return besides its best route (0–5, default 2). |
| `car.workParking` | Where you park at work, `{ "name", "lat", "lon" }` or `{ "name", "address" }`. Car routes end/start there instead of at the office. |
| `car.parkingMinutes` | Added to every car time: parking + walking between car park and office. |
| `car.hotspots` | Bottlenecks whose jams are reported separately: `[{ "name": "Seetalplatz", "lat": 47.0691, "lon": 8.281, "radiusM": 250 }]`. A jam counts when TomTom places it within the radius on a route that drives through. |
| `car.sameRouteThreshold` | How similar two route shapes must be (Jaccard of 120 m grid cells) to count as the same route. 0.85 default. |
| `car.pinned` | Routes to measure on every sample: `[{ "name": "via Kriens", "direction": "to_work", "via": [[47.05, 8.25]] }]` with any name. Usually easier to pin from the dashboard. |
| `transit.homeStop`, `workStop` | Stop names as in the SBB timetable. |
| `transit.walkHomeMinutes`, `walkWorkMinutes` | Walk between door and stop, added to door-to-door time. |
| `holidays.subdivision` | Canton for holidays, e.g. `CH-LU`, `CH-ZH`. |

Environment: `TOMTOM_API_KEY`, `ADMIN_TOKEN`, `PRIVATE` (`1`: reading needs the token too), `CONFIG_JSON` (whole config as JSON, wins over the file), `TUNNEL_TOKEN` (Docker), `PORT`, `DATA_DIR`, `CONFIG_FILE`.

## How routes are told apart

Every sample asks TomTom for its best route plus alternatives. Each answer's shape is reduced to the set
of 120 m grid cells it passes; answers sharing ≥ 85% of cells are the same route. New routes are named
after their longest road that the other routes don't use (e.g. "via Seestrasse"). Click to rename.

**Pin** a route in the scorecard to measure it on *every* sample, even when TomTom doesn't suggest it:
the app picks a waypoint on the route's distinctive section (shown on the map) and routes through it.
Pinned routes give clean side-by-side comparisons; check the map that the waypoint makes sense.

**Track a route through places** (form under the scorecard, or `POST /api/admin/routes` with
`{ "places": "Erlenstrasse 1, Emmenbrücke; Sonnenplatz, Emmenbrücke", "direction": "both" }`): for a way
TomTom doesn't suggest by itself. The places are waypoints in driving order to work (reversed for the
way home); the route is measured on every sample. If a known route already has that shape, that one is
pinned and renamed instead, but only if it passes every place.
**Remove** shows next to a route that has never been measured (one added by mistake); measured routes are hidden instead.

**Hide** a route TomTom suggests that you can't or won't drive (e.g. through a street you're not allowed
to use): it is left out of all statistics, and every sample asks TomTom for one more alternative
instead, so you still get the usual number of real options.

Public transport options are grouped by line sequence and transfer stops ("RE7 → S1 · Luzern",
"S6 → Bus 40 · Kriens"). The same departure seen in several samples counts once, using the
last sighting (freshest delay).

## Bottlenecks and live departures

**Bottlenecks** (`car.hotspots`): TomTom says where along a route each jam is. The dashboard shows,
per bottleneck, whether it jams right now and the typical jam delay by departure time. Normal
red-light waits are already part of every drive time; this is the extra when it jams. Only samples
taken since this was added count.

**Live departures** (`/connection.html`, linked top right): a departure board for both directions with
real-time delays, tight changes and the next options if you miss one. It loads straight from
transport.opendata.ch in the browser.

## What to keep in mind for the statistics

- Car times are **TomTom's predictions with live traffic** at the moment of the sample, not measured
  trips. Log real trips (dashboard form or Home Assistant webhook) to check how far off they are;
  the trips table shows the bias.
- "Door to door" for public transport = walk + planned departure → expected arrival (incl. delay) + walk,
  with the leave time = departure minus walk. Car = drive time + `parkingMinutes`.
- The weather is classified per sample as dry / rain / snow / fog at the midpoint of the route.
- A few weeks of data give rough medians; two to three months make weekday × weather splits meaningful.

## Your own analysis

`/api/export.csv` (or `?excel=1` for `;`-separated) has one row per measured option with all context.
Or query `data/commuter.db` directly:

```sql
-- typical car minutes per route, weekday and 15-min departure slot
SELECT COALESCE(v.name, v.auto_name) AS route, r.weekday, (r.local_min / 15) * 15 AS slot,
       COUNT(*) AS n, ROUND(AVG(o.duration_s) / 60.0, 1) AS avg_min
  FROM observations o JOIN runs r ON r.id = o.run_id JOIN variants v ON v.id = o.variant_id
 WHERE o.mode = 'car' AND r.direction = 'to_work'
 GROUP BY 1, 2, 3 ORDER BY 2, 3, 5;
```

Tables: `runs` (one per sample: time, weekday, weather, holidays), `observations` (one per option),
`variants` (routes), `trips` (logged trips).

## Home Assistant

`POST /api/hook/trip?action=start&direction=to_work` opens a trip, `action=end` closes the latest open
one. The dashboard (Your trips → *Log trips automatically*) shows a ready `rest_command` + automation
for zone enter/leave.

## API

`GET /api/meta · /api/now?direction= · /api/stats?direction=&from=&to=&days=1,2&weather=rain&holidays=exclude&mode=car · /api/variants · /api/runs · /api/trips · /api/export.csv`
`POST /api/admin/sample · /api/admin/variants/:id {name|hidden|pinned} · /api/admin/trips · /api/hook/trip`
