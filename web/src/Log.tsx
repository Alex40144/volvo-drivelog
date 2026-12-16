import { Fragment, useEffect, useRef, useState } from "react";
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import { api, gbp, periods, qs, when } from "./api";
import { PeriodPicker } from "./Overview";

type Trip = {
  id: number;
  start_ts: string;
  end_ts: string | null;
  km: number | null;
  kwh_used: number | null;
  litres_used: number | null;
  start_soc: number | null;
  end_soc: number | null;
  points: number;
  cost_p: number | null;
  elec_cost_p: number | null;
  fuel_cost_p: number | null;
  cost_partial: boolean;
};
type Charge = {
  id: number;
  start_ts: string;
  end_ts: string | null;
  unplugged_ts: string | null;
  is_home: number | null;
  start_soc: number | null;
  end_soc: number | null;
  kwh_wall: number;
  cost_p: number | null;
  cost_source: string | null;
  needs_cost: number;
};
type Refuel = { id: number; ts: string; litres: number; cost_p: number | null; needs_cost: number };

const miles = (km: number | null) => (km == null ? "–" : (km / 1.609344).toFixed(1));
const num = (v: number | null, dp = 1) => (v == null ? "–" : v.toFixed(dp));
const time = (iso: string) => new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
function duration(a: string, b: string | null) {
  const mins = Math.round(((b ? Date.parse(b) : Date.now()) - Date.parse(a)) / 60000);
  return mins < 60 ? `${mins} min` : `${Math.floor(mins / 60)} h ${mins % 60} min`;
}
const span = (a: string, b: string | null) => `${when(a)}–${b ? time(b) : "now"}`;
const soc = (a: number | null, b: number | null) => (a == null || b == null ? "–" : `${Math.round(a)}→${Math.round(b)}%`);

function tripCostTitle(t: Trip) {
  const part = (label: string, p: number | null) => `${label} ${p == null ? "no price yet" : gbp(p)}`;
  return `${part("Electric", t.elec_cost_p)} · ${part("Petrol", t.fuel_cost_p)}`;
}

