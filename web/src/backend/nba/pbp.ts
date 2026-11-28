/** Box scores rebuilt from ESPN play-by-play: every player's line per period
 *  (with minutes and +/- from lineup tracking), clutch stats and scoring
 *  droughts. Everything can stop at a moment of the game (`until`, game
 *  seconds elapsed), which is what lets Game Pulse replay a game without
 *  spoiling it.
 *
 *  What ESPN's plays carry (checked against real games): `participants` lists
 *  the shooter then the assister on a make, the shooter then the blocker on a
 *  blocked shot, the ball-handler then the stealer on a turnover, and the
 *  player coming in then the one going out on a substitution. Substitutions
 *  are logged at the start of every period too, so lineups can be followed. */

import type { Counting } from "../../../../shared/advanced";
import type { Cache } from "../cache";
import { fetchEspnSummary, fetchNbaBox, fetchScoreboard, parseEspnBox } from "./data";
import { int, statsGet } from "./stats";
import { getTeamName } from "./teams";

export type Side = "home" | "away";

const QUARTER = 12 * 60;
const OT = 5 * 60;
const CLUTCH_SECONDS = 5 * 60;
const CLUTCH_MARGIN = 5;

function clockSecs(s: string): number {
  if (typeof s !== "string") return 0;
  if (s.includes(":")) {
    const [m, sec] = s.split(":");
    const v = parseInt(m, 10) * 60 + parseFloat(sec);
    return Number.isFinite(v) ? v : 0;
  }
  const v = parseFloat(s);
  return Number.isFinite(v) ? v : 0;
}

const periodLength = (p: number) => (p <= 4 ? QUARTER : OT);
export const periodStart = (p: number) => (p <= 4 ? (p - 1) * QUARTER : 4 * QUARTER + (p - 5) * OT);
export const periodEnd = (p: number) => periodStart(p) + periodLength(p);

/** Game seconds elapsed at (period, clock remaining). */
export function elapsed(period: number, clock: string): number {
  const p = Math.max(1, Math.trunc(period || 1));
  return Math.round((periodStart(p) + Math.max(0, periodLength(p) - clockSecs(clock))) * 10) / 10;
}

/** The period a moment of the game falls in (a period's last instant counts as the next one's start). */
export function periodOf(t: number): number {
  return t < 4 * QUARTER ? Math.floor(Math.max(0, t) / QUARTER) + 1 : 5 + Math.floor((t - 4 * QUARTER) / OT);
}

export const periodLabel = (p: number) => (p <= 4 ? `Q${p}` : p === 5 ? "OT" : `${p - 4}OT`);

