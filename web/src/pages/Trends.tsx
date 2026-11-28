import { useMemo, useState } from "react";
import { Area, AreaChart, CartesianGrid, ReferenceDot, ResponsiveContainer, Tooltip as RTooltip, XAxis, YAxis } from "recharts";
import { ErrorState, Item, Panel, Segmented, Skeleton, Stagger, TeamLogo } from "../components/ui";
import { chartTooltipStyle, usePalette } from "../lib/palette";
import { useHistory, useHistoryAdvanced, useSelection } from "../lib/queries";
import type { HistoryAdvanced, HistoryRow } from "../lib/types";

/** A season's basic line plus, once loaded, its advanced numbers. */
type SeasonRow = HistoryRow & Partial<Omit<HistoryAdvanced, "season">>;

type Metric = {
  key: string;
  title: string;
  unit: string;
  get: (r: SeasonRow) => number | null | undefined;
  color: (p: ReturnType<typeof usePalette>) => string;
  digits?: number;
  signed?: boolean;
  /** a drop is the good direction (defensive rating) */
  lowerBetter?: boolean;
  /** neither direction is better (pace): no green/red, and the dot marks the high */
  neutral?: boolean;
};

const METRICS: Metric[] = [
  { key: "win", title: "Win percentage", unit: "%", get: (r) => Math.round(r.win_pct * 1000) / 10, color: (p) => p.accent },
  { key: "pts", title: "Points per game", unit: "", get: (r) => r.pts, color: () => "#3ddc84" },
  { key: "fg3", title: "Three-point %", unit: "%", get: (r) => r.fg3_pct, color: (p) => p.secondary },
  { key: "ast", title: "Assists per game", unit: "", get: (r) => r.ast, color: (p) => p.tertiary },
  { key: "fg", title: "Field-goal %", unit: "%", get: (r) => r.fg_pct, color: () => "#c084fc" },
  { key: "reb", title: "Rebounds per game", unit: "", get: (r) => r.reb, color: () => "#fb7185" },
];

const ADV_METRICS: Metric[] = [
  { key: "net", title: "Net rating", unit: "", get: (r) => r.net, color: (p) => p.accent, signed: true },
  { key: "ortg", title: "Offensive rating", unit: "", get: (r) => r.ortg, color: () => "#3ddc84" },
  { key: "drtg", title: "Defensive rating (lower is better)", unit: "", get: (r) => r.drtg, color: () => "#fb7185", lowerBetter: true },
  { key: "pace", title: "Pace (possessions per 48)", unit: "", get: (r) => r.pace, color: (p) => p.secondary, neutral: true },
  { key: "ts", title: "True shooting %", unit: "%", get: (r) => r.ts_pct, color: () => "#c084fc" },
  { key: "astto", title: "Assist / turnover", unit: "", get: (r) => r.ast_to, color: (p) => p.tertiary, digits: 2 },
];

export default function TrendsPage() {
  const sel = useSelection();
  const pal = usePalette();
  const { data, isLoading, error, refetch } = useHistory(sel.team?.id);
  const [view, setView] = useState<"basic" | "advanced">("basic");
  const advanced = view === "advanced";
  const adv = useHistoryAdvanced(sel.team?.id, advanced);
  const metrics = advanced ? ADV_METRICS : METRICS;

  // A season only a handful of games old would drag every line toward noise.
  const MIN_GAMES = 15;
  const last = data?.[data.length - 1];
  const partial = last && last.wins + last.losses < MIN_GAMES ? last : undefined;
  const rows: SeasonRow[] = useMemo(() => {
    const base = partial ? data!.slice(0, -1) : (data ?? []);
    const bySeason = new Map((adv.data ?? []).map((a) => [a.season, a]));
    return base.map((r) => ({ ...bySeason.get(r.season), ...r }));
  }, [data, partial, adv.data]);
  const loading = isLoading || (advanced && adv.isLoading);

  return (
    <Stagger className="space-y-5">
      <Item className="flex flex-wrap items-end justify-between gap-4">
        <div className="flex items-center gap-4">
          <TeamLogo espnAbbr={sel.team?.espn_abbr} size={52} glow />
          <div>
            <div className="eyebrow text-team-text">Last {rows.length || 5} completed seasons</div>
            <h1 className="display text-4xl font-bold uppercase">Multi-season trends</h1>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          {partial && (
            <div className="rounded-full border border-line bg-surface px-3 py-1.5 text-xs text-muted">
              {partial.season} in progress ({partial.wins + partial.losses} GP) — joins the trend after {MIN_GAMES} games
            </div>
          )}
          <Segmented
            size="sm"
            value={view}
            onChange={setView}
            options={[
              { value: "basic", label: "Basic" },
              { value: "advanced", label: "Advanced" },
            ]}
          />
        </div>
      </Item>
      {error && <ErrorState error={error} onRetry={() => refetch()} />}
      {advanced && adv.error && <ErrorState error={adv.error} onRetry={() => adv.refetch()} />}
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-2 2xl:grid-cols-3">
        {metrics.map((m) => (
          <Item key={m.key}>
            {loading ? <Skeleton className="h-[260px] rounded-[18px]" /> : <TrendCard m={m} rows={rows} color={m.color(pal)} pal={pal} />}
          </Item>
        ))}
      </div>
    </Stagger>
  );
}

