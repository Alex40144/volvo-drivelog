import { useEffect, useRef, useState } from "react";
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import { HeatLayer } from "leaflet.heat";
import { api, periods, qs } from "./api";
import { PeriodPicker } from "./Overview";

type Heat = { route: [number, number][]; parked: [number, number][] };

export default function MapView() {
  const el = useRef<HTMLDivElement>(null);
  const map = useRef<L.Map | null>(null);
  const layers = useRef<L.Layer[]>([]);
  const [period, setPeriod] = useState(4);
  const [info, setInfo] = useState("");

  useEffect(() => {
    if (!el.current || map.current) return;
    map.current = L.map(el.current, { zoomControl: true }).setView([51.5, -2.5], 9);
    L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 19,
      attribution: "© OpenStreetMap contributors",
    }).addTo(map.current);
    return () => {
      map.current?.remove();
      map.current = null;
    };
  }, []);

  useEffect(() => {
    api<Heat>(`/api/heat${qs(periods()[period])}`).then((h) => {
      const m = map.current;
      if (!m) return;
      layers.current.forEach((l) => m.removeLayer(l));
      layers.current = [];
      if (h.route.length) {
        // leaflet.heat 1.x exports the class; there is no L.heatLayer() factory any more.
        const heat = new HeatLayer(h.route, { radius: 6, blur: 8, maxZoom: 15, minOpacity: 0.35 }) as unknown as L.Layer;
        heat.addTo(m);
        layers.current.push(heat);
      }
      // Draw the route as a thin line too, so short or sparse drives are still visible.
      // Split where consecutive points are far apart (a different drive) so we don't draw jumps.
      const segments: [number, number][][] = [];
      for (const p of h.route) {
        const seg = segments[segments.length - 1];
        const prev = seg?.[seg.length - 1];
        if (!prev || L.latLng(prev).distanceTo(L.latLng(p)) > 2000) segments.push([p]);
        else seg.push(p);
      }
      const lines = segments.filter((s) => s.length > 1);
      if (lines.length) {
        const line = L.polyline(lines, { color: "#38bdf8", weight: 2, opacity: 0.5 });
        line.addTo(m);
        layers.current.push(line);
      }
      for (const p of h.parked) {
        const c = L.circleMarker(p, { radius: 4, color: "#f59e0b", weight: 1, fillOpacity: 0.7 });
        c.addTo(m);
        layers.current.push(c);
      }
      const all = [...h.route, ...h.parked];
      if (all.length) m.fitBounds(L.latLngBounds(all), { padding: [30, 30], maxZoom: 14 });
      setInfo(
        h.route.length
          ? `${h.route.length.toLocaleString()} GPS points · ${h.parked.length} parking spots`
          : `No routes yet (they come from the in-car app) · ${h.parked.length} parking spots`,
      );
    });
  }, [period]);

  return (
    <>
      <div className="map-bar">
        <PeriodPicker value={period} onChange={setPeriod} />
        <span className="muted small">{info}</span>
      </div>
      <div ref={el} className="map" />
    </>
  );
}
