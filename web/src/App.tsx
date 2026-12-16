import { useEffect, useState } from "react";
import { AuthError, api, post } from "./api";
import Overview from "./Overview";
import Log from "./Log";
import MapView from "./MapView";
import Pending from "./Pending";
import Settings from "./Settings";

type Tab = "overview" | "log" | "map" | "pending" | "settings";

export default function App() {
  const [authed, setAuthed] = useState<boolean | null>(null);
  const [tab, setTab] = useState<Tab>(() => (location.hash.slice(1) as Tab) || "overview");
  const [pendingCount, setPendingCount] = useState(0);

  useEffect(() => {
    api<{ authed: boolean }>("/api/me").then((r) => setAuthed(r.authed), () => setAuthed(false));
  }, []);

  useEffect(() => {
    location.hash = tab;
  }, [tab]);

  const refreshPending = () =>
    api("/api/pending")
      .then((p) => setPendingCount(p.charges.length + p.refuels.length))
      .catch((e) => e instanceof AuthError && setAuthed(false));

  useEffect(() => {
    if (authed) refreshPending();
  }, [authed, tab]);

  if (authed === null) return <div className="center muted">Loading…</div>;
  if (!authed) return <Login onDone={() => setAuthed(true)} />;

  const tabs: [Tab, string][] = [
    ["overview", "Costs"],
    ["log", "Log"],
    ["map", "Map"],
    ["pending", pendingCount ? `Needs cost (${pendingCount})` : "Needs cost"],
    ["settings", "Settings"],
  ];

  return (
    <div className="app">
      <header>
        <h1>Drive Log</h1>
        <nav>
          {tabs.map(([id, label]) => (
            <button key={id} className={tab === id ? "active" : ""} onClick={() => setTab(id)}>
              {label}
            </button>
          ))}
        </nav>
      </header>
      <main className={tab === "map" ? "full" : ""}>
        {tab === "overview" && <Overview />}
        {tab === "log" && <Log />}
        {tab === "map" && <MapView />}
        {tab === "pending" && <Pending onChange={refreshPending} />}
        {tab === "settings" && <Settings onLogout={() => setAuthed(false)} />}
      </main>
    </div>
  );
}

function Login({ onDone }: { onDone: () => void }) {
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  return (
    <form
      className="center login"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setError("");
        try {
          await post("/api/login", { password });
          onDone();
        } catch (err) {
          setError((err as Error).message);
        } finally {
          setBusy(false);
        }
      }}
    >
      <h1>Drive Log</h1>
      <input type="password" autoFocus placeholder="Password" value={password} onChange={(e) => setPassword(e.target.value)} />
      <button disabled={busy || !password}>{busy ? "…" : "Log in"}</button>
      {error && <p className="error">{error}</p>}
    </form>
  );
}
