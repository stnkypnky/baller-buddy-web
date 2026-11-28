/** Agent tools (port of backend/llm/tools.py): JSON-schema tool specs +
 *  executors wrapping the data layer. Specs are provider-neutral
 *  ({name, description, parameters}); the adapters translate them. */

import * as adv from "../../../../shared/advanced";
import type { Cache } from "../cache";
import { currentSeason, parseSeasonType, SEASON_TYPE_FULL, SEASON_TYPE_PLAYOFFS, seasonStartYear, seasonStr } from "../config";
import * as news from "../news";
import * as data from "../nba/data";
import * as history from "../nba/history";
import * as pbp from "../nba/pbp";
import * as services from "../nba/services";
import { round } from "../nba/stats";
import { ESPN_ID_TO_NAME, findTeam, getTeamAbbr, getTeamName, type Team } from "../nba/teams";
import * as pulse from "../pulse";
import { zoneSummary } from "./shotzones";

export const MAX_RESULT_CHARS = 9000;
/** Compact text tools that cover a whole slate or league: they get room for
 *  all of it even when results are kept short (local models). */
const WHOLE_LEAGUE = new Set(["get_scoreboard", "get_game_previews","get_standings", "get_season_games", "get_player_career", "compare_players"]);
const WHOLE_LEAGUE_CHARS = 7000;

const SEASON = { type: "string", description: "e.g. '2025-26'; omit for current." };
const STYPE = { type: "string", enum: ["regular", "playoffs", "full"], description: "Default regular." };
const TEAM = { type: "string", description: "Team name or tricode, e.g. 'Lakers', 'BOS'." };

export interface ToolSpec {
  name: string;
  description: string;
  parameters: { type: "object"; properties: Record<string, any>; required?: string[] };
}

export const SPECS: ToolSpec[] = [
  {
    name: "get_game_previews",
    description:
      "Every game on a date in one call: tip time, records, seeds, last 10, net ratings, players out, betting line, " +
      "the app's estimated winner and win %, season series; for live/final games the score (OT, close, blowout) and each team's leaders. " +
      "For matchups, previews, predictions, and which past games were worth watching.",
    parameters: { type: "object", properties: {
      date: { type: "string", description: "YYYY-MM-DD; omit for today." },
      team: { ...TEAM, description: "Only this team's game." },
    } },
  },
  {
    name: "get_standings",
    description: "League standings (seed, W-L, games back, streak, last 10) for both conferences.",
    parameters: { type: "object", properties: {
      season: SEASON,
      conference: { type: "string", enum: ["East", "West"], description: "Limit to one conference." },
    } },
  },
  {
    name: "get_team_report",
    description: "Full report for one team: record, seed, per-game averages (regular + playoffs), recent-season history, key players and recent games.",
    parameters: { type: "object", properties: { team: TEAM, season: SEASON }, required: ["team"] },
  },
  {
    name: "get_team_games",
    description: "A team's game log, newest first, with scores, +/- and game_id (usable with get_game_details). Includes tonight's finished game even before nba.com logs it.",
    parameters: { type: "object", properties: {
      team: TEAM, season: SEASON, season_type: STYPE,
      limit: { type: "integer", description: "Default 10, max 82." },
    }, required: ["team"] },
  },
  {
    name: "get_roster",
    description: "A team's players with per-game stats (min, pts, reb, ast, stl, blk, FG%, 3P%, +/-) and, for the current season, each player's injury status.",
    parameters: { type: "object", properties: { team: TEAM, season: SEASON }, required: ["team"] },
  },
  {
    name: "get_player",
    description: "One player's season: bio (age, height, position, experience, draft), per-game averages, advanced metrics (TS%, USG%…), shot-zone efficiency and recent games.",
    parameters: { type: "object", properties: {
      name: { type: "string", description: "Player's full name, e.g. 'Jayson Tatum'." },
      season: SEASON,
      games: { type: "integer", description: "Recent games to include; default 8, max 82." },
    }, required: ["name"] },
  },
  {
    name: "get_game_details",
    description:
      "How a game went, live or finished: score, status, quarter scores, runs, top performers. " +
      "Easiest: pass `team` for that team's game today (or its most recent one). Or pass a game_id from the scoreboard or a game log.",
    parameters: { type: "object", properties: {
      team: { ...TEAM, description: "That team's game today, or its latest." },
      game_id: { type: "string", description: "From a scoreboard, preview or game log, e.g. 'espn_401810123'." },
      box: {
        type: "boolean",
        description:
          "true adds the full box score: every player who played, split into starters and bench, with each group's totals and " +
          "shooting efficiency (eFG%, TS%), usage and Game Score per player, the bench's share of points and minutes, and who sat. " +
          "Use it for bench, starters, rotation, depth or any player's line.",
      },
      quarter: {
        type: "integer",
        description:
          "One period's box: 1-4 for the quarters, 5 for OT, 6 for 2OT. Every player's line in that period plus each team's " +
          "shooting, offensive rating and Four Factors. Use it for 'who scored in the 4th', 'third-quarter run', 'first-half' (ask 1 and 2).",
      },
    } },
  },
  {
    name: "get_scoreboard",
    description: "Scores and status of every game on a date (live, final or scheduled), each with a game_id for get_game_details.",
    parameters: { type: "object", properties: {
      date: { type: "string", description: "YYYY-MM-DD. Omit for today." },
    } },
  },
  {
    name: "get_upcoming_games",
    description: "Scheduled games over the next two weeks, optionally for one team.",
    parameters: { type: "object", properties: { team: TEAM } },
  },
  {
    name: "compare_teams",
    description: "Head-to-head comparison of two teams: records, per-game stats and every meeting this season.",
    parameters: { type: "object", properties: {
      team_a: TEAM, team_b: TEAM, season: SEASON, season_type: STYPE,
    }, required: ["team_a", "team_b"] },
  },
  {
    name: "get_league_leaders",
    description:
      "Rank all 30 TEAMS by Net Rating, Off Rating, Def Rating, Pace, True Shooting, Eff. FG%, Reb %, Ast/TO, PPG, RPG, APG, FG%, 3P%, Steals, Blocks or Turnovers; `team` adds that team's rank. " +
      "`unit` ranks only the starters' or only the bench's minutes (bench scoring, bench net rating…).",
    parameters: { type: "object", properties: {
      category: { type: "string", description: "One of the categories listed above." },
      season: SEASON,
      top: { type: "integer", description: "Default 10, max 30." },
      team: TEAM,
      unit: { type: "string", enum: ["starters", "bench"], description: "Omit for the whole team." },
    }, required: ["category"] },
  },
  {
    name: "get_player_leaders",
    description:
      "League-wide PLAYER leaderboard for one per-game stat: " +
      data.PLAYER_LEADER_CATEGORIES.map((c) => c[0]).join(", ") +
      ". Any season back to the 1950s. Qualified players only (70% of games; minimum makes for FG%/3P%/FT%). `player` adds that player's rank; `rookies` limits to rookies.",
    parameters: { type: "object", properties: {
      category: { type: "string", description: "One of the categories listed above." },
      season: SEASON,
      top: { type: "integer", description: "Default 10, max 25." },
      player: { type: "string" },
      rookies: { type: "boolean" },
    }, required: ["category"] },
  },
  {
    name: "get_team_history",
    description: "A team season by season: W-L, conference rank, playoff record, Finals, per-game stats.",
    parameters: { type: "object", properties: {
      team: TEAM,
      seasons: { type: "integer", description: "Default 10, max 80." },
    }, required: ["team"] },
  },
  {
    name: "get_season_games",
    description:
      "A season's results, optionally for a team and/or opponent and a date range, by most recent, biggest margin, highest total, " +
      "or watch (the best games to watch: closest and overtime first).",
    parameters: { type: "object", properties: {
      team: TEAM,
      opponent: TEAM,
      season: SEASON,
      season_type: { type: "string", enum: ["regular", "playoffs"] },
      sort: { type: "string", enum: ["recent", "margin", "total", "watch"] },
      from: { type: "string", description: "YYYY-MM-DD, first day (e.g. a month or week ago)." },
      to: { type: "string", description: "YYYY-MM-DD, last day." },
      limit: { type: "integer", description: "Default 10, max 50." },
    } },
  },
  {
    name: "get_news",
    description: "Latest news for a team, or league-wide when no team is given: headlines (default), or trade rumors with who reported them.",
    parameters: { type: "object", properties: {
      team: TEAM,
      kind: { type: "string", enum: ["headlines", "rumors"], description: "headlines (default) or rumors." },
    } },
  },
  {
    name: "get_injuries",
    description: "The current NBA injury report: who is out or questionable, the injury, and the expected return. For one team or the whole league.",
    parameters: { type: "object", properties: { team: TEAM } },
  },
  {
    name: "get_player_career",
    description:
      "Any player's whole career, from any era (e.g. Larry Bird, Bill Russell, LeBron James): every season and playoff run " +
      "(age, team, per-game stats, shooting, TS%), career totals, awards (titles, MVPs, All-NBA, All-Star…), and his best 3- and 5-season stretch. " +
      "Use for past players, a player's prime, or any season before this one.",
    parameters: { type: "object", properties: {
      name: { type: "string", description: "Player's full name." },
      playoffs: { type: "boolean", description: "Include each playoff run (default true)." },
    }, required: ["name"] },
  },
  {
    name: "compare_players",
    description:
      "Two players from any eras side by side: careers, best 5-season stretches (their primes), best seasons, honors, and how much " +
      "the league scored in each one's prime. Pass seasons to compare specific years. Use for hypotheticals and all-time debates.",
    parameters: { type: "object", properties: {
      player_a: { type: "string" },
      player_b: { type: "string" },
      season_a: { type: "string", description: "e.g. '1985-86'; omit for career and prime." },
      season_b: { type: "string" },
    }, required: ["player_a", "player_b"] },
  },
  {
    name: "get_background",
    description: "Background from Wikipedia on any basketball topic: a player's story and accolades, a team's or season's history, a rivalry, an era, a rule change.",
    parameters: { type: "object", properties: {
      topic: { type: "string", description: "e.g. 'Larry Bird', '1985–86 NBA season', 'Celtics–Lakers rivalry'." },
    }, required: ["topic"] },
  },
  {
    name: "web_search",
    description: "Search the web for NBA information not covered by the other tools — quotes, breaking news, history, anything after your training data.",
    parameters: { type: "object", properties: {
      query: { type: "string", description: "Search query." },
    }, required: ["query"] },
  },
];

