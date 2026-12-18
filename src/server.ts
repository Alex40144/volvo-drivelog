// HTTP server: the in-car app's upload endpoint, the dashboard's JSON API, and
// the built dashboard (web/dist) as static files.
//
// Auth:
//   POST /api/points           Bearer INGEST_TOKEN (the in-car app)
//   everything else under /api  session cookie from POST /api/login {password}
//   static files                public (they contain no data)

import { createHmac, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import { extname, join, normalize, resolve } from "node:path";
import type { Db } from "./db.ts";
import { storePoints } from "./ingest.ts";
import { distanceM } from "./logger.ts";
import { parseTariff } from "./tariff.ts";

export type ServerOptions = {
  port: number;
  host: string;
  ingestToken?: string;
  dashboardPassword?: string;
  staticDir?: string;
  secureCookies?: boolean;
  usableKwh?: number;
  log?: (m: string) => void;
};

class HttpError extends Error {
  status: number;
  constructor(status: number, msg: string) {
    super(msg);
    this.status = status;
  }
}

const MAX_BODY = 5 * 1024 * 1024;
const SESSION_DAYS = 365;
const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

async function readBody(req: IncomingMessage): Promise<any> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_BODY) throw new HttpError(413, "body too large");
    chunks.push(c as Buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    throw new HttpError(400, "invalid JSON");
  }
}

function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers });
  res.end(JSON.stringify(body));
}

/** ISO range from ?from=&to= (dates or datetimes). Defaults to everything. */
function range(q: URLSearchParams): { from: string; to: string } {
  const from = q.get("from") ? new Date(q.get("from")!).toISOString() : "0000";
  const to = q.get("to") ? new Date(q.get("to")!).toISOString() : "9999";
  return { from, to };
}

const toPence = (gbp: unknown) => {
  const n = Number(gbp);
  if (!Number.isFinite(n) || n < 0 || n > 10000) throw new HttpError(400, "cost must be a number of pounds");
  return Math.round(n * 100);
};

// ---- queries ---------------------------------------------------------------

export function summary(db: Db, from: string, to: string) {
  const trips = db
    .prepare(
      `SELECT count(*) n, coalesce(sum(end_odo_km - start_odo_km), 0) km
       FROM trips WHERE start_ts >= ? AND start_ts < ? AND end_odo_km IS NOT NULL AND start_odo_km IS NOT NULL`,
    )
    .get(from, to) as any;
  const elec = db
    .prepare(
      `SELECT coalesce(sum(kwh_wall), 0) kwh, coalesce(sum(cost_p), 0) cost_p,
              coalesce(sum(CASE WHEN is_home = 1 THEN kwh_wall END), 0) home_kwh,
              coalesce(sum(CASE WHEN is_home = 1 THEN cost_p END), 0) home_cost_p,
              sum(needs_cost) pending, count(*) n
       FROM charges WHERE start_ts >= ? AND start_ts < ?`,
    )
    .get(from, to) as any;
  const fuel = db
    .prepare(
      `SELECT coalesce(sum(litres), 0) litres, coalesce(sum(cost_p), 0) cost_p, sum(needs_cost) pending, count(*) n
       FROM refuels WHERE ts >= ? AND ts < ?`,
    )
    .get(from, to) as any;
  const miles = trips.km / 1.609344;
  const total = elec.cost_p + fuel.cost_p;
  return {
    trips: trips.n,
    km: trips.km,
    miles,
    electricity: { kwh: elec.kwh, costP: elec.cost_p, homeKwh: elec.home_kwh, homeCostP: elec.home_cost_p, sessions: elec.n, pending: elec.pending ?? 0 },
    fuel: { litres: fuel.litres, costP: fuel.cost_p, refuels: fuel.n, pending: fuel.pending ?? 0 },
    totalCostP: total,
    costPerMileP: miles > 0 ? total / miles : null,
  };
}