const fmtClock = (secs: number) => {
  const s = Math.max(0, Math.round(secs));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

/** (period, clock) for a moment of the game; a period's end reads "Q1 0:00", not "Q2 12:00". */
export function momentOf(t: number): { period: number; clock: string } {
  let p = periodOf(t);
  if (p > 1 && t === periodStart(p)) p -= 1;
  return { period: p, clock: fmtClock(periodEnd(p) - t) };
}

// ── Plays ────────────────────────────────────────────────────────────────────

export type Kind = "shot" | "ft" | "reb" | "tov" | "foul" | "sub" | "end" | "other";

export interface Ev {
  t: number;
  period: number;
  clock: string;
  /** Score after the play. */
  home: number;
  away: number;
  kind: Kind;
  side: Side | null;
  /** The main player (shooter, rebounder, ball-handler, fouler, sub coming in). */
  a: string;
  /** The second player: assister, blocker, stealer, or the sub going out. */
  b: string;
  made: boolean;
  pts: number;
  three: boolean;
  offensive: boolean;
  text: string;
}

function classify(type: string, p: any): Kind {
  if (/^end (of )?(period|game)/i.test(type)) return "end";
  if (/substitution/i.test(type)) return "sub";
  if (/free throw/i.test(type)) return "ft";
  // a missed end-of-period heave isn't a shot attempt in the official box
  if (/heave/i.test(type) && !p.scoringPlay) return "other";
  if (p.shootingPlay) return "shot";
  if (/rebound/i.test(type)) return "reb";
  if (/turnover|traveling/i.test(type)) return "tov";
  if (/foul|charge/i.test(type) && !/technical/i.test(type) && !/technical/i.test(p.text ?? "")) return "foul";
  return "other";
}

/** Whether a missed shot was a three. ESPN usually says so ("three point"),
 *  but not always ("misses 26-foot running jump shot", "misses running pullup
 *  jump shot"). Then the stated distance or the spot decides. ESPN's x runs
 *  0-50 across the court with the hoop near (25, 1), so the corner three
 *  (22 feet) is x <= 3 or x >= 47 near the baseline and the arc elsewhere is
 *  23'9" out. */
function isThree(text: string, coord?: { x?: unknown; y?: unknown }): boolean {
  if (/three point|3-pt|3pt/i.test(text)) return true;
  if (/two point/i.test(text)) return false;
  const m = text.match(/(\d+)-foot/);
  const feet = m ? parseInt(m[1], 10) : null;
  if (feet !== null && feet >= 24) return true;
  if (feet !== null && feet <= 21) return false;
  const x = Number(coord?.x);
  const y = Number(coord?.y);
  if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 50 || y < -5) return false;
  if (y <= 9 && (x <= 3 || x >= 47)) return true;
  return Math.hypot(x - 25, y - 1) >= 23.5;
}

/** ESPN's plays as game events, in order, each tagged with the side it belongs to. */
export function normalizePlays(j: any, sideOfPlayer: Map<string, Side>, sideOfTeam: Map<number, Side>): Ev[] {
  const out: Ev[] = [];
  for (const p of j?.plays ?? []) {
    const period = int(p.period?.number, 1) || 1;
    const clock: string = p.clock?.displayValue ?? "";
    const type = String(p.type?.text ?? "").replace(/\s+/g, " ").trim();
    const text = String(p.text ?? "").replace(/\s+/g, " ").trim();
    const kind = classify(type, p);
    const ids: string[] = (p.participants ?? []).map((x: any) => String(x?.athlete?.id ?? "")).filter(Boolean);
    const made = !!p.scoringPlay;
    const value = int(p.scoreValue);
    let b = "";
    if (kind === "shot") b = (made ? /assist/i : / blocks? /i).test(text) ? (ids[1] ?? "") : "";
    else if (kind === "tov") b = /steal/i.test(text) ? (ids[1] ?? "") : "";
    else if (kind === "sub") b = ids[1] ?? "";
    const a = kind === "end" || kind === "other" ? "" : (ids[0] ?? "");
    const side = (a && sideOfPlayer.get(a)) || sideOfTeam.get(int(p.team?.id)) || null;
    out.push({
      t: elapsed(period, clock),
      period,
      clock,
      home: int(p.homeScore),
      away: int(p.awayScore),
      kind,
      side,
      a,
      b,
      made,
      pts: made && (kind === "shot" || kind === "ft") ? value || (kind === "ft" ? 1 : 2) : 0,
      three: kind === "shot" && (made ? value === 3 : isThree(text, p.coordinate)),
      offensive: kind === "reb" && /offensive/i.test(type),
      text,
    });
  }
  return out;
}

// ── Lines ────────────────────────────────────────────────────────────────────

/** A box line: counting stats, +/- and seconds on the floor. */
export interface Line extends Counting {
  pm: number;
  sec: number;
}

const FIELDS = ["pts", "fgm", "fga", "tpm", "tpa", "ftm", "fta", "oreb", "dreb", "reb", "ast", "stl", "blk", "tov", "pf", "pm", "sec"] as const;

export const emptyLine = (): Line => Object.fromEntries(FIELDS.map((f) => [f, 0])) as unknown as Line;

