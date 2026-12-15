// Simulated car: a night of home charging with pauses, a drive with a refuel,
// and an away charge. Run with `npm test`.

import assert from "node:assert/strict";
import { test } from "node:test";
import { openDb } from "../src/db.ts";
import { Logger, type LoggerConfig } from "../src/logger.ts";
import type { CarSource, EnergyReading } from "../src/source.ts";
import { bandAt, parseTariff } from "../src/tariff.ts";

const HOME = { lat: 51.7, lon: -2.3 };

class FakeCar implements CarSource {
  t = new Date("2026-12-15T00:00:00Z"); // midnight GMT = local
  running = false;
  pos = { ...HOME };
  soc = 40;
  connected = true;
  status = "SCHEDULED";
  litres = 16.4;
  odo = 122750;
  engineRunningCounts = true; // false = simulate EV mode where engineStatus stays STOPPED
  calls = 0;

  advance(sec: number) {
    this.t = new Date(this.t.getTime() + sec * 1000);
  }
  async engine() {
    this.calls++;
    return { running: this.running && this.engineRunningCounts, ts: this.t.toISOString() };
  }
  async energy(): Promise<EnergyReading> {
    this.calls++;
    return { soc: this.soc, socTs: this.t.toISOString(), connected: this.connected, charging: this.status === "CHARGING", chargingType: "AC", status: this.status };
  }
  async location() {
    this.calls++;
    return { ...this.pos, ts: this.t.toISOString() };
  }
  async fuel() {
    this.calls++;
    return { litres: this.litres, ts: this.t.toISOString() };
  }
  async odometer() {
    this.calls++;
    return { km: this.odo, ts: this.t.toISOString() };
  }
}

const cfg: LoggerConfig = {
  driveIntervalSec: 30,
  idleIntervalSec: 60,
  idleLocationEverySec: 300,
  idleFuelEverySec: 900,
  stopGraceSec: 180,
  moveThresholdM: 150,
  usableKwh: 15,
  chargeLoss: 0.1,
  refuelMinL: 3,
  home: { ...HOME, radiusM: 150 },
  tariff: parseTariff("00:30-05:30=8.5;default=27"),
};

function setup() {
  const car = new FakeCar();
  const db = openDb(":memory:");
  const logger = new Logger(db, car, cfg, { now: () => car.t, log: () => {} });
  const run = async (untilSec: number, each?: (elapsed: number) => void) => {
    let elapsed = 0;
    while (elapsed < untilSec) {
      each?.(elapsed);
      const wait = await logger.tick();
      car.advance(wait);
      elapsed += wait;
    }
  };
  return { car, db, logger, run };
}

test("tariff bands follow UK local time, including BST", () => {
  const t = parseTariff("00:30-05:30=8.5;default=27");
  assert.equal(bandAt(t, new Date("2026-12-15T01:00:00Z")).rate, 8.5);
  assert.equal(bandAt(t, new Date("2026-12-15T06:00:00Z")).rate, 27);
  // 23:45 UTC in July is 00:45 BST -> cheap
  assert.equal(bandAt(t, new Date("2026-07-01T23:45:00Z")).rate, 8.5);
  const wrap = parseTariff("23:30-05:30=7;default=30");
  assert.equal(bandAt(wrap, new Date("2026-12-15T23:45:00Z")).rate, 7);
});

test("home charge with pauses becomes one session costed by band", async () => {
  const { car, db, run } = setup();
  // 00:00-00:30 scheduled; 00:30 charging at 1%/5min with a 4-min pause every 15 min; stop at 05:30 window end.
  await run(8 * 3600, (el) => {
    const local = car.t.getUTCHours() * 60 + car.t.getUTCMinutes();
    if (local >= 30 && local < 330) {
      const inPause = (local - 30) % 15 >= 11;
      car.status = inPause ? "IDLE" : "CHARGING";
      if (!inPause && (local - 30) % 5 === 0 && car.t.getUTCSeconds() === 0) car.soc = Math.min(100, car.soc + 1);
    } else if (local >= 330) {
      car.status = "DONE";
    }
    if (el >= 7 * 3600) car.connected = false; // unplugged in the morning
  });
  const charges = db.prepare("SELECT * FROM charges").all() as any[];
  assert.equal(charges.length, 1, "pauses must not split the session");
  const c = charges[0];
  assert.equal(c.is_home, 1);
  assert.equal(c.needs_cost, 0);
  assert.equal(c.cost_source, "tariff");
  const pct = c.end_soc - c.start_soc;
  assert.ok(pct > 30, `expected a decent charge, got ${pct}%`);
  assert.ok(Math.abs(c.kwh_battery - (pct / 100) * 15) < 1e-9);
  assert.ok(Math.abs(c.kwh_wall - c.kwh_battery / 0.9) < 1e-9);
  const bands = db.prepare("SELECT * FROM charge_bands").all() as any[];
  assert.deepEqual(bands.map((b) => b.band), ["00:30-05:30"], "all energy fell in the cheap window");
  assert.ok(Math.abs(c.cost_p - c.kwh_wall * 8.5) < 1e-6);
  // API budget: 8 h idle should be far below 10k/day pro rata
  assert.ok(car.calls < 1200, `too many API calls: ${car.calls}`);
});