export function monthly(db: Db) {
  return db
    .prepare(
      `WITH months AS (
         SELECT substr(start_ts, 1, 7) m FROM trips UNION SELECT substr(start_ts, 1, 7) FROM charges
         UNION SELECT substr(ts, 1, 7) FROM refuels)
       SELECT m AS month,
         (SELECT coalesce(sum(end_odo_km - start_odo_km), 0) FROM trips WHERE substr(start_ts,1,7) = m AND end_odo_km IS NOT NULL) km,
         (SELECT coalesce(sum(kwh_wall), 0) FROM charges WHERE substr(start_ts,1,7) = m) kwh,
         (SELECT coalesce(sum(cost_p), 0) FROM charges WHERE substr(start_ts,1,7) = m) elecCostP,
         (SELECT coalesce(sum(litres), 0) FROM refuels WHERE substr(ts,1,7) = m) litres,
         (SELECT coalesce(sum(cost_p), 0) FROM refuels WHERE substr(ts,1,7) = m) fuelCostP,
         (SELECT count(*) FROM charges WHERE substr(start_ts,1,7) = m AND needs_cost = 1)
           + (SELECT count(*) FROM refuels WHERE substr(ts,1,7) = m AND needs_cost = 1) pending
       FROM months WHERE m IS NOT NULL ORDER BY m DESC`,
    )
    .all();
}

export function heat(db: Db, from: string, to: string) {
  const route = db
    .prepare("SELECT round(lat, 5) lat, round(lon, 5) lon FROM gps_points WHERE ts >= ? AND ts < ? ORDER BY ts LIMIT 300000")
    .all(from, to) as any[];
  const parked = db
    .prepare("SELECT round(lat, 5) lat, round(lon, 5) lon FROM positions WHERE ts >= ? AND ts < ?")
    .all(from, to) as any[];
  return { route: route.map((p) => [p.lat, p.lon]), parked: parked.map((p) => [p.lat, p.lon]) };
}

// ---- server ----------------------------------------------------------------

// Price the energy a trip used at what it cost to put in: the average p per battery kWh of the
// last few costed charges before the trip, and the average p/L of the last few costed refuels.
// Falls back to the earliest costed ones after it (e.g. the first trips before any charge was costed).
function unitPrice(db: Db, sql: string, at: string): number | null {
  const before = db.prepare(sql.replace("{cmp}", "<= ?").replace("{ord}", "DESC")).get(at) as any;
  if (before?.qty > 0) return before.cost / before.qty;
  const after = db.prepare(sql.replace("{cmp}", "> ?").replace("{ord}", "ASC")).get(at) as any;
  return after?.qty > 0 ? after.cost / after.qty : null;
}
const ELEC_PRICE = `SELECT sum(cost_p) cost, sum(kwh_battery) qty FROM (
  SELECT cost_p, kwh_battery FROM charges WHERE cost_p IS NOT NULL AND kwh_battery > 0 AND start_ts {cmp} ORDER BY start_ts {ord} LIMIT 5)`;
const FUEL_PRICE = `SELECT sum(cost_p) cost, sum(litres) qty FROM (
  SELECT cost_p, litres FROM refuels WHERE cost_p IS NOT NULL AND litres > 0 AND ts {cmp} ORDER BY ts {ord} LIMIT 3)`;

/**
 * GPS window of a trip. The logger notices a trip up to a poll interval after the car starts,
 * so look back up to 10 minutes, but not into the previous trip.
 */
export function tripWindow(db: Db, t: { start_ts: string; end_ts: string | null }): [string, string] {
  const prev = db.prepare("SELECT max(end_ts) e FROM trips WHERE end_ts <= ?").get(t.start_ts) as any;
  let from = new Date(Date.parse(t.start_ts) - 10 * 60_000).toISOString();
  if (prev?.e && prev.e > from) from = prev.e;
  return [from, t.end_ts ?? "9999"];
}

/** Battery energy from the in-car app's power readings: drawn, regenerated and net (kWh). */
function tripEnergy(db: Db, from: string, to: string) {
  const r = db
    .prepare(
      `SELECT count(wh_out) n, sum(wh_out) out_wh, sum(wh_in) in_wh,
         (SELECT battery_wh FROM gps_points WHERE ts > ? AND ts <= ? AND battery_wh IS NOT NULL ORDER BY ts LIMIT 1) first_wh,
         (SELECT battery_wh FROM gps_points WHERE ts > ? AND ts <= ? AND battery_wh IS NOT NULL ORDER BY ts DESC LIMIT 1) last_wh
       FROM gps_points WHERE ts > ? AND ts <= ?`,
    )
    .get(from, to, from, to, from, to) as any;
  if (!r.n) return null;
  // The battery's own level is the better net figure: the power readings only sample the flow and
  // miss some of it (about a fifth on the first drive). Fall back to them when the level is missing.
  const levelDrop = r.first_wh != null && r.last_wh != null ? (r.first_wh - r.last_wh) / 1000 : null;
  return {
    used_kwh: r.out_wh / 1000,
    regen_kwh: r.in_wh / 1000,
    net_kwh: levelDrop ?? (r.out_wh - r.in_wh) / 1000,
    battery_start_kwh: r.first_wh != null ? r.first_wh / 1000 : null,
    battery_end_kwh: r.last_wh != null ? r.last_wh / 1000 : null,
  };
}