class ToolError extends Error {}

type Args = Record<string, any>;

/** The season asked for: '2025-26', '2025-2026', '2025/26', or a bare year
 *  for the season that ended in it ('2025' is 2024-25); omitted is this one. */
export function season(args: Args) {
  const s = String(args.season ?? "").trim().toLowerCase();
  if (!s || /^(current|this|now|latest)/.test(s)) return currentSeason();
  const now = seasonStartYear(currentSeason());
  let start = NaN;
  const pair = /^(\d{4})\s*[-–/]\s*(\d{2}|\d{4})$/.exec(s);
  if (pair && +pair[2].slice(-2) === (+pair[1] + 1) % 100) start = +pair[1];
  else if (/^\d{4}$/.test(s)) start = Math.min(+s - 1, now);
  else if (/^(last|previous)/.test(s)) start = now - 1;
  if (!Number.isFinite(start)) throw new ToolError(`'${args.season}' isn't a season. Use the form '${currentSeason()}'.`);
  if (start > now || start < 1946) throw new ToolError(`No NBA season ${args.season}: seasons run from 1946-47 to ${currentSeason()}.`);
  return seasonStr(start);
}

function teamId(name: string) {
  const t = findTeam(name);
  if (!t) throw new ToolError(`Unknown team '${name}'`);
  return t.id;
}

function roundFloats(obj: unknown): unknown {
  if (typeof obj === "number" && !Number.isInteger(obj)) return round(obj, 3);
  if (Array.isArray(obj)) return obj.map(roundFloats);
  if (obj && typeof obj === "object") {
    return Object.fromEntries(Object.entries(obj).filter(([k]) => !k.startsWith("_")).map(([k, v]) => [k, roundFloats(v)]));
  }
  return obj;
}

const clampInt = (v: unknown, def: number, lo: number, hi: number) => Math.max(lo, Math.min(parseInt(String(v ?? def), 10) || def, hi));

// ── player lookup (nba_api's static players list) ────────────────────────────

let players: Promise<[number, string, number][]> | null = null;
const loadPlayers = () => (players ??= import("./players.json").then((m) => m.default as [number, string, number][]));
const fold = (s: string) => s.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase();

async function findPlayers(name: string) {
  const all = await loadPlayers();
  const q = fold(name);
  let hits = all.filter((p) => fold(p[1]) === q);
  if (!hits.length) hits = all.filter((p) => fold(p[1]).includes(q));
  // active players first
  return hits.sort((a, b) => b[2] - a[2]).map(([id, full_name, active]) => ({ id, full_name, is_active: !!active }));
}

/** The player a name means: the bundled list (every player ever), then this season's league. */
async function onePlayer(name: string, cache: Cache) {
  const listed = await findPlayers(name.trim());
  const hits = listed.length ? listed : await findInLeague(name.trim(), currentSeason(), cache);
  if (!hits.length) throw new ToolError(`No NBA player named '${name}'. Check the spelling.`);
  return hits[0];
}

async function findInLeague(name: string, s: string, cache: Cache) {
  const rows = await data.fetchLeaguePlayerStats(s, cache).catch(() => [] as data.LeaguePlayerRow[]);
  const q = fold(name);
  const hits = rows.filter((r) => fold(r.name) === q);
  return (hits.length ? hits : rows.filter((r) => fold(r.name).includes(q))).map((r) => ({ id: r.pid, full_name: r.name, is_active: true }));
}

// ── games: nba.com ids, ESPN ids, or "this team's game" ───────────────────────

interface GameRef {
  id: string;
  espn: boolean;
}

/** nba.com's '0022500123', or ESPN's '401810123' / 'espn_401810123'. */
function parseGameId(raw: string): GameRef | null {
  const s = raw.replace(/^espn[_:-]?/i, "");
  if (/^00\d{8}$/.test(s) && !/^espn/i.test(raw)) return { id: s, espn: false };
  if (/^\d{6,12}$/.test(s)) return { id: s, espn: true };
  return null;
}

const sideHas = (g: data.LiveGame, t: Team) => g.home.espn_id === t.espn_id || g.away.espn_id === t.espn_id;

