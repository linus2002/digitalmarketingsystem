import { useEffect, useState } from "react";

// Small SVG charts in the sheet's palette; no chart library needed. The drawing is as wide as it's shown (so labels
// stay readable on a phone), and each chart has a one-line summary and a hidden table for screen readers.
// CRM palette: blue first, then green, yellow, red
const COLORS = ["#1f5fd6", "#1e9e57", "#f2b01e", "#d93a32"];

export interface Series {
  label: string;
  points: { x: string; y: number }[];
}


/** The chart's shown width (the drawing uses it, so text isn't shrunk on narrow screens). */
function useWidth(fallback = 720) {
  // A callback ref: the chart's box may only appear later (after "no data yet"), and it's measured whenever it does.
  const [el, ref] = useState<HTMLDivElement | null>(null);
  const [w, setW] = useState(fallback);
  useEffect(() => {
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(([e]) => setW(Math.max(280, Math.round(e.contentRect.width))));
    ro.observe(el);
    return () => ro.disconnect();
  }, [el]);
  return { ref, w };
}

const dayLabel = (x: string) =>
  /^\d{4}-\d{2}-\d{2}$/.test(x) ? new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", day: "numeric", month: "short" }).format(new Date(`${x}T00:00:00Z`)) : x;

/** "Reach: highest 15 on 23 Nov, lowest 2 on 3 Dec." */
function summary(label: string, pts: { x: string; y: number }[], name?: (x: string) => string) {
  if (!pts.length) return `${label}: no data.`;
  const hi = pts.reduce((a, b) => (b.y > a.y ? b : a));
  const lo = pts.reduce((a, b) => (b.y < a.y ? b : a));
  // "on 23 Nov" for days; "in week of 1 Dec" for a custom name.
  const at = (x: string) => (name ? `in ${name(x).replace(/^./, (c) => c.toLowerCase())}` : `on ${dayLabel(x)}`);
  return `${label}: highest ${compact(hi.y)} ${at(hi.x)}, lowest ${compact(lo.y)} ${at(lo.x)}, over ${pts.length} points.`;
}

