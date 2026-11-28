/** Game Pulse (port of backend/pulse.py): win-probability timeline,
 *  scoring-run detection, momentum swings, leaders and advanced team numbers
 *  for one ESPN event, plus a text brief for the AI 'Catch Me Up' recap.
 *
 *  Everything can stop at a moment of the game (`until`, game seconds
 *  elapsed) for spoiler-free replays: the score, line score, river, runs,
 *  leaders and box are all worked out from the plays up to that moment, and
 *  nothing about the rest of the game (not even whether it went to overtime)
 *  is in the answer. */

import { teamRatings } from "../../../shared/advanced";
import type { Cache } from "./cache";
import { fetchEspnSummary, parseBoxscore } from "./nba/data";
import { elapsed, periodBox, periodLabel, playsThrough, type PeriodBox, type Side } from "./nba/pbp";
import { int, num, round } from "./nba/stats";
import { ESPN_ID_TO_NAME } from "./nba/teams";

export { elapsed, periodLabel } from "./nba/pbp";

const RUN_MIN = 8; // unanswered points that count as a run

function teamsOf(j: any) {
  const comp = j.header.competitions[0];
  const out: Record<string, any> = {};
  for (const c of comp.competitors) {
    const t = c.team;
    const tid = int(t.id);
    const rec = c.record?.length ? c.record : [{}];
    out[c.homeAway] = {
      espn_id: tid,
      app_name: ESPN_ID_TO_NAME[tid] ?? t.displayName ?? "",
      abbr: t.abbreviation ?? "",
      short: t.shortDisplayName || t.name || "",
      score: int(c.score),
      color: `#${t.color ?? "888888"}`,
      alt_color: `#${t.alternateColor ?? "cccccc"}`,
      record: (rec[0] ?? {}).summary ?? "",
      linescores: (c.linescores ?? []).map((l: any) => Math.trunc(num(l.displayValue))),
    };
  }
  return [out, comp] as const;
}

interface Play {
  id: string;
  t: number;
  period: number;
  clock: string;
  home: number;
  away: number;
  text: string;
  scoring: boolean;
  value: number;
  team_id: number;
}

/** Unanswered scoring streaks of RUN_MIN+ points. */
export function detectRuns(scoringPlays: Play[], homeId: number) {
  const runs: any[] = [];
  let cur: any = null;
  for (const p of scoringPlays) {
    const side = p.team_id === homeId ? "home" : "away";
    if (cur && cur.team === side) {
      cur.points += p.value;
      cur.end_t = p.t;
      cur.end_clock = p.clock;
      cur.end_period = p.period;
      cur.to = [p.away, p.home];
    } else {
      if (cur && cur.points >= RUN_MIN) runs.push(cur);
      cur = {
        team: side, points: p.value, start_t: p.t, end_t: p.t,
        start_clock: p.clock, start_period: p.period, end_clock: p.clock, end_period: p.period,
        from: [p.away - (side === "away" ? p.value : 0), p.home - (side === "home" ? p.value : 0)],
        to: [p.away, p.home],
      };
    }
  }
  if (cur && cur.points >= RUN_MIN) runs.push(cur);
  return runs;
}

const pick = (p: Play) => ({ t: p.t, period: p.period, clock: p.clock, home: p.home, away: p.away, text: p.text, scoring: p.scoring });

/** Points, rebounds and assists leaders per team from a period box (for a cutoff,
 *  where ESPN's own leaders would give away the final lines). */
function leadersFrom(pb: PeriodBox) {
  const out: any[] = [];
  const cats: [string, "pts" | "reb" | "ast"][] = [["Points", "pts"], ["Rebounds", "reb"], ["Assists", "ast"]];
  for (const side of ["away", "home"] as Side[]) {
    for (const [category, k] of cats) {
      let best: { p: (typeof pb.home.players)[number]; v: number } | null = null;
      for (const p of pb[side].players) {
        const v = p.by_period.reduce((a, l) => a + l[k], 0);
        if (v > 0 && (!best || v > best.v)) best = { p, v };
      }
      if (best) out.push({ team: pb[side].abbr, category, player: best.p.name, value: String(best.v), headshot: best.p.headshot });
    }
  }
  return out;
}

