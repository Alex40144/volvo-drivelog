export class AuthError extends Error {}

export async function api<T = any>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(path, {
    ...init,
    credentials: "same-origin",
    headers: { "Content-Type": "application/json", ...(init.headers ?? {}) },
  });
  const body = await res.json().catch(() => ({}));
  if (res.status === 401) throw new AuthError(body.error ?? "log in first");
  if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
  return body as T;
}

export const post = <T = any>(path: string, body: unknown) => api<T>(path, { method: "POST", body: JSON.stringify(body) });

export const gbp = (pence: number | null | undefined) =>
  pence == null ? "–" : `£${(pence / 100).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export const when = (iso?: string | null) =>
  iso ? new Date(iso).toLocaleString("en-GB", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "–";

export type Period = { label: string; from?: string; to?: string };

export function periods(): Period[] {
  const now = new Date();
  const y = now.getFullYear();
  const m = now.getMonth();
  const iso = (d: Date) => d.toISOString();
  return [
    { label: "This month", from: iso(new Date(y, m, 1)) },
    { label: "Last month", from: iso(new Date(y, m - 1, 1)), to: iso(new Date(y, m, 1)) },
    { label: "Last 30 days", from: iso(new Date(Date.now() - 30 * 864e5)) },
    { label: "This year", from: iso(new Date(y, 0, 1)) },
    { label: "All time" },
  ];
}

export const qs = (p: Period) => {
  const s = new URLSearchParams();
  if (p.from) s.set("from", p.from);
  if (p.to) s.set("to", p.to);
  const str = s.toString();
  return str ? `?${str}` : "";
};