/** A team's game today (live or final), else its latest final. */
async function teamGame(t: Team, cache: Cache): Promise<[GameRef | null, string]> {
  const today = await data.fetchScoreboard().catch(() => null);
  const g = today?.games.find((x) => sideHas(x, t));
  if (g && g.state !== "pre") return [{ id: g.id, espn: true }, ""];
  const upcoming = g ? `${t.nickname} play later today: ${g.away.abbr} @ ${g.home.abbr}, ${g.status_text}. This is their last game.` : "";
  const finals = (await data.fetchRecentFinals().catch(() => [])).filter((f) => f.home.nba_id === t.id || f.away.nba_id === t.id);
  if (finals.length) {
    const f = finals.reduce((a, b) => (b.date_utc > a.date_utc ? b : a));
    return [{ id: f.espn_id, espn: true }, upcoming];
  }
  const { games } = await services.teamOverview(t.id, currentSeason(), cache);
  const last: any = games.playoffs[0] && games.playoffs[0].iso > (games.regular[0]?.iso ?? "") ? games.playoffs[0] : games.regular[0];
  if (!last) return [null, ""];
  return [last.espn_id ? { id: last.espn_id, espn: true } : { id: last.game_id, espn: false }, upcoming];
}

/** The top scorers on one side of an ESPN box. */
function topLines(side: any) {
  if (!side?.players) return [];
  return [...side.players]
    .filter((p: any) => !p.dnp)
    .sort((a: any, b: any) => b.pts - a.pts)
    .slice(0, 5)
    .map((p: any) => ({ player: p.name, min: p.min, pts: p.pts, reb: p.reb, ast: p.ast, fg: `${p.fgm}-${p.fga}`, three: `${p.tpm}-${p.tpa}`, pm: p.pm }));
}

/** Box minutes as a number: ESPN gives "36", nba.com "36:12". */
const boxMinutes = (min: string) => {
  const [m, s] = String(min ?? "").split(":");
  return (parseInt(m, 10) || 0) + (parseInt(s, 10) || 0) / 60;
};

/** A player's game as one line (lines survive the result-size trim better than objects).
 *  With the team's totals and player-minutes it adds usage and Game Score. */
function boxLine(p: any, team?: { totals: any; teamMin: number }) {
  const pm = p.pm > 0 ? `+${p.pm}` : String(p.pm);
  const min = typeof p.sec === "number" ? p.sec / 60 : boxMinutes(p.min);
  const usg = team ? adv.usgPct(p, team.totals, min, team.teamMin) : null;
  const extra = team ? ` · GmSc ${adv.gameScore(p)}${usg !== null ? ` USG ${usg}%` : ""}` : "";
  return `${p.name} ${Math.round(min)}m · ${p.pts} pts ${p.reb} reb ${p.ast} ast ${p.stl} stl ${p.blk} blk ${p.tov} tov ${p.pf} pf · ` +
    `FG ${p.fgm}-${p.fga} 3P ${p.tpm}-${p.tpa} FT ${p.ftm}-${p.fta} · ${pm}${extra}`;
}

/** A group of players' totals and shooting efficiency. */
function unitTotals(ps: any[]) {
  const sum = (k: string) => ps.reduce((a, p) => a + (Number(p[k]) || 0), 0);
  const [pts, fgm, fga, tpm, tpa, ftm, fta, ast, tov] = ["pts", "fgm", "fga", "tpm", "tpa", "ftm", "fta", "ast", "tov"].map(sum);
  return {
    players: ps.length,
    min: Math.round(ps.reduce((a, p) => a + boxMinutes(p.min), 0)),
    pts, reb: sum("reb"), ast, stl: sum("stl"), blk: sum("blk"), tov,
    fg: `${fgm}-${fga}`, three: `${tpm}-${tpa}`, ft: `${ftm}-${fta}`,
    efg_pct: adv.efgPct({ fgm, fga, tpm }),
    ts_pct: adv.tsPct({ pts, fga, fta }),
    ast_to: adv.astTo({ ast, tov }),
  };
}

/** One side of a full box, split into starters and bench. */
function boxSplit(side: any) {
  if (!side?.players) return null;
  const played = side.players.filter((p: any) => !p.dnp).sort((a: any, b: any) => boxMinutes(b.min) - boxMinutes(a.min));
  const starters = played.filter((p: any) => p.starter);
  const bench = played.filter((p: any) => !p.starter);
  const s = unitTotals(starters);
  const b = unitTotals(bench);
  const share = (x: number, y: number) => (x + y ? round((100 * x) / (x + y), 1) : null);
  const team = { totals: side.totals, teamMin: played.reduce((a: number, p: any) => a + boxMinutes(p.min), 0) };
  return {
    team: side.abbr,
    starters: starters.map((p: any) => boxLine(p, team)),
    bench: bench.map((p: any) => boxLine(p, team)),
    starters_totals: s,
    bench_totals: { ...b, pts_share_pct: share(b.pts, s.pts), min_share_pct: share(b.min, s.min) },
    dnp: side.players.filter((p: any) => p.dnp).map((p: any) => `${p.name} (${p.dnp})`),
  };
}

/** One period of a game from the play-by-play box: each team's line, ratings and its players. */
function quarterBox(pb: pbp.PeriodBox, q: number) {
  const i = q - 1;
  if (!pb.periods[i]) return { error: `This game has no ${pbp.periodLabel(q)} (periods played: ${pb.periods.join(", ")}).` };
  const sideOut = (s: pbp.PeriodSide) => {
    const rows = s.players.map((p) => ({ ...p.by_period[i], name: p.name })).filter((l) => l.sec > 0 || l.fga || l.fta || l.reb);
    const team = { totals: s.by_period[i], teamMin: rows.reduce((a, r) => a + r.sec / 60, 0) };
    const t = s.by_period[i];
    return {
      team: s.abbr,
      points: t.pts,
      team_line: `FG ${t.fgm}-${t.fga} 3P ${t.tpm}-${t.tpa} FT ${t.ftm}-${t.fta} · ${t.reb} reb ${t.ast} ast ${t.tov} tov · eFG ${adv.efgPct(t) ?? "–"}% TS ${adv.tsPct(t) ?? "–"}%`,
      players: rows.sort((a, b) => b.sec - a.sec).map((r) => boxLine(r, team)),
    };
  };
  const away = pb.away.by_period[i];
  const home = pb.home.by_period[i];
  const r = adv.teamRatings(away, home, pbp.periodLabel(q).startsWith("Q") ? 12 : 5);
  return {
    period: pbp.periodLabel(q),
    note: "Rebuilt from play-by-play; +/- can differ from the official box by a point when subs and free throws share a moment.",
    away: { ...sideOut(pb.away), ortg: r.away.ortg, four_factors: r.away.factors },
    home: { ...sideOut(pb.home), ortg: r.home.ortg, four_factors: r.home.factors },
    pace: r.away.pace,
  };
}

/** One game of a day as a line: "FINAL: NY 101 @ CHI 99 (close) · NY: Brunson 33 pts · game_id espn_…". */
export function slateLine(g: data.LiveGame) {
  const id = ` · game_id espn_${g.id}`;
  if (g.state === "pre") return `${g.away.abbr} (${g.away.record}) @ ${g.home.abbr} (${g.home.record}) · ${g.status_text}${g.odds?.details ? ` · line ${g.odds.details}` : ""}${id}`;
  const lead = [leaderText(g.away), leaderText(g.home)].filter(Boolean).join(" · ");
  return `${g.state === "post" ? "FINAL" : `LIVE ${g.status_text}`}: ${scoreTags(g)}${lead ? ` · ${lead}` : ""}${id}`;
}