/** Team shooting line (the shape parseBoxscore gives) from period-box totals. */
function boxFrom(pb: PeriodBox) {
  const out: Record<string, Record<string, string>> = {};
  const pct = (m: number, a: number) => (a ? ((100 * m) / a).toFixed(1) : "0");
  for (const side of ["away", "home"] as Side[]) {
    const t = pb[side].totals;
    out[side] = {
      abbr: pb[side].abbr,
      fg: `${t.fgm}-${t.fga}`, fg_pct: pct(t.fgm, t.fga),
      tp: `${t.tpm}-${t.tpa}`, tp_pct: pct(t.tpm, t.tpa),
      ft: `${t.ftm}-${t.fta}`,
      reb: String(t.reb), ast: String(t.ast), stl: String(t.stl), blk: String(t.blk), tov: String(t.tov),
    };
  }
  return out;
}

/** Pace, ratings, Four Factors, clutch and droughts from a period box. */
function analyticsFrom(pb: PeriodBox) {
  const clutchPlayers = (["away", "home"] as Side[])
    .flatMap((side) => pb[side].players.filter((p) => p.clutch.pts || p.clutch.fga || p.clutch.fta).map((p) => ({ team: pb[side].abbr, side, name: p.name, ...p.clutch })))
    .sort((a, b) => b.pts - a.pts || b.pm - a.pm)
    .slice(0, 6);
  return {
    ratings: pb.game_minutes > 0 ? teamRatings(pb.away.totals, pb.home.totals, pb.game_minutes) : null,
    clutch: { seconds: pb.clutch_seconds, away: pb.away.clutch, home: pb.home.clutch, players: clutchPlayers },
    droughts: pb.droughts,
    since_score: pb.since_score,
  };
}

