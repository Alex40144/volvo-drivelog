// The logger's state machine. Each tick() polls the car, updates the database,
// and returns how many seconds to wait before the next tick.
//
//  Driving  (engine running, or the car moved): engine checked every DRIVE_INTERVAL;
//             the parked position is stored when the trip ends (routes come from the in-car app).
//  Parked   : engine + energy every IDLE_INTERVAL, location every few minutes
//             (to catch EV-mode drives the engine flag might miss), fuel now and then.
//  Charging : a session runs from the first CHARGING while plugged in until unplugged. Its end_ts
//             is the last time it was actually charging; unplugged_ts records the unplug.
//             Pauses (IDLE / DONE / NO_POWER) inside it are ignored. Every rise in
//             battery % is turned into kWh and billed to the tariff band it happened in.
//  Refuel   : the fuel level rising by REFUEL_MIN_L or more between readings.

import { type Db, kvGet, kvSet } from "./db.ts";
import type { CarSource, EnergyReading, LocationReading } from "./source.ts";
import { type Tariff, bandAt, parseTariff } from "./tariff.ts";

export type LoggerConfig = {
  driveIntervalSec: number; // 30
  idleIntervalSec: number; // 60
  idleLocationEverySec: number; // 300
  idleFuelEverySec: number; // 900
  stopGraceSec: number; // 180: parked this long before a trip is closed
  moveThresholdM: number; // 150: movement that counts as driving when the engine says stopped
  usableKwh: number; // 15
  chargeLoss: number; // 0.10: fraction of wall energy lost while charging
  refuelMinL: number; // 3
  home?: { lat: number; lon: number; radiusM: number };
  tariff?: Tariff;
};

type Pos = { lat: number; lon: number; ts: string };
type State = {
  tripId?: number;
  chargeId?: number;
  lastPos?: Pos;
  lastSoc?: number;
  lastSocTs?: string;
  lastFuel?: number;
  stillSince?: string; // when we first saw the car stopped during a trip
  lastIdleLocAt?: number;
  lastIdleFuelAt?: number;
};