/** A day's games as text that says it's complete, best-to-watch included. */
export function slateText(day: string, games: data.LiveGame[]) {
  if (!games.length) return `GAMES ON ${day}: none — no NBA games that day.`;
  const best = watchRank(games).filter((w) => w.why.length).slice(0, 3);
  // Small models guess at tricodes (CLE as the Celtics, NO as the Nuggets): spell every one out.
  const key = [...new Map(games.flatMap((g) => [g.away, g.home]).map((s) => [s.abbr, ESPN_ID_TO_NAME[s.espn_id] ?? s.app_name])).entries()]
    .filter(([, name]) => name)
    .map(([abbr, name]) => `${abbr} = ${name}`)
    .join(", ");
  return (
    `GAMES ON ${day} — every NBA game that day (${games.length}); there were no others, and a team not listed didn't play:\n` +
    games.map((g) => `- ${slateLine(g)}`).join("\n") +
    (key ? `\nTEAMS: ${key}. No other team plays that day.` : "") +
    (best.length ? `\nBEST TO WATCH (the app's ranking): ${best.map((w) => `${w.game.away.abbr} @ ${w.game.home.abbr} (${w.why.join(", ")})`).join("; ")}` : "")
  );
}

const winPct = (record: string) => {
  const [w, l] = record.split("-").map(Number);
  return w + l > 0 ? w / (w + l) : null;
};

/** Finished games, best to watch first, each with why: overtime, a close
 *  finish, a big scoring night, an upset, a shootout. */
export function watchRank(games: data.LiveGame[]) {
  return games
    .filter((g) => g.state === "post")
    .map((g) => {
      const a = Number(g.away.score) || 0;
      const h = Number(g.home.score) || 0;
      const margin = Math.abs(a - h);
      const why: string[] = [];
      let score = 0;
      if (g.period > 4) {
        score += 10 * (g.period - 4);
        why.push(g.period > 5 ? `${g.period - 4} overtimes` : "overtime");
      }
      if (margin <= 3) {
        score += 10;
        why.push(`decided by ${margin}`);
      } else if (margin <= 7) {
        score += 4;
        why.push(`a ${margin}-point game`);
      } else if (margin >= 20) score -= 5;
      const top = [...(g.away.leaders ?? []), ...(g.home.leaders ?? [])].filter((l) => l.category === "PTS").sort((x, y) => Number(y.value) - Number(x.value))[0];
      if (top && Number(top.value) >= 35) {
        score += Number(top.value) >= 45 ? 8 : 5;
        why.push(`${top.player} scored ${top.value}`);
      }
      const [winner, loser] = h > a ? [g.home, g.away] : [g.away, g.home];
      const pw = winPct(winner.record);
      const pl = winPct(loser.record);
      if (pw !== null && pl !== null && pl - pw >= 0.25) {
        score += 4;
        why.push(`upset: ${winner.abbr} beat a better team`);
      }
      if (a + h >= 245) {
        score += 2;
        why.push(`${a + h} total points`);
      }
      return { game: g, score, why };
    })
    .sort((x, y) => y.score - x.score);
}

function playerBio(b: Record<string, any>) {
  const age = b.birthdate ? Math.floor((Date.now() - Date.parse(b.birthdate)) / (365.25 * 86400_000)) : null;
  const ht = b.height_in ? `${Math.floor(b.height_in / 12)}-${b.height_in % 12}` : null;
  const draft = b.draft_year ? (b.draft_pick ? `${b.draft_year} round ${b.draft_round}, pick ${b.draft_pick}` : `${b.draft_year} undrafted`) : null;
  return { age, height: ht, weight_lb: b.weight_lb, position: b.position, jersey: b.jersey, experience_years: b.season_exp, school: b.school, country: b.country, draft };
}

// ── previews: tonight's slate in one call ────────────────────────────────────

const HOME_COURT = 2.0; // points
const MARGIN_SD = 12; // spread of NBA results around the expected margin
const PRIOR_GAMES = 10; // weight of last season's rating, in games
const PRIOR_KEEP = 0.6; // teams regress about 40% toward average year to year

const prevSeason = (s: string) => {
  const y = seasonStartYear(s) - 1;
  return `${y}-${String(y + 1).slice(2)}`;
};

/** Standard normal CDF (Abramowitz-Stegun 7.1.26). */
function normCdf(z: number) {
  const t = 1 / (1 + 0.3275911 * Math.abs(z) / Math.SQRT2);
  const erf = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-(z * z) / 2);
  return z >= 0 ? (1 + erf) / 2 : (1 - erf) / 2;
}

/** This season's net rating leaned on last season's while the sample is small. */
export function blendedNet(net: number | null, gp: number, lastNet: number | null): number | null {
  if (net === null && lastNet === null) return null;
  const g = net === null ? 0 : gp;
  return (g * (net ?? 0) + PRIOR_GAMES * PRIOR_KEEP * (lastNet ?? 0)) / (g + PRIOR_GAMES);
}

/** Expected home margin and home win probability. */
export function estimate(homeNet: number, awayNet: number) {
  const margin = homeNet - awayNet + HOME_COURT;
  return { margin, homeWin: normCdf(margin / MARGIN_SD) };
}

const signed = (n: number) => (n >= 0 ? "+" : "") + n.toFixed(1);
const lastName = (n: string) => n.split(" ").filter((w) => !/^(jr\.?|sr\.?|ii|iii|iv)$/i.test(w)).at(-1) ?? n;

/** "DEN 112 @ BKN 110 (OT, close)": score with what made the game notable. */
export function scoreTags(g: data.LiveGame) {
  const a = Number(g.away.score) || 0;
  const h = Number(g.home.score) || 0;
  const tags = [g.period > 4 ? (g.period > 5 ? `${g.period - 4}OT` : "OT") : "", g.state === "post" && Math.abs(a - h) <= 5 ? "close" : "", g.state === "post" && Math.abs(a - h) >= 20 ? "blowout" : ""].filter(Boolean);
  return `${g.away.abbr} ${g.away.score} @ ${g.home.abbr} ${g.home.score}${tags.length ? ` (${tags.join(", ")})` : ""}`;
}

/** "BKN: Porter Jr. 31 pts, Claxton 12 reb, Thomas 7 ast" from the scoreboard's leaders. */
export function leaderText(side: data.EspnSide) {
  const ls = side.leaders ?? [];
  if (!ls.length) return "";
  const unit = { PTS: "pts", REB: "reb", AST: "ast" } as const;
  return `${side.abbr}: ${ls.map((l) => `${l.player} ${l.value} ${unit[l.category]}`).join(", ")}`;
}

