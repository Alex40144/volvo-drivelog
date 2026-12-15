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

CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT);
`;

export type Db = DatabaseSync;

export function openDb(path: string): Db {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
  db.exec(SCHEMA);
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