export function distanceM(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const R = 6371000;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

export class Logger {
  private db: Db;
  private src: CarSource;
  private cfg: LoggerConfig;
  private now: () => Date;
  private log: (msg: string) => void;
  private s: State;

  constructor(db: Db, src: CarSource, cfg: LoggerConfig, opts: { now?: () => Date; log?: (m: string) => void } = {}) {
    this.db = db;
    this.src = src;
    this.cfg = cfg;
    this.now = opts.now ?? (() => new Date());
    this.log = opts.log ?? ((m) => console.log(`${new Date().toISOString()} ${m}`));
    this.s = kvGet<State>(db, "state") ?? {};
    // Bring the running cost of an open home charge up to date (e.g. after an upgrade).
    db.prepare(
      `UPDATE charges SET cost_p = (SELECT coalesce(sum(kwh_wall * rate_p), 0) FROM charge_bands b WHERE b.charge_id = charges.id),
         cost_source = 'tariff'
       WHERE end_ts IS NULL AND is_home = 1`,
    ).run();
  }

  private save() {
    kvSet(this.db, "state", this.s);
  }

  get state(): Readonly<State> {
    return this.s;
  }

  async tick(): Promise<number> {
    try {
      return await this.step();
    } finally {
      this.save();
    }
  }

  private async step(): Promise<number> {
    const nowMs = this.now().getTime();
    const engine = await this.src.engine();

    if (this.s.tripId !== undefined) {
      // Driving. Volvo's location only updates when the car parks, so there's no point
      // polling it here: routes come from the in-car app. Just wait for the engine to stop.
      if (engine.running) {
        this.s.stillSince = undefined;
      } else {
        this.s.stillSince ??= this.now().toISOString();
        if (nowMs - Date.parse(this.s.stillSince) >= this.cfg.stopGraceSec * 1000) await this.endTrip();
      }
      return this.cfg.driveIntervalSec;
    }

    if (engine.running) {
      await this.startTrip();
      return this.cfg.driveIntervalSec;
    }

    // Parked. Occasionally check whether the car moved anyway (EV-mode drive).
    if (nowMs - (this.s.lastIdleLocAt ?? 0) >= this.cfg.idleLocationEverySec * 1000) {
      this.s.lastIdleLocAt = nowMs;
      const loc = await this.src.location();
      if (loc && this.s.lastPos && distanceM(loc, this.s.lastPos) >= this.cfg.moveThresholdM && loc.ts !== this.s.lastPos.ts) {
        this.log(`moved ${Math.round(distanceM(loc, this.s.lastPos))} m while engine reported stopped; starting trip`);
        await this.startTrip();
        this.insertPosition(loc);
        return this.cfg.driveIntervalSec;
      }
      if (loc && !this.s.lastPos) this.s.lastPos = { lat: loc.lat, lon: loc.lon, ts: loc.ts };
    }

    if (nowMs - (this.s.lastIdleFuelAt ?? 0) >= this.cfg.idleFuelEverySec * 1000) {
      this.s.lastIdleFuelAt = nowMs;
      await this.checkFuel();
    }

    await this.handleEnergy(await this.src.energy());
    return this.cfg.idleIntervalSec;
  }

  // ---- trips -------------------------------------------------------------

  private async startTrip() {
    const [odo, energy] = [await this.src.odometer(), await this.src.energy().catch(() => undefined)];
    const fuel = await this.checkFuel();
    if (this.s.chargeId !== undefined) this.closeCharge(); // drove off: charge is over
    const r = this.db
      .prepare("INSERT INTO trips(start_ts, start_odo_km, start_fuel_l, start_soc) VALUES(?, ?, ?, ?)")
      .run(this.now().toISOString(), odo.km ?? null, fuel ?? null, energy?.soc ?? null);
    this.s.tripId = Number(r.lastInsertRowid);
    this.s.stillSince = undefined;
    if (energy?.soc !== undefined) {
      this.s.lastSoc = energy.soc;
      this.s.lastSocTs = energy.socTs;
    }
    this.log(`trip ${this.s.tripId} started`);
  }

  private async endTrip() {
    const id = this.s.tripId!;
    await this.samplePosition(); // where it parked
    const [odo, energy] = [await this.src.odometer(), await this.src.energy().catch(() => undefined)];
    const fuel = await this.checkFuel();
    const lastPosTs = (this.db.prepare("SELECT max(ts) t FROM positions WHERE trip_id = ?").get(id) as any)?.t;
    this.db
      .prepare("UPDATE trips SET end_ts = ?, end_odo_km = ?, end_fuel_l = ?, end_soc = ? WHERE id = ?")
      .run(lastPosTs ?? this.now().toISOString(), odo.km ?? null, fuel ?? null, energy?.soc ?? null, id);
    if (energy?.soc !== undefined) {
      this.s.lastSoc = energy.soc;
      this.s.lastSocTs = energy.socTs;
    }
    this.s.tripId = undefined;
    this.s.stillSince = undefined;
    this.log(`trip ${id} ended`);
  }

  /** Fetch location and store it if it's a new fix. Returns true if the car moved. */
  private async samplePosition(): Promise<boolean> {
    const loc = await this.src.location();
    if (!loc || !loc.ts || loc.ts === this.s.lastPos?.ts) return false;
    // Skip fixes within 20 m of the last one so stops don't pile up on the heatmap.
    const moved = !this.s.lastPos || distanceM(loc, this.s.lastPos) >= 20;
    if (moved) this.insertPosition(loc);
    return moved;
  }

  private insertPosition(loc: LocationReading) {
    this.db
      .prepare("INSERT OR IGNORE INTO positions(trip_id, ts, lat, lon, heading) VALUES(?, ?, ?, ?, ?)")
      .run(this.s.tripId ?? null, loc.ts, loc.lat, loc.lon, loc.heading ?? null);
    this.s.lastPos = { lat: loc.lat, lon: loc.lon, ts: loc.ts };
  }

  // ---- fuel --------------------------------------------------------------

  private async checkFuel(): Promise<number | undefined> {
    const f = await this.src.fuel();
    if (f.litres === undefined) return undefined;
    if (this.s.lastFuel !== undefined && f.litres - this.s.lastFuel >= this.cfg.refuelMinL) {
      const added = Math.round((f.litres - this.s.lastFuel) * 10) / 10;
      this.db
        .prepare("INSERT INTO refuels(ts, litres, lat, lon) VALUES(?, ?, ?, ?)")
        .run(f.ts ?? this.now().toISOString(), added, this.s.lastPos?.lat ?? null, this.s.lastPos?.lon ?? null);
      this.log(`refuel detected: +${added} L`);
    }
    this.s.lastFuel = f.litres;
    return f.litres;
  }

  // ---- charging ----------------------------------------------------------

  private async handleEnergy(e: EnergyReading) {
    if (this.s.chargeId === undefined && e.connected && e.charging) await this.openCharge(e);

    if (this.s.chargeId !== undefined && e.soc !== undefined && e.socTs !== this.s.lastSocTs) {
      const delta = this.s.lastSoc === undefined ? 0 : e.soc - this.s.lastSoc;
      if (delta > 0) {
        const at = e.socTs ? new Date(e.socTs) : this.now();
        this.addEnergy(delta, at);
        this.db
          .prepare("UPDATE charges SET last_charging_ts = max(coalesce(last_charging_ts, ''), ?) WHERE id = ?")
          .run(at.toISOString(), this.s.chargeId);
      }
      this.db.prepare("UPDATE charges SET end_soc = ? WHERE id = ?").run(e.soc, this.s.chargeId);
    }
    if (this.s.chargeId !== undefined && e.connected && e.charging) {
      this.db
        .prepare("UPDATE charges SET last_charging_ts = max(coalesce(last_charging_ts, ''), ?) WHERE id = ?")
        .run(this.now().toISOString(), this.s.chargeId);
    }
    if (e.soc !== undefined) {
      this.s.lastSoc = e.soc;
      this.s.lastSocTs = e.socTs;
    }

    if (this.s.chargeId !== undefined && !e.connected) this.closeCharge();
  }

  private async openCharge(e: EnergyReading) {
    let pos: { lat: number; lon: number } | undefined = this.s.lastPos;
    const loc = await this.src.location().catch(() => undefined);
    if (loc) {
      pos = loc;
      this.s.lastPos = { lat: loc.lat, lon: loc.lon, ts: loc.ts };
    }
    // The % before this reading: any rise in this same reading belongs to the session.
    const startSoc = this.s.lastSoc ?? e.soc;
    const home = this.cfg.home;
    const isHome = home && pos ? (distanceM(pos, home) <= home.radiusM ? 1 : 0) : null;
    const r = this.db
      .prepare("INSERT INTO charges(start_ts, lat, lon, is_home, charging_type, start_soc, end_soc) VALUES(?, ?, ?, ?, ?, ?, ?)")
      .run(this.now().toISOString(), pos?.lat ?? null, pos?.lon ?? null, isHome, e.chargingType ?? null, startSoc ?? null, startSoc ?? null);
    this.s.chargeId = Number(r.lastInsertRowid);
    this.log(`charge ${this.s.chargeId} started (${isHome === 1 ? "home" : isHome === 0 ? "away" : "location unknown"}) at ${startSoc}%`);
  }

  /** Tariff for a moment: the latest dated tariff in the DB, else the one from .env. */
  private tariffAt(at: Date): Tariff | undefined {
    const tz = this.cfg.tariff?.timeZone ?? "Europe/London";
    // YYYY-MM-DD from parts: Alpine's ICU lacks en-CA and would fall back to "MM/DD/YYYY".
    const p = Object.fromEntries(
      new Intl.DateTimeFormat("en-US", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" })
        .formatToParts(at)
        .map((x) => [x.type, x.value]),
    );
    const localDate = `${p.year}-${p.month}-${p.day}`;
    const row = this.db
      .prepare("SELECT spec FROM tariffs WHERE valid_from <= ? ORDER BY valid_from DESC, id DESC LIMIT 1")
      .get(localDate) as { spec: string } | undefined;
    if (row) {
      try {
        return parseTariff(row.spec, tz);
      } catch (e) {
        this.log(`bad tariff in database (${row.spec}): ${e}`);
      }
    }
    return this.cfg.tariff;
  }

  private addEnergy(deltaPct: number, at: Date) {
    const kwhBattery = (deltaPct / 100) * this.cfg.usableKwh;
    const kwhWall = kwhBattery / (1 - this.cfg.chargeLoss);
    const id = this.s.chargeId!;
    this.db.prepare("UPDATE charges SET kwh_battery = kwh_battery + ?, kwh_wall = kwh_wall + ? WHERE id = ?").run(kwhBattery, kwhWall, id);
    const tariff = this.tariffAt(at);
    if (tariff) {
      const { band, rate } = bandAt(tariff, at);
      this.db
        .prepare(
          `INSERT INTO charge_bands(charge_id, band, rate_p, kwh_wall) VALUES(?, ?, ?, ?)
           ON CONFLICT(charge_id, band) DO UPDATE SET kwh_wall = kwh_wall + excluded.kwh_wall`,
        )
        .run(id, band, rate, kwhWall);
    }
    // Home charges show a running cost while still plugged in (finalised on unplug).
    const c = this.db.prepare("SELECT is_home FROM charges WHERE id = ?").get(id) as any;
    if (c?.is_home === 1) {
      const cost = (this.db.prepare("SELECT coalesce(sum(kwh_wall * rate_p), 0) c FROM charge_bands WHERE charge_id = ?").get(id) as any).c;
      this.db.prepare("UPDATE charges SET cost_p = ?, cost_source = 'tariff' WHERE id = ?").run(cost, id);
    }
  }

  private closeCharge() {
    const id = this.s.chargeId!;
    // Charging usually stops (full, or the cheap window ends) long before the cable comes out.
    const unplugged = this.now().toISOString();
    this.db
      .prepare("UPDATE charges SET unplugged_ts = ?, end_ts = coalesce(last_charging_ts, ?) WHERE id = ?")
      .run(unplugged, unplugged, id);
    const c = this.db.prepare("SELECT is_home, kwh_wall FROM charges WHERE id = ?").get(id) as any;
    const hasBands = (this.db.prepare("SELECT count(*) n FROM charge_bands WHERE charge_id = ?").get(id) as any).n > 0;
    if (c.is_home === 1 && (hasBands || c.kwh_wall === 0)) {
      const cost = (this.db.prepare("SELECT coalesce(sum(kwh_wall * rate_p), 0) c FROM charge_bands WHERE charge_id = ?").get(id) as any).c;
      this.db.prepare("UPDATE charges SET cost_p = ?, cost_source = 'tariff', needs_cost = 0 WHERE id = ?").run(cost, id);
      this.log(`charge ${id} ended at home: ${c.kwh_wall.toFixed(2)} kWh, ${(cost / 100).toFixed(2)} GBP`);
    } else {
      this.db.prepare("UPDATE charges SET needs_cost = 1 WHERE id = ?").run(id);
      this.log(`charge ${id} ended away/unknown: ${c.kwh_wall.toFixed(2)} kWh, needs a cost`);
    }
    this.s.chargeId = undefined;
  }
}
