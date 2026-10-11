import { headToHeadSchedule } from '@league-of-taverns/engine';
import { describe, expect, it } from 'vitest';
import { loadMockSeason } from '../src/load';
import { ReportContext, aggregateLuck, benchReport, luckReport, luckSeason, midPercentile, pWinMatchup, pearson, titleOdds } from '../src/reports';
import { runMockSeason, withWeeks } from '../src/season-runner';
import { SeasonSteps, type Seat } from '../src/season-steps';

const input = withWeeks(loadMockSeason(), 6);
const seats: ReadonlyArray<Seat> = input.taverns.map((t) => ({ id: t.id, name: t.name, manager: { bot: t.bot } }));
const sim = runMockSeason(input, { seed: 'sim-1' });
const ctx = new ReportContext(input, seats, sim.events, sim.state);
const weeks = input.config.weeks;

describe('midPercentile', () => {
  it('counts the mass below plus half the mass at the value', () => {
    const d = [
      [0, 0.2],
      [50, 0.5],
      [100, 0.3],
    ] as const;
    expect(midPercentile(d, 0)).toBeCloseTo(0.1);
    expect(midPercentile(d, 50)).toBeCloseTo(0.45);
    expect(midPercentile(d, 100)).toBeCloseTo(0.85);
    expect(midPercentile(d, 75)).toBeCloseTo(0.7);
  });
});

describe('pWinMatchup', () => {
  const a = [
    [0, 0.5],
    [100, 0.5],
  ] as const;
  const b = [
    [50, 1],
  ] as const;

  it('is the chance of the higher score', () => {
    expect(pWinMatchup(a, b, 0, 0, ['projected'])).toBeCloseTo(0.5);
    expect(pWinMatchup(b, a, 0, 0, ['projected'])).toBeCloseTo(0.5);
  });

  it('gives equal points to the higher projection, else splits them', () => {
    expect(pWinMatchup(a, a, 60, 40, ['projected', 'seeded_coin'])).toBeCloseTo(0.75);
    expect(pWinMatchup(a, a, 40, 60, ['projected', 'seeded_coin'])).toBeCloseTo(0.25);
    expect(pWinMatchup(a, a, 50, 50, ['projected', 'seeded_coin'])).toBeCloseTo(0.5);
    expect(pWinMatchup(a, a, 60, 40, ['seeded_coin'])).toBeCloseTo(0.5);
  });
});

describe('luckReport', () => {
  const luck = luckReport(ctx);

  it('sums points minus projection over every played week, luckiest first', () => {
    expect(luck).toHaveLength(seats.length);
    for (const row of luck) {
      const expected = sim.summary.weeks.reduce((s, w) => {
        const r = w.results.find((x) => x.tavern === row.tavern)!;
        return s + r.points - r.projectedPoints;
      }, 0);
      expect(row.pointsAbove).toBeCloseTo(expected, 9);
      expect(row.weeks).toHaveLength(weeks);
    }
    for (let i = 1; i < luck.length; i++) expect(luck[i - 1]!.pointsAbove).toBeGreaterThanOrEqual(luck[i]!.pointsAbove);
  });

  it('counts actual wins as the standings do, and the two sides of a matchup share one win', () => {
    for (const row of luck) {
      const standing = sim.summary.standings.find((s) => s.tavern === row.tavern)!;
      expect(row.wins).toBe(standing.wins + standing.ties / 2);
    }
    const byTavern = new Map(luck.map((l) => [l.tavern, l]));
    for (const m of headToHeadSchedule([...sim.state.taverns.keys()], weeks)) {
      const h = byTavern.get(m.home)!.weeks.find((w) => w.week === m.week)!;
      const a = byTavern.get(m.away)!.weeks.find((w) => w.week === m.week)!;
      expect(h.pWin! + a.pWin!).toBeCloseTo(1, 9);
      expect(h.won! + a.won!).toBe(1);
    }
  });

  it('keeps every percentile in [0, 1]', () => {
    for (const w of luck.flatMap((l) => l.weeks)) {
      expect(w.percentile).not.toBeNull();
      expect(w.percentile!).toBeGreaterThanOrEqual(0);
      expect(w.percentile!).toBeLessThanOrEqual(1);
    }
  });
});