export function addLines(lines: Line[]): Line {
  const out = emptyLine();
  for (const l of lines) for (const f of FIELDS) out[f] += l[f];
  out.sec = Math.round(out.sec * 10) / 10;
  return out;
}

export interface PeriodPlayer {
  pid: number;
  espn_id: string;
  name: string;
  pos: string;
  starter: boolean;
  dnp: string;
  headshot: string;
  /** One line per period, Q1 first. */
  by_period: Line[];
  clutch: Line;
}

export interface PeriodSide {
  abbr: string;
  espn_id: number;
  score: number;
  players: PeriodPlayer[];
  /** Team totals per period, including team rebounds and team turnovers. */
  by_period: Line[];
  totals: Line;
  clutch: Line;
}

export interface Drought {
  seconds: number;
  from: { period: number; clock: string };
  to: { period: number; clock: string };
  /** Still going at the end of the data (a live game, or a paused replay). */
  ongoing: boolean;
}

export interface PeriodBox {
  source: "espn";
  state: string;
  final: boolean;
  periods: string[];
  /** The moment the data runs to. */
  through: { t: number; period: number; clock: string };
  /** Clock minutes the data covers, for pace. */
  game_minutes: number;
  away: PeriodSide;
  home: PeriodSide;
  /** Clock time played in the clutch: last 5:00 of the 4th or OT, margin 5 or less. */
  clutch_seconds: number;
  droughts: Record<Side, Drought | null>;
  /** Seconds since each team last scored. */
  since_score: Record<Side, number>;
}

/** Subs happen only at dead balls, so a field goal at the same moment as a sub
 *  came first, even when ESPN logs it after (a basket restored by a coach's
 *  challenge lands behind the subs made during the review). Free throws stay
 *  where they are: subs between them are real. */
function liveBallFirst(evs: Ev[]): Ev[] {
  const out = [...evs];
  for (let i = 1; i < out.length; i++) {
    if (out[i].kind !== "shot") continue;
    // step back over the subs (and timeouts, reviews…) logged at the same moment
    let k = i;
    let to = i;
    while (k > 0 && (out[k - 1].kind === "sub" || out[k - 1].kind === "other") && out[k - 1].t === out[i].t && out[k - 1].period === out[i].period) {
      k--;
      if (out[k].kind === "sub") to = k;
    }
    if (to < i) out.splice(to, 0, out.splice(i, 1)[0]);
  }
  return out;
}

/** The plays up to a moment, inclusive. A moment on a period boundary belongs to
 *  the period that just ended, so "end of Q2" doesn't pull in Q3's opening subs. */
export function playsThrough<T extends { t: number; period: number }>(plays: T[], until: number): T[] {
  const last = momentOf(until).period;
  return plays.filter((e) => e.t < until || (e.t === until && e.period <= last));
}

const other = (s: Side): Side => (s === "home" ? "away" : "home");

/**
 * Rebuild the game from its plays, stopping at `until` (game seconds elapsed;
 * plays at exactly that moment count). Without `until` it runs to the latest
 * play, or to the live game clock.
 */