async function previews(games: data.LiveGame[], cache: Cache): Promise<string[]> {
  const s = currentSeason();
  const [standings, adv, prev, inj, log] = await Promise.all([
    data.fetchAllStandings(s, cache).catch(() => [] as data.StandingRow[]),
    data.fetchLeagueTeamStats(s, "Advanced", cache).catch(() => [] as any[]),
    data.fetchLeagueTeamStats(prevSeason(s), "Advanced", cache).catch(() => [] as any[]),
    news.injuries(cache).catch(() => ({}) as Record<string, news.InjuryRow[]>),
    data.fetchLeagueScoreboard(s, cache).catch(() => [] as data.LeagueGame[]),
  ]);
  const side = (e: data.EspnSide) => {
    const t = findTeam(ESPN_ID_TO_NAME[e.espn_id] ?? e.abbr);
    const st = t && standings.find((r) => r.team_id === t.id);
    const a = t && adv.find((r) => r.team_id === t.id);
    const p = t && prev.find((r) => r.team_id === t.id);
    const net: number | null = a?.NET_RATING ?? null;
    const rating = blendedNet(net, a?.GP ?? 0, p?.NET_RATING ?? null);
    const rows = (t && inj[t.full_name]) || [];
    const out = rows.filter((r) => /^out/i.test(r.status)).map((r) => lastName(r.player));
    const q = rows.filter((r) => /day|question|doubt|probable/i.test(r.status)).map((r) => `${lastName(r.player)} (q)`);
    const bits = [
      st ? `${st.conference[0]}#${st.rank}` : "",
      st?.last10 ? `L10 ${st.last10}` : "",
      net !== null ? `net ${signed(net)}` : "",
      out.length || q.length ? `out: ${[...out, ...q].slice(0, 5).join(", ")}` : "",
    ].filter(Boolean);
    const record = e.record || (st ? `${st.wins}-${st.losses}` : "");
    return { t, abbr: e.abbr, rating, text: `${e.abbr} ${t?.nickname ?? e.short} ${record}${bits.length ? ` (${bits.join(", ")})` : ""}` };
  };
  const series = (h: Team | null, a: Team | null) => {
    if (!h || !a) return "";
    let hw = 0;
    let aw = 0;
    for (const g of log) {
      const ids = [g.home?.team_id, g.away?.team_id];
      if (!g.home || !g.away || !ids.includes(h.id) || !ids.includes(a.id)) continue;
      const winner = g.home.pts > g.away.pts ? g.home.team_id : g.away.team_id;
      if (winner === h.id) hw++;
      else aw++;
    }
    if (!hw && !aw) return "first meeting this season";
    return hw === aw ? `season series tied ${hw}-${aw}` : `season series ${hw > aw ? h.abbreviation : a.abbreviation} ${Math.max(hw, aw)}-${Math.min(hw, aw)}`;
  };
  return games.map((g) => {
    const home = side(g.home);
    const away = side(g.away);
    const parts = [`${away.text} @ ${home.text}`];
    if (g.state === "pre") {
      parts.unshift(g.status_text);
      if (g.odds?.details) parts.push(`line ${g.odds.details}${g.odds.over_under ? `, O/U ${g.odds.over_under}` : ""}`);
      else if (g.odds?.over_under) parts.push(`O/U ${g.odds.over_under}`);
      if (home.rating !== null && away.rating !== null) {
        const { margin, homeWin } = estimate(home.rating, away.rating);
        const fav = margin >= 0 ? home.abbr : away.abbr;
        parts.push(`estimate ${fav} by ${Math.max(1, Math.round(Math.abs(margin)))}, ${Math.round(Math.max(homeWin, 1 - homeWin) * 100)}%`);
      }
    } else {
      parts.unshift(`${g.state === "post" ? "FINAL" : `LIVE ${g.status_text}`}: ${scoreTags(g)}`);
      const lead = [leaderText(g.away), leaderText(g.home)].filter(Boolean);
      if (lead.length) parts.push(lead.join(" · "));
    }
    const ser = series(home.t, away.t);
    if (ser) parts.push(ser);
    parts.push(`game_id espn_${g.id}`);
    return parts.join(" · ");
  });
}

/** Today's previews as text (for models without tools), or "". */
export async function slatePreview(cache: Cache) {
  const sb = await data.fetchScoreboard();
  if (!sb.games.length) return "";
  return `TODAY'S GAMES:\n${(await previews(sb.games, cache)).map((l) => `- ${l}`).join("\n")}\n${PREVIEW_KEY}`;
}

const PREVIEW_KEY =
  "Key: record, conference seed, last 10, net rating (points per 100 possessions better than opponents), players out ((q) = questionable). " +
  "line = the sportsbook spread and over/under. estimate = the app's model (net rating leaned on last season early on, plus 2 points home court); " +
  "an estimate, not a certainty.";

// ── executors (return [data, short human summary]) ───────────────────────────

type Exec = (args: Args, cache: Cache) => Promise<[unknown, string]>;