export function tripWithCost(db: Db, t: any, usableKwh: number) {
  const km = t.end_odo_km != null && t.start_odo_km != null ? t.end_odo_km - t.start_odo_km : null;
  const win = tripWindow(db, t);
  // Prefer the in-car fuel reading taken during the drive. The Volvo API figures come from either
  // side of the trip, so a gauge change while parked (seen 16 Dec: 19.4 -> 16.0 L at the shop)
  // would otherwise count as petrol burned.
  const fuelPts = db
    .prepare("SELECT ts, fuel_ml FROM gps_points WHERE ts > ? AND ts <= ? AND fuel_ml > 0 ORDER BY ts")
    .all(...win) as { ts: string; fuel_ml: number }[];
  const carLitres = fuelBurnedL(fuelPts);
  const energy = tripEnergy(db, ...win);
  const litres = batteryOnly(energy?.net_kwh, km)
    ? 0
    : carLitres != null
      ? carLitres
      : t.end_fuel_l != null && t.start_fuel_l != null
        ? t.start_fuel_l - t.end_fuel_l >= FUEL_MIN_TRIP_ML / 1000
          ? t.start_fuel_l - t.end_fuel_l
          : 0
        : null;
  const socKwh = t.end_soc != null && t.start_soc != null ? (Math.max(0, t.start_soc - t.end_soc) / 100) * usableKwh : null;
  // Prefer the car's own power readings; fall back to the Volvo API's battery % change.
  const kwh = energy ? Math.max(0, energy.net_kwh) : socKwh;
  const at = t.end_ts ?? t.start_ts;
  const pKwh = kwh ? unitPrice(db, ELEC_PRICE, at) : null;
  const pL = litres ? unitPrice(db, FUEL_PRICE, at) : null;
  const elec = kwh ? (pKwh != null ? kwh * pKwh : null) : 0;
  const fuel = litres ? (pL != null ? litres * pL : null) : 0;
  const known = (elec ?? 0) + (fuel ?? 0);
  return {
    ...t,
    km,
    litres_used: litres,
    kwh_used: kwh,
    kwh_source: energy ? "car" : socKwh != null ? "soc" : null,
    energy,
    elec_cost_p: elec,
    fuel_cost_p: fuel,
    p_per_kwh: pKwh,
    p_per_litre: pL,
    cost_p: elec == null && fuel == null ? null : known,
    // true when some energy used has no price yet (e.g. petrol before the first refuel has a cost)
    cost_partial: elec == null || fuel == null,
  };
}

export type RoutePoint = { lat: number; lon: number; mode: "regen" | "battery" | "mixed" | "petrol" | null };

// The in-car FUEL_LEVEL reading wobbles while driving (fuel sloshing, and the sender settling after
// the car wakes) and can read 0 around ignition on/off, so a raw drop between two readings doesn't
// mean the engine ran. 18 Dec: an electric-only morning drive was reported as using petrol.
// Readings are smoothed over about a minute, and petrol only counts once the smoothed level has
// fallen by a real amount.
const FUEL_SMOOTH_MS = 30_000; // median of readings within +/- this of each point
export const FUEL_MIN_TRIP_ML = 300; // smallest drop over a trip that counts as petrol burned
// The gauge also makes clean multi-litre steps with the engine off (18 Dec: 20.6 -> 17.2 L in one
// reading mid-drive on battery, and +/- 2-4 L between parks), so the fuel reading is only trusted
// when the battery says the engine must have helped. Electric-only driving here takes ~0.2-0.3 kWh/km
// from the battery; with the engine driving, the battery hardly falls.
export const EV_ONLY_KWH_PER_KM = 0.15;

