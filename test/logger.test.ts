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
  let midCost: number | null = null;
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
    if (el === 3 * 3600) midCost = (db.prepare("SELECT cost_p FROM charges").get() as any)?.cost_p ?? null;
  });
  assert.ok(midCost !== null && midCost > 0, "home charge shows a running cost while plugged in");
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
  // Charging stopped at 05:30 at the latest; the cable came out at 07:00.
  assert.ok(c.end_ts <= "2026-12-15T05:30:00.000Z" && c.end_ts >= "2026-12-15T05:00:00.000Z", `charge end ${c.end_ts}`);
  assert.ok(c.unplugged_ts >= "2026-12-15T07:00:00.000Z", `unplugged ${c.unplugged_ts}`);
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

test("server: ingest, login, summary, pending costs, tariffs", async () => {
  const { startServer } = await import("../src/server.ts");
  const db = openDb(":memory:");
  const token = "x".repeat(32);
  const server = startServer(db, { port: 0, host: "127.0.0.1", ingestToken: token, dashboardPassword: "pw", secureCookies: false, log: () => {} });
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  const req = (path: string, init: RequestInit = {}, cookie = "") =>
    fetch(base + path, { ...init, headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}), ...(init.headers ?? {}) } });

  // ingest
  const pts = [
    { t: Date.parse("2026-12-15T06:52:00Z"), lat: 51.7, lon: -2.3, speed: 10 },
    { t: Date.parse("2026-12-15T06:52:05Z"), lat: 51.701, lon: -2.3 },
    { t: 1, lat: 999, lon: 0 },
    { t: Date.parse("2018-03-01T00:00:00Z"), lat: 51.7, lon: -2.3 }, // bad GPS clock
  ];
  const ingest = (tok: string) => req("/api/points", { method: "POST", body: JSON.stringify({ points: pts }), headers: { Authorization: `Bearer ${tok}` } });
  assert.equal((await ingest("wrong")).status, 401);
  assert.deepEqual(await (await ingest(token)).json(), { accepted: 2, stored: 2 });
  assert.deepEqual(await (await ingest(token)).json(), { accepted: 2, stored: 0 });
  assert.equal((await (await req("/api/health")).json()).points, 2);

  // auth
  assert.equal((await req("/api/summary")).status, 401);
  assert.equal((await req("/api/login", { method: "POST", body: JSON.stringify({ password: "nope" }) })).status, 401);
  const login = await req("/api/login", { method: "POST", body: JSON.stringify({ password: "pw" }) });
  const cookie = login.headers.get("set-cookie")!.split(";")[0];
  assert.equal((await (await req("/api/me", {}, cookie)).json()).authed, true);
  assert.equal((await req("/api/summary", {}, cookie + "x")).status, 401);

  // data
  db.prepare("INSERT INTO trips(start_ts, end_ts, start_odo_km, end_odo_km) VALUES('2026-12-15T06:51:00Z','2026-12-15T07:10:00Z',122750,122763)").run();
  db.prepare("INSERT INTO charges(start_ts, end_ts, is_home, kwh_wall, needs_cost) VALUES('2026-12-15T09:00:00Z','2026-12-15T10:00:00Z',0,5,1)").run();
  db.prepare("INSERT INTO refuels(ts, litres) VALUES('2026-12-15T11:00:00Z', 38.6)").run();
  const pending = await (await req("/api/pending", {}, cookie)).json();
  assert.equal(pending.charges.length, 1);
  assert.equal(pending.refuels.length, 1);
  assert.equal((await req(`/api/charges/${pending.charges[0].id}/cost`, { method: "POST", body: JSON.stringify({ costGbp: 3.5 }) }, cookie)).status, 200);
  assert.equal((await req(`/api/refuels/${pending.refuels[0].id}/cost`, { method: "POST", body: JSON.stringify({ costGbp: "55.20", litres: 38.9 }) }, cookie)).status, 200);
  assert.equal((await req(`/api/refuels/1/cost`, { method: "POST", body: JSON.stringify({ costGbp: "abc" }) }, cookie)).status, 400);
  const sum = await (await req("/api/summary?from=2026-12-01&to=2027-01-01", {}, cookie)).json();
  assert.equal(sum.km, 13);
  assert.equal(sum.electricity.costP, 350);
  assert.equal(sum.fuel.costP, 5520);
  assert.equal(sum.fuel.litres, 38.9);
  assert.equal(sum.totalCostP, 5870);
  const heatmap = await (await req("/api/heat", {}, cookie)).json();
  assert.equal(heatmap.route.length, 2);
  const tripRows = await (await req("/api/trips?from=2026-12-01&to=2027-01-01", {}, cookie)).json();
  assert.equal(tripRows[0].km, 13);
  assert.equal(tripRows[0].cost_p, 0, "no fuel or battery used, so it costs nothing");
  const route = await (await req(`/api/trips/${tripRows[0].id}/route`, {}, cookie)).json();
  assert.equal(route.length, 2);
  assert.equal(route[0].mode, null, "no energy data from older app versions");
  assert.equal((await req("/api/trips/999/route", {}, cookie)).status, 404);
  const monthlyRows = await (await req("/api/monthly", {}, cookie)).json();
  assert.equal(monthlyRows[0].month, "2026-12");

  // tariffs
  assert.equal((await req("/api/tariffs", { method: "POST", body: JSON.stringify({ validFrom: "2027-08-26", spec: "bad" }) }, cookie)).status, 400);
  assert.equal((await req("/api/tariffs", { method: "POST", body: JSON.stringify({ validFrom: "2027-08-26", spec: "00:30-05:30=10;default=30" }) }, cookie)).status, 200);
  assert.equal((await (await req("/api/tariffs", {}, cookie)).json()).length, 1);

  // car data snapshots
  const snap = { t: Date.now(), items: [{ name: "EV_BATTERY_INSTANTANEOUS_CHARGE_RATE", id: 1, available: true, value: "-12.30 kW" }] };
  assert.equal((await req("/api/cardata", { method: "POST", body: JSON.stringify(snap) })).status, 401);
  assert.equal((await req("/api/cardata", { method: "POST", body: JSON.stringify(snap), headers: { Authorization: `Bearer ${token}` } })).status, 200);
  const snaps = await (await req("/api/cardata", {}, cookie)).json();
  assert.equal(snaps[0].items[0].value, "-12.30 kW");

  // static fallback when the dashboard isn't built
  assert.equal((await req("/")).status, 404);
  server.close();
});