export default function Log() {
  const [period, setPeriod] = useState(0);
  const [trips, setTrips] = useState<Trip[] | null>(null);
  const [charges, setCharges] = useState<Charge[] | null>(null);
  const [refuels, setRefuels] = useState<Refuel[] | null>(null);
  const [open, setOpen] = useState<number | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    const q = qs(periods()[period]);
    const fail = (e: Error) => setError(e.message);
    api<Trip[]>(`/api/trips${q}`).then(setTrips, fail);
    api<Charge[]>(`/api/charges${q}`).then(setCharges, fail);
    api<Refuel[]>(`/api/refuels${q}`).then(setRefuels, fail);
  }, [period]);

  return (
    <>
      <PeriodPicker value={period} onChange={setPeriod} />
      {error && <p className="error">{error}</p>}

      <h2>Trips</h2>
      <p className="muted small">
        Cost prices the battery and petrol each trip used at what your recent charges and refuels cost. "+?" means some of it has no
        price yet, usually petrol before you've entered a refuel cost.
      </p>
      {trips && trips.length === 0 && <p className="muted">No trips in this period.</p>}
      {trips && trips.length > 0 && (
        <div className="scroll">
          <table>
            <thead>
              <tr>
                <th>When</th>
                <th>Took</th>
                <th>Miles</th>
                <th>Battery</th>
                <th>kWh</th>
                <th>Petrol L</th>
                <th>Cost</th>
                <th>p/mi</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {trips.map((t) => (
                <Fragment key={t.id}>
                  <tr className={t.points ? "clickable" : ""} onClick={() => t.points && setOpen(open === t.id ? null : t.id)}>
                    <td>
                      {span(t.start_ts, t.end_ts)}
                      {!t.end_ts && <span className="badge">driving</span>}
                    </td>
                    <td>{duration(t.start_ts, t.end_ts)}</td>
                    <td>{miles(t.km)}</td>
                    <td>{soc(t.start_soc, t.end_soc)}</td>
                    <td>{num(t.kwh_used)}</td>
                    <td>{num(t.litres_used)}</td>
                    <td title={tripCostTitle(t)}>
                      {gbp(t.cost_p)}
                      {t.cost_partial && <span className="muted"> +?</span>}
                    </td>
                    <td>{t.cost_p != null && t.km ? (t.cost_p / (t.km / 1.609344)).toFixed(1) : "–"}</td>
                    <td className="muted small">{t.points ? (open === t.id ? "Hide route" : "Route") : "No GPS"}</td>
                  </tr>
                  {open === t.id && (
                    <tr>
                      <td colSpan={9}>
                        <TripMap id={t.id} />
                      </td>
                    </tr>
                  )}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <h2>Charges</h2>
      {charges && charges.length === 0 && <p className="muted">No charges in this period.</p>}
      {charges && charges.length > 0 && (
        <div className="scroll">
          <table>
            <thead>
              <tr>
                <th>When</th>
                <th>Where</th>
                <th>Took</th>
                <th>Battery</th>
                <th>kWh</th>
                <th>Cost</th>
                <th>p/kWh</th>
              </tr>
            </thead>
            <tbody>
              {charges.map((c) => (
                <tr key={c.id}>
                  <td>
                    {span(c.start_ts, c.end_ts)}
                    {!c.end_ts && <span className="badge">charging</span>}
                    {c.unplugged_ts && c.unplugged_ts !== c.end_ts && (
                      <div className="muted small">unplugged {when(c.unplugged_ts)}</div>
                    )}
                  </td>
                  <td>{c.is_home === 1 ? "Home" : c.is_home === 0 ? "Away" : "?"}</td>
                  <td>{duration(c.start_ts, c.end_ts)}</td>
                  <td>{soc(c.start_soc, c.end_soc)}</td>
                  <td>{c.kwh_wall.toFixed(1)}</td>
                  <td>
                    {gbp(c.cost_p)}
                    {c.needs_cost === 1 && <span className="badge">needs cost</span>}
                  </td>
                  <td>{c.cost_p != null && c.kwh_wall > 0 ? (c.cost_p / c.kwh_wall).toFixed(1) : "–"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <h2>Refuels</h2>
      {refuels && refuels.length === 0 && <p className="muted">No refuels in this period.</p>}
      {refuels && refuels.length > 0 && (
        <div className="scroll">
          <table>
            <thead>
              <tr>
                <th>When</th>
                <th>Litres</th>
                <th>Cost</th>
                <th>p/L</th>
              </tr>
            </thead>
            <tbody>
              {refuels.map((r) => (
                <tr key={r.id}>
                  <td>{when(r.ts)}</td>
                  <td>{r.litres.toFixed(1)}</td>
                  <td>
                    {gbp(r.cost_p)}
                    {r.needs_cost === 1 && <span className="badge">needs cost</span>}
                  </td>
                  <td>{r.cost_p != null && r.litres > 0 ? (r.cost_p / r.litres).toFixed(1) : "–"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

function TripMap({ id }: { id: number }) {
  const el = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!el.current) return;
    const m = L.map(el.current, { scrollWheelZoom: false });
    L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19, attribution: "© OpenStreetMap contributors" }).addTo(m);
    let alive = true;
    api<[number, number][]>(`/api/trips/${id}/route`).then((pts) => {
      if (!alive || pts.length === 0) return;
      L.polyline(pts, { color: "#38bdf8", weight: 4 }).addTo(m);
      L.circleMarker(pts[0], { radius: 6, color: "#22c55e", fillOpacity: 1 }).addTo(m);
      L.circleMarker(pts[pts.length - 1], { radius: 6, color: "#ef4444", fillOpacity: 1 }).addTo(m);
      m.fitBounds(L.latLngBounds(pts), { padding: [20, 20] });
    });
    return () => {
      alive = false;
      m.remove();
    };
  }, [id]);
  return <div ref={el} className="trip-map" />;
}