describe('titleOdds', () => {
  const odds = titleOdds(ctx, { seed: 'sim-1', sims: 400 });

  it('has a point after the draft and after each week, each summing to 1', () => {
    expect(odds.map((p) => p.afterWeek)).toEqual(Array.from({ length: weeks + 1 }, (_, k) => k));
    for (const p of odds) expect([...p.odds.values()].reduce((a, b) => a + b, 0)).toBeCloseTo(1, 9);
  });

  it('ends certain: the champion at 1, with the final wins', () => {
    const last = odds.at(-1)!;
    expect(last.odds.get(sim.summary.champion.tavern)).toBe(1);
    for (const s of sim.summary.standings) expect(last.expectedWins.get(s.tavern)).toBe(s.wins + s.ties / 2);
  });

  it('is deterministic for a seed', () => {
    const again = titleOdds(new ReportContext(input, seats, sim.events, sim.state), { seed: 'sim-1', sims: 400 });
    expect(again).toEqual(odds);
  });

  it('works mid-season, and is empty before the draft completes', () => {
    const steps = new SeasonSteps(input, seats, { seed: 'sim-1' });
    expect(titleOdds(new ReportContext(input, seats, steps.events, steps.state), { seed: 'x', sims: 50 })).toEqual([]);
    while (!steps.state.finalizedWeeks.has(2)) steps.step();
    const mid = titleOdds(new ReportContext(input, seats, steps.events, steps.state), { seed: 'x', sims: 50 });
    expect(mid.map((p) => p.afterWeek)).toEqual([0, 1, 2]);
  });
});

describe('benchReport', () => {
  const bench = benchReport(ctx);

  it('replays every sim week with the same dice', () => {
    for (const w of bench.flatMap((b) => b.weeks)) if (w.played !== null) expect(w.sameDice).toBe(true);
  });

  it('never finds a best lineup worse than the one played', () => {
    for (const w of bench.flatMap((b) => b.weeks)) {
      if (w.played === null) continue;
      expect(w.bestSameDice!.points!).toBeGreaterThanOrEqual(w.points);
      expect(w.bestProjected!.projected).toBeGreaterThanOrEqual(w.projected - 1e-9);
      if (w.bestSwap !== null) expect(w.bestSameDice!.points!).toBeGreaterThanOrEqual(w.bestSwap.points!);
    }
  });

  it('marks a week flippable only when it was not won and the best lineup beats the opponent', () => {
    for (const w of bench.flatMap((b) => b.weeks)) {
      if (!w.flippable) continue;
      expect(w.won).not.toBe(1);
      expect(w.bestSameDice!.points!).toBeGreaterThanOrEqual(w.opponentPoints!);
    }
    const row = bench.find((b) => b.tavern === bench[0]!.tavern)!;
    expect(row.flippable).toBe(row.weeks.filter((w) => w.flippable).length);
  });
});

describe('pearson', () => {
  it('is 1 for a line, -1 for a falling line and 0 with no spread', () => {
    expect(pearson([1, 2, 3], [2, 4, 6])).toBeCloseTo(1);
    expect(pearson([1, 2, 3], [3, 2, 1])).toBeCloseTo(-1);
    expect(pearson([1, 2, 3], [5, 5, 5])).toBe(0);
    expect(pearson([], [])).toBe(0);
  });
});

describe('aggregateLuck', () => {
  const seasons = ['sim-1', 'sim-2', 'sim-3', 'sim-4'].map((seed) => {
    const run = runMockSeason(input, { seed });
    return luckSeason(run.summary, luckReport(new ReportContext(input, seats, run.events, run.state)));
  });
  const agg = aggregateLuck(seasons);

  it('hands each title to exactly one luck rank and one strength rank', () => {
    expect(agg.seasons).toBe(4);
    expect(agg.taverns).toBe(seats.length);
    expect(agg.titlesByLuckRank.reduce((a, b) => a + b, 0)).toBeCloseTo(1);
    expect(agg.titlesBySkillRank.reduce((a, b) => a + b, 0)).toBeCloseTo(1);
  });

  it('averages the champions and counts every seat by manager', () => {
    const champs = seasons.map((s) => s.rows.find((r) => r.tavern === s.champion)!);
    expect(agg.champion.pointsAbove).toBeCloseTo(champs.reduce((a, r) => a + r.pointsAbove, 0) / 4, 9);
    expect(Object.values(agg.byBot).reduce((a, b) => a + b.seats, 0)).toBe(4 * seats.length);
    for (const c of Object.values(agg.correlation)) expect(Math.abs(c)).toBeLessThanOrEqual(1);
  });
});
