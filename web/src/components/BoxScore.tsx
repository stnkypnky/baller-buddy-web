import { Radio, Timer, Zap } from "lucide-react";
import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { astTo, efgPct, gameScore, minutesOf, teamRatings, tsPct, usgPct, type TeamRatings } from "../../../shared/advanced";
import { useGameBox, useGamePeriods, useSelection } from "../lib/queries";
import type { BoxSide, BoxStats, PeriodBox, PeriodLine, PeriodSide } from "../lib/types";
import { cx, Empty, ErrorState, Segmented, Skeleton, Spinner, TeamLogo, Tip } from "./ui";

/** One player's row in whatever view is showing (a game, a quarter, a replay so far). */
interface Row extends BoxStats {
  key: string;
  pid: number;
  name: string;
  pos: string;
  starter: boolean;
  /** Decimal minutes, for usage. */
  mins: number;
  minLabel: string;
  dnp: string;
}

interface View {
  abbr: string;
  rows: Row[];
  dnp: Row[];
  totals: BoxStats;
  /** Player-minutes summed (240 for a full game): five spots on the floor. */
  teamMin: number;
}

type Ctx = { view: View };
type Col = { label: string; title: string; v: (s: Row, c: Ctx) => string | number; key?: keyof BoxStats; wide?: boolean; total?: (c: Ctx) => string | number };

const shot = (m: number, a: number) => `${m}-${a}`;
const pct = (m: number, a: number) => (a ? `${((m / a) * 100).toFixed(1)}%` : "–");
const signed = (n: number) => (n > 0 ? `+${n}` : `${n}`);
const dash = (x: number | null) => (x === null ? "–" : x);
const clock = (sec: number) => `${Math.floor(sec / 60)}:${String(Math.round(sec % 60)).padStart(2, "0")}`;

/** Stat columns after MIN; `key` marks the ones whose team high gets highlighted. */
const BASIC: Col[] = [
  { label: "PTS", title: "Points", v: (s) => s.pts, key: "pts" },
  { label: "REB", title: "Rebounds", v: (s) => s.reb, key: "reb" },
  { label: "AST", title: "Assists", v: (s) => s.ast, key: "ast" },
  { label: "STL", title: "Steals", v: (s) => s.stl, key: "stl" },
  { label: "BLK", title: "Blocks", v: (s) => s.blk, key: "blk" },
  { label: "TO", title: "Turnovers", v: (s) => s.tov },
  { label: "PF", title: "Personal fouls", v: (s) => s.pf },
  { label: "FG", title: "Field goals made-attempted", v: (s) => shot(s.fgm, s.fga), wide: true },
  { label: "3P", title: "Three-pointers made-attempted", v: (s) => shot(s.tpm, s.tpa), wide: true },
  { label: "FT", title: "Free throws made-attempted", v: (s) => shot(s.ftm, s.fta), wide: true },
  { label: "OR", title: "Offensive rebounds", v: (s) => s.oreb },
  { label: "DR", title: "Defensive rebounds", v: (s) => s.dreb },
  { label: "+/-", title: "Plus/minus while on the floor", v: (s) => signed(s.pm), total: () => "" },
];

const ADVANCED: Col[] = [
  { label: "PTS", title: "Points", v: (s) => s.pts, key: "pts" },
  { label: "TS%", title: "True shooting: points per shooting possession, counting threes and free throws", v: (s) => dash(tsPct(s)), total: (c) => dash(tsPct(c.view.totals)) },
  { label: "eFG%", title: "Effective field goal %: a made three counts as one and a half makes", v: (s) => dash(efgPct(s)), total: (c) => dash(efgPct(c.view.totals)) },
  {
    label: "USG%",
    title: "Usage: share of the team's plays he finished (shot, free-throw trip or turnover) while on the floor",
    v: (s, c) => dash(usgPct(s, c.view.totals, s.mins, c.view.teamMin)),
    total: () => "",
  },
  { label: "GmSc", title: "Game Score: one number for the whole box line (about 10 is average, 40 is a great night)", v: (s) => gameScore(s), total: () => "" },
  { label: "AST/TO", title: "Assists per turnover", v: (s) => dash(astTo(s)), total: (c) => dash(astTo(c.view.totals)) },
  { label: "FG", title: "Field goals made-attempted", v: (s) => shot(s.fgm, s.fga), wide: true },
  { label: "3P", title: "Three-pointers made-attempted", v: (s) => shot(s.tpm, s.tpa), wide: true },
  { label: "+/-", title: "Plus/minus while on the floor", v: (s) => signed(s.pm), total: () => "" },
];

