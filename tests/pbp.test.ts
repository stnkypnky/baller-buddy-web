/** Box scores rebuilt from play-by-play, checked against ESPN's own box for a
 *  real game (CLE @ NY, 2026-11-25), plus the advanced formulas. */

import { describe, expect, it } from "vitest";
import * as adv from "../shared/advanced";
import { parseEspnBox } from "../web/src/backend/nba/data";
import { addLines, elapsed, momentOf, periodBox, periodOf } from "../web/src/backend/nba/pbp";
import { Cache } from "../web/src/backend/cache";
import * as tools from "../web/src/backend/llm/tools";
import * as pulse from "../web/src/backend/pulse";
import { serve } from "./fake";
import FIXTURE from "./fixtures/espn-summary-401909319.json";

const GAME: any = FIXTURE;
const COUNTING = ["pts", "fgm", "fga", "tpm", "tpa", "ftm", "fta", "oreb", "dreb", "reb", "ast", "stl", "blk", "tov", "pf", "pm"] as const;
const minutes = (m: string) => parseInt(m, 10) || 0;

describe("periodBox", () => {
  const pb = periodBox(GAME);
  const box = parseEspnBox(GAME);

  it("adds up to ESPN's box score for every player", () => {
    for (const side of ["away", "home"] as const) {
      for (const official of box[side].players) {
        const p = pb[side].players.find((x) => x.espn_id === official.espn_id)!;
        const game = addLines(p.by_period);
        for (const k of COUNTING) expect([official.name, k, game[k]]).toEqual([official.name, k, official[k]]);
        if (!official.dnp) expect(Math.abs(game.sec / 60 - minutes(official.min))).toBeLessThanOrEqual(1);
      }
    }
  });

  it("splits team scoring by quarter like the line score", () => {
    const comp = GAME.header.competitions[0].competitors;
    for (const c of comp) {
      const side = c.homeAway as "home" | "away";
      expect(pb[side].by_period.map((l) => l.pts)).toEqual(c.linescores.map((l: any) => Number(l.displayValue)));
      expect(pb[side].score).toBe(Number(c.score));
    }
    expect(pb.periods).toEqual(["Q1", "Q2", "Q3", "Q4"]);
    // five players on the floor all game
    for (const side of ["away", "home"] as const) {
      const secs = pb[side].players.reduce((a, p) => a + addLines(p.by_period).sec, 0);
      expect(Math.round(secs)).toBe(5 * 48 * 60);
    }
  });

  it("stops at a moment of the game", () => {
    const half = periodBox(GAME, { until: elapsed(2, "0:00") });
    expect(half.periods).toEqual(["Q1", "Q2"]);
    expect(half.through).toMatchObject({ period: 2, clock: "0:00" });
    const comp = GAME.header.competitions[0].competitors;
    for (const c of comp) {
      const side = c.homeAway as "home" | "away";
      expect(half[side].score).toBe(Number(c.linescores[0].displayValue) + Number(c.linescores[1].displayValue));
    }
    expect(half.final).toBe(false);
    const start = periodBox(GAME, { until: 0 });
    expect(start.home.score + start.away.score).toBe(0);
    expect(start.home.players.filter((p) => p.starter).length).toBe(5);
  });

  it("finds droughts", () => {
    for (const side of ["away", "home"] as const) {
      const d = pb[side].score ? pb.droughts[side] : null;
      expect(d!.seconds).toBeGreaterThan(30);
      expect(d!.ongoing).toBe(false);
    }
  });
});