test("drive logs positions, ends after grace period, detects refuel", async () => {
  const { car, db, logger, run } = setup();
  car.connected = false;
  await run(600); // parked 10 min
  car.running = true;
  await run(20 * 60, () => {
    car.pos.lat += 0.001; // ~110 m per tick
    car.odo += 0.9;
  });
  car.running = false;
  await run(10 * 60); // parked at the petrol station
  car.litres = 55.0; // brim the tank
  await run(30 * 60);

  const trips = db.prepare("SELECT * FROM trips").all() as any[];
  assert.equal(trips.length, 1);
  assert.ok(trips[0].end_ts, "trip should be closed");
  assert.ok(trips[0].end_odo_km > trips[0].start_odo_km);
  const n = (db.prepare("SELECT count(*) n FROM positions WHERE trip_id = 1").get() as any).n;
  assert.equal(n, 1, "only the parked position is stored from the Volvo API");
  const refuels = db.prepare("SELECT * FROM refuels").all() as any[];
  assert.equal(refuels.length, 1);
  assert.equal(refuels[0].litres, 38.6);
  assert.equal(refuels[0].needs_cost, 1);
  assert.equal(logger.state.tripId, undefined);
});

test("EV-mode drive (engine flag stays STOPPED) is still caught by movement", async () => {
  const { car, db, run } = setup();
  car.connected = false;
  car.engineRunningCounts = false;
  await run(600);
  car.running = true;
  await run(15 * 60, () => {
    car.pos.lat += 0.001;
  });
  car.running = false;
  await run(15 * 60);
  const trips = db.prepare("SELECT * FROM trips").all() as any[];
  assert.ok(trips.length >= 1, "movement while engine reports stopped should still create a trip");
  assert.ok(trips.every((t) => t.end_ts), "all trips closed once parked");
});

test("away charge is flagged as needing a cost", async () => {
  const { car, db, run } = setup();
  car.connected = false;
  await run(600);
  car.pos = { lat: 52.5, lon: -1.9 }; // somewhere else (teleport while parked, e.g. after a drive)
  car.running = true;
  await run(60);
  car.running = false;
  await run(600);
  car.connected = true;
  car.status = "CHARGING";
  await run(3600, (el) => {
    if (el % 120 === 0) car.soc += 1;
  });
  car.connected = false;
  car.status = "IDLE";
  await run(120);
  const c = db.prepare("SELECT * FROM charges").get() as any;
  assert.equal(c.is_home, 0);
  assert.equal(c.needs_cost, 1);
  assert.equal(c.cost_p, null);
  assert.ok(c.kwh_wall > 0);
});

test("ingest endpoint stores points, dedupes, and rejects bad tokens", async () => {
  const { startIngestServer } = await import("../src/ingest.ts");
  const db = openDb(":memory:");
  const token = "x".repeat(32);
  const server = startIngestServer(db, { port: 0, host: "127.0.0.1", token, log: () => {} });
  await new Promise((r) => server.once("listening", r));
  const port = (server.address() as any).port;
  const post = (body: unknown, tok = token) =>
    fetch(`http://127.0.0.1:${port}/api/points`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  const pts = [
    { t: Date.parse("2026-12-15T06:52:00Z"), lat: 51.7, lon: -2.3, speed: 10 },
    { t: Date.parse("2026-12-15T06:52:05Z"), lat: 51.701, lon: -2.3 },
    { t: 1, lat: 999, lon: 0 }, // invalid, skipped
  ];
  assert.equal((await post({ points: pts }, "wrong")).status, 401);
  assert.deepEqual(await (await post({ device: "v60", points: pts })).json(), { accepted: 2, stored: 2 });
  assert.deepEqual(await (await post({ device: "v60", points: pts })).json(), { accepted: 2, stored: 0 });
  assert.equal((await post("nope")).status, 400);
  const health = await (await fetch(`http://127.0.0.1:${port}/api/health`)).json();
  assert.equal(health.points, 2);
  server.close();
});