const STAT_KEYS = ["pts", "fgm", "fga", "tpm", "tpa", "ftm", "fta", "oreb", "dreb", "reb", "ast", "stl", "blk", "tov", "pf", "pm"] as const;

function sumLines(lines: PeriodLine[]): PeriodLine {
  const out = { sec: 0 } as PeriodLine;
  for (const k of STAT_KEYS) out[k] = 0;
  for (const l of lines) {
    for (const k of STAT_KEYS) out[k] += l[k];
    out.sec += l.sec;
  }
  return out;
}

/** The official box's side as a view. */
function fromBox(side: BoxSide): View {
  const toRow = (p: BoxSide["players"][number]): Row => ({
    ...p,
    key: String(p.pid || p.espn_id || p.name),
    mins: minutesOf(p.min),
    minLabel: p.min,
  });
  const rows = side.players.filter((p) => !p.dnp).map(toRow);
  return { abbr: side.abbr, rows, dnp: side.players.filter((p) => p.dnp).map(toRow), totals: side.totals, teamMin: rows.reduce((a, r) => a + r.mins, 0) };
}

/** A period (or all periods so far, `idx` null) from the play-by-play box. */
function fromPeriods(side: PeriodSide, idx: number | null): View {
  const rows: Row[] = [];
  for (const p of side.players) {
    if (p.dnp) continue;
    const l = idx === null ? sumLines(p.by_period) : p.by_period[idx];
    if (!l || (!l.sec && !l.fga && !l.fta && !l.reb && !l.pf && !l.tov)) continue;
    rows.push({ ...l, key: p.espn_id, pid: p.pid, name: p.name, pos: p.pos, starter: p.starter, dnp: "", mins: l.sec / 60, minLabel: clock(l.sec) });
  }
  const dnp = idx === null ? side.players.filter((p) => p.dnp).map((p) => ({ ...sumLines([]), key: p.espn_id, pid: p.pid, name: p.name, pos: p.pos, starter: false, dnp: p.dnp, mins: 0, minLabel: "" })) : [];
  return { abbr: side.abbr, rows, dnp, totals: idx === null ? side.totals : side.by_period[idx], teamMin: rows.reduce((a, r) => a + r.mins, 0) };
}

/**
 * Full box score for one game: every player's line, team by team, with
 * starters, bench, totals and who sat. A period picker splits it by quarter,
 * an Advanced toggle swaps in efficiency columns, and the team panel adds
 * pace, ratings, Four Factors, clutch and droughts. With `until` (a replay's
 * cutoff, game seconds elapsed) it shows only what had happened by then.
 */