/** The pulse of a game from its ESPN summary, optionally stopped at `until`. */
export function analyze(j: any, eventId: string, until: number | null = null) {
  const [teams, comp] = teamsOf(j);
  const homeId = teams.home.espn_id;
  const stype = comp.status?.type ?? {};
  const status: any = {
    state: stype.state ?? "",
    detail: stype.shortDetail || stype.detail || "",
    period: int(comp.status?.period),
    clock: comp.status?.displayClock ?? "",
  };

  const all: Play[] = [];
  for (const p of j.plays ?? []) {
    const period = int(p.period?.number, 1) || 1;
    const clock = p.clock?.displayValue ?? "";
    all.push({
      id: String(p.id),
      t: elapsed(period, clock),
      period,
      clock,
      home: int(p.homeScore),
      away: int(p.awayScore),
      text: String(p.text ?? "").replace(/\s+/g, " "),
      scoring: !!p.scoringPlay,
      value: int(p.scoreValue),
      team_id: int(p.team?.id),
    });
  }
  const plays = until === null ? all : playsThrough(all, until);
  const byId = new Map(plays.map((p) => [p.id, p]));
  const scoring = plays.filter((p) => p.scoring && p.value > 0);
  const pb = periodBox(j, { until });

  let spoiler: any = null;
  if (until !== null) {
    const next = all.find((p) => p.t > until);
    const last = plays.at(-1);
    teams.home.score = last?.home ?? 0;
    teams.away.score = last?.away ?? 0;
    for (const side of ["home", "away"] as Side[]) {
      teams[side].linescores = pb[side].by_period.map((l) => l.pts);
      teams[side].record = ""; // a record that counts this game would give the result away
    }
    // caught up: a live game whose newest play is already in view
    const caughtUp = status.state === "in" && !next;
    spoiler = { until, period: pb.through.period, clock: pb.through.clock, next_t: next?.t ?? null, caught_up: caughtUp };
    if (!caughtUp) {
      status.detail = pb.through.clock === "0:00" ? `End of ${periodLabel(pb.through.period)}` : `${periodLabel(pb.through.period)} ${pb.through.clock}`;
      status.period = pb.through.period;
      status.clock = pb.through.clock;
    }
  }

  let timeline: any[] = [];
  for (const wp of j.winprobability ?? []) {
    const p = byId.get(String(wp.playId));
    if (!p) continue;
    timeline.push({ ...pick(p), wp: round(num(wp.homeWinPercentage, 0.5) * 100, 1) });
  }
  if (!timeline.length && !(j.winprobability ?? []).length) {
    // no WP model (e.g. some preseason games) — chart the margin instead
    timeline = plays.map((p) => ({ ...pick(p), wp: null }));
  }
  timeline.sort((a, b) => a.t - b.t);

  // Momentum: biggest win-probability swings
  let swings: any[] = [];
  for (let i = 1; i < timeline.length; i++) {
    const a = timeline[i - 1];
    const b = timeline[i];
    if (a.wp !== null && b.wp !== null) swings.push({ ...b, delta: round(b.wp - a.wp, 1) });
  }
  swings = swings.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta)).slice(0, 6);
  swings.sort((a, b) => a.t - b.t);

  // Lead changes, ties, largest leads
  let leadChanges = 0;
  let ties = 0;
  let leader: string | null = null;
  const biggest: Record<string, any> = {
    home: { margin: 0, t: 0, clock: "", period: 1 },
    away: { margin: 0, t: 0, clock: "", period: 1 },
  };
  for (const p of scoring) {
    const diff = p.home - p.away;
    const now = diff > 0 ? "home" : diff < 0 ? "away" : null;
    if (now === null) ties++;
    else if (leader && now !== leader) leadChanges++;
    if (now) {
      leader = now;
      if (Math.abs(diff) > biggest[now].margin) biggest[now] = { margin: Math.abs(diff), t: p.t, clock: p.clock, period: p.period };
    }
  }

  let leaders: any[] = [];
  if (until === null) {
    for (const team of j.leaders ?? []) {
      const abbr = team.team?.abbreviation ?? "";
      for (const cat of (team.leaders ?? []).slice(0, 3)) {
        const top = cat.leaders?.[0] ?? {};
        const ath = top.athlete ?? {};
        leaders.push({
          team: abbr, category: cat.displayName ?? "", player: ath.displayName ?? "",
          value: top.displayValue ?? "", headshot: ath.headshot?.href ?? "",
        });
      }
    }
  }
  if (!leaders.length) leaders = leadersFrom(pb);

  // A cutoff shows only the periods reached, so the axis can't hint at overtime.
  const reached = plays.length ? Math.max(...plays.map((p) => p.period)) : 1;
  const totalPeriods = until === null ? Math.max(4, status.period, reached) : Math.max(4, pb.through.period);
  return {
    event_id: String(eventId),
    status,
    teams,
    timeline,
    game_length: elapsed(totalPeriods, "0:00"),
    periods: Array.from({ length: totalPeriods }, (_, i) => ({ label: periodLabel(i + 1), start: elapsed(i + 1, i + 1 <= 4 ? "12:00" : "5:00") })),
    runs: detectRuns([...scoring].sort((a, b) => a.t - b.t), homeId),
    swings,
    lead_changes: leadChanges,
    ties,
    biggest_lead: biggest,
    leaders,
    box: until === null ? parseBoxscore(j) : boxFrom(pb),
    analytics: analyticsFrom(pb),
    recent_plays: plays.slice(-8).map((p) => p.text),
    venue: j.gameInfo?.venue?.fullName ?? "",
    spoiler,
  };
}

export async function build(eventId: string, cache?: Cache, until: number | null = null): Promise<any> {
  const key = `pulse2_${eventId}`;
  if (cache && until === null) {
    const hit = await cache.get<any>(key, null);
    if (hit && Object.keys(hit).length) return hit;
  }
  const out = analyze(await fetchEspnSummary(eventId), eventId, until);
  if (cache && until === null && out.status.state === "post" && out.timeline.length) await cache.set(key, out);
  return out;
}

