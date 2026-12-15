import { useEffect, useState } from "react";
import { api, post } from "./api";

type Tariff = { id: number; valid_from: string; spec: string; standing_p: number | null; name: string | null };

export default function Settings({ onLogout }: { onLogout: () => void }) {
  const [tariffs, setTariffs] = useState<Tariff[]>([]);
  const [form, setForm] = useState({ name: "", validFrom: new Date().toISOString().slice(0, 10), cheapFrom: "00:30", cheapTo: "05:30", cheap: "", standard: "", standingP: "" });
  const [error, setError] = useState("");
  const load = () => api<Tariff[]>("/api/tariffs").then(setTariffs);
  useEffect(() => {
    load();
  }, []);
  const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement>) => setForm({ ...form, [k]: e.target.value });

  return (
    <>
      <h2>Electricity tariffs</h2>
      <p className="muted small">
        Home charges are priced with the tariff that applies on the day. Until you add one here, the rates from the server's
        .env are used.
      </p>
      {tariffs.length > 0 && (
        <table>
          <thead>
            <tr>
              <th>From</th>
              <th>Name</th>
              <th>Rates (p/kWh)</th>
              <th>Standing</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {tariffs.map((t) => (
              <tr key={t.id}>
                <td>{t.valid_from}</td>
                <td>{t.name}</td>
                <td className="small">{t.spec.replaceAll(";", " · ")}</td>
                <td>{t.standing_p != null ? `${t.standing_p}p/day` : ""}</td>
                <td>
                  <button className="ghost" onClick={() => api(`/api/tariffs/${t.id}`, { method: "DELETE" }).then(load)}>
                    Delete
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <form
        className="card grid"
        onSubmit={(e) => {
          e.preventDefault();
          setError("");
          const spec = `${form.cheapFrom}-${form.cheapTo}=${form.cheap};default=${form.standard}`;
          post("/api/tariffs", { name: form.name, validFrom: form.validFrom, spec, standingP: form.standingP })
            .then(load)
            .catch((err) => setError(err.message));
        }}
      >
        <b>Add a tariff</b>
        <label>Name <input value={form.name} onChange={set("name")} placeholder="Octopus Go" /></label>
        <label>Starts on <input type="date" value={form.validFrom} onChange={set("validFrom")} /></label>
        <label>
          Cheap window <input type="time" value={form.cheapFrom} onChange={set("cheapFrom")} /> to{" "}
          <input type="time" value={form.cheapTo} onChange={set("cheapTo")} />
        </label>
        <label>Cheap rate (p/kWh) <input inputMode="decimal" value={form.cheap} onChange={set("cheap")} /></label>
        <label>Standard rate (p/kWh) <input inputMode="decimal" value={form.standard} onChange={set("standard")} /></label>
        <label>Standing charge (p/day) <input inputMode="decimal" value={form.standingP} onChange={set("standingP")} /></label>
        <button disabled={!form.cheap || !form.standard}>Add tariff</button>
        {error && <p className="error">{error}</p>}
      </form>

      <h2>Account</h2>
      <button className="ghost" onClick={() => post("/api/logout", {}).then(onLogout)}>
        Log out
      </button>
    </>
  );
}