const EXECUTORS: Record<string, Exec> = {
  async get_game_previews(args, cache) {
    const date = String(args.date ?? "").replaceAll("-", "");
    const sb = await data.fetchScoreboard(date || null);
    let games = sb.games;
    if (args.team) {
      const t = findTeam(args.team);
      if (!t) throw new ToolError(`Unknown team '${args.team}'`);
      games = games.filter((g) => sideHas(g, t));
    }
    const day = sb.date.slice(0, 10) || args.date || "today";
    if (!games.length) return [`No NBA games on ${day}${args.team ? " for that team" : ""}.`, "Pulled previews"];
    const lines = await previews(games, cache);
    return [`GAMES ON ${day}:\n${lines.map((l) => `- ${l}`).join("\n")}\n${PREVIEW_KEY}`, `Previewed ${games.length} game${games.length > 1 ? "s" : ""}`];
  },

  async get_team_history(args, cache) {
    const tid = teamId(args.team);
    const rows = await data.fetchHistory(tid, cache, clampInt(args.seasons, 10, 1, 80));
    return [{ team: getTeamName(tid), seasons: [...rows].reverse() }, `Pulled ${getTeamAbbr(tid)} history`];
  },

  async get_season_games(args, cache) {
    const s = season(args);
    const sc = await services.scores(s, cache);
    let games: any[] = args.season_type === "playoffs" ? sc.playoffs : sc.regular;
    const t = args.team ? findTeam(args.team) : null;
    const o = args.opponent ? findTeam(args.opponent) : null;
    if (args.team && !t) throw new ToolError(`Unknown team '${args.team}'`);
    if (args.opponent && !o) throw new ToolError(`Unknown team '${args.opponent}'`);
    const has = (g: any, x: Team) => g.home?.team_id === x.id || g.away?.team_id === x.id;
    const from = String(args.from ?? "");
    const to = String(args.to ?? "");
    games = games.filter((g) => g.home && g.away && (!t || has(g, t)) && (!o || has(g, o)) && (!from || g.date >= from) && (!to || g.date <= to));
    const margin = (g: any) => Math.abs(g.home.pts - g.away.pts);
    const total = (g: any) => g.home.pts + g.away.pts;
    // overtime and a close finish make a game worth watching; a blowout doesn't
    const watch = (g: any) => (g.ot ? 12 : 0) + Math.max(0, 12 - margin(g)) + (total(g) >= 245 ? 2 : 0);
    if (args.sort === "margin") games = [...games].sort((a, b) => margin(b) - margin(a));
    else if (args.sort === "total") games = [...games].sort((a, b) => total(b) - total(a));
    else if (args.sort === "watch") games = [...games].sort((a, b) => watch(b) - watch(a));
    const line = (g: any) => {
      const w = g.home.pts > g.away.pts ? g.home : g.away;
      return `${g.date} ${g.away.abbr} ${g.away.pts} @ ${g.home.abbr} ${g.home.pts} (${w.abbr} by ${margin(g)}${g.ot ? ", OT" : ""}${g.pending ? ", box score pending" : ""})`;
    };
    const out: Record<string, unknown> = { season: s, matching_games: games.length, games: games.slice(0, clampInt(args.limit, 10, 1, 50)).map(line) };
    if (t) {
      const wins = games.filter((g) => (g.home.pts > g.away.pts ? g.home : g.away).team_id === t.id).length;
      out.record = `${t.abbreviation} ${wins}-${games.length - wins}${o ? ` vs ${o.abbreviation}` : ""} in these games`;
    }
    return [out, `Searched ${s} results`];
  },

  async get_standings(args, cache) {
    let rows = await data.fetchAllStandings(season(args), cache);
    const conf = args.conference;
    if (conf) rows = rows.filter((r) => r.conference === conf);
    const slim = rows.map(({ conference, rank, team_name, wins, losses, gb, streak, last10 }) => ({ conference, rank, team_name, wins, losses, gb, streak, last10 }));
    return [slim, `Pulled ${conf ? conf + " " : ""}standings`];
  },

  async get_team_report(args, cache) {
    const tid = teamId(args.team);
    return [await services.teamContext(tid, season(args), cache), `Pulled ${getTeamName(tid)} report`];
  },

  async get_team_games(args, cache) {
    const tid = teamId(args.team);
    const stype = parseSeasonType(args.season_type);
    const limit = clampInt(args.limit, 10, 1, 82);
    // The overview's logs include tonight's ESPN final before nba.com has it.
    const { games: log } = await services.teamOverview(tid, season(args), cache);
    const games =
      stype === SEASON_TYPE_FULL ? [...log.playoffs, ...log.regular] : stype === SEASON_TYPE_PLAYOFFS ? log.playoffs : log.regular;
    // The log only carries this team's points; the margin gives the opponent's.
    const out = games.slice(0, limit).map((g) => ({ ...g, opp_pts: round(g.pts - g.plus_minus) }));
    return [out, `Pulled ${getTeamAbbr(tid)} game log`];
  },

  async get_roster(args, cache) {
    const tid = teamId(args.team);
    return [await services.teamRoster(tid, season(args), cache), `Pulled ${getTeamName(tid)} roster`];
  },

  async get_player(args, cache) {
    const name = String(args.name).trim();
    const s = season(args);
    // The bundled list predates this season's rookies and signings: anyone
    // who has played this season is in the league's player stats.
    const listed = await findPlayers(name);
    const matches = listed.length ? listed : await findInLeague(name, s, cache);
    if (!matches.length) throw new ToolError(`No player named '${name}' has played in ${s}. Check the spelling, or pass a season.`);
    const p = matches[0];
    if (history.isOldSeason(s)) {
      // nba.com's game logs and dashboards start in 1996-97; the career table has every season
      const c = await history.fetchCareer(p.id, p.full_name, p.is_active, cache);
      const reg = c?.regular.find((l) => l.season === s);
      if (!c || !reg) return [{ player: p.full_name, season: s, note: `No ${s} season on record for ${p.full_name}.` }, `Looked up ${p.full_name}`];
      const po = c.playoffs.find((l) => l.season === s);
      const won = Object.entries(c.awards).filter(([, ss]) => ss.includes(s)).map(([k]) => k);
      return [
        { player: c.name, season: s, team: reg.team, regular_season: history.seasonText(reg), playoffs: po ? history.seasonText(po) : "no playoffs", honors_that_season: won.length ? won.join(", ") : "none", note: "For the full career use get_player_career." },
        `Pulled ${c.name} ${s}`,
      ];
    }
    const games = await data.fetchPlayerGamelog(p.id, s, cache, 0);
    if (!games.length) return [{ player: p.full_name, season: s, note: "No games logged this season." }, `Looked up ${p.full_name}`];
    // The player's current team is the first token of his latest MATCHUP.
    const abbr = games.at(-1)!.matchup.split(/\s+/)[0];
    const team = findTeam(abbr);
    const out: Record<string, unknown> = { player: p.full_name, season: s, team: team ? team.full_name : abbr };
    if (s !== currentSeason()) {
      // the whole season's line: every team he played for (a trade), and games started
      const c = await history.fetchCareer(p.id, p.full_name, p.is_active, cache).catch(() => null);
      const reg = c?.regular.find((l) => l.season === s);
      if (reg) out.season_line = history.seasonText(reg);
    }
    if (team) {
      const prof = await services.playerProfile(p.id, team.id, s, cache);
      if (prof.bio) out.bio = playerBio(prof.bio);
      if (prof.anthro) out.combine = prof.anthro;
      out.per_game = prof.player;
      out.advanced = prof.advanced;
      out.per36 = prof.per36;
      out.shot_zones = zoneSummary(prof.shots);
    }
    out.last_games = games.slice(-clampInt(args.games, 8, 1, 82)).reverse();
    return [out, `Pulled ${p.full_name} profile`];
  },

  async get_game_details(args, cache) {
    const raw = String(args.game_id ?? "").trim();
    let ref: GameRef | null = raw ? parseGameId(raw) : null;
    let note = "";
    if (!ref && args.team) {
      const t = findTeam(args.team);
      if (!t) throw new ToolError(`Unknown team '${args.team}'`);
      [ref, note] = await teamGame(t, cache);
    }
    if (!ref) {
      throw new ToolError(raw ? `'${raw}' isn't a game id. Pass the team instead, e.g. team='Celtics'.` : "Pass a team, e.g. team='Celtics', or a game_id.");
    }
    const full = args.box === true || args.box === "true";
    const q = args.quarter === undefined || args.quarter === null || args.quarter === "" ? null : clampInt(args.quarter, 1, 1, 10);
    const quarterOf = async (load: () => Promise<pbp.PeriodBox>) => {
      try {
        return quarterBox(await load(), q!);
      } catch (e) {
        return { error: `Quarter splits unavailable: ${(e as Error).message}` };
      }
    };
    if (ref.espn) {
      const espnId = ref.id;
      const [recap, box, quarter] = await Promise.all([
        pulse.recapContext(espnId),
        data.fetchEspnBox(espnId).catch(() => null),
        q ? quarterOf(() => pbp.fetchPeriods(espnId)) : null,
      ]);
      const out: Record<string, unknown> = { game_id: `espn_${espnId}`, game: recap };
      if (quarter) out.quarter = quarter;
      if (box && full) out.box = { away: boxSplit(box.away), home: boxSplit(box.home) };
      else if (box && !quarter) out.top_players = { away: topLines(box.away), home: topLines(box.home) };
      if (note) out.note = note;
      return [out, quarter ? `Pulled ${pbp.periodLabel(q!)} box score` : full ? "Pulled full box score" : "Pulled game story"];
    }
    if (q) {
      const nbaId = ref.id;
      const d = structuredClone(await data.fetchGameBreakdown(nbaId, cache));
      for (const side of ["home", "away"]) delete d[side]?.players;
      d.quarter = await quarterOf(() => pbp.nbaGamePeriods(nbaId, cache));
      if (note) d.note = note;
      return [d, `Pulled ${pbp.periodLabel(q)} box score`];
    }
    const d = structuredClone(await data.fetchGameBreakdown(ref.id, cache));
    if (full) {
      // the full box replaces the top-six lists
      const box = await data.fetchNbaBox(ref.id).catch(() => null);
      if (box) {
        for (const side of ["home", "away"]) delete d[side]?.players;
        d.box = { away: boxSplit(box.away), home: boxSplit(box.home) };
      }
    }
    for (const side of ["home", "away"]) if (d[side]?.players) d[side].players = d[side].players.slice(0, 6);
    if (note) d.note = note;
    return [d, `Pulled game ${ref.id} box score`];
  },

  async get_scoreboard(args) {
    const date = String(args.date ?? "").replaceAll("-", "");
    const sb = await data.fetchScoreboard(date || null);
    return [slateText(sb.date.slice(0, 10) || String(args.date ?? "today"), sb.games), `Pulled scoreboard${args.date ? " for " + args.date : ""}`];
  },

  async get_upcoming_games(args, cache) {
    let games = await data.fetchUpcomingGames(cache);
    if (args.team) {
      const t = findTeam(args.team);
      if (t) games = games.filter((g) => [g.home.app_name, g.away.app_name].includes(t.full_name));
    }
    return [games.slice(0, 25).map((g) => ({ tip_utc: g.date_utc, away: g.away.app_name, home: g.home.app_name })), "Pulled schedule"];
  },

  async compare_teams(args, cache) {
    const a = teamId(args.team_a);
    const b = teamId(args.team_b);
    if (a === b) throw new ToolError("Pick two different teams");
    const c = await services.compare(a, b, season(args), parseSeasonType(args.season_type), cache);
    return [c.context, `Compared ${getTeamAbbr(a)} vs ${getTeamAbbr(b)}`];
  },

  async get_league_leaders(args, cache) {
    const want = String(args.category).trim().toLowerCase();
    const cat =
      data.LEADER_CATEGORIES.find((c) => c[0].toLowerCase() === want) ??
      data.LEADER_CATEGORIES.find((c) => c[0].toLowerCase().includes(want));
    if (!cat) throw new ToolError(`Unknown category '${args.category}'`);
    const [label, measure, field, hib, , definition] = cat;
    const wantUnit = String(args.unit ?? "").trim().toLowerCase();
    const unit = wantUnit === "bench" ? "Bench" : wantUnit.startsWith("starter") ? "Starters" : undefined;
    const rows = (await data.fetchLeagueTeamStats(season(args), measure, cache, unit))
      .filter((r) => field in r)
      .sort((x, y) => (hib ? y[field] - x[field] : x[field] - y[field]));
    const top = clampInt(args.top, 10, 1, 30);
    const out: Record<string, unknown> = { category: label, definition, ranking: rows.slice(0, top).map((r, i) => ({ rank: i + 1, team: r.team_name, value: r[field] })) };
    if (unit) out.unit = `${unit.toLowerCase()} only: stats from just the ${unit === "Bench" ? "reserves'" : "starters'"} minutes`;
    if (args.team) {
      const t = findTeam(args.team);
      const i = t ? rows.findIndex((r) => r.team_id === t.id) : -1;
      out.team_rank = i >= 0 ? { rank: i + 1, of: rows.length, team: rows[i].team_name, value: rows[i][field] } : `No ${label} ranking for '${args.team}'.`;
    }
    return [out, `Ranked ${unit ? `${unit.toLowerCase()} units` : "teams"} by ${label}`];
  },

  async get_player_leaders(args, cache) {
    const cat = playerCategory(String(args.category));
    if (!cat) {
      throw new ToolError(`Unknown category '${args.category}'. Use one of: ${data.PLAYER_LEADER_CATEGORIES.map((c) => c[0]).join(", ")}`);
    }
    const [label, field, fmt, definition, qual] = cat;
    const s = season(args);
    const rookies = args.rookies === true || args.rookies === "true";
    if (history.isOldSeason(s)) {
      // before 1996-97: nba.com's season leaders, qualified by that era's rules
      const rows = await history.fetchHistoricalLeaders(s, field, cache);
      if (!rows.length) throw new ToolError(`nba.com has no ${label} leaders for ${s}.`);
      const top = clampInt(args.top, 10, 1, 25);
      const entry = (r: any) => ({ rank: r.RANK, player: r.PLAYER, team: r.TEAM, gp: r.GP, value: data.pyFormat(fmt, Number(r[field])) });
      const out: Record<string, unknown> = { category: label, definition, season: s, qualifier: "that season's league rules", ranking: rows.slice(0, top).map(entry) };
      if (rookies) out.note = "Rookie-only leaders aren't available before 1996-97.";
      if (args.player) {
        const name = String(args.player).trim().toLowerCase();
        const hit = rows.find((r: any) => String(r.PLAYER).toLowerCase().includes(name));
        out.player_rank = hit ? entry(hit) : `${args.player} isn't among that season's qualified leaders for ${label}.`;
      }
      return [out, `Ranked ${s} players by ${label}`];
    }
    const rows = await data.fetchLeaguePlayerStats(s, cache, rookies);
    const ranked = data.topPlayers(rows, field, qual, rows.length);
    const entry = (i: number, r: data.LeaguePlayerRow) => ({
      rank: i + 1, player: r.name, team: r.team_abbr, gp: r.gp, value: data.pyFormat(fmt, r[field] as number),
    });
    const top = clampInt(args.top, 10, 1, 25);
    const out: Record<string, unknown> = {
      category: label,
      definition,
      season: s,
      ...(rookies ? { group: "rookies only" } : {}),
      qualifier: `${rows.length ? data.minGames(rows) : 0}+ games` + (qual ? `, ${qual[1].toFixed(1)} ${qual[0]} per game` : ""),
      qualified_players: ranked.length,
      ranking: ranked.slice(0, top).map((r, i) => entry(i, r)),
    };
    if (args.player) {
      const name = String(args.player).trim().toLowerCase();
      const i = ranked.findIndex((r) => r.name.toLowerCase().includes(name));
      out.player_rank = i >= 0 ? entry(i, ranked[i]) : `${args.player} isn't among qualified players for ${label} (not enough games or volume).`;
    }
    return [out, `Ranked ${rookies ? "rookies" : "players"} by ${label}`];
  },

  async get_news(args, cache) {
    const t = args.team ? findTeam(args.team) : null;
    const name = t?.full_name ?? "";
    if (args.kind === "rumors") {
      const h = await news.hub(t?.id, cache);
      const items = h.rumors.slice(0, 15).map(({ title, summary, source, published }) => ({ headline: title, summary, source, published }));
      return [items, `Read ${name ? name.split(" ").at(-1) + " " : ""}trade rumors`];
    }
    const items = await data.fetchNews(name, cache);
    return [items.map(({ headline, description, published }) => ({ headline, description, published })), `Read ${name ? name.split(" ").at(-1) : "league"} news`];
  },

  async get_injuries(args, cache) {
    const report = await news.injuries(cache);
    const slim = (rows: news.InjuryRow[]) =>
      rows.map(({ player, position, status, injury, return_date, comment }) => ({ player, position, status, injury, return_date, comment }));
    if (args.team) {
      const t = findTeam(args.team);
      if (!t) throw new ToolError(`Unknown team '${args.team}'`);
      const rows = report[t.full_name] ?? [];
      return [{ team: t.full_name, injuries: rows.length ? slim(rows) : "No injuries reported." }, `Read ${t.nickname} injuries`];
    }
    const league = Object.entries(report).filter(([, rows]) => rows.length).map(([team, rows]) => ({ team, injuries: slim(rows) }));
    return [league, "Read the injury report"];
  },

  async get_player_career(args, cache) {
    const p = await onePlayer(String(args.name), cache);
    const c = await history.fetchCareer(p.id, p.full_name, p.is_active, cache);
    if (!c) throw new ToolError(`nba.com has no career stats for ${p.full_name}.`);
    return [history.careerText(c, { playoffs: args.playoffs !== false && args.playoffs !== "false" }), `Pulled ${c.name}'s career`];
  },

  async compare_players(args, cache) {
    const [a, b] = await Promise.all([onePlayer(String(args.player_a), cache), onePlayer(String(args.player_b), cache)]);
    const [ca, cb] = await Promise.all([history.fetchCareer(a.id, a.full_name, a.is_active, cache), history.fetchCareer(b.id, b.full_name, b.is_active, cache)]);
    if (!ca || !cb) throw new ToolError(`nba.com has no career stats for ${!ca ? a.full_name : b.full_name}.`);
    const side = async (c: history.Career, season?: string) => {
      const out = [history.careerSummary(c)];
      if (season) {
        const s = String(season).trim();
        const reg = c.regular.find((l) => l.season === s);
        const po = c.playoffs.find((l) => l.season === s);
        out.push(reg ? `chosen season ${history.seasonText(reg)}` : `no regular season ${s} for ${c.name}`);
        if (po) out.push(`chosen season playoffs ${history.seasonText(po)}`);
      }
      // the league's scoring level in his prime (middle of his best 5), for era context
      const mid = c.peak5?.seasons.split(" to ")[0];
      const ref = season || (mid ? history.seasonOf(seasonStartYear(mid) + 2) : "");
      const lg = ref ? await history.fetchLeagueAverages(ref, cache).catch(() => null) : null;
      if (lg) out.push(`league in ${lg.season}: ${lg.ppg.toFixed(1)} pts per team game, FG ${lg.fg_pct.toFixed(1)}%, ${lg.fg3a.toFixed(1)} 3PA per team game`);
      return out.join("\n");
    };
    return [`COMPARE ${ca.name} vs ${cb.name}\n\n${await side(ca, args.season_a)}\n\n${await side(cb, args.season_b)}`, `Compared ${ca.name} and ${cb.name}`];
  },

  async get_background(args, cache) {
    const topic = String(args.topic).trim();
    const bg = await history.fetchBackground(topic, cache);
    if (!bg) return [`No Wikipedia article found for "${topic}".`, "Looked for background"];
    return [`${bg.title} (Wikipedia, ${bg.url}):\n${bg.text}`, `Read about ${bg.title}`];
  },

  async web_search(args) {
    let q = String(args.query).trim();
    // Keep searches on the NBA.
    if (!/\b(nba|basketball|hoops)\b/i.test(q)) q = `NBA ${q}`;
    const [text] = await data.webSearch(q);
    return [text || "No results.", `Searched the web: “${q.slice(0, 60)}”`];
  },
};

