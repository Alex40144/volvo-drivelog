# volvo-drivelog

A self-hosted replacement for Aximote for one car (Volvo 60-series T6 plug-in hybrid, MY23). It provides:

- a heatmap of everywhere the car has been,
- fuel and electricity costs, with home charging priced by a time-of-use tariff and away charges and refuels entered by hand.

All data stays in a SQLite file on your own server.

## Plan

1. **Prove the data** (this step): sign in to the Volvo API and dump what the car reports.
2. **Logger**: a Node service on the Alpine LXC that logs positions every 30 seconds while driving, plus charging sessions (home or away) and refuels.
3. **Dashboard**: a React PWA with the heatmap, costs, tariff and home-zone settings, and a "needs a cost" list with push notifications.
4. *(Optional)* An in-car Android Automotive app for richer trip data.

## Step 1: probe the Volvo API

Requires Node 22.6 or newer, with no npm dependencies. On Alpine, run `apk add nodejs npm git`.

1. On [developer.volvocars.com](https://developer.volvocars.com), open your application and make sure:
   - these scopes are ticked: **Connected Vehicle** (battery charge level, connectivity status, engine diagnostics, engine status, fuel status, odometer, trip statistics, vehicle relation), **Energy** (capability read, state read), and **Location** (`location:read`);
   - it has a redirect URI. Any HTTPS URL you control works, even one that doesn't load, e.g. `https://localhost/volvo-callback`. You'll copy the code from the address bar.
2. Copy the settings file and fill it in: `cp .env.example .env`.
3. Sign in once with `npm run auth`. Open the printed link, sign in with the Volvo ID your car is linked to, then paste back the URL you land on. This creates `data/tokens.json`, which refreshes automatically.
   Without an interactive terminal, run `npm run auth -- --start` instead, then `npm run auth -- --finish "<url>"`.
4. Run `npm run probe` to take one snapshot of every endpoint. The raw JSON goes to `data/`.
5. Run `npm run probe -- --watch` during a drive and during a charge. It samples location, fuel, energy, engine status and odometer every 30 seconds, so we can see how fresh each value is.

`data/` and `.env` are git-ignored, because they hold your tokens, VIN and positions.

### What we're checking

- Does `location` update while driving, and how stale are its timestamps?
- Does `energyState` report charging power or charged energy, or only battery %?
- Does `fuel` report litres precisely enough to detect a refuel?
- Does `engineStatus` reliably say when the car is running, so the logger knows when to sample?

## Step 2: the logger

`npm run logger` polls the car and writes to `data/drivelog.db` (SQLite, built into Node; no npm installs).

- **Trips:** when the engine runs, or the car moves even though the engine reports stopped (EV mode), the logger records a position every 30 s. The trip ends once the car has been still for 3 minutes. Fixes within 20 m of the previous one are skipped, so stops don't dominate the heatmap.
- **Charging:** a session opens on the first `CHARGING` while plugged in and closes when the cable is unplugged (or the car drives off). Pauses inside a session are ignored. Each rise in battery % becomes kWh (`% × USABLE_KWH ÷ (1 − CHARGE_LOSS)`) and is assigned to the tariff band it happened in. Sessions within `HOME_RADIUS_M` of `HOME_LAT`/`HOME_LON` are costed automatically; the rest are marked as needing a cost.
- **Refuels:** the fuel level rising by 3 L or more between readings. Each one is recorded with the litres added and marked as needing a cost.
- **API budget:** parked, it makes about 3,300 calls a day; driving adds about 4 per minute, against a 10,000/day limit.

`npm run report` prints the latest trips, charges and refuels. `npm test` runs a simulated night of charging, a drive with a refuel, an EV-mode drive and an away charge.

### Run it as a service on Alpine

1. Fill in the logger section of `.env`: home coordinates, your tariff rates, `USABLE_KWH`.
2. Stop any `probe --watch` still running (`pkill -f probe.ts`), because both together would exceed the API limit.
3. Install and start the service:
   ```
   cp deploy/volvo-drivelog.openrc /etc/init.d/volvo-drivelog
   chmod +x /etc/init.d/volvo-drivelog
   rc-update add volvo-drivelog default
   rc-service volvo-drivelog start
   tail -f /var/log/volvo-drivelog.log
   ```

## Step 3: dashboard

A React PWA in `web/`, served by the logger at your public URL (same port as `/api/points`).

- **Costs:** total spend, cost per mile, electricity (home vs away) and petrol for a chosen period, plus a month-by-month table.
- **Map:** heatmap of routes from the in-car app, with parking spots from the Volvo API.
- **Needs cost:** away charges and refuels waiting for what you paid, with kWh/litres prefilled. A refuel can be dismissed if it was sensor noise.
- **Settings:** dated electricity tariffs (e.g. a new rate from 26 Aug 2027). The latest tariff on or before a charge's date is used; `.env`'s `TARIFF` is the fallback.

Login is a single password (`DASHBOARD_PASSWORD` in `.env`), kept as a 1-year HttpOnly cookie. Install it on your phone with "Add to Home screen".

Build it on the server with `npm run build:web` (needs internet for npm), then `rc-service volvo-drivelog restart`.