const signed1 = (x: number) => `${x >= 0 ? "+" : ""}${x.toFixed(1)}`;
const mmss = (s: number) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, "0")}`;

/** Plain-text game brief for the AI broadcaster recap, optionally as of `until`. */
export async function recapContext(eventId: string, until: number | null = null): Promise<string> {
  const p = await build(eventId, undefined, until);
  const h = p.teams.home;
  const a = p.teams.away;
  const st = p.status;
  const paused = p.spoiler && !p.spoiler.caught_up;
  const rec = (t: any) => (t.record ? ` (${t.record})` : "");
  const lines = [
    `GAME: ${a.app_name}${rec(a)} at ${h.app_name}${rec(h)}` + (p.venue ? ` — ${p.venue}` : ""),
    paused
      ? `STATUS: ${st.detail} — the viewer is watching a replay paused here. This is everything that has happened so far; the game is NOT over.`
      : `STATUS: ${st.detail} (${st.state === "post" ? "FINAL" : st.state === "in" ? "LIVE" : "NOT STARTED"})`,
    `SCORE: ${a.abbr} ${a.score} – ${h.abbr} ${h.score}`,
  ];
  if (h.linescores.length) {
    const n = Math.min(h.linescores.length, a.linescores.length);
    lines.push(
      "BY PERIOD: " +
        Array.from({ length: n }, (_, i) => `${periodLabel(i + 1)} ${a.abbr} ${a.linescores[i]}-${h.linescores[i]} ${h.abbr}`).join(" | "),
    );
  }
  const lastWp = p.timeline.at(-1)?.wp;
  if (p.timeline.length && lastWp !== null && lastWp !== undefined) {
    lines.push(`WIN PROBABILITY NOW: ${h.abbr} ${lastWp.toFixed(0)}% / ${a.abbr} ${(100 - lastWp).toFixed(0)}%`);
  }
  lines.push(`LEAD CHANGES: ${p.lead_changes}, TIES: ${p.ties}`);
  for (const side of ["away", "home"]) {
    const b = p.biggest_lead[side];
    if (b.margin) lines.push(`${p.teams[side].abbr} BIGGEST LEAD: ${b.margin} (${periodLabel(b.period)} ${b.clock})`);
  }
  if (p.runs.length) {
    lines.push("SCORING RUNS (unanswered):");
    for (const r of p.runs) {
      lines.push(
        `  ${p.teams[r.team].abbr} ${r.points}-0 run, ${periodLabel(r.start_period)} ${r.start_clock} → ` +
          `${periodLabel(r.end_period)} ${r.end_clock} (score went ${r.from[0]}-${r.from[1]} → ${r.to[0]}-${r.to[1]}, away-home)`,
      );
    }
  }
  if (p.swings.length) {
    lines.push("BIGGEST MOMENTUM SWINGS (home win-prob change):");
    for (const s of p.swings) lines.push(`  ${periodLabel(s.period)} ${s.clock}: ${s.text} (${signed1(s.delta)} pts)`);
  }
  if (p.leaders.length) {
    lines.push("LEADERS: " + p.leaders.map((l: any) => `${l.team} ${l.category}: ${l.player} ${l.value}`).join("; "));
  }
  for (const side of ["away", "home"]) {
    const b = p.box[side];
    if (b) lines.push(`${b.abbr} TEAM: FG ${b.fg} (${b.fg_pct}%), 3P ${b.tp} (${b.tp_pct}%), REB ${b.reb}, AST ${b.ast}, TOV ${b.tov}`);
  }
  const an = p.analytics;
  if (an?.ratings) {
    for (const side of ["away", "home"] as Side[]) {
      const r = an.ratings[side];
      const f = r.factors;
      lines.push(`${p.teams[side].abbr} ADVANCED: ORtg ${r.ortg}, eFG ${f.efg}%, TOV ${f.tov}%, OREB ${f.oreb}%, FT rate ${f.ftr} (pace ${r.pace})`);
    }
  }
  for (const side of ["away", "home"] as Side[]) {
    const d = an?.droughts?.[side];
    if (d && d.seconds >= 150) {
      lines.push(`${p.teams[side].abbr} LONGEST SCORING DROUGHT: ${mmss(d.seconds)} (${periodLabel(d.from.period)} ${d.from.clock} → ${periodLabel(d.to.period)} ${d.to.clock})${d.ongoing ? ", still going" : ""}`);
    }
  }
  if (an?.clutch?.seconds > 0) {
    const c = an.clutch;
    lines.push(`CLUTCH (last 5 min, within 5): ${a.abbr} ${c.away.pts} – ${h.abbr} ${c.home.pts}` +
      (c.players.length ? `; ${c.players.slice(0, 3).map((x: any) => `${x.name} ${x.pts} pts`).join(", ")}` : ""));
  }
  if (p.recent_plays.length) lines.push("LAST PLAYS: " + p.recent_plays.join(" / "));
  return lines.join("\n");
}