function DataTable({ caption, cols, rows }: { caption: string; cols: string[]; rows: (string | number)[][] }) {
  return (
    <table className="sr-only">
      <caption>{caption}</caption>
      <thead>
        <tr>
          {cols.map((c) => (
            <th key={c} scope="col">
              {c}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((r, i) => (
          <tr key={i}>
            {r.map((v, j) => (
              <td key={j}>{v}</td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function LineChart({ series, height = 220 }: { series: Series[]; height?: number }) {
  const { ref, w: W } = useWidth();
  const H = height;
  const pad = { l: 44, r: 12, t: 12, b: 26 };
  const xs = [...new Set(series.flatMap((s) => s.points.map((p) => p.x)))].sort();
  const max = Math.max(1, ...series.flatMap((s) => s.points.map((p) => p.y)));
  const nice = niceMax(max);
  const x = (i: number) => pad.l + (xs.length <= 1 ? 0 : (i / (xs.length - 1)) * (W - pad.l - pad.r));
  const y = (v: number) => pad.t + (1 - v / nice) * (H - pad.t - pad.b);
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => f * nice);

  const step = Math.max(1, Math.ceil(xs.length / Math.max(3, Math.floor(W / 100))));
  if (!xs.length) return <p className="muted small">No data for this period yet.</p>;
  return (
    <div className="chart" ref={ref}>
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={series.map((s) => summary(s.label, s.points)).join(" ")}>
        {ticks.map((t) => (
          <g key={t}>
            <line x1={pad.l} x2={W - pad.r} y1={y(t)} y2={y(t)} style={{ stroke: "var(--rule)" }} />
            <text className="axis" x={pad.l - 8} y={y(t) + 3} textAnchor="end">
              {compact(t)}
            </text>
          </g>
        ))}
        {xs.map((d, i) =>
          i % step === 0 ? (
            <text key={d} className="axis" x={x(i)} y={H - 8} textAnchor="middle">
              {dayLabel(d)}
            </text>
          ) : null,
        )}
        {series.map((s, si) => {
          const map = new Map(s.points.map((p) => [p.x, p.y]));
          const pts = xs.map((d, i) => (map.has(d) ? `${x(i)},${y(map.get(d)!)}` : null)).filter(Boolean);
          const color = COLORS[si % COLORS.length];
          return (
            <g key={s.label}>
              {si === 0 && pts.length > 1 && (
                <polygon points={`${x(0)},${y(0)} ${pts.join(" ")} ${x(xs.length - 1)},${y(0)}`} style={{ fill: "var(--blue-soft)" }} opacity="0.8" />
              )}
              <polyline points={pts.join(" ")} fill="none" stroke={color} strokeWidth="2.2" strokeLinejoin="round" strokeLinecap="round" />
            </g>
          );
        })}
      </svg>
      <DataTable caption={series.map((s) => s.label).join(", ")} cols={["Day", ...series.map((s) => s.label)]} rows={xs.map((d) => [dayLabel(d), ...series.map((s) => s.points.find((p) => p.x === d)?.y ?? "—")])} />
      <div className="legend mt8">
        {series.map((s, i) => (
          <span key={s.label}>
            <i style={{ background: COLORS[i % COLORS.length] }} />
            {s.label}
          </span>
        ))}
      </div>
    </div>
  );
}

export function BarChart({
  data,
  height = 200,
  label,
  xLabel = "Day",
  xName,
}: {
  data: { x: string; y: number }[];
  height?: number;
  label: string;
  /** What each bar is, as the screen-reader table's first column header ("Day", "Week"). */
  xLabel?: string;
  /** How a bar is named in the screen-reader table and summary ("Week of 1 Dec"); the axis keeps the short date. */
  xName?: (x: string) => string;
}) {
  const { ref, w: W } = useWidth();
  const H = height;
  const pad = { l: 44, r: 8, t: 10, b: 26 };
  const nice = niceMax(Math.max(1, ...data.map((d) => d.y)));
  const bw = (W - pad.l - pad.r) / Math.max(1, data.length);
  const y = (v: number) => pad.t + (1 - v / nice) * (H - pad.t - pad.b);
  // On a narrow chart, every other day's label (they'd overlap).
  const every = Math.max(1, Math.ceil(data.length / Math.max(3, Math.floor(W / 70))));
  if (!data.length) return <p className="muted small">No data for this period yet.</p>;
  return (
    <div className="chart" ref={ref}>
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={summary(label, data, xName)}>
        {[0, 0.5, 1].map((f) => (
          <g key={f}>
            <line x1={pad.l} x2={W - pad.r} y1={y(f * nice)} y2={y(f * nice)} style={{ stroke: "var(--rule)" }} />
            <text className="axis" x={pad.l - 8} y={y(f * nice) + 3} textAnchor="end">
              {compact(f * nice)}
            </text>
          </g>
        ))}
        {data.map((d, i) => (
          <g key={d.x}>
            <rect x={pad.l + i * bw + bw * 0.18} width={bw * 0.64} y={y(d.y)} height={Math.max(0, y(0) - y(d.y))} rx="5" fill="#1f5fd6" />
            {i % every === 0 && (
              <text className="axis" x={pad.l + i * bw + bw / 2} y={H - 8} textAnchor="middle">
                {dayLabel(d.x)}
              </text>
            )}
          </g>
        ))}
      </svg>
      <DataTable caption={label} cols={[xLabel, label]} rows={data.map((d) => [(xName ?? dayLabel)(d.x), d.y])} />
    </div>
  );
}

function niceMax(v: number) {
  const p = 10 ** Math.floor(Math.log10(v));
  const n = v / p;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * p;
}

const compact = (n: number) => new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 }).format(n);