// Words people use for a category that its label doesn't contain.
const PLAYER_CAT_ALIASES: Record<string, string> = {
  scoring: "Points", ppg: "Points", rpg: "Rebounds", apg: "Assists", spg: "Steals",
  bpg: "Blocks", threes: "3PM", "3-pointers made": "3PM", "free throw %": "FT%",
  "free throws made": "FTM", "free throw attempts": "FTA", "personal fouls": "Fouls",
  "offensive rebounds": "Off. Reb", "defensive rebounds": "Def. Reb", "plus minus": "+/-",
};

function playerCategory(want: string) {
  const w = want.trim().toLowerCase();
  const cats = data.PLAYER_LEADER_CATEGORIES;
  const label = PLAYER_CAT_ALIASES[w];
  return (
    cats.find((c) => c[0] === label) ??
    cats.find((c) => w === c[0].toLowerCase() || w === c[1].toLowerCase()) ??
    cats.find((c) => c[0].toLowerCase().includes(w))
  );
}

/** Light schema check — tolerant stream parsers can hand us partial objects,
 *  so verify required fields and basic types before running. */
export function validateArgs(name: string, args: unknown) {
  const spec = SPECS.find((s) => s.name === name);
  if (!spec) throw new ToolError(`Unknown tool '${name}'`);
  if (!args || typeof args !== "object" || Array.isArray(args)) throw new ToolError("Arguments must be a JSON object");
  const a = args as Args;
  const props = spec.parameters.properties;
  for (const req of spec.parameters.required ?? []) {
    if (!String(a[req] ?? "").trim()) throw new ToolError(`Missing required argument '${req}'`);
  }
  for (const [k, v] of Object.entries(a)) {
    const t = props[k]?.type;
    if (t === "string" && v !== null && v !== undefined && typeof v !== "string") throw new ToolError(`'${k}' must be a string`);
    if (t === "integer" && v !== null && v !== undefined && !Number.isFinite(parseInt(String(v), 10))) throw new ToolError(`'${k}' must be an integer`);
  }
}