const GOOD = "#3ddc84";
const BAD = "#f0506e";

function TrendCard({ m, rows, color, pal }: { m: Metric; rows: SeasonRow[]; color: string; pal: ReturnType<typeof usePalette> }) {
  // Seasons without the number (advanced stats before 1996-97) are left off the line.
  const series = useMemo(
    () => rows.flatMap((r) => {
      const v = m.get(r);
      return v == null ? [] : [{ season: r.season.slice(2), full: r.season, v }];
    }),
    [rows, m],
  );
  if (!series.length) return null;
  const digits = m.digits ?? 1;
  const fmt = (v: number) => `${m.signed && v > 0 ? "+" : ""}${v.toFixed(digits)}`;
  const vals = series.map((s) => s.v);
  const [lo, hi] = [Math.min(...vals), Math.max(...vals)];
  const best = series[vals.indexOf(m.lowerBetter ? lo : hi)];
  const last = series[series.length - 1];
  const prev = series[series.length - 2];
  const delta = prev ? last.v - prev.v : 0;
  const improved = m.lowerBetter ? delta <= 0 : delta >= 0;
  const flat = Math.abs(delta) < 10 ** -digits / 2;
  const tone = m.neutral || flat ? pal.axis : improved ? GOOD : BAD;
  // Room around the line scaled to the numbers (an assist ratio moves by tenths, points by whole numbers).
  const span = hi - lo;
  const padY = Math.max(span * 0.35, Math.abs(hi) * 0.02, 10 ** -digits * 5);
  const id = `g-${m.key}`;
  return (
    <Panel className="p-5">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="text-xs text-muted">{m.title}</div>
          <div className="display mt-0.5 text-4xl font-bold tabular">
            {fmt(last.v)}
            <span className="text-lg text-muted">{m.unit}</span>
          </div>
        </div>
        {prev && (
          <div className="shrink-0 rounded-full px-2.5 py-1 text-xs font-semibold tabular" style={{ background: `${tone}22`, color: tone }}>
            {delta >= 0 ? "▲" : "▼"} {Math.abs(delta).toFixed(digits)} vs {prev.full}
          </div>
        )}
      </div>
      <div className="mt-3 h-[170px]">
        <ResponsiveContainer width="100%" height="100%">
          <AreaChart data={series} margin={{ top: 22, right: 34, left: -18, bottom: 0 }}>
            <defs>
              <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={color} stopOpacity={0.45} />
                <stop offset="100%" stopColor={color} stopOpacity={0} />
              </linearGradient>
            </defs>
            <CartesianGrid stroke={pal.grid} vertical={false} />
            <XAxis dataKey="season" tick={{ fill: pal.axis, fontSize: 11 }} axisLine={false} tickLine={false} />
            <YAxis
              domain={[lo - padY, hi + padY]}
              tick={{ fill: pal.axis, fontSize: 11 }}
              axisLine={false}
              tickLine={false}
              tickFormatter={(v) => Number(v).toFixed(span < 3 ? digits : 0)}
            />
            <RTooltip {...chartTooltipStyle} labelFormatter={(_, p) => p?.[0]?.payload.full ?? ""} formatter={(v: any) => [`${fmt(Number(v))}${m.unit}`, m.title]} />
            <Area type="monotone" dataKey="v" baseValue={lo - padY} stroke={color} strokeWidth={2.5} fill={`url(#${id})`} dot={{ r: 3, fill: color, strokeWidth: 0 }} activeDot={{ r: 5 }} animationDuration={900} />
            <ReferenceDot
              x={best.season}
              y={best.v}
              r={6}
              fill={color}
              stroke="#07090d"
              strokeWidth={2}
              label={{ value: `${m.neutral ? "High" : m.lowerBetter ? "Best" : "Peak"} ${fmt(best.v)}`, position: m.lowerBetter ? "bottom" : "top", fill: color, fontSize: 11, fontWeight: 600 }}
            />
          </AreaChart>
        </ResponsiveContainer>
      </div>
    </Panel>
  );
}