/** True when the battery alone covers the distance, so any fuel-gauge drop is noise. */
export function batteryOnly(netKwh: number | null | undefined, km: number | null | undefined): boolean {
  return netKwh != null && km != null && km > 0.5 && netKwh / km >= EV_ONLY_KWH_PER_KM;
}

/** Net battery kWh and GPS km over a run of points, for batteryOnly(). */
function pointsEnergy(pts: any[]): { kwh: number | null; km: number } {
  const b = pts.filter((p) => p.battery_wh != null);
  let m = 0;
  for (let i = 1; i < pts.length; i++) m += distanceM(pts[i - 1], pts[i]);
  return { kwh: b.length >= 2 ? (b[0].battery_wh - b[b.length - 1].battery_wh) / 1000 : null, km: m / 1000 };
}

/** Smoothed fuel level (ml) per point, or null where the car gave no usable reading. */
export function smoothFuel(pts: { ts: string; fuel_ml?: number | null }[]): (number | null)[] {
  const ok = pts
    .map((p, i) => ({ i, t: Date.parse(p.ts), ml: p.fuel_ml }))
    .filter((r): r is { i: number; t: number; ml: number } => r.ml != null && r.ml > 0 && !Number.isNaN(r.t));
  const out: (number | null)[] = pts.map(() => null);
  let lo = 0;
  let hi = 0;
  for (const r of ok) {
    while (ok[lo].t < r.t - FUEL_SMOOTH_MS) lo++;
    while (hi < ok.length && ok[hi].t <= r.t + FUEL_SMOOTH_MS) hi++;
    const w = ok.slice(lo, hi).map((x) => x.ml).sort((a, b) => a - b);
    out[r.i] = w.length % 2 ? w[(w.length - 1) / 2] : (w[w.length / 2 - 1] + w[w.length / 2]) / 2;
  }
  return out;
}

/** Litres of petrol burned over these in-car readings (0 below the noise floor), or null if too few. */
export function fuelBurnedL(pts: { ts: string; fuel_ml?: number | null }[]): number | null {
  const s = smoothFuel(pts).filter((v): v is number => v != null);
  if (s.length < 2) return null;
  const drop = s[0] - s[s.length - 1];
  return drop >= FUEL_MIN_TRIP_ML ? drop / 1000 : 0;
}

// Route colouring. The fuel gauge falls in 0.2 L steps every 2-3 km under the engine and also jumps
// and wobbles by 1-2 L on its own (18 Dec evening drive), so it can't say *where* petrol was used.
// The battery can: on battery this car takes 0.15-0.3 kWh/km, under the engine 0.02-0.05 (it even
// tops the battery up), and in between when the two share the work.
const ROUTE_WINDOW_MS = 75_000; // battery use per km is judged over +/- this around each point
const ROUTE_MIN_KM = 0.3; // too little distance in the window to judge (stopped, queueing)
export const ENGINE_KWH_PER_KM = 0.06; // below this the engine is doing the driving

/**
 * What powered the car between each GPS point and the one before it, from the in-car app's readings.
 * On a trip where petrol was used (fuel fell and the battery didn't cover the distance), each point
 * is judged by the battery's use per km over about two and a half minutes around it: petrol below
 * ENGINE_KWH_PER_KM, battery from EV_ONLY_KWH_PER_KM, mixed in between. Otherwise it's battery, or
 * regen where more went into the battery than came out.
 */