export function BoxScore({ source, id, until }: { source: "nba" | "espn"; id: string; until?: number | null }) {
  const replay = typeof until === "number";
  const full = useGameBox(source, replay ? null : id);
  const periods = useGamePeriods(source, id, replay ? until : null);
  const sel = useSelection();
  const teamOf = (abbr?: string) =>
    abbr ? (sel.byAbbr.get(abbr) ?? sel.teams.find((t) => t.espn_abbr?.toLowerCase() === abbr.toLowerCase())) : undefined;
  const [picked, setPicked] = useState<"away" | "home" | null>(null);
  const [period, setPeriod] = useState("game");
  const [mode, setMode] = useState<"basic" | "adv">("basic");

  const pb = periods.data;
  const official = replay ? undefined : full.data;
  const loading = replay ? periods.isLoading : full.isLoading;
  const error = replay ? periods.error : full.error;
  const abbrOf = (s: "away" | "home") => official?.[s]?.abbr ?? pb?.[s]?.abbr;
  // Open on the selected team's side when it played.
  const mine = (["away", "home"] as const).find((s) => teamOf(abbrOf(s))?.id === sel.team?.id);
  const side = picked ?? mine ?? "away";

  if (loading)
    return (
      <div className="space-y-3">
        <Skeleton className="h-9 w-56" />
        <Skeleton className="h-96" />
      </div>
    );
  if (error) return <ErrorState error={error} onRetry={() => (replay ? periods.refetch() : full.refetch())} />;

  const idx = period === "game" ? null : Number(period);
  const usePeriods = replay || idx !== null;
  const views: Partial<Record<"away" | "home", View>> = {};
  for (const s of ["away", "home"] as const) {
    if (usePeriods && pb?.[s]) views[s] = fromPeriods(pb[s], idx);
    else if (!usePeriods && official?.[s]) views[s] = fromBox(official[s]!);
  }
  const hasPlayers = replay ? !!pb && (pb.away.players.length > 0 || pb.home.players.length > 0) : !!official?.away?.players.length && !!official?.home?.players.length;
  if (!hasPlayers || !views.away || !views.home) {
    if (usePeriods && periods.isLoading) return <Skeleton className="h-96" />;
    return <Empty title="No box score yet" hint="Player stats appear once the game tips off." />;
  }
  const view = views[side]!;
  const live = replay ? false : official ? !official.final : false;
  const score = (s: "away" | "home") => (replay ? pb![s].score : official?.[s]?.totals.pts);
  const linkable = source === "nba" || view.rows.some((r) => r.pid);

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Segmented
          value={side}
          onChange={setPicked}
          options={(["away", "home"] as const).map((s) => ({
            value: s,
            label: (
              <span className="flex items-center gap-2">
                <TeamLogo espnAbbr={teamOf(abbrOf(s))?.espn_abbr} size={18} />
                {abbrOf(s)}
                <span className="tabular opacity-70">{score(s)}</span>
              </span>
            ),
          }))}
        />
        {live && (
          <span className="flex items-center gap-1.5 text-xs font-semibold text-loss">
            <Radio className="size-3.5" /> Live · updates every 20s
          </span>
        )}
        {replay && pb && (
          <span className="text-xs font-semibold text-muted">
            Through {pb.through.clock === "0:00" ? `end of ${pb.periods.at(-1)}` : `${pb.periods.at(-1)} ${pb.through.clock}`}
          </span>
        )}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3">
        {pb ? (
          <Segmented
            size="sm"
            value={period}
            onChange={setPeriod}
            options={[{ value: "game", label: replay ? "So far" : "Game" }, ...pb.periods.map((label, i) => ({ value: String(i), label }))]}
          />
        ) : periods.isLoading ? (
          <span className="flex items-center gap-2 text-xs text-muted">
            <Spinner className="size-3.5" /> Loading quarter splits…
          </span>
        ) : (
          <span className="text-xs text-faint">Quarter splits unavailable for this game</span>
        )}
        <Segmented
          size="sm"
          value={mode}
          onChange={setMode}
          options={[
            { value: "basic", label: "Basic" },
            { value: "adv", label: "Advanced" },
          ]}
        />
      </div>
      <TeamTable view={view} cols={mode === "adv" ? ADVANCED : BASIC} teamId={teamOf(view.abbr)?.id} linkable={linkable} showPct={mode === "basic"} />
      <AnalyticsPanel
        away={views.away}
        home={views.home}
        pb={idx === null ? pb : undefined}
        note={idx !== null ? `${pb?.periods[idx]} only` : replay ? "So far" : undefined}
      />
    </div>
  );
}

