// Calls every read endpoint we care about once and saves the raw responses.
//   npm run probe            one snapshot
//   npm run probe -- --watch [--interval 30]
//                            snapshot location/energy/fuel/engine/odometer every N seconds (default 30)
//                            (run it during a drive or a charge to see how fresh the data is).
//                            Each snapshot is 5 API calls; the daily limit is 10,000.

import { mkdirSync, writeFileSync } from "node:fs";
import { VolvoClient, loadConfig } from "../src/volvo.ts";

const CV = "/connected-vehicle/v2/vehicles";

const FULL: Record<string, (vin: string) => string> = {
  details: (v) => `${CV}/${v}`,
  engineStatus: (v) => `${CV}/${v}/engine-status`,
  fuel: (v) => `${CV}/${v}/fuel`,
  odometer: (v) => `${CV}/${v}/odometer`,
  statistics: (v) => `${CV}/${v}/statistics`,
  diagnostics: (v) => `${CV}/${v}/diagnostics`,
  energyCapabilities: (v) => `/energy/v2/vehicles/${v}/capabilities`,
  energyState: (v) => `/energy/v2/vehicles/${v}/state`,
  location: (v) => `/location/v1/vehicles/${v}/location`,
};
const WATCH = ["engineStatus", "fuel", "energyState", "location", "odometer"];

const cfg = loadConfig();
const client = new VolvoClient(cfg);
const watch = process.argv.includes("--watch");
const iArg = process.argv.indexOf("--interval");
const intervalSec = iArg > 0 ? Number(process.argv[iArg + 1]) : 30;
if (!(intervalSec >= 10)) throw new Error("--interval must be at least 10 seconds");

const vins = await client.vins();
console.log(`Vehicles on this account: ${vins.length}`);
const vin = cfg.vin ?? vins[0];
if (!vin) throw new Error("No vehicles found on this Volvo ID.");
console.log(`Using VIN ending ...${vin.slice(-6)}`);

mkdirSync("data", { recursive: true });

// Pull out the most interesting values so the console output is readable.
function summarise(name: string, body: any): string {
  const d = body?.data ?? body;
  const pick = (o: any, ...ks: string[]) =>
    ks
      .filter((k) => o?.[k] !== undefined)
      .map((k) => `${k}=${JSON.stringify(o[k]?.value ?? o[k])}${o[k]?.unit ? " " + o[k].unit : ""}${o[k]?.timestamp ? " @" + o[k].timestamp : ""}`)
      .join(", ");
  switch (name) {
    case "location":
      return `${JSON.stringify(d?.geometry?.coordinates)} @${d?.properties?.timestamp} heading=${d?.properties?.heading}`;
    case "details":
      return `${d?.descriptions?.model} ${d?.modelYear} ${d?.fuelType}, battery ${d?.batteryCapacityKWH ?? "?"} kWh`;
    default:
      return typeof d === "object" ? pick(d, ...Object.keys(d ?? {})).slice(0, 600) : String(d).slice(0, 200);
  }
}

async function snapshot(names: string[]) {
  const out: Record<string, any> = { takenAt: new Date().toISOString() };
  for (const name of names) {
    try {
      const r = await client.get(FULL[name](vin));
      out[name] = r;
      const tag = r.status === 200 ? "ok " : `${r.status}`;
      console.log(`  [${tag}] ${name}: ${r.status === 200 ? summarise(name, r.body) : JSON.stringify(r.body).slice(0, 200)}`);
    } catch (e) {
      out[name] = { error: String(e) };
      console.log(`  [err] ${name}: ${e}`);
    }
  }
  return out;
}

if (!watch) {
  const snap = await snapshot(Object.keys(FULL));
  const file = `data/probe-${snap.takenAt.replace(/[:.]/g, "-")}.json`;
  // Raw responses include your VIN and position: data/ is git-ignored.
  writeFileSync(file, JSON.stringify(snap, null, 2));
  console.log(`\nRaw responses saved to ${file}`);
} else {
  const file = `data/watch-${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl`;
  console.log(`Watching every ${intervalSec}s (Ctrl+C to stop). Writing ${file}`);
  for (;;) {
    console.log(`\n${new Date().toLocaleTimeString()}`);
    const snap = await snapshot(WATCH);
    writeFileSync(file, JSON.stringify(snap) + "\n", { flag: "a" });
    await new Promise((r) => setTimeout(r, intervalSec * 1000));
  }
}