export function routeModes(pts: any[]): RoutePoint[] {
  const e = pointsEnergy(pts);
  const usedPetrol = !batteryOnly(e.kwh, e.km) && !!fuelBurnedL(pts);
  const engine: (RoutePoint["mode"] | undefined)[] = new Array(pts.length).fill(undefined);
  if (usedPetrol) {
    // cumulative distance (km) at each point, and points with a battery level
    const cum = [0];
    for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + distanceM(pts[i - 1], pts[i]) / 1000);
    const t = pts.map((p) => Date.parse(p.ts));
    const bat = pts.map((p, i) => ({ i, wh: p.battery_wh as number | null })).filter((b) => b.wh != null);
    let lo = 0;
    let hi = 0;
    let last: RoutePoint["mode"] | undefined;
    for (let i = 0; i < pts.length; i++) {
      while (lo < bat.length - 1 && t[bat[lo].i] < t[i] - ROUTE_WINDOW_MS) lo++;
      while (hi < bat.length - 1 && t[bat[hi + 1].i] <= t[i] + ROUTE_WINDOW_MS) hi++;
      const a = bat[lo];
      const z = bat[hi];
      const km = a && z ? cum[z.i] - cum[a.i] : 0;
      if (km >= ROUTE_MIN_KM) {
        const rate = (a.wh! - z.wh!) / 1000 / km;
        last = rate >= EV_ONLY_KWH_PER_KM ? "battery" : rate < ENGINE_KWH_PER_KM ? "petrol" : "mixed";
      }
      engine[i] = last;
    }
    // stretches before the first judgeable window take its mode
    const first = engine.find((m) => m != null);
    for (let i = 0; i < pts.length && engine[i] == null; i++) engine[i] = first;
  }
  return pts.map((p, i) => {
    const prev = pts[i - 1];
    const base = { lat: p.lat, lon: p.lon };
    if (!prev || p.wh_out == null || p.wh_in == null) return { ...base, mode: null };
    const hours = (Date.parse(p.ts) - Date.parse(prev.ts)) / 3.6e6;
    if (hours <= 0 || hours > 0.25) return { ...base, mode: null };
    const m = engine[i];
    if (m === "petrol" || m === "mixed") return { ...base, mode: m };
    return { ...base, mode: p.wh_in > p.wh_out ? "regen" : "battery" };
  });
}