function TeamTable({ view, cols, teamId, linkable, showPct }: { view: View; cols: Col[]; teamId?: number; linkable: boolean; showPct: boolean }) {
  const navigate = useNavigate();
  const starters = view.rows.filter((p) => p.starter);
  const bench = view.rows.filter((p) => !p.starter);
  const high = Object.fromEntries(
    cols.filter((c) => c.key).map((c) => [c.key, Math.max(...view.rows.map((p) => p[c.key!]), 1)]),
  ) as Partial<Record<keyof BoxStats, number>>;
  const open = linkable && teamId ? (p: Row) => p.pid && navigate(`/player/${p.pid}?team=${teamId}`) : undefined;
  const t = view.totals;
  const ctx: Ctx = { view };

  return (
    <div className="space-y-3">
      <div className="panel overflow-x-auto">
        <table className={cx("w-full text-[12.5px] tabular", cols.length > 10 ? "min-w-[760px]" : "min-w-[600px]")}>
          <thead>
            <tr className="border-b border-line text-[10.5px] uppercase tracking-wider text-muted">
              <th className="py-2.5 pl-4 text-left font-medium">Player</th>
              <th className="px-1.5 py-2.5 text-right font-medium">Min</th>
              {cols.map((c) => (
                <th key={c.label} className={cx("px-1.5 py-2.5 text-right font-medium", c.wide && "min-w-[46px]")}>
                  <Tip label={c.title}>
                    <span className="cursor-help">{c.label}</span>
                  </Tip>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {!!starters.length && <Group label="Starters" span={2 + cols.length} />}
            {starters.map((p) => (
              <RowLine key={p.key} p={p} cols={cols} ctx={ctx} high={high} onOpen={open} />
            ))}
            {!!bench.length && <Group label="Bench" span={2 + cols.length} />}
            {bench.map((p) => (
              <RowLine key={p.key} p={p} cols={cols} ctx={ctx} high={high} onOpen={open} />
            ))}
            <tr className="border-t-2 border-line bg-white/[0.03] font-semibold">
              <td className="py-2 pl-4">Totals</td>
              <td />
              {cols.map((c) => (
                <td key={c.label} className="px-1.5 py-2 text-right">
                  {c.total ? c.total(ctx) : c.v({ ...(t as Row) }, ctx)}
                </td>
              ))}
            </tr>
            {showPct && (
              <tr className="text-[11px] text-muted">
                <td className="pb-2 pl-4" />
                <td />
                {cols.map((c) => (
                  <td key={c.label} className="px-1.5 pb-2 text-right">
                    {c.label === "FG" ? pct(t.fgm, t.fga) : c.label === "3P" ? pct(t.tpm, t.tpa) : c.label === "FT" ? pct(t.ftm, t.fta) : ""}
                  </td>
                ))}
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {!!view.dnp.length && (
        <div className="text-xs leading-relaxed text-muted">
          <span className="eyebrow mr-2 text-[10px]">Did not play</span>
          {view.dnp.map((p, i) => (
            <span key={p.key}>
              {i > 0 && " · "}
              <span className="text-fg/80">{p.name}</span> <span className="text-faint">({p.dnp})</span>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

function Group({ label, span }: { label: string; span: number }) {
  return (
    <tr>
      <td colSpan={span} className="pt-3 pb-1 pl-4 text-[10px] font-semibold uppercase tracking-widest text-team-text">
        {label}
      </td>
    </tr>
  );
}

function RowLine({ p, cols, ctx, high, onOpen }: { p: Row; cols: Col[]; ctx: Ctx; high: Partial<Record<keyof BoxStats, number>>; onOpen?: (p: Row) => void }) {
  const clickable = !!onOpen && !!p.pid;
  return (
    <tr
      onClick={clickable ? () => onOpen!(p) : undefined}
      className={cx("border-t border-line/40 transition-colors", clickable && "cursor-pointer hover:bg-white/[0.035]")}
    >
      <td className="max-w-[170px] py-1.5 pl-4">
        <div className="flex items-baseline gap-1.5">
          <span className="truncate font-semibold">{p.name}</span>
          {p.pos && <span className="shrink-0 text-[10px] text-faint">{p.pos}</span>}
        </div>
      </td>
      <td className="px-1.5 py-1.5 text-right text-muted">{p.minLabel}</td>
      {cols.map((c) => {
        const v = c.v(p, ctx);
        const top = c.key && p[c.key] > 0 && p[c.key] === high[c.key];
        return (
          <td
            key={c.label}
            className={cx(
              "px-1.5 py-1.5 text-right",
              top ? "font-bold text-team-text" : "text-fg/85",
              c.label === "+/-" && (p.pm > 0 ? "text-win" : p.pm < 0 ? "text-loss" : ""),
            )}
          >
            {v}
          </td>
        );
      })}
    </tr>
  );
}

/* ── Team analytics ───────────────────────────────────────────────────────── */

type RatingRow = { label: string; title: string; v: (r: TeamRatings) => number | null; better: "high" | "low" | null; suffix?: string };

const RATING_ROWS: RatingRow[] = [
  { label: "Possessions", title: "Estimated possessions: FGA + 0.44×FTA − offensive rebounds + turnovers, averaged over both teams", v: (r) => r.poss, better: null },
  { label: "Pace", title: "Possessions per 48 minutes", v: (r) => r.pace, better: null },
  { label: "Offensive rating", title: "Points scored per 100 possessions", v: (r) => r.ortg, better: "high" },
  { label: "Defensive rating", title: "Points allowed per 100 possessions (lower is better)", v: (r) => r.drtg, better: "low" },
  { label: "Net rating", title: "Offensive minus defensive rating", v: (r) => r.net, better: "high" },
  { label: "eFG%", title: "Four Factors · shooting: field goal % with threes worth 1.5 makes", v: (r) => r.factors.efg, better: "high", suffix: "%" },
  { label: "TOV%", title: "Four Factors · turnovers per 100 possessions (lower is better)", v: (r) => r.factors.tov, better: "low", suffix: "%" },
  { label: "OREB%", title: "Four Factors · share of its own misses the team rebounded", v: (r) => r.factors.oreb, better: "high", suffix: "%" },
  { label: "FT rate", title: "Four Factors · free throw attempts per 100 field goal attempts", v: (r) => r.factors.ftr, better: "high" },
];

/** Pace, ratings and Four Factors side by side, plus clutch and droughts for a whole game. */
function AnalyticsPanel({ away, home, pb, note }: { away: View; home: View; pb?: PeriodBox; note?: string }) {
  const minutes = (away.teamMin + home.teamMin) / 10;
  if (minutes < 1) return null;
  const r = teamRatings(away.totals, home.totals, minutes);
  return (
    <div className="grid gap-3 md:grid-cols-2">
      <div className="panel p-4">
        <div className="mb-2 flex items-baseline justify-between">
          <span className="eyebrow text-[10px] text-team-text">Ratings & Four Factors</span>
          {note && <span className="text-[11px] text-faint">{note}</span>}
        </div>
        <RatingsTable away={away.abbr} home={home.abbr} r={r} />
      </div>
      {pb && <ClutchDroughts pb={pb} />}
    </div>
  );
}

export function RatingsTable({ away, home, r }: { away: string; home: string; r: { away: TeamRatings; home: TeamRatings } }) {
  return (
    <table className="w-full text-[13px] tabular">
      <thead>
        <tr className="text-[11px] uppercase tracking-wider text-muted">
          <th className="pb-1.5 text-right font-medium">{away}</th>
          <th className="pb-1.5 font-medium" />
          <th className="pb-1.5 text-left font-medium">{home}</th>
        </tr>
      </thead>
      <tbody>
        {RATING_ROWS.map((row) => {
          const a = row.v(r.away);
          const h = row.v(r.home);
          const win = (x: number | null, y: number | null) => row.better && x !== null && y !== null && x !== y && (row.better === "high" ? x > y : x < y);
          const fmt = (x: number | null) => (x === null ? "–" : `${x}${row.suffix ?? ""}`);
          return (
            <tr key={row.label} className="border-t border-line/50">
              <td className={cx("py-1.5 text-right", win(a, h) ? "font-bold text-team-text" : "font-semibold")}>{fmt(a)}</td>
              <td className="py-1.5 text-center text-xs text-muted">
                <Tip label={row.title}>
                  <span className="cursor-help">{row.label}</span>
                </Tip>
              </td>
              <td className={cx("py-1.5 text-left", win(h, a) ? "font-bold text-team-text" : "font-semibold")}>{fmt(h)}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

/** Clutch time (last 5:00 of the 4th/OT within 5 points) and each team's longest scoring drought. */
export function ClutchDroughts({ pb }: { pb: PeriodBox }) {
  const sides = ["away", "home"] as const;
  const clutchPlayers = sides
    .flatMap((s) => pb[s].players.filter((p) => p.clutch.pts || p.clutch.fga || p.clutch.fta).map((p) => ({ s, p })))
    .sort((a, b) => b.p.clutch.pts - a.p.clutch.pts || b.p.clutch.pm - a.p.clutch.pm)
    .slice(0, 4);
  return (
    <div className="panel space-y-4 p-4">
      <div>
        <div className="eyebrow mb-2 flex items-center gap-1.5 text-[10px] text-team-text">
          <Zap className="size-3" /> Clutch
          <Tip label="Last five minutes of the 4th quarter or overtime with the score within five">
            <span className="cursor-help text-faint normal-case tracking-normal">(last 5:00, within 5)</span>
          </Tip>
        </div>
        {pb.clutch_seconds > 0 ? (
          <div className="space-y-2 text-[13px]">
            <div className="flex items-baseline justify-between">
              <span className="text-muted">{clock(pb.clutch_seconds)} of clutch time</span>
              <span className="font-semibold tabular">
                {pb.away.abbr} {pb.away.clutch.pts} – {pb.home.clutch.pts} {pb.home.abbr}
              </span>
            </div>
            {clutchPlayers.map(({ s, p }) => (
              <div key={p.espn_id} className="flex items-baseline justify-between gap-2 text-xs">
                <span className="truncate">
                  <span className="font-semibold">{p.name}</span> <span className="text-faint">{pb[s].abbr}</span>
                </span>
                <span className="shrink-0 tabular text-fg/85">
                  {p.clutch.pts} pts · {p.clutch.fgm}-{p.clutch.fga} FG{p.clutch.fta ? ` · ${p.clutch.ftm}-${p.clutch.fta} FT` : ""} · {signed(p.clutch.pm)}
                </span>
              </div>
            ))}
          </div>
        ) : (
          <div className="text-xs text-muted">No clutch minutes{pb.state === "in" || !pb.final ? " yet" : ""}.</div>
        )}
      </div>
      <div>
        <div className="eyebrow mb-2 flex items-center gap-1.5 text-[10px] text-team-text">
          <Timer className="size-3" /> Longest scoring drought
        </div>
        <div className="space-y-1.5 text-xs">
          {sides.map((s) => {
            const d = pb.droughts[s];
            return (
              <div key={s} className="flex items-baseline justify-between gap-2">
                <span className="font-semibold">{pb[s].abbr}</span>
                {d ? (
                  <span className="tabular text-fg/85">
                    <span className="font-semibold">{clock(d.seconds)}</span>{" "}
                    <span className="text-muted">
                      {d.from.period === d.to.period ? `${pLabel(d.from.period)} ${d.from.clock}–${d.to.clock}` : `${pLabel(d.from.period)} ${d.from.clock} → ${pLabel(d.to.period)} ${d.to.clock}`}
                    </span>
                    {d.ongoing && <span className="ml-1.5 font-semibold text-loss">still going</span>}
                  </span>
                ) : (
                  <span className="text-muted">–</span>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

const pLabel = (p: number) => (p <= 4 ? `Q${p}` : p === 5 ? "OT" : `${p - 4}OT`);

/** Ratings, Four Factors, clutch and droughts for a game, on their own (the Live drawer's Team tab). */
export function GameAnalytics({ source, id }: { source: "nba" | "espn"; id: string }) {
  const { data: pb, isLoading } = useGamePeriods(source, id);
  if (isLoading) return <Skeleton className="h-64" />;
  if (!pb || pb.through.t <= 0) return null;
  const minutes = pb.game_minutes;
  return (
    <div className="grid gap-3 md:grid-cols-2">
      <div className="panel p-4">
        <div className="eyebrow mb-2 text-[10px] text-team-text">Ratings & Four Factors</div>
        <RatingsTable away={pb.away.abbr} home={pb.home.abbr} r={teamRatings(pb.away.totals, pb.home.totals, minutes)} />
      </div>
      <ClutchDroughts pb={pb} />
    </div>
  );
}
