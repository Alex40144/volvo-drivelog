import { useEffect, useState } from "react";
import { api, gbp, periods, qs } from "./api";

type Summary = {
  trips: number;
  km: number;
  miles: number;
  electricity: { kwh: number; costP: number; homeKwh: number; homeCostP: number; sessions: number; pending: number };
  fuel: { litres: number; costP: number; refuels: number; pending: number };
  totalCostP: number;
  costPerMileP: number | null;
};
type Month = { month: string; km: number; kwh: number; elecCostP: number; litres: number; fuelCostP: number; pending: number };

export default function Overview() {
  const ps = periods();
  const [period, setPeriod] = useState(0);
  const [s, setS] = useState<Summary | null>(null);
  const [months, setMonths] = useState<Month[]>([]);
  const [error, setError] = useState("");

  useEffect(() => {
    setS(null);
    api<Summary>(`/api/summary${qs(ps[period])}`).then(setS, (e) => setError(e.message));
  }, [period]);
  useEffect(() => {
    api<Month[]>("/api/monthly").then(setMonths, () => {});
  }, []);

  return (
    <>
      <PeriodPicker value={period} onChange={setPeriod} />
      {error && <p className="error">{error}</p>}
      {s && (
        <div className="cards">
          <Card title="Total spend" value={gbp(s.totalCostP)} sub={s.costPerMileP != null ? `${(s.costPerMileP).toFixed(1)}p per mile` : undefined} />
          <Card title="Distance" value={`${Math.round(s.miles).toLocaleString()} mi`} sub={`${s.trips} trips · ${Math.round(s.km)} km`} />
          <Card
            title="Electricity"
            value={gbp(s.electricity.costP)}
            sub={`${s.electricity.kwh.toFixed(1)} kWh · ${s.electricity.sessions} charges${s.electricity.pending ? ` · ${s.electricity.pending} need a cost` : ""}`}
          />
          <Card
            title="Petrol"
            value={gbp(s.fuel.costP)}
            sub={`${s.fuel.litres.toFixed(1)} L · ${s.fuel.refuels} refuels${s.fuel.pending ? ` · ${s.fuel.pending} need a cost` : ""}`}
          />
          {s.electricity.homeKwh > 0 && (
            <Card title="Home charging" value={gbp(s.electricity.homeCostP)} sub={`${s.electricity.homeKwh.toFixed(1)} kWh · ${((s.electricity.homeCostP / s.electricity.homeKwh) || 0).toFixed(1)}p/kWh avg`} />
          )}
        </div>
      )}

      <h2>By month</h2>
      {months.length === 0 ? (
        <p className="muted">Nothing recorded yet.</p>
      ) : (
        <div className="scroll">
          <table>
            <thead>
              <tr>
                <th>Month</th>
                <th>Miles</th>
                <th>kWh</th>
                <th>Electric</th>
                <th>Litres</th>
                <th>Petrol</th>
                <th>Total</th>
              </tr>
            </thead>
            <tbody>
              {months.map((m) => (
                <tr key={m.month}>
                  <td>
                    {new Date(m.month + "-01").toLocaleDateString("en-GB", { month: "short", year: "numeric" })}
                    {m.pending > 0 && <span className="badge">{m.pending}</span>}
                  </td>
                  <td>{Math.round(m.km / 1.609344)}</td>
                  <td>{m.kwh.toFixed(1)}</td>
                  <td>{gbp(m.elecCostP)}</td>
                  <td>{m.litres.toFixed(1)}</td>
                  <td>{gbp(m.fuelCostP)}</td>
                  <td>
                    <b>{gbp(m.elecCostP + m.fuelCostP)}</b>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

export function PeriodPicker({ value, onChange }: { value: number; onChange: (i: number) => void }) {
  return (
    <div className="periods">
      {periods().map((p, i) => (
        <button key={p.label} className={i === value ? "active" : ""} onClick={() => onChange(i)}>
          {p.label}
        </button>
      ))}
    </div>
  );
}

function Card({ title, value, sub }: { title: string; value: string; sub?: string }) {
  return (
    <div className="card">
      <div className="muted">{title}</div>
      <div className="big">{value}</div>
      {sub && <div className="muted small">{sub}</div>}
    </div>
  );
}