describe("spoiler-free pulse", () => {
  const comp = GAME.header.competitions[0].competitors;
  const half = (side: string) => {
    const c = comp.find((x: any) => x.homeAway === side);
    return Number(c.linescores[0].displayValue) + Number(c.linescores[1].displayValue);
  };
  const final = (side: string) => Number(comp.find((x: any) => x.homeAway === side).score);
  const HALF = elapsed(2, "0:00");

  it("shows nothing after the cutoff", () => {
    const p = pulse.analyze(GAME, "401909319", HALF);
    expect([p.teams.away.score, p.teams.home.score]).toEqual([half("away"), half("home")]);
    expect(p.teams.home.linescores.length).toBe(2);
    expect(p.teams.home.record).toBe("");
    expect(p.status.detail).toBe("End of Q2");
    expect(p.game_length).toBe(2880);
    expect(p.timeline.length).toBeGreaterThan(0);
    expect(p.timeline.every((x: any) => x.t <= HALF)).toBe(true);
    expect(p.swings.every((x: any) => x.t <= HALF)).toBe(true);
    expect(p.runs.every((r: any) => r.end_t <= HALF)).toBe(true);
    expect(p.recent_plays.join(" ")).not.toMatch(/3rd Quarter|End of Game/i);
    expect(p.spoiler).toMatchObject({ period: 2, clock: "0:00", caught_up: false });
    expect(p.spoiler.next_t).toBeGreaterThan(HALF);
    // leaders are the first half's, not ESPN's final ones
    const pts = p.leaders.filter((l: any) => l.category === "Points").map((l: any) => Number(l.value));
    expect(Math.max(...pts)).toBeLessThan(Math.max(...periodBox(GAME).home.players.map((x) => addLines(x.by_period).pts)));
    expect(Number(p.box.home.fg.split("-")[0]) * 2).toBeLessThanOrEqual(half("home"));
  });

  it("recaps only what happened before the cutoff", async () => {
    serve([["summary", GAME]]);
    const text = await pulse.recapContext("401909319", HALF);
    expect(text).toContain("the game is NOT over");
    expect(text).toContain(`SCORE: ${comp.find((x: any) => x.homeAway === "away").team.abbreviation} ${half("away")}`);
    expect(text).not.toContain(`${final("away")} – `);
    expect(text).not.toContain("FINAL");
  });

  it("starts at tip-off with an empty game", () => {
    const p = pulse.analyze(GAME, "401909319", 0);
    expect(p.teams.home.score + p.teams.away.score).toBe(0);
    expect(p.runs).toEqual([]);
    expect(p.spoiler.next_t).toBeGreaterThan(0);
  });

  it("full games keep the official numbers", () => {
    const p = pulse.analyze(GAME, "401909319");
    expect([p.teams.away.score, p.teams.home.score]).toEqual([final("away"), final("home")]);
    expect(p.spoiler).toBeNull();
    expect(p.analytics.ratings.home.poss).toBeGreaterThan(80);
  });
});

describe("analyst quarter box", () => {
  it("gives one quarter's lines on request", async () => {
    serve([["summary", GAME]]);
    const [text, summary, ok] = await tools.execute("get_game_details", { game_id: "espn_401909319", quarter: 3 }, new Cache({ persist: false }));
    expect(ok).toBe(true);
    expect(summary).toBe("Pulled Q3 box score");
    const out = JSON.parse(text);
    const comp = GAME.header.competitions[0].competitors;
    const home = comp.find((x: any) => x.homeAway === "home");
    expect(out.quarter.period).toBe("Q3");
    expect(out.quarter.home.points).toBe(Number(home.linescores[2].displayValue));
    expect(out.quarter.home.players[0]).toMatch(/ pts .* GmSc /);
    const [, , ok2] = await tools.execute("get_game_details", { game_id: "espn_401909319", quarter: 6 }, new Cache({ persist: false }));
    expect(ok2).toBe(true); // a period that wasn't played comes back as a note, not a failure
  });
});

describe("game clock", () => {
  it("maps moments to periods", () => {
    expect(periodOf(0)).toBe(1);
    expect(periodOf(719)).toBe(1);
    expect(periodOf(2880)).toBe(5);
    expect(momentOf(720)).toEqual({ period: 1, clock: "0:00" });
    expect(momentOf(elapsed(3, "6:30"))).toEqual({ period: 3, clock: "6:30" });
  });
});

describe("advanced", () => {
  const line = { pts: 30, fgm: 10, fga: 20, tpm: 4, tpa: 9, ftm: 6, fta: 8, oreb: 2, dreb: 6, reb: 8, ast: 5, stl: 1, blk: 1, tov: 3, pf: 2 };
  it("computes shooting and usage", () => {
    expect(adv.tsPct(line)).toBe(63.8); // 30 / (2 * 23.52)
    expect(adv.efgPct(line)).toBe(60);
    expect(adv.astTo(line)).toBe(1.67);
    expect(adv.gameScore(line)).toBe(23.8);
    const team = { fga: 88, fta: 22, tov: 13 };
    // (20 + 3.52 + 3) * 48 / (36 * (88 + 9.68 + 13))
    expect(adv.usgPct(line, team, 36, 240)).toBe(31.9);
  });
  it("computes possessions, ratings and four factors", () => {
    const a = { ...line, pts: 110, fgm: 40, fga: 88, tpm: 12, tpa: 35, ftm: 18, fta: 22, oreb: 10, dreb: 34, reb: 44, tov: 13 };
    const b = { ...line, pts: 104, fgm: 38, fga: 90, tpm: 10, tpa: 32, ftm: 18, fta: 24, oreb: 12, dreb: 33, reb: 45, tov: 14 };
    const r = adv.teamRatings(a, b, 48);
    expect(r.away.poss).toBe(101.6); // (100.68 + 102.56) / 2, rounded
    expect(r.away.ortg).toBe(108.3);
    expect(r.away.net).toBe(-r.home.net!);
    expect(r.away.factors).toEqual({ efg: 52.3, tov: 12.9, oreb: 23.3, ftr: 25 });
  });
});