export function periodBox(j: any, opts: { until?: number | null } = {}): PeriodBox {
  const comp = j?.header?.competitions?.[0] ?? {};
  const state: string = comp.status?.type?.state ?? "";
  const meta = parseEspnBox(j);
  const sideOfTeam = new Map<number, Side>();
  const teamMeta: Record<Side, { abbr: string; espn_id: number }> = { home: { abbr: "", espn_id: 0 }, away: { abbr: "", espn_id: 0 } };
  for (const c of comp.competitors ?? []) {
    if (c.homeAway !== "home" && c.homeAway !== "away") continue;
    sideOfTeam.set(int(c.team?.id), c.homeAway);
    teamMeta[c.homeAway as Side] = { abbr: c.team?.abbreviation ?? "", espn_id: int(c.team?.id) };
  }
  const headshots = new Map<string, string>();
  for (const tm of j?.boxscore?.players ?? []) {
    for (const a of tm.statistics?.[0]?.athletes ?? []) headshots.set(String(a.athlete?.id ?? ""), a.athlete?.headshot?.href ?? "");
  }

  const sideOf = new Map<string, Side>();
  const players = new Map<string, PeriodPlayer>();
  const roster: Record<Side, PeriodPlayer[]> = { home: [], away: [] };
  for (const side of ["away", "home"] as Side[]) {
    for (const p of meta[side]?.players ?? []) {
      const id = String(p.espn_id ?? "");
      if (!id) continue;
      const pp: PeriodPlayer = {
        pid: 0, espn_id: id, name: p.name, pos: p.pos, starter: !!p.starter, dnp: p.dnp,
        headshot: headshots.get(id) ?? "", by_period: [], clutch: emptyLine(),
      };
      players.set(id, pp);
      sideOf.set(id, side);
      roster[side].push(pp);
    }
  }

  const all = liveBallFirst(normalizePlays(j, sideOf, sideOfTeam));
  const until = opts.until ?? null;
  const events = until === null ? all : playsThrough(all, until);

  // Where the data ends: the cutoff, the live clock, or the last play.
  const lastT = events.at(-1)?.t ?? 0;
  let endT = lastT;
  if (until !== null) endT = state === "in" ? Math.min(until, Math.max(lastT, liveT(comp))) : until;
  else if (state === "in") endT = Math.max(lastT, liveT(comp));
  if (until !== null && state === "post") endT = Math.min(endT, Math.max(lastT, all.at(-1)?.t ?? 0));

  const teamExtra: Record<Side, Line[]> = { home: [], away: [] };
  const teamClutch: Record<Side, Line> = { home: emptyLine(), away: emptyLine() };
  const on: Record<Side, Set<string>> = { home: new Set(), away: new Set() };
  const since = new Map<string, number>();
  const subbed = new Set<string>(); // players with a substitution this period
  let period = 1;

  const lineAt = (arr: Line[], p: number) => {
    while (arr.length < p) arr.push(emptyLine());
    return arr[p - 1];
  };
  const pline = (id: string) => lineAt(players.get(id)!.by_period, period);
  const credit = (id: string, to: number) => {
    const from = since.get(id);
    if (from === undefined || !players.has(id)) return;
    pline(id).sec += Math.max(0, to - from);
    since.set(id, to);
  };
  const enter = (id: string, t: number) => {
    const s = sideOf.get(id);
    if (!s || on[s].has(id)) return;
    on[s].add(id);
    since.set(id, t);
  };
  const leave = (id: string, t: number) => {
    const s = sideOf.get(id);
    if (!s || !on[s].has(id)) return;
    credit(id, t);
    on[s].delete(id);
    since.delete(id);
  };
  const advance = (to: number) => {
    // close the period(s) that ended before `to`, carrying lineups over
    while (to > period) {
      for (const s of ["home", "away"] as Side[]) for (const id of on[s]) credit(id, periodEnd(period));
      period++;
      subbed.clear();
      for (const s of ["home", "away"] as Side[]) for (const id of on[s]) since.set(id, periodStart(period));
    }
  };
  /** Someone the play names who the lineup says is sitting: put them in. */
  const ensureOn = (id: string, t: number) => {
    const s = sideOf.get(id);
    if (!id || !s || on[s].has(id)) return;
    enter(id, subbed.has(id) ? t : periodStart(period));
  };

  for (const s of ["home", "away"] as Side[]) for (const p of roster[s]) if (p.starter) enter(p.espn_id, 0);

  /** Apply one play's stats through `get` (a player's line) and `team` (team-only events). */
  const apply = (e: Ev, get: (id: string) => Line | null, team: (s: Side) => Line, plusMinus: boolean) => {
    const A = e.a ? get(e.a) : null;
    const B = e.b ? get(e.b) : null;
    switch (e.kind) {
      case "shot":
        if (A) {
          A.fga++;
          if (e.three) A.tpa++;
          if (e.made) {
            A.fgm++;
            if (e.three) A.tpm++;
            A.pts += e.pts;
            if (B) B.ast++;
          } else if (B) B.blk++;
        }
        break;
      case "ft":
        if (A) {
          A.fta++;
          if (e.made) {
            A.ftm++;
            A.pts += e.pts;
          }
        }
        break;
      case "reb": {
        const L = A ?? (e.side ? team(e.side) : null);
        if (L) {
          L.reb++;
          if (e.offensive) L.oreb++;
          else L.dreb++;
        }
        break;
      }
      case "tov": {
        const L = A ?? (e.side ? team(e.side) : null);
        if (L) L.tov++;
        if (B) B.stl++;
        break;
      }
      case "foul":
        if (A) A.pf++;
        break;
    }
    if (plusMinus && e.pts > 0 && e.side) {
      for (const id of on[e.side]) {
        const L = get(id);
        if (L) L.pm += e.pts;
      }
      for (const id of on[other(e.side)]) {
        const L = get(id);
        if (L) L.pm -= e.pts;
      }
    }
  };

  let clutchSeconds = 0;
  let prev = { t: 0, home: 0, away: 0 };
  let clutchNow = false;
  const scored: Record<Side, { t: number; ev: Ev | null }[]> = { home: [{ t: 0, ev: null }], away: [{ t: 0, ev: null }] };

  for (const e of events) {
    if (clutchNow) clutchSeconds += Math.max(0, e.t - prev.t);
    if (e.period > period) advance(e.period);
    if (e.kind === "sub") {
      if (e.b) leave(e.b, e.t);
      if (e.a) enter(e.a, e.t);
      subbed.add(e.a);
      subbed.add(e.b);
    } else {
      ensureOn(e.a, e.t);
      ensureOn(e.b, e.t);
    }
    const inClutch = e.period >= 4 && periodEnd(e.period) - e.t <= CLUTCH_SECONDS && Math.abs(prev.home - prev.away) <= CLUTCH_MARGIN;
    apply(e, (id) => (players.has(id) ? pline(id) : null), (s) => lineAt(teamExtra[s], period), true);
    if (inClutch) apply(e, (id) => players.get(id)?.clutch ?? null, (s) => teamClutch[s], true);
    if (e.pts > 0 && e.side) scored[e.side].push({ t: e.t, ev: e });
    // the clutch clock runs from this play to the next while the game stays close
    clutchNow = e.period >= 4 && periodEnd(e.period) - e.t <= CLUTCH_SECONDS && Math.abs(e.home - e.away) <= CLUTCH_MARGIN && e.kind !== "end";
    prev = { t: e.t, home: e.home, away: e.away };
  }
  if (clutchNow) clutchSeconds += Math.max(0, endT - prev.t);

  // close out to where the data ends
  advance(Math.max(period, momentOf(endT).period));
  for (const s of ["home", "away"] as Side[]) for (const id of on[s]) credit(id, Math.min(endT, periodEnd(period)));

  const nPeriods = Math.max(1, period);
  const sides = {} as Record<Side, PeriodSide>;
  for (const s of ["away", "home"] as Side[]) {
    for (const p of roster[s]) {
      lineAt(p.by_period, nPeriods);
      for (const l of p.by_period) l.sec = Math.round(l.sec * 10) / 10;
    }
    const byPeriod = Array.from({ length: nPeriods }, (_, i) =>
      addLines([...roster[s].map((p) => p.by_period[i]), lineAt(teamExtra[s], i + 1)]),
    );
    const totals = addLines(byPeriod);
    sides[s] = {
      ...teamMeta[s],
      score: totals.pts,
      players: roster[s],
      by_period: byPeriod,
      totals,
      clutch: addLines([...roster[s].map((p) => p.clutch), teamClutch[s]]),
    };
    // team +/- is just the margin; per-player seconds summed are the team's five spots
    sides[s].totals.pm = 0;
    for (const l of byPeriod) l.pm = 0;
    sides[s].clutch.pm = 0;
  }

  const droughts = {} as Record<Side, Drought | null>;
  const sinceScore = {} as Record<Side, number>;
  const ongoingPossible = until !== null || state === "in";
  for (const s of ["home", "away"] as Side[]) {
    const marks = [...scored[s], { t: endT, ev: null as Ev | null }];
    let best: Drought | null = null;
    for (let i = 1; i < marks.length; i++) {
      const gap = marks[i].t - marks[i - 1].t;
      if (gap > 0 && (!best || gap > best.seconds)) {
        const isEnd = i === marks.length - 1;
        best = { seconds: Math.round(gap), from: momentOf(marks[i - 1].t), to: momentOf(marks[i].t), ongoing: isEnd && ongoingPossible };
      }
    }
    droughts[s] = best;
    sinceScore[s] = Math.round(endT - scored[s].at(-1)!.t);
  }

  const through = { t: endT, ...momentOf(endT) };
  return {
    source: "espn",
    state,
    final: state === "post" && until === null,
    periods: Array.from({ length: nPeriods }, (_, i) => periodLabel(i + 1)),
    through,
    game_minutes: Math.round((endT / 60) * 10) / 10,
    away: sides.away,
    home: sides.home,
    clutch_seconds: Math.round(clutchSeconds),
    droughts,
    since_score: sinceScore,
  };
}

