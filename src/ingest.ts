// HTTP endpoint that the in-car app uploads GPS points to.
//
//   POST /api/points
//   Authorization: Bearer <INGEST_TOKEN>
//   { "device": "v60", "points": [ { "t": 1765782000000, "lat": 51.7, "lon": -2.3,
//       "acc": 4.5, "speed": 13.2, "bearing": 165, "alt": 80 }, ... ] }
//
// Points are de-duplicated on timestamp, so the app can safely re-send a batch
// whose response it never got. Responds { "accepted": n, "stored": m }.
//
//   GET /api/health  -> { "ok": true, "points": <count>, "lastPoint": <iso> }

import { timingSafeEqual } from "node:crypto";
import { type IncomingMessage, type Server, createServer } from "node:http";
import type { Db } from "./db.ts";

const MAX_BODY = 5 * 1024 * 1024;
const MAX_POINTS = 20000;

export const GPS_SCHEMA = `
CREATE TABLE IF NOT EXISTS gps_points (
  ts TEXT PRIMARY KEY,          -- ISO time of the fix
  lat REAL NOT NULL, lon REAL NOT NULL,
  accuracy_m REAL, speed_ms REAL, bearing REAL, alt_m REAL,
  device TEXT,
  received_at TEXT NOT NULL
);
`;

function tokenOk(header: string | undefined, token: string): boolean {
  const got = Buffer.from((header ?? "").replace(/^Bearer\s+/i, ""));
  const want = Buffer.from(token);
  return got.length === want.length && timingSafeEqual(got, want);
}

async function readBody(req: IncomingMessage): Promise<string> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_BODY) throw Object.assign(new Error("body too large"), { status: 413 });
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);

export function storePoints(db: Db, body: any): { accepted: number; stored: number } {
  if (!body || !Array.isArray(body.points)) throw Object.assign(new Error("expected { points: [...] }"), { status: 400 });
  if (body.points.length > MAX_POINTS) throw Object.assign(new Error("too many points"), { status: 413 });
  const device = typeof body.device === "string" ? body.device.slice(0, 64) : null;
  const ins = db.prepare(
    `INSERT OR IGNORE INTO gps_points(ts, lat, lon, accuracy_m, speed_ms, bearing, alt_m, device, received_at)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const now = new Date().toISOString();
  let accepted = 0;
  let stored = 0;
  db.exec("BEGIN");
  try {
    for (const p of body.points) {
      const lat = num(p?.lat);
      const lon = num(p?.lon);
      const t = num(p?.t);
      if (lat === null || lon === null || t === null || Math.abs(lat) > 90 || Math.abs(lon) > 180) continue;
      accepted++;
      const r = ins.run(new Date(t).toISOString(), lat, lon, num(p.acc), num(p.speed), num(p.bearing), num(p.alt), device, now);
      stored += Number(r.changes);
    }
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
  return { accepted, stored };
}

export function startIngestServer(db: Db, opts: { port: number; host: string; token: string; log?: (m: string) => void }): Server {
  db.exec(GPS_SCHEMA);
  const log = opts.log ?? ((m) => console.log(`${new Date().toISOString()} ${m}`));
  const send = (res: any, status: number, obj: unknown) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(obj));
  };

  const server = createServer(async (req, res) => {
    try {
      const path = (req.url ?? "/").split("?")[0];
      if (req.method === "GET" && path === "/api/health") {
        const r = db.prepare("SELECT count(*) n, max(ts) last FROM gps_points").get() as any;
        return send(res, 200, { ok: true, points: r.n, lastPoint: r.last });
      }
      if (req.method === "POST" && path === "/api/points") {
        if (!tokenOk(req.headers.authorization, opts.token)) return send(res, 401, { error: "unauthorized" });
        const result = storePoints(db, JSON.parse(await readBody(req)));
        log(`ingest: ${result.stored} new of ${result.accepted} points`);
        return send(res, 200, result);
      }
      send(res, 404, { error: "not found" });
    } catch (e: any) {
      send(res, e?.status ?? (e instanceof SyntaxError ? 400 : 500), { error: String(e?.message ?? e) });
    }
  });
  server.listen(opts.port, opts.host, () => log(`ingest server listening on ${opts.host}:${opts.port}`));
  return server;
}
