// Storing GPS points uploaded by the in-car app (served by src/server.ts).
//
//   POST /api/points
//   Authorization: Bearer <INGEST_TOKEN>
//   { "device": "v60", "points": [ { "t": 1765782000000, "lat": 51.7, "lon": -2.3,
//       "acc": 4.5, "speed": 13.2, "bearing": 165, "alt": 80 }, ... ] }
//
// Points are de-duplicated on timestamp, so the app can safely re-send a batch
// whose response it never got. Responds { "accepted": n, "stored": m }.
//

import type { Db } from "./db.ts";

const MAX_POINTS = 20000;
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
      // Drop fixes with an impossible clock (the car's GPS sometimes reports 2018 before its first real fix).
      if (t < Date.parse("2024-01-01") || t > Date.now() + 864e5) continue;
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
