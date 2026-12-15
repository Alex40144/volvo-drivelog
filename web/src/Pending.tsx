import { useEffect, useState } from "react";
import { api, post, when } from "./api";

type Charge = { id: number; start_ts: string; end_ts: string; kwh_wall: number; start_soc: number; end_soc: number; charging_type: string | null; is_home: number | null; lat: number | null; lon: number | null };
type Refuel = { id: number; ts: string; litres: number; lat: number | null; lon: number | null };

export default function Pending({ onChange }: { onChange: () => void }) {
  const [data, setData] = useState<{ charges: Charge[]; refuels: Refuel[] } | null>(null);
  const load = () => api("/api/pending").then(setData);
  useEffect(() => {
    load();
  }, []);
  const done = () => {
    load();
    onChange();
  };

  if (!data) return <p className="muted">Loading…</p>;
  if (!data.charges.length && !data.refuels.length) return <p className="muted">Nothing waiting for a cost. 🎉</p>;

  return (
    <div className="list">
      {data.charges.map((c) => (
        <Item
          key={`c${c.id}`}
          title={`⚡ ${c.charging_type ?? ""} charge${c.is_home === 1 ? " at home" : " away"}`}
          detail={`${when(c.start_ts)} · ${c.kwh_wall.toFixed(1)} kWh (${c.start_soc}% → ${c.end_soc}%)`}
          map={c.lat != null ? [c.lat, c.lon!] : undefined}
          onSave={(cost) => post(`/api/charges/${c.id}/cost`, { costGbp: cost }).then(done)}
        />
      ))}
      {data.refuels.map((r) => (
        <Item
          key={`r${r.id}`}
          title="⛽ Refuel"
          detail={`${when(r.ts)} · about ${r.litres.toFixed(1)} L`}
          map={r.lat != null ? [r.lat, r.lon!] : undefined}
          litres={r.litres}
          onSave={(cost, litres) => post(`/api/refuels/${r.id}/cost`, { costGbp: cost, litres }).then(done)}
          onDismiss={() => api(`/api/refuels/${r.id}`, { method: "DELETE" }).then(done)}
        />
      ))}
    </div>
  );
}

function Item(props: {
  title: string;
  detail: string;
  map?: [number, number];
  litres?: number;
  onSave: (cost: string, litres?: string) => Promise<unknown>;
  onDismiss?: () => Promise<unknown>;
}) {
  const [cost, setCost] = useState("");
  const [litres, setLitres] = useState(props.litres != null ? props.litres.toFixed(1) : "");
  const [error, setError] = useState("");
  return (
    <form
      className="card item"
      onSubmit={(e) => {
        e.preventDefault();
        setError("");
        props.onSave(cost, props.litres != null ? litres : undefined).catch((err) => setError(err.message));
      }}
    >
      <div>
        <b>{props.title}</b>
        <div className="muted small">
          {props.detail}
          {props.map && (
            <>
              {" · "}
              <a href={`https://www.openstreetmap.org/?mlat=${props.map[0]}&mlon=${props.map[1]}#map=16/${props.map[0]}/${props.map[1]}`} target="_blank" rel="noreferrer">
                where
              </a>
            </>
          )}
        </div>
      </div>
      <div className="row">
        <label>
          £<input inputMode="decimal" placeholder="0.00" value={cost} onChange={(e) => setCost(e.target.value)} />
        </label>
        {props.litres != null && (
          <label>
            <input inputMode="decimal" value={litres} onChange={(e) => setLitres(e.target.value)} /> L
          </label>
        )}
        <button disabled={!cost}>Save</button>
        {props.onDismiss && (
          <button type="button" className="ghost" onClick={() => props.onDismiss!()} title="Not a real refuel">
            Not a refuel
          </button>
        )}
      </div>
      {error && <p className="error">{error}</p>}
    </form>
  );
}