test("trip cost uses recent charge and refuel prices", async () => {
  const { tripWithCost } = await import("../src/server.ts");
  const { db } = setup();
  db.prepare("INSERT INTO charges(start_ts, end_ts, kwh_battery, cost_p) VALUES('2026-12-14T00:30:00Z','2026-12-14T05:30:00Z',10,100)").run();
  db.prepare("INSERT INTO refuels(ts, litres, cost_p) VALUES('2026-12-14T12:00:00Z', 40, 6000)").run();
  const t = { start_ts: "2026-12-15T07:00:00Z", end_ts: "2026-12-15T08:00:00Z", start_soc: 80, end_soc: 40, start_fuel_l: 30, end_fuel_l: 28, start_odo_km: 0, end_odo_km: 50 };
  const c = tripWithCost(db, t, 15);
  assert.equal(c.kwh_used, 6); // 40% of 15
  assert.equal(c.elec_cost_p, 60); // 6 kWh at 10p
  assert.equal(c.fuel_cost_p, 300); // 2 L at 150p
  assert.equal(c.cost_p, 360);
  assert.equal(c.cost_partial, false);
  db.exec("DELETE FROM refuels");
  const p = tripWithCost(db, t, 15);
  assert.equal(p.cost_p, 60);
  assert.equal(p.cost_partial, true);
});

