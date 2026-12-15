// Time-of-use tariff. Format (pence per kWh, local time):
//   TARIFF="00:30-05:30=8.5;default=27.0"
// Bands may wrap midnight (e.g. 23:30-05:30). The first matching band wins.

export type Band = { name: string; startMin: number; endMin: number; rate: number };
export type Tariff = { bands: Band[]; defaultRate: number; timeZone: string };

function toMin(hhmm: string): number {
  const m = hhmm.match(/^(\d{1,2}):(\d{2})$/);
  if (!m) throw new Error(`Bad time "${hhmm}" in TARIFF`);
  return Number(m[1]) * 60 + Number(m[2]);
}

export function parseTariff(spec: string, timeZone = "Europe/London"): Tariff {
  const bands: Band[] = [];
  let defaultRate = NaN;
  for (const part of spec.split(";").map((s) => s.trim()).filter(Boolean)) {
    const [range, rate] = part.split("=").map((s) => s.trim());
    if (range === "default") {
      defaultRate = Number(rate);
      continue;
    }
    const [a, b] = range.split("-");
    bands.push({ name: range, startMin: toMin(a), endMin: toMin(b), rate: Number(rate) });
  }
  if (!Number.isFinite(defaultRate)) throw new Error('TARIFF needs a "default=<pence>" entry');
  return { bands, defaultRate, timeZone };
}

function localMinutes(date: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
    .formatToParts(date);
  const h = Number(parts.find((p) => p.type === "hour")!.value);
  const m = Number(parts.find((p) => p.type === "minute")!.value);
  return h * 60 + m;
}

/** Which band a moment falls in, and its rate in pence/kWh. */
export function bandAt(t: Tariff, date: Date): { band: string; rate: number } {
  const min = localMinutes(date, t.timeZone);
  for (const b of t.bands) {
    const inside = b.startMin <= b.endMin ? min >= b.startMin && min < b.endMin : min >= b.startMin || min < b.endMin;
    if (inside) return { band: b.name, rate: b.rate };
  }
  return { band: "default", rate: t.defaultRate };
}
