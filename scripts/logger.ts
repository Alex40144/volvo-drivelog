// Long-running logger. Run with `npm run logger` (or as the OpenRC service in deploy/).

import { openDb } from "../src/db.ts";
import { startServer } from "../src/server.ts";
import { Logger, type LoggerConfig } from "../src/logger.ts";
import { VolvoSource } from "../src/source.ts";
import { parseTariff } from "../src/tariff.ts";
import { VolvoClient, loadConfig } from "../src/volvo.ts";

const cfg = loadConfig();
const num = (k: string, d: number) => (process.env[k] ? Number(process.env[k]) : d);

const homeLat = process.env.HOME_LAT ? Number(process.env.HOME_LAT) : undefined;
const homeLon = process.env.HOME_LON ? Number(process.env.HOME_LON) : undefined;

const loggerCfg: LoggerConfig = {
  driveIntervalSec: num("DRIVE_INTERVAL_SEC", 30),
  idleIntervalSec: num("IDLE_INTERVAL_SEC", 60),
  idleLocationEverySec: num("IDLE_LOCATION_EVERY_SEC", 300),
  idleFuelEverySec: num("IDLE_FUEL_EVERY_SEC", 900),
  stopGraceSec: num("STOP_GRACE_SEC", 180),
  moveThresholdM: num("MOVE_THRESHOLD_M", 150),
  usableKwh: num("USABLE_KWH", 15),
  chargeLoss: num("CHARGE_LOSS", 0.1),
  refuelMinL: num("REFUEL_MIN_L", 3),
  home: homeLat !== undefined && homeLon !== undefined ? { lat: homeLat, lon: homeLon, radiusM: num("HOME_RADIUS_M", 150) } : undefined,
  tariff: process.env.TARIFF ? parseTariff(process.env.TARIFF, process.env.TARIFF_TZ || "Europe/London") : undefined,
};

if (!loggerCfg.home) console.warn("HOME_LAT/HOME_LON not set: every charge will be marked as needing a cost.");
if (!loggerCfg.tariff) console.warn("TARIFF not set: home charges won't be costed automatically.");

const client = new VolvoClient(cfg);
const vin = cfg.vin ?? (await client.vins())[0];
if (!vin) throw new Error("No vehicles found on this Volvo ID.");

const db = openDb(process.env.DB_PATH || "data/drivelog.db");
const logger = new Logger(db, new VolvoSource(client, vin), loggerCfg);

// HTTP server: in-car app uploads, dashboard API and the built dashboard.
const ingestToken = process.env.INGEST_TOKEN && process.env.INGEST_TOKEN.length >= 24 ? process.env.INGEST_TOKEN : undefined;
if (process.env.INGEST_TOKEN && !ingestToken) console.warn("INGEST_TOKEN must be at least 24 characters; uploads disabled.");
if (!process.env.DASHBOARD_PASSWORD) console.warn("DASHBOARD_PASSWORD not set: the dashboard can't be logged into.");
const server = startServer(db, {
  port: num("INGEST_PORT", 8787),
  host: process.env.INGEST_HOST || "0.0.0.0",
  ingestToken,
  dashboardPassword: process.env.DASHBOARD_PASSWORD || undefined,
  staticDir: process.env.WEB_DIR || "web/dist",
  secureCookies: process.env.INSECURE_COOKIES !== "1",
  usableKwh: num("USABLE_KWH", 15),
});


let stopping = false;
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    stopping = true;
    console.log(`${sig} received, stopping after this tick`);
  });
}

console.log(`${new Date().toISOString()} logger started for VIN ...${vin.slice(-6)}`);
let failures = 0;
while (!stopping) {
  let waitSec: number;
  try {
    waitSec = await logger.tick();
    failures = 0;
  } catch (e) {
    failures++;
    // Back off on repeated errors (network down, API outage, expired grant): 1, 2, 4 ... max 15 min.
    waitSec = Math.min(60 * 2 ** (failures - 1), 900);
    console.error(`${new Date().toISOString()} tick failed (${failures}x), retrying in ${waitSec}s: ${e}`);
  }
  for (let i = 0; i < waitSec && !stopping; i++) await new Promise((r) => setTimeout(r, 1000));
}
server.close();
db.close();
