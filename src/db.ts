// SQLite storage using Node's built-in node:sqlite (no native deps).

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS trips (
  id INTEGER PRIMARY KEY,
  start_ts TEXT NOT NULL,
  end_ts TEXT,
  start_odo_km REAL, end_odo_km REAL,
  start_fuel_l REAL, end_fuel_l REAL,
  start_soc REAL, end_soc REAL
);
CREATE TABLE IF NOT EXISTS positions (
  id INTEGER PRIMARY KEY,
  trip_id INTEGER REFERENCES trips(id),
  ts TEXT NOT NULL UNIQUE,      -- car-side timestamp of the fix
  lat REAL NOT NULL, lon REAL NOT NULL,
  heading REAL
);
CREATE INDEX IF NOT EXISTS positions_trip ON positions(trip_id);

CREATE TABLE IF NOT EXISTS charges (
  id INTEGER PRIMARY KEY,
  start_ts TEXT NOT NULL,
  end_ts TEXT,
  lat REAL, lon REAL,
  is_home INTEGER,              -- 1 home, 0 away, NULL unknown (no home set / no fix)
  charging_type TEXT,           -- AC / DC
  start_soc REAL, end_soc REAL,
  kwh_battery REAL NOT NULL DEFAULT 0,
  kwh_wall REAL NOT NULL DEFAULT 0,
  cost_p REAL,                  -- pence; NULL until known
  cost_source TEXT,             -- 'tariff' | 'manual'
  needs_cost INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS charge_bands (
  charge_id INTEGER NOT NULL REFERENCES charges(id),
  band TEXT NOT NULL,
  rate_p REAL NOT NULL,
  kwh_wall REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (charge_id, band)
);

CREATE TABLE IF NOT EXISTS refuels (
  id INTEGER PRIMARY KEY,
  ts TEXT NOT NULL,
  litres REAL NOT NULL,
  lat REAL, lon REAL,
  cost_p REAL,
  needs_cost INTEGER NOT NULL DEFAULT 1
);

-- Dated electricity tariffs; the latest valid_from <= a moment applies to it.
CREATE TABLE IF NOT EXISTS tariffs (
  id INTEGER PRIMARY KEY,
  valid_from TEXT NOT NULL,      -- YYYY-MM-DD, local date
  spec TEXT NOT NULL,            -- e.g. "00:30-05:30=9.05;default=31.19" (pence/kWh)
  standing_p REAL,               -- daily standing charge, informational
  name TEXT
);

-- GPS from the in-car app.
CREATE TABLE IF NOT EXISTS gps_points (
  ts TEXT PRIMARY KEY,
  lat REAL NOT NULL, lon REAL NOT NULL,
  accuracy_m REAL, speed_ms REAL, bearing REAL, alt_m REAL,
  device TEXT,
  received_at TEXT NOT NULL
);

-- Snapshots of every car property the in-car app can read (diagnostics).
CREATE TABLE IF NOT EXISTS car_snapshots (
  id INTEGER PRIMARY KEY,
  ts TEXT NOT NULL,
  json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT);
`;

export type Db = DatabaseSync;

export function openDb(path: string): Db {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
  db.exec(SCHEMA);
  migrate(db);
  return db;
}

export function kvGet<T>(db: Db, key: string): T | undefined {
  const row = db.prepare("SELECT value FROM kv WHERE key = ?").get(key) as { value: string } | undefined;
  return row ? (JSON.parse(row.value) as T) : undefined;
}

export function kvSet(db: Db, key: string, value: unknown): void {
  if (value === undefined) {
    db.prepare("DELETE FROM kv WHERE key = ?").run(key);
  } else {
    db.prepare("INSERT INTO kv(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(
      key,
      JSON.stringify(value),
    );
  }
}

// Columns added after the first deploy. CREATE TABLE IF NOT EXISTS won't add them to an existing table.
function migrate(db: Db) {
  const add = (table: string, col: string, type: string) => {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
    if (!cols.some((c) => c.name === col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`);
  };
  add("charges", "last_charging_ts", "TEXT"); // last time the car reported CHARGING (or the SoC rose)
  add("charges", "unplugged_ts", "TEXT"); // when the cable came out; end_ts is when charging stopped
  // From the in-car app (0.3.0+): Wh out of / into the battery since the previous point, and readings at the point.
  for (const col of ["wh_out", "wh_in", "power_w", "battery_wh", "car_speed_kmh", "fuel_ml"]) add("gps_points", col, "REAL");
}