test("trip energy comes from the car's power readings when present", async () => {
  const { tripWithCost } = await import("../src/server.ts");
  const { storePoints } = await import("../src/ingest.ts");
  const { db } = setup();
  db.prepare("INSERT INTO trips(start_ts, end_ts, start_odo_km, end_odo_km, start_soc, end_soc) VALUES('2026-12-17T08:00:00Z','2026-12-17T08:30:00Z',0,16.09344,90,70)").run();
  const t0 = Date.parse("2026-12-17T07:57:00Z"); // app starts logging before the logger notices the trip
  const points = Array.from({ length: 10 }, (_, i) => ({
    t: t0 + i * 120_000, lat: 51.5 + i * 0.01, lon: -2.5,
    whOut: 300, whIn: i % 2 ? 50 : 0, powerW: i % 2 ? 5000 : -9000, batteryWh: 11000 - i * 275, carSpeedKmh: 50,
  }));
  assert.equal(storePoints(db, { device: "car", points }).stored, 10);
  const trip = db.prepare("SELECT * FROM trips").get();
  const c = tripWithCost(db, trip, 15);
  assert.equal(c.kwh_source, "car");
  assert.ok(Math.abs(c.energy.used_kwh - 3) < 1e-9);
  assert.ok(Math.abs(c.energy.regen_kwh - 0.25) < 1e-9);
  assert.ok(Math.abs(c.energy.net_kwh - 2.475) < 1e-9, "net from the battery level: 11000 -> 8525 Wh");
  assert.ok(Math.abs(c.kwh_used - 2.475) < 1e-9, "net car energy replaces the % estimate (3 kWh)");
  assert.equal(c.energy.battery_start_kwh, 11);

  // Gauge changed while parked (API says 19.4 -> 16.0) but the in-car reading was flat all drive.
  db.prepare("UPDATE gps_points SET fuel_ml = 16000").run();
  const parkedJump = tripWithCost(db, { ...trip, start_fuel_l: 19.4, end_fuel_l: 16.0 }, 15);
  assert.equal(parkedJump.litres_used, 0);
  // 18 Dec: gauge stepped 20.6 -> 17.2 L mid-drive while the battery covered the whole trip.
  db.prepare("UPDATE gps_points SET fuel_ml = CASE WHEN ts < '2026-12-17T08:05:00Z' THEN 20600 ELSE 17200 END").run();
  db.prepare("UPDATE gps_points SET battery_wh = 11000 - (strftime('%s', ts) - strftime('%s', '2026-12-17T07:57:00Z')) * 3").run();
  assert.equal(tripWithCost(db, trip, 15).litres_used, 0, "battery covered ~0.2 kWh/km: gauge step is noise");
  // Engine driving: battery barely falls while fuel goes down.
  db.prepare("UPDATE gps_points SET battery_wh = 11000, fuel_ml = 16000 - (strftime('%s', ts) - strftime('%s', '2026-12-17T07:57:00Z'))").run();
  assert.ok(tripWithCost(db, trip, 15).litres_used > 1, "in-car fuel drop during the drive counts");

  const { routeModes } = await import("../src/server.ts");
  const at = (s: number) => new Date(t0 + s * 1000).toISOString();
  const seg = (s: number, o: any) => ({ ts: at(s), lat: 0, lon: 0, wh_out: 0, wh_in: 0, ...o });
  const modes = routeModes([
    seg(0, { car_speed_kmh: 50 }),
    seg(5, { car_speed_kmh: 55, wh_out: 30 }), // drawing: battery
    seg(10, { car_speed_kmh: 40, wh_in: 10 }), // charging while slowing: regen
    seg(15, { car_speed_kmh: 45, wh_out: 7.8, wh_in: 22.5 }), // regen then pull away in one interval (real trip 4): regen
    seg(20, { car_speed_kmh: 44, wh_out: 2.95, wh_in: 1.62 }), // light cruising (real trip 4): battery, not petrol
  ]).map((r) => r.mode);
  assert.deepEqual(modes, [null, "battery", "regen", "regen", "battery"]);

  // Engine running: fuel falls ~100 ml every 36 s at motorway speed, battery steady.
  const engine = Array.from({ length: 120 }, (_, i) =>
    seg(i * 5, { lat: i * 0.00125, car_speed_kmh: 100, wh_out: 1, battery_wh: 12000, fuel_ml: 30000 - Math.round((i * 5 * 100) / 36) }),
  );
  const em = routeModes(engine).map((r) => r.mode);
  // Same fuel trace, but the battery fell 0.25 kWh/km over the 1.67 km route: electric, not petrol.
  const evStep = engine.map((p, i) => ({ ...p, lat: i * 0.00014, battery_wh: 11000 - i * 3.5 }));
  assert.ok(!routeModes(evStep).some((r) => r.mode === "petrol"), "battery-only drive isn't petrol");
  assert.ok(em.filter((m) => m === "petrol").length > 90, "most of an engine drive is petrol");

  // EV-only drive with a wobbling gauge and 0 readings at the ends (18 Dec false petrol).
  const wobble = [0, 0, 0, 30000, 29950, 29880, 30020, 29900, 29860, 29990, 30040, 29870, 29900, 29820, 29960, 0];
  const ev = Array.from({ length: 120 }, (_, i) => seg(i * 5, { car_speed_kmh: 50, wh_out: 5, fuel_ml: wobble[i % wobble.length] }));
  ev.push(seg(600, { wh_out: 5, fuel_ml: 0 }));
  assert.ok(!routeModes(ev).some((r) => r.mode === "petrol"), "gauge noise isn't petrol");
  const { fuelBurnedL } = await import("../src/server.ts");
  assert.equal(fuelBurnedL(ev), 0);
  assert.equal(fuelBurnedL([seg(0, { fuel_ml: 30000 }), seg(5, { fuel_ml: 0 })]), null, "0 is no reading, not an empty tank");
  assert.ok(Math.abs(fuelBurnedL(engine)! - 1.6) < 0.1);

  // 18 Dec evening (trip 10): battery at the start, engine on the motorway, the battery shared the
  // work, then battery to the end while the gauge wobbled +/- 0.6 L. 5 s points.
  let lat = 0, wh = 17500, fuel = 60000, ts = 0;
  const evening: any[] = [];
  const drive = (mins: number, kmh: number, kwhPerKm: number, mlPerKm: number, wobble = 0) => {
    for (let k = 0; k < mins * 12; k++) {
      const km = (kmh * 5) / 3600;
      lat += km / 111.2;
      wh -= kwhPerKm * km * 1000;
      fuel -= mlPerKm * km;
      evening.push(seg(ts, { lat, car_speed_kmh: kmh, wh_out: 10, wh_in: 2, battery_wh: Math.round(wh / 18) * 18,
        fuel_ml: Math.round((fuel + (wobble && (k % 60 < 30 ? wobble : 0))) / 200) * 200 }));
      ts += 5;
    }
  };
  drive(10, 25, 0.23, 0); // battery
  drive(50, 110, 0.03, 60); // engine
  drive(30, 80, 0.1, 40); // mixed
  drive(25, 60, 0.25, 0, 600); // battery, gauge wobbling
  const ev10 = routeModes(evening).map((r) => r.mode);
  const share = (from: number, to: number, m: string) => ev10.slice(from * 12, to * 12).filter((x) => x === m).length / ((to - from) * 12);
  assert.ok(share(1, 9, "battery") > 0.9, "start on battery");
  assert.ok(share(12, 58, "petrol") > 0.9, "motorway on petrol");
  assert.ok(share(62, 88, "mixed") > 0.9, "shared stretch is mixed");
  assert.ok(share(92, 115, "battery") > 0.9, "end on battery despite the gauge wobble");
});

test("dated tariff in the database overrides .env from its start date", async () => {
  const { car, db, run } = setup();
  db.prepare("INSERT INTO tariffs(valid_from, spec) VALUES('2026-12-15', '00:30-05:30=5;default=40')").run();
  car.status = "CHARGING";
  await run(3600, (el) => {
    if (el % 300 === 0) car.soc += 1;
  });
  car.connected = false;
  await run(120);
  const rates = (db.prepare("SELECT band, rate_p FROM charge_bands ORDER BY band").all() as any[]).map((b) => `${b.band}@${b.rate_p}`);
  // 00:00-01:00 local spans both bands; both rates must come from the DB tariff, not .env (8.5/27).
  assert.deepEqual(rates, ["00:30-05:30@5", "default@40"]);
});
