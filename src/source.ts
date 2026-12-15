// Typed, normalised readings from the Volvo API. The logger only talks to this
// interface, so tests can swap in a fake car.

import type { VolvoClient } from "./volvo.ts";

export type EngineReading = { running: boolean; ts: string };
export type EnergyReading = {
  soc?: number;
  socTs?: string;
  connected: boolean; // charger plugged in
  charging: boolean; // actively charging right now
  chargingType?: string; // AC / DC
  status?: string; // raw chargingStatus
};
export type LocationReading = { lat: number; lon: number; heading?: number; ts: string };
export type FuelReading = { litres?: number; ts?: string };
export type OdometerReading = { km?: number; ts?: string };

export interface CarSource {
  engine(): Promise<EngineReading>;
  energy(): Promise<EnergyReading>;
  location(): Promise<LocationReading | undefined>;
  fuel(): Promise<FuelReading>;
  odometer(): Promise<OdometerReading>;
}

const tsOf = (f: any): string | undefined => f?.timestamp ?? f?.updatedAt;
const ok = (f: any) => f && (f.status === undefined || f.status === "OK") && f.value !== undefined;

export class VolvoSource implements CarSource {
  private c: VolvoClient;
  private vin: string;

  constructor(client: VolvoClient, vin: string) {
    this.c = client;
    this.vin = vin;
  }

  private async get(path: string): Promise<any> {
    // One retry for transient network errors and 5xx.
    for (let attempt = 0; ; attempt++) {
      try {
        const r = await this.c.get(path);
        if (r.status === 200) return r.body;
        if (r.status >= 500 && attempt === 0) continue;
        throw new Error(`GET ${path.replace(this.vin, "<vin>")} -> ${r.status} ${JSON.stringify(r.body).slice(0, 200)}`);
      } catch (e) {
        if (attempt === 0 && String(e).includes("fetch failed")) {
          await new Promise((r) => setTimeout(r, 3000));
          continue;
        }
        throw e;
      }
    }
  }

  async engine(): Promise<EngineReading> {
    const d = (await this.get(`/connected-vehicle/v2/vehicles/${this.vin}/engine-status`)).data?.engineStatus;
    return { running: d?.value === "RUNNING", ts: tsOf(d) ?? new Date().toISOString() };
  }

  async energy(): Promise<EnergyReading> {
    const b = await this.get(`/energy/v2/vehicles/${this.vin}/state`);
    const soc = b.batteryChargeLevel;
    const status = ok(b.chargingStatus) ? String(b.chargingStatus.value) : undefined;
    return {
      soc: ok(soc) ? Number(soc.value) : undefined,
      socTs: tsOf(soc),
      connected: ok(b.chargerConnectionStatus) && b.chargerConnectionStatus.value === "CONNECTED",
      charging: status === "CHARGING",
      chargingType: ok(b.chargingType) ? String(b.chargingType.value) : undefined,
      status,
    };
  }

  async location(): Promise<LocationReading | undefined> {
    const d = (await this.get(`/location/v1/vehicles/${this.vin}/location`)).data;
    const c = d?.geometry?.coordinates;
    if (!Array.isArray(c) || c.length < 2) return undefined;
    const h = Number(d.properties?.heading);
    return { lon: c[0], lat: c[1], heading: Number.isFinite(h) ? h : undefined, ts: d.properties?.timestamp };
  }

  async fuel(): Promise<FuelReading> {
    const f = (await this.get(`/connected-vehicle/v2/vehicles/${this.vin}/fuel`)).data?.fuelAmount;
    return { litres: f?.value !== undefined ? Number(f.value) : undefined, ts: tsOf(f) };
  }

  async odometer(): Promise<OdometerReading> {
    const o = (await this.get(`/connected-vehicle/v2/vehicles/${this.vin}/odometer`)).data?.odometer;
    return { km: o?.value !== undefined ? Number(o.value) : undefined, ts: tsOf(o) };
  }
}
