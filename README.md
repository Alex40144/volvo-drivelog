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