// ── Fetching ─────────────────────────────────────────────────────────────────

/** Period box for an ESPN event, live or final (the summary is memoized in data.ts). */
export async function fetchPeriods(eventId: string | number, until?: number | null): Promise<PeriodBox> {
  return periodBox(await fetchEspnSummary(eventId), { until });
}

/** The ESPN event for an nba.com game id: the game's date and home team from
 *  nba.com, then that day's ESPN scoreboard. Games don't move, so it's kept. */
export async function espnEventFor(gameId: string, cache: Cache): Promise<string | null> {
  const key = `espn_event_${gameId}`;
  const hit = await cache.get<string>(key, null);
  if (hit) return hit;
  const s = (await statsGet("boxscoresummaryv3", { GameID: gameId })).boxScoreSummary ?? {};
  // gameCode is "20261125/CLENYK"
  const day = String(s.gameCode ?? "").split("/")[0];
  const home = getTeamName(s.homeTeam?.teamId);
  if (!/^\d{8}$/.test(day) || !home) return null;
  const board = await fetchScoreboard(day);
  const g = board.games.find((x) => x.home.app_name === home);
  if (!g) return null;
  await cache.set(key, g.id);
  return g.id;
}

const nameKey = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z]/g, "");

/** Period box for an nba.com game: ESPN's plays, with nba.com player ids
 *  attached (matched by name) so rows still open player pages. */
export async function nbaGamePeriods(gameId: string, cache: Cache): Promise<PeriodBox> {
  const eid = await espnEventFor(gameId, cache);
  if (!eid) throw new Error("no matching ESPN game");
  const [pb, box] = await Promise.all([fetchPeriods(eid), fetchNbaBox(gameId).catch(() => null)]);
  if (box) {
    for (const side of ["away", "home"] as Side[]) {
      const ids = new Map<string, number>(((box as any)[side]?.players ?? []).map((p: any) => [nameKey(p.name), p.pid]));
      for (const p of pb[side].players) p.pid = ids.get(nameKey(p.name)) ?? 0;
    }
  }
  return pb;
}

/** The live game clock as game seconds elapsed. */
function liveT(comp: any): number {
  const p = int(comp?.status?.period);
  return p ? elapsed(p, comp?.status?.displayClock ?? "") : 0;
}