export function startServer(db: Db, opts: ServerOptions): Server {
  const log = opts.log ?? ((m) => console.log(`${new Date().toISOString()} ${m}`));
  const staticRoot = opts.staticDir && existsSync(opts.staticDir) ? resolve(opts.staticDir) : undefined;
  const sessionKey = opts.dashboardPassword
    ? createHmac("sha256", "drivelog-session").update(opts.dashboardPassword).digest()
    : undefined;

  const sign = (exp: number) => createHmac("sha256", sessionKey!).update(String(exp)).digest("base64url");
  const makeCookie = () => {
    const exp = Date.now() + SESSION_DAYS * 864e5;
    const secure = opts.secureCookies === false ? "" : "; Secure";
    return `dl_session=${exp}.${sign(exp)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}${secure}`;
  };
  const authed = (req: IncomingMessage) => {
    if (!sessionKey) return false;
    const m = (req.headers.cookie ?? "").match(/(?:^|;\s*)dl_session=(\d+)\.([\w-]+)/);
    return !!m && Number(m[1]) > Date.now() && safeEqual(m[2], sign(Number(m[1])));
  };

  async function api(req: IncomingMessage, res: ServerResponse, path: string, q: URLSearchParams) {
    const method = req.method ?? "GET";

    if (method === "GET" && path === "/api/health") {
      const r = db.prepare("SELECT count(*) n, max(ts) last FROM gps_points").get() as any;
      return json(res, 200, { ok: true, points: r.n, lastPoint: r.last });
    }

    const carAuthed = () =>
      !!opts.ingestToken && safeEqual((req.headers.authorization ?? "").replace(/^Bearer\s+/i, ""), opts.ingestToken);

    if (method === "POST" && path === "/api/cardata") {
      if (!carAuthed()) throw new HttpError(401, "unauthorized");
      const body = await readBody(req);
      if (!Array.isArray(body.items)) throw new HttpError(400, "expected { items: [...] }");
      const ts = new Date(Number.isFinite(body.t) ? body.t : Date.now()).toISOString();
      db.prepare("INSERT INTO car_snapshots(ts, json) VALUES(?, ?)").run(ts, JSON.stringify(body.items));
      db.prepare("DELETE FROM car_snapshots WHERE id NOT IN (SELECT id FROM car_snapshots ORDER BY id DESC LIMIT 500)").run();
      log(`car data snapshot: ${body.items.filter((i: any) => i?.available).length} of ${body.items.length} readable`);
      return json(res, 200, { ok: true });
    }

    if (method === "POST" && path === "/api/crash") {
      if (!carAuthed()) throw new HttpError(401, "unauthorized");
      const body = await readBody(req);
      const text = String(body.text ?? "").slice(0, 20000);
      db.prepare("INSERT INTO kv(key, value) VALUES('last_app_crash', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .run(JSON.stringify({ at: new Date().toISOString(), text }));
      log(`in-car app crash report:\n${text}`);
      return json(res, 200, { ok: true });
    }

    if (method === "POST" && path === "/api/points") {
      if (!carAuthed()) throw new HttpError(401, "unauthorized");
      const result = storePoints(db, await readBody(req));
      log(`ingest: ${result.stored} new of ${result.accepted} points`);
      return json(res, 200, result);
    }

    if (method === "POST" && path === "/api/login") {
      const { password } = await readBody(req);
      if (!opts.dashboardPassword) throw new HttpError(503, "DASHBOARD_PASSWORD is not set on the server");
      if (typeof password !== "string" || !safeEqual(password, opts.dashboardPassword)) {
        await new Promise((r) => setTimeout(r, 1000)); // slow down guessing
        throw new HttpError(401, "wrong password");
      }
      return json(res, 200, { ok: true }, { "Set-Cookie": makeCookie() });
    }
    if (method === "POST" && path === "/api/logout") {
      return json(res, 200, { ok: true }, { "Set-Cookie": "dl_session=; Path=/; Max-Age=0" });
    }
    if (method === "GET" && path === "/api/me") return json(res, 200, { authed: authed(req) });

    if (!authed(req)) throw new HttpError(401, "log in first");
    const { from, to } = range(q);

    if (method === "GET" && path === "/api/summary") return json(res, 200, summary(db, from, to));
    if (method === "GET" && path === "/api/cardata") {
      const rows = db.prepare("SELECT ts, json FROM car_snapshots ORDER BY id DESC LIMIT ?").all(Math.min(Number(q.get("limit") ?? 1), 50)) as any[];
      return json(res, 200, rows.map((r) => ({ ts: r.ts, items: JSON.parse(r.json) })));
    }
    if (method === "GET" && path === "/api/monthly") return json(res, 200, monthly(db));
    if (method === "GET" && path === "/api/heat") return json(res, 200, heat(db, from, to));

    if (method === "GET" && path === "/api/trips") {
      const trips = db
        .prepare(
          `SELECT t.*, (SELECT count(*) FROM gps_points g WHERE g.ts > strftime('%Y-%m-%dT%H:%M:%fZ', t.start_ts, '-10 minutes') AND g.ts <= coalesce(t.end_ts, '9999')) points
           FROM trips t WHERE start_ts >= ? AND start_ts < ? ORDER BY start_ts DESC LIMIT 200`,
        )
        .all(from, to) as any[];
      return json(res, 200, trips.map((t) => tripWithCost(db, t, opts.usableKwh ?? 15)));
    }
    const routeMatch = path.match(/^\/api\/trips\/(\d+)\/route$/);
    if (method === "GET" && routeMatch) {
      const t = db.prepare("SELECT start_ts, end_ts FROM trips WHERE id = ?").get(Number(routeMatch[1])) as any;
      if (!t) throw new HttpError(404, "no such trip");
      const [wFrom, wTo] = tripWindow(db, t);
      const pts = db
        .prepare("SELECT ts, lat, lon, speed_ms, wh_out, wh_in, battery_wh, car_speed_kmh, fuel_ml FROM gps_points WHERE ts > ? AND ts <= ? ORDER BY ts")
        .all(wFrom, wTo) as any[];
      return json(res, 200, routeModes(pts));
    }
    if (method === "GET" && path === "/api/charges") {
      const rows = db.prepare("SELECT * FROM charges WHERE start_ts >= ? AND start_ts < ? ORDER BY start_ts DESC LIMIT 200").all(from, to) as any[];
      const bands = db.prepare("SELECT band, rate_p, kwh_wall FROM charge_bands WHERE charge_id = ?");
      return json(res, 200, rows.map((c) => ({ ...c, bands: bands.all(c.id) })));
    }
    if (method === "GET" && path === "/api/refuels") {
      return json(res, 200, db.prepare("SELECT * FROM refuels WHERE ts >= ? AND ts < ? ORDER BY ts DESC LIMIT 200").all(from, to));
    }
    if (method === "GET" && path === "/api/pending") {
      return json(res, 200, {
        charges: db.prepare("SELECT * FROM charges WHERE needs_cost = 1 AND end_ts IS NOT NULL ORDER BY start_ts DESC").all(),
        refuels: db.prepare("SELECT * FROM refuels WHERE needs_cost = 1 ORDER BY ts DESC").all(),
      });
    }

    let m = path.match(/^\/api\/charges\/(\d+)\/cost$/);
    if (method === "POST" && m) {
      const body = await readBody(req);
      const r = db.prepare("UPDATE charges SET cost_p = ?, cost_source = 'manual', needs_cost = 0 WHERE id = ?").run(toPence(body.costGbp), Number(m[1]));
      if (!r.changes) throw new HttpError(404, "no such charge");
      return json(res, 200, { ok: true });
    }
    m = path.match(/^\/api\/refuels\/(\d+)\/cost$/);
    if (method === "POST" && m) {
      const body = await readBody(req);
      const litres = body.litres === undefined || body.litres === null || body.litres === "" ? null : Number(body.litres);
      if (litres !== null && !(litres > 0 && litres < 200)) throw new HttpError(400, "litres must be between 0 and 200");
      const r = db
        .prepare("UPDATE refuels SET cost_p = ?, litres = coalesce(?, litres), needs_cost = 0 WHERE id = ?")
        .run(toPence(body.costGbp), litres, Number(m[1]));
      if (!r.changes) throw new HttpError(404, "no such refuel");
      return json(res, 200, { ok: true });
    }
    m = path.match(/^\/api\/refuels\/(\d+)$/);
    if (method === "DELETE" && m) {
      db.prepare("DELETE FROM refuels WHERE id = ?").run(Number(m[1])); // false positive (sensor noise)
      return json(res, 200, { ok: true });
    }

    if (method === "GET" && path === "/api/tariffs") {
      return json(res, 200, db.prepare("SELECT * FROM tariffs ORDER BY valid_from DESC, id DESC").all());
    }
    if (method === "POST" && path === "/api/tariffs") {
      const b = await readBody(req);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(b.validFrom))) throw new HttpError(400, "validFrom must be YYYY-MM-DD");
      try {
        parseTariff(String(b.spec));
      } catch (e) {
        throw new HttpError(400, String((e as Error).message));
      }
      const standing = b.standingP === undefined || b.standingP === "" ? null : Number(b.standingP);
      const r = db
        .prepare("INSERT INTO tariffs(valid_from, spec, standing_p, name) VALUES(?, ?, ?, ?)")
        .run(b.validFrom, String(b.spec), standing, b.name ? String(b.name).slice(0, 80) : null);
      return json(res, 200, { id: Number(r.lastInsertRowid) });
    }
    m = path.match(/^\/api\/tariffs\/(\d+)$/);
    if (method === "DELETE" && m) {
      db.prepare("DELETE FROM tariffs WHERE id = ?").run(Number(m[1]));
      return json(res, 200, { ok: true });
    }

    throw new HttpError(404, "not found");
  }

  function serveStatic(res: ServerResponse, path: string) {
    if (!staticRoot) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      return res.end("Dashboard not built. Run: npm run build:web");
    }
    let file = normalize(join(staticRoot, decodeURIComponent(path)));
    if (!file.startsWith(staticRoot)) {
      res.writeHead(403);
      return res.end();
    }
    if (!existsSync(file) || statSync(file).isDirectory()) file = join(staticRoot, "index.html"); // SPA fallback
    const ext = extname(file);
    const immutable = path.startsWith("/assets/");
    res.writeHead(200, {
      "Content-Type": MIME[ext] ?? "application/octet-stream",
      "Cache-Control": immutable ? "public, max-age=31536000, immutable" : "no-cache",
    });
    res.end(readFileSync(file));
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://x");
      if (url.pathname.startsWith("/api/")) return await api(req, res, url.pathname, url.searchParams);
      if (req.method !== "GET" && req.method !== "HEAD") throw new HttpError(405, "method not allowed");
      serveStatic(res, url.pathname);
    } catch (e: any) {
      const status = e instanceof HttpError ? e.status : (e?.status ?? 500);
      if (status >= 500) log(`server error: ${e?.stack ?? e}`);
      json(res, status, { error: String(e?.message ?? e) });
    }
  });
  server.listen(opts.port, opts.host, () => log(`server listening on ${opts.host}:${opts.port}`));
  return server;
}
