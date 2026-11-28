/** Advanced box-score metrics from counting stats, shared by the box score
 *  UI, Game Pulse and the AI analyst's tools. Pure: every input is a plain
 *  box line (the BoxStats shape) and every output a number or null when the
 *  denominator is zero. Percentages are 0-100, one decimal. */

export interface Counting {
  pts: number;
  fgm: number;
  fga: number;
  tpm: number;
  tpa: number;
  ftm: number;
  fta: number;
  oreb: number;
  dreb: number;
  reb: number;
  ast: number;
  stl: number;
  blk: number;
  tov: number;
  pf: number;
}

const r1 = (x: number) => Math.round(x * 10) / 10;
const r2 = (x: number) => Math.round(x * 100) / 100;

/** True shooting: points per shooting possession (FT trips weighted 0.44). */
export function tsPct(s: Pick<Counting, "pts" | "fga" | "fta">): number | null {
  const shots = s.fga + 0.44 * s.fta;
  return shots ? r1((100 * s.pts) / (2 * shots)) : null;
}

/** Effective FG%: a made three counts one and a half makes. */
export function efgPct(s: Pick<Counting, "fgm" | "fga" | "tpm">): number | null {
  return s.fga ? r1((100 * (s.fgm + 0.5 * s.tpm)) / s.fga) : null;
}

export function astTo(s: Pick<Counting, "ast" | "tov">): number | null {
  return s.tov ? r2(s.ast / s.tov) : null;
}

/** John Hollinger's Game Score: one number for a night's box line. */
export function gameScore(s: Counting): number {
  return r1(
    s.pts + 0.4 * s.fgm - 0.7 * s.fga - 0.4 * (s.fta - s.ftm) + 0.7 * s.oreb + 0.3 * s.dreb +
      s.stl + 0.7 * s.ast + 0.7 * s.blk - 0.4 * s.pf - s.tov,
  );
}

/** Usage rate: share of the team's plays a player finished while on the floor.
 *  Minutes are decimal; teamMin is all five spots summed (240 for a full game). */
export function usgPct(
  p: Pick<Counting, "fga" | "fta" | "tov">,
  team: Pick<Counting, "fga" | "fta" | "tov">,
  playerMin: number,
  teamMin: number,
): number | null {
  const teamPlays = team.fga + 0.44 * team.fta + team.tov;
  if (!playerMin || !teamPlays || !teamMin) return null;
  return r1((100 * (p.fga + 0.44 * p.fta + p.tov) * (teamMin / 5)) / (playerMin * teamPlays));
}

/** One team's possessions, estimated from its own box line. */
export const teamPossessions = (t: Pick<Counting, "fga" | "fta" | "oreb" | "tov">) => t.fga + 0.44 * t.fta - t.oreb + t.tov;

/** Possessions in a game (or stretch): the two teams' estimates averaged,
 *  since both sides get (nearly) the same number. */
export function possessions(a: Counting, b: Counting): number {
  return r1((teamPossessions(a) + teamPossessions(b)) / 2);
}

/** Possessions per 48 minutes, from game minutes played (48 for regulation). */
export function pace(poss: number, gameMinutes: number): number | null {
  return gameMinutes > 0 ? r1((poss * 48) / gameMinutes) : null;
}

/** Points per 100 possessions. */
export function rating(pts: number, poss: number): number | null {
  return poss > 0 ? r1((100 * pts) / poss) : null;
}

export interface FourFactors {
  efg: number | null;
  /** Turnovers per 100 possessions. */
  tov: number | null;
  /** Share of its own misses the team rebounded. */
  oreb: number | null;
  /** Free throw attempts per field goal attempt (x100). */
  ftr: number | null;
}

/** Dean Oliver's Four Factors for `t` against `opp`. */
export function fourFactors(t: Counting, opp: Counting): FourFactors {
  const poss = teamPossessions(t);
  const boards = t.oreb + opp.dreb;
  return {
    efg: efgPct(t),
    tov: poss > 0 ? r1((100 * t.tov) / poss) : null,
    oreb: boards ? r1((100 * t.oreb) / boards) : null,
    ftr: t.fga ? r1((100 * t.fta) / t.fga) : null,
  };
}

export interface TeamRatings {
  poss: number;
  pace: number | null;
  ortg: number | null;
  drtg: number | null;
  net: number | null;
  factors: FourFactors;
}

/** Possessions, pace, ratings and Four Factors for both sides of a game or a
 *  stretch of one. `gameMinutes` is clock time covered (12 for a quarter). */
export function teamRatings(away: Counting, home: Counting, gameMinutes: number): { away: TeamRatings; home: TeamRatings } {
  const poss = possessions(away, home);
  const side = (t: Counting, o: Counting): TeamRatings => {
    const ortg = rating(t.pts, poss);
    const drtg = rating(o.pts, poss);
    return { poss, pace: pace(poss, gameMinutes), ortg, drtg, net: ortg !== null && drtg !== null ? r1(ortg - drtg) : null, factors: fourFactors(t, o) };
  };
  return { away: side(away, home), home: side(home, away) };
}

/** "34:12" (or "34") as decimal minutes. */
export function minutesOf(min: string | number | undefined): number {
  if (typeof min === "number") return min;
  const [m, s] = String(min ?? "").split(":");
  return (parseInt(m, 10) || 0) + (parseInt(s, 10) || 0) / 60;
}