/** The longest array anywhere in `obj`, or null. */
function longestArray(obj: unknown): unknown[] | null {
  let best: unknown[] | null = null;
  const walk = (v: unknown) => {
    if (Array.isArray(v)) {
      if (!best || v.length > best.length) best = v;
      v.forEach(walk);
    } else if (v && typeof v === "object") Object.values(v).forEach(walk);
  };
  walk(obj);
  return best;
}

/** JSON of `result` within `limit` chars: long lists are shortened (from the
 *  end: they're newest/best first) so the model still gets valid JSON; plain
 *  text is cut. */
export function fitResult(result: unknown, limit: number): string {
  if (typeof result === "string") return result.length > limit ? result.slice(0, limit) + " …[truncated]" : result;
  const obj = roundFloats(result);
  let text = JSON.stringify(obj);
  while (text.length > limit) {
    const arr = longestArray(obj);
    if (!arr || arr.length < 2) break;
    arr.length = Math.max(1, Math.floor(arr.length * Math.min(0.75, limit / text.length)));
    text = JSON.stringify(obj);
  }
  return text.length > limit ? text.slice(0, limit) + " …[truncated]" : text;
}

/** Run a tool. Returns [result_text, summary, ok]. */
export async function execute(name: string, args: Args, cache: Cache, limit = MAX_RESULT_CHARS): Promise<[string, string, boolean]> {
  try {
    validateArgs(name, args);
    const [result, summary] = await EXECUTORS[name](args, cache);
    return [fitResult(result, WHOLE_LEAGUE.has(name) ? Math.max(limit, WHOLE_LEAGUE_CHARS) : limit), summary, true];
  } catch (e: any) {
    if (e instanceof ToolError) return [JSON.stringify({ error: e.message }), e.message, false];
    console.warn(`tool ${name} failed:`, e);
    return [JSON.stringify({ error: `${e?.name ?? "Error"}: ${e?.message ?? e}` }), `${name} failed`, false];
  }
}

export function todayLine(d = new Date()) {
  return d.toLocaleDateString("en-US", { weekday: "long", month: "long", day: "2-digit", year: "numeric" });
}
