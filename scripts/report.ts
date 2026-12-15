// Quick text summary of what the logger has recorded: `npm run report`.

import { openDb } from "../src/db.ts";
import { loadEnv } from "../src/volvo.ts";

loadEnv();
const db = openDb(process.env.DB_PATH || "data/drivelog.db");
const fmtT = (t?: string) => (t ? new Date(t).toLocaleString("en-GB", { timeZone: "Europe/London" }) : "open");
const gbp = (p?: number | null) => (p == null ? "needs cost" : `£${(p / 100).toFixed(2)}`);

console.log("\nTrips");
for (const t of db.prepare(
  `SELECT t.*, (SELECT count(*) FROM positions p WHERE p.trip_id = t.id) n FROM trips t ORDER BY id DESC LIMIT 20`,
).all() as any[]) {
  const km = t.end_odo_km != null && t.start_odo_km != null ? `${(t.end_odo_km - t.start_odo_km).toFixed(0)} km` : "? km";
  const fuel = t.end_fuel_l != null && t.start_fuel_l != null ? `${(t.start_fuel_l - t.end_fuel_l).toFixed(1)} L` : "? L";
  const soc = t.end_soc != null && t.start_soc != null ? `${t.start_soc - t.end_soc}% batt` : "?% batt";
  console.log(`  #${t.id} ${fmtT(t.start_ts)} -> ${fmtT(t.end_ts)}  ${km}, ${fuel}, ${soc}, ${t.n} points`);
}

console.log("\nCharges");
for (const c of db.prepare("SELECT * FROM charges ORDER BY id DESC LIMIT 20").all() as any[]) {
  const where = c.is_home === 1 ? "home" : c.is_home === 0 ? "away" : "unknown";
  console.log(
    `  #${c.id} ${fmtT(c.start_ts)} -> ${fmtT(c.end_ts)}  ${where} ${c.charging_type ?? ""}  ${c.start_soc}% -> ${c.end_soc}%  ` +
      `${c.kwh_wall.toFixed(2)} kWh  ${gbp(c.cost_p)}`,
  );
  for (const b of db.prepare("SELECT * FROM charge_bands WHERE charge_id = ?").all(c.id) as any[]) {
    console.log(`      ${b.band}: ${b.kwh_wall.toFixed(2)} kWh @ ${b.rate_p}p`);
  }
}

console.log("\nRefuels");
for (const r of db.prepare("SELECT * FROM refuels ORDER BY id DESC LIMIT 20").all() as any[]) {
  console.log(`  #${r.id} ${fmtT(r.ts)}  +${r.litres} L  ${gbp(r.cost_p)}`);
}
console.log();
