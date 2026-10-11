/**
 * Season reports: luck, title odds and points on the bench. Drafts, for the
 * playground's Reports tab; nothing here feeds back into a season.
 *
 * - **Luck** (`luckReport`): how each tavern's dice compared with the odds.
 *   Points above the projection, the mean percentile of each week's score in
 *   its own exact distribution, checks and battles won above their chances,
 *   and matchup wins above the chance of winning each one.
 * - **Title odds** (`titleOdds`): after the draft and after each finalized
 *   week, Monte Carlo the rest of the season. Each tavern plays the lineup its
 *   own strategy would pick from its roster at that point (humans: the
 *   `projection` strategy), and each week's points are drawn from that
 *   lineup's exact score distribution.
 * - **Bench** (`benchReport`): for each tavern-week, what the roster at the
 *   lock could have scored instead. Two lenses, because a benched character
 *   never rolled: **projected** (exact expected points, the decision you
 *   could have made) and **same dice** (rerun with the week's seed: every
 *   node has its own fixed roll, so a different party meets the same d20s at
 *   the same nodes; hindsight, but with the luck held fixed).
 *
 * Pure: no I/O, no clock, no ambient randomness. Title odds draw from
 * `rngFor(seed, ...)`, so a seed gives the same report everywhere.
 */
import { botManager, legalSubsets, lineupFrom, projectionLineup } from '@league-of-taverns/bots';
import type { LineupStrategy, PublicView, Subset } from '@league-of-taverns/bots';
import {
  applyEvent,
  checkOdds,
  headToHeadSchedule,
  initialState,
  projectMission,
  rngFor,
  runMission,
  seasonStandings,
  weekResults,
} from '@league-of-taverns/engine';
import type { CheckNode, LeagueEvent, LeagueState, Lineup, Mission, Party, Projection, Rng, SeasonConfig } from '@league-of-taverns/engine';
import type { ManagerLabel, RunSummary, SeasonInput } from './season-runner';
import type { Seat } from './season-steps';

// ── shared ─────────────────────────────────────────────────────────────────

/** Points as a distribution: [points, probability] pairs, ascending, summing to 1. */
export type PointsDistribution = ReadonlyArray<readonly [number, number]>;

/**
 * The expensive parts every report shares: one projection per (mission,
 * starters), and the season's states at each week's lock.
 */
export class ReportContext {
  private readonly projections = new Map<string, Projection>();
  /** State just before week w's `lineup.locked` (rosters after the previous waivers). */
  readonly beforeLock = new Map<number, LeagueState>();
  /** State just after week w's `lineup.locked`. */
  readonly atLock = new Map<number, LeagueState>();
  readonly config: SeasonConfig;

  constructor(
    readonly input: SeasonInput,
    readonly seats: ReadonlyArray<Seat>,
    /** The season's events so far. */
    readonly events: ReadonlyArray<LeagueEvent>,
    /** The state after `events`. */
    readonly state: LeagueState,
  ) {
    if (state.config === null) throw new Error('reports: the season has no config');
    this.config = state.config;
    let folded = initialState();
    for (const e of events) {
      if (e.type === 'lineup.locked') this.beforeLock.set(e.payload.week, folded);
      folded = applyEvent(folded, e);
      if (e.type === 'lineup.locked') this.atLock.set(e.payload.week, folded);
    }
  }

  /** The exact projection of these starters (captain first) on `mission`. Cached; the captain is inert (D-12). */
  project(mission: Mission, starters: ReadonlyArray<string>): Projection {
    const key = `${mission.id}\u0000${[...starters].sort().join('\u0000')}`;
    let p = this.projections.get(key);
    if (p === undefined) {
      p = projectMission(this.party(starters), mission, this.input.baseOf, this.input.battleModel);
      this.projections.set(key, p);
    }
    return p;
  }

  party(starters: ReadonlyArray<string>): Party {
    return { captain: starters[0]!, members: starters.map(this.input.statsOf) };
  }

  /** A projection's score distribution as rounded points, merged where rounding collides. */
  points(projection: Projection): PointsDistribution {
    const scale = this.config.scoring.pointsScale;
    const merged = new Map<number, number>();
    for (const [score, p] of projection.distribution) {
      const pts = Math.round(score * scale);
      merged.set(pts, (merged.get(pts) ?? 0) + p);
    }
    return [...merged].sort((a, b) => a[0] - b[0]);
  }

  /** A bot-style view of `state` for `tavern`, for lineup strategies. */
  view(state: LeagueState, tavern: string): PublicView {
    return {
      state,
      tavern,
      statsOf: this.input.statsOf,
      schedule: this.input.schedule,
      missionFor: (week) => this.input.missions.get(week)?.mission ?? null,
      baseOf: this.input.baseOf,
      battleModel: this.input.battleModel,
      rng: rngFor('reports', `view:${tavern}`),
    };
  }

  /** The mission week `week` was (or will be) played on. */
  mission(week: number): Mission {
    const m = this.state.revealed.get(week) ?? this.input.missions.get(week)?.mission;
    if (m === undefined) throw new Error(`reports: no mission for week ${week}`);
    return m;
  }

  /** Each finalized week's head-to-head pairs, as tavern → opponent. */
  opponents(week: number): ReadonlyMap<string, string> {
    const out = new Map<string, string>();
    for (const m of headToHeadSchedule([...this.state.taverns.keys()], this.config.weeks)) {
      if (m.week !== week) continue;
      out.set(m.home, m.away);
      out.set(m.away, m.home);
    }
    return out;
  }

  finalizedWeeks(): ReadonlyArray<number> {
    return [...this.state.finalizedWeeks].sort((a, b) => a - b);
  }
}

/** P(X < x) + ½·P(X = x): where `x` falls in `dist`, 0.5 being dead average. */
export function midPercentile(dist: PointsDistribution, x: number): number {
  let below = 0;
  let at = 0;
  for (const [v, p] of dist) {
    if (v < x) below += p;
    else if (v === x) at += p;
  }
  return below + at / 2;
}

/**
 * The home side's chance to win, ties counted half, with independent scores.
 * Equal points go through the tiebreakers in order: `projected` decides when
 * the projections differ; `checks_passed` and `seeded_coin` are not known
 * ahead, so they split the tie evenly.
 */
export function pWinMatchup(
  home: PointsDistribution,
  away: PointsDistribution,
  homeProjected: number,
  awayProjected: number,
  tiebreakers: SeasonConfig['scoring']['tiebreakers'],
): number {
  let win = 0;
  let tie = 0;
  let j = 0;
  let awayBelow = 0;
  // Both ascending: sweep away's mass below each home value.
  for (const [h, ph] of home) {
    while (j < away.length && away[j]![0] < h) awayBelow += away[j++]![1];
    win += ph * awayBelow;
    if (j < away.length && away[j]![0] === h) tie += ph * away[j]![1];
  }
  let tieShare = 0.5;
  for (const tb of tiebreakers) {
    if (tb !== 'projected') break;
    if (homeProjected !== awayProjected) tieShare = homeProjected > awayProjected ? 1 : 0;
    break;
  }
  return win + tie * tieShare;
}

// ── luck ───────────────────────────────────────────────────────────────────

export interface LuckWeek {
  readonly week: number;
  readonly points: number;
  readonly projected: number;
  /** Where the score fell in its own exact distribution (0.5 = average). Null with no lineup. */
  readonly percentile: number | null;
  /** Checks passed minus Σ pass chance, over the checks actually rolled. */
  readonly checksAbove: number;
  /** Battles won minus Σ P(win), over the battles actually fought. */
  readonly battlesAbove: number;
  readonly opponent: string | null;
  /** The chance of winning this matchup before the dice (ties half). Null on a bye. */
  readonly pWin: number | null;
  /** 1 win, 0.5 tie, 0 loss; null on a bye. */
  readonly won: number | null;
}

export interface LuckRow {
  readonly tavern: string;
  readonly weeks: ReadonlyArray<LuckWeek>;
  /** Σ (points − projected): the headline luck index. */
  readonly pointsAbove: number;
  /** Mean weekly percentile over the weeks with a lineup, or null with none. */
  readonly meanPercentile: number | null;
  readonly checksAbove: number;
  readonly battlesAbove: number;
  readonly wins: number;
  readonly expectedWins: number;
}

/**
 * Luck per tavern over the finalized weeks, best luck first. Points above
 * expected is dice luck; wins above expected also counts who you drew and
 * how they rolled.
 */
export function luckReport(ctx: ReportContext): ReadonlyArray<LuckRow> {
  const { state, config } = ctx;
  const rows = new Map<string, LuckWeek[]>([...state.taverns.keys()].map((t) => [t, []]));
  const winnerOf = matchupWinners(ctx);
  for (const week of ctx.finalizedWeeks()) {
    const mission = ctx.mission(week);
    const resolved = state.results.get(week);
    const dists = new Map<string, { dist: PointsDistribution; projected: number }>();
    for (const { tavern, lineup } of state.lockedLineups.get(week) ?? []) {
      dists.set(
        tavern,
        lineup === null
          ? { dist: [[0, 1]], projected: 0 }
          : { dist: ctx.points(ctx.project(mission, starters(lineup))), projected: resolved?.get(tavern)?.projectedPoints ?? 0 },
      );
    }
    const opponents = ctx.opponents(week);
    for (const r of weekResults(state, week)) {
      const res = resolved?.get(r.tavern);
      const mine = dists.get(r.tavern)!;
      let checksAbove = 0;
      let battlesAbove = 0;
      if (res !== undefined) {
        const party = ctx.party(starters(res.lineup));
        const nodes = new Map(mission.nodes.map((n) => [n.id, n]));
        for (const rec of res.run.nodes) {
          if (rec.kind === 'check') {
            const node = nodes.get(rec.node) as CheckNode;
            checksAbove += (rec.outcome === 'pass' ? 1 : 0) - checkOdds(party, node.check).pPass;
          } else {
            battlesAbove += (rec.outcome === 'win' ? 1 : 0) - rec.pWin;
          }
        }
      }
      const opponent = opponents.get(r.tavern) ?? null;
      const theirs = opponent === null ? undefined : dists.get(opponent);
      const pWin = theirs === undefined ? null : pWinMatchup(mine.dist, theirs.dist, mine.projected, theirs.projected, config.scoring.tiebreakers);
      const w = winnerOf.get(`${week}\u0000${r.tavern}`);
      rows.get(r.tavern)!.push({
        week,
        points: r.points,
        projected: r.projected,
        percentile: res === undefined ? null : midPercentile(mine.dist, r.points),
        checksAbove,
        battlesAbove,
        opponent,
        pWin,
        won: w === undefined ? null : w === r.tavern ? 1 : w === null ? 0.5 : 0,
      });
    }
  }
  return [...rows]
    .map(([tavern, weeks]): LuckRow => {
      const pcts = weeks.flatMap((w) => (w.percentile === null ? [] : [w.percentile]));
      const sum = (f: (w: LuckWeek) => number | null): number => weeks.reduce((s, w) => s + (f(w) ?? 0), 0);
      return {
        tavern,
        weeks,
        pointsAbove: sum((w) => w.points - w.projected),
        meanPercentile: pcts.length === 0 ? null : pcts.reduce((a, b) => a + b, 0) / pcts.length,
        checksAbove: sum((w) => w.checksAbove),
        battlesAbove: sum((w) => w.battlesAbove),
        wins: sum((w) => w.won),
        expectedWins: sum((w) => w.pWin),
      };
    })
    .sort((a, b) => b.pointsAbove - a.pointsAbove || cmp(a.tavern, b.tavern));
}

/** Each finalized matchup's winner (null = tie), keyed by week and tavern, decided as the standings decide it. */
function matchupWinners(ctx: ReportContext): ReadonlyMap<string, string | null> {
  // seasonStandings consumes one shared coin stream; replaying it per week
  // would need the engine's internals, so rebuild from W-L-T deltas instead.
  const out = new Map<string, string | null>();
  const weeks = ctx.finalizedWeeks();
  let before = new Map(seasonStandings(stateThrough(ctx, 0)).map((r) => [r.tavern, r]));
  for (const week of weeks) {
    const after = new Map(seasonStandings(stateThrough(ctx, week)).map((r) => [r.tavern, r]));
    const opponents = ctx.opponents(week);
    for (const [tavern, opp] of opponents) {
      const a = after.get(tavern);
      const b = before.get(tavern);
      if (a === undefined) continue;
      const won = a.wins - (b?.wins ?? 0);
      const tied = a.ties - (b?.ties ?? 0);
      out.set(`${week}\u0000${tavern}`, won > 0 ? tavern : tied > 0 ? null : opp);
    }
    before = after;
  }
  return out;
}

/** The current state with only weeks 1..week finalized: enough for `seasonStandings` to count those weeks alone. */
function stateThrough(ctx: ReportContext, week: number): LeagueState {
  return { ...ctx.state, finalizedWeeks: new Set([...ctx.state.finalizedWeeks].filter((w) => w <= week)) };
}

// ── title odds ─────────────────────────────────────────────────────────────

export interface TitleOddsPoint {
  /** 0 = right after the draft. */
  readonly afterWeek: number;
  /** tavern → P(finishing first). */
  readonly odds: ReadonlyMap<string, number>;
  /** tavern → mean final wins (ties half). */
  readonly expectedWins: ReadonlyMap<string, number>;
}

export interface TitleOddsOptions {
  /** Simulated seasons per point. Default 2000. */
  readonly sims?: number;
  /** Seeds the simulation. */
  readonly seed: string;
}

/**
 * Title odds after the draft and after each finalized week. Weeks already
 * played count as played; each remaining week, every tavern plays what its
 * strategy would pick from its roster at that point (roster changes from
 * future waivers are not modeled), and its points are drawn from that
 * lineup's exact distribution. Ties on points go to the higher projection,
 * else a coin. The champion is the top of the standings: wins, then points
 * for, then points against.
 */
export function titleOdds(ctx: ReportContext, options: TitleOddsOptions): ReadonlyArray<TitleOddsPoint> {
  const sims = options.sims ?? 2000;
  const { state, config } = ctx;
  if (!state.draft.complete) return [];
  const taverns = [...state.taverns.keys()];
  const matchups = headToHeadSchedule(taverns, config.weeks);
  const finalized = ctx.finalizedWeeks();
  const out: TitleOddsPoint[] = [];
  for (let k = 0; k <= finalized.length; k++) {
    const after = k === 0 ? 0 : finalized[k - 1]!;
    // Rosters as they stood going into the next week.
    const at = ctx.beforeLock.get(after + 1) ?? state;
    const base = new Map(seasonStandings(stateThrough(ctx, after)).map((r) => [r.tavern, r]));
    for (const t of taverns) if (!base.has(t)) base.set(t, { tavern: t, wins: 0, losses: 0, ties: 0, pointsFor: 0, pointsAgainst: 0 });

    // Each remaining week's points distribution per tavern, as a CDF.
    const future = new Map<number, Map<string, { pts: number[]; cdf: number[]; projected: number }>>();
    for (let week = after + 1; week <= config.weeks; week++) {
      const mission = ctx.mission(week);
      const byTavern = new Map<string, { pts: number[]; cdf: number[]; projected: number }>();
      for (const t of taverns) {
        const lineup = plannedLineup(ctx, at, t, week);
        const dist: PointsDistribution = lineup === null ? [[0, 1]] : ctx.points(ctx.project(mission, lineup));
        const projected = lineup === null ? 0 : ctx.project(mission, lineup).expectedScore * config.scoring.pointsScale;
        let c = 0;
        byTavern.set(t, { pts: dist.map(([p]) => p), cdf: dist.map(([, p]) => (c += p)), projected });
      }
      future.set(week, byTavern);
    }
    const remaining = matchups.filter((m) => m.week > after);

    const titles = new Map(taverns.map((t) => [t, 0]));
    const winsSum = new Map(taverns.map((t) => [t, 0]));
    const rng = rngFor(options.seed, `title-odds:${after}`);
    for (let s = 0; s < sims; s++) {
      const rec = new Map(taverns.map((t) => [t, { ...base.get(t)! }]));
      const drawn = new Map<string, number>();
      const draw = (week: number, t: string): number => {
        const key = `${week}\u0000${t}`;
        let v = drawn.get(key);
        if (v === undefined) {
          v = sample(future.get(week)!.get(t)!, rng);
          drawn.set(key, v);
        }
        return v;
      };
      for (const m of remaining) {
        const hp = draw(m.week, m.home);
        const ap = draw(m.week, m.away);
        const h = rec.get(m.home)!;
        const a = rec.get(m.away)!;
        h.pointsFor += hp;
        h.pointsAgainst += ap;
        a.pointsFor += ap;
        a.pointsAgainst += hp;
        let home: boolean | null = hp > ap ? true : hp < ap ? false : null;
        if (home === null) {
          const hj = future.get(m.week)!.get(m.home)!.projected;
          const aj = future.get(m.week)!.get(m.away)!.projected;
          home = config.scoring.tiebreakers[0] === 'projected' && hj !== aj ? hj > aj : rng() < 0.5;
        }
        if (home) {
          h.wins++;
          a.losses++;
        } else {
          a.wins++;
          h.losses++;
        }
      }
      const ranked = [...rec.values()].sort(
        (x, y) => y.wins - x.wins || y.pointsFor - x.pointsFor || x.pointsAgainst - y.pointsAgainst || cmp(x.tavern, y.tavern),
      );
      titles.set(ranked[0]!.tavern, titles.get(ranked[0]!.tavern)! + 1);
      for (const r of ranked) winsSum.set(r.tavern, winsSum.get(r.tavern)! + r.wins + r.ties / 2);
    }
    out.push({
      afterWeek: after,
      odds: new Map(taverns.map((t) => [t, titles.get(t)! / sims])),
      expectedWins: new Map(taverns.map((t) => [t, winsSum.get(t)! / sims])),
    });
  }
  return out;
}

/** The starters `tavern`'s strategy would field in `week` from its roster in `state`. */
function plannedLineup(ctx: ReportContext, state: LeagueState, tavern: string, week: number): ReadonlyArray<string> | null {
  const seat = ctx.seats.find((s) => s.id === tavern);
  const strategy: LineupStrategy = seat !== undefined && 'bot' in seat.manager ? botManager(seat.manager.bot).lineup : projectionLineup;
  const roster = state.taverns.get(tavern)?.roster ?? [];
  const best = strategy.best(ctx.view(state, tavern), roster, week);
  return best === null ? null : starters(best.lineup);
}

function sample(d: { pts: number[]; cdf: number[] }, rng: Rng): number {
  const u = rng();
  for (let i = 0; i < d.cdf.length; i++) if (u < d.cdf[i]!) return d.pts[i]!;
  return d.pts.at(-1)!;
}

// ── bench ──────────────────────────────────────────────────────────────────

export interface BenchOption {
  readonly starters: ReadonlyArray<string>;
  readonly projected: number;
  /** Same-dice points, or null when the week's dice cannot be replayed. */
  readonly points: number | null;
}

export interface BenchWeek {
  readonly week: number;
  readonly tavern: string;
  /** Captain first; null when the tavern played nobody. */
  readonly played: ReadonlyArray<string> | null;
  readonly bench: ReadonlyArray<string>;
  readonly points: number;
  readonly projected: number;
  /** Rerunning the played lineup with the week's seed reproduces the recorded run, so same-dice points mean something. */
  readonly sameDice: boolean;
  /** The best one-for-one swap of a starter for a bench character (by same dice, else projected); null if none is legal. */
  readonly bestSwap: (BenchOption & { readonly out: string; readonly in: string }) | null;
  /** The best legal lineup by projection: the call you could have made before the dice. */
  readonly bestProjected: BenchOption | null;
  /** The best legal lineup with the same dice: full hindsight. Null without same dice. */
  readonly bestSameDice: BenchOption | null;
  readonly opponent: string | null;
  readonly opponentPoints: number | null;
  /** 1 win, 0.5 tie, 0 loss; null on a bye. */
  readonly won: number | null;
  /** Lost (or tied), but the best same-dice lineup would have won outright. */
  readonly flippable: boolean;
}

export interface BenchRow {
  readonly tavern: string;
  readonly weeks: ReadonlyArray<BenchWeek>;
  /** Σ projected points the best projected lineup had over the one played: decision cost. */
  readonly projectedOnBench: number;
  /** Σ same-dice points the best single swap would have added (never negative). */
  readonly swapOnBench: number;
  /** Σ same-dice points the best lineup would have added (never negative). */
  readonly sameDiceOnBench: number;
  /** Losses or ties a different lineup would have won with the same dice. */
  readonly flippable: number;
}

/** Points on the bench per tavern over the finalized weeks, most left on the bench first. */
export function benchReport(ctx: ReportContext): ReadonlyArray<BenchRow> {
  const { state, config } = ctx;
  const scale = config.scoring.pointsScale;
  const winnerOf = matchupWinners(ctx);
  const rows = new Map<string, BenchWeek[]>([...state.taverns.keys()].map((t) => [t, []]));
  for (const week of ctx.finalizedWeeks()) {
    const mission = ctx.mission(week);
    const lockState = ctx.atLock.get(week) ?? state;
    const resolved = state.results.get(week);
    const results = new Map(weekResults(state, week).map((r) => [r.tavern, r]));
    const opponents = ctx.opponents(week);
    for (const { tavern, lineup } of state.lockedLineups.get(week) ?? []) {
      const res = resolved?.get(tavern);
      const roster = lockState.taverns.get(tavern)?.roster ?? [];
      const played = lineup === null ? null : starters(lineup);
      const view = ctx.view(lockState, tavern);
      const seed = res?.seed ?? null;
      const rerun = (ids: ReadonlyArray<string>): number | null => {
        if (seed === null) return null;
        const run = runMission(ctx.party(ids), mission, (node) => rngFor(seed, `roll:${node}`), ctx.input.baseOf, ctx.input.battleModel);
        return Math.round(run.score * scale);
      };
      // Same dice only if the seed reproduces what was recorded (a live week's real dice would not).
      const sameDice =
        seed !== null &&
        res !== undefined &&
        JSON.stringify(
          runMission(ctx.party(starters(res.lineup)), mission, (node) => rngFor(seed, `roll:${node}`), ctx.input.baseOf, ctx.input.battleModel).nodes,
        ) === JSON.stringify(res.run.nodes);
      const option = (ids: ReadonlyArray<string>): BenchOption => ({
        starters: ids,
        projected: ctx.project(mission, ids).expectedScore * scale,
        points: sameDice ? rerun(ids) : null,
      });
      const subsets: ReadonlyArray<Subset> = legalSubsets(view, roster);
      const options = subsets.map((s) => option(starters(lineupFrom(view, s))));
      const best = (key: (o: BenchOption) => number | null): BenchOption | null => {
        let top: BenchOption | null = null;
        for (const o of options) {
          const v = key(o);
          if (v === null) continue;
          const t = top === null ? null : key(top);
          if (t === null || v > t + 1e-9 || (Math.abs(v - t) <= 1e-9 && o.projected > top!.projected + 1e-9)) top = o;
        }
        return top;
      };
      const bestProjected = best((o) => o.projected);
      const bestSameDice = sameDice ? best((o) => o.points) : null;

      let bestSwap: BenchWeek['bestSwap'] = null;
      if (played !== null) {
        const legal = new Set(subsets.map((s) => [...s.ids].sort().join('\u0000')));
        const bench = roster.filter((id) => !played.includes(id));
        for (const out of played) {
          for (const inn of bench) {
            const ids = played.map((id) => (id === out ? inn : id));
            if (!legal.has([...ids].sort().join('\u0000'))) continue;
            const o = { ...option(ids), out, in: inn };
            const score = (x: BenchOption): number => (sameDice ? x.points! : x.projected);
            if (bestSwap === null || score(o) > score(bestSwap) + 1e-9) bestSwap = o;
          }
        }
      }

      const r = results.get(tavern);
      const points = r?.points ?? 0;
      const projected = r?.projected ?? 0;
      const opponent = opponents.get(tavern) ?? null;
      const theirs = opponent === null ? undefined : results.get(opponent);
      const w = winnerOf.get(`${week}\u0000${tavern}`);
      const won = w === undefined ? null : w === tavern ? 1 : w === null ? 0.5 : 0;
      const flippable =
        won !== null &&
        won < 1 &&
        theirs !== undefined &&
        bestSameDice !== null &&
        bestSameDice.points !== null &&
        (bestSameDice.points > theirs.points || (bestSameDice.points === theirs.points && bestSameDice.projected > theirs.projected));
      rows.get(tavern)!.push({
        week,
        tavern,
        played,
        bench: roster.filter((id) => played === null || !played.includes(id)),
        points,
        projected,
        sameDice,
        bestSwap,
        bestProjected,
        bestSameDice,
        opponent,
        opponentPoints: theirs?.points ?? null,
        won,
        flippable,
      });
    }
  }
  return [...rows]
    .map(([tavern, weeks]): BenchRow => {
      let projectedOnBench = 0;
      let swapOnBench = 0;
      let sameDiceOnBench = 0;
      for (const w of weeks) {
        if (w.bestProjected !== null) projectedOnBench += Math.max(0, w.bestProjected.projected - w.projected);
        if (w.bestSwap?.points != null) swapOnBench += Math.max(0, w.bestSwap.points - w.points);
        if (w.bestSameDice?.points != null) sameDiceOnBench += Math.max(0, w.bestSameDice.points - w.points);
      }
      return { tavern, weeks, projectedOnBench, swapOnBench, sameDiceOnBench, flippable: weeks.filter((w) => w.flippable).length };
    })
    .sort((a, b) => b.sameDiceOnBench - a.sameDiceOnBench || b.projectedOnBench - a.projectedOnBench || cmp(a.tavern, b.tavern));
}

// ── helpers ────────────────────────────────────────────────────────────────

function starters(lineup: Lineup): ReadonlyArray<string> {
  return [lineup.captain, ...lineup.allies];
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}


// ── luck over many seasons ─────────────────────────────────────────────────

/** One season's luck, reduced to what `aggregateLuck` needs. */
export interface LuckSeason {
  readonly champion: string;
  readonly rows: ReadonlyArray<{
    readonly tavern: string;
    readonly bot: ManagerLabel;
    readonly wins: number;
    readonly expectedWins: number;
    readonly pointsAbove: number;
    /** Σ projected points: the "skill" side, what the lineups were expected to score. */
    readonly projected: number;
    readonly meanPercentile: number | null;
  }>;
}

export function luckSeason(summary: RunSummary, luck: ReadonlyArray<LuckRow>): LuckSeason {
  const botOf = new Map(summary.taverns.map((t) => [t.tavern, t.bot]));
  return {
    champion: summary.champion.tavern,
    rows: luck.map((l) => ({
      tavern: l.tavern,
      bot: botOf.get(l.tavern)!,
      wins: l.wins,
      expectedWins: l.expectedWins,
      pointsAbove: l.pointsAbove,
      projected: l.weeks.reduce((s, w) => s + w.projected, 0),
      meanPercentile: l.meanPercentile,
    })),
  };
}

export interface LuckAggregate {
  readonly seasons: number;
  /** Taverns per season (the most seen), so par for a rank is 1 / taverns. */
  readonly taverns: number;
  /** Share of titles won by the tavern ranked r + 1 by points above projection (index 0 = luckiest). */
  readonly titlesByLuckRank: ReadonlyArray<number>;
  /** Share of titles won by the tavern ranked r + 1 by total projected points (index 0 = strongest lineups). */
  readonly titlesBySkillRank: ReadonlyArray<number>;
  /** Means over champions. */
  readonly champion: { readonly pointsAbove: number; readonly winsAbove: number; readonly percentile: number };
  /** Pearson r over tavern-seasons between final wins and each side. */
  readonly correlation: { readonly winsVsLuck: number; readonly winsVsSkill: number; readonly luckVsSkill: number };
  /** Means per tavern-season by manager. Near 0 / 50% for everyone if the projection is unbiased. */
  readonly byBot: Readonly<Record<string, { readonly seats: number; readonly pointsAbove: number; readonly winsAbove: number; readonly percentile: number }>>;
}

/** Roll up many seasons' luck: how often the luckiest and the strongest won, and whether any manager is systematically lucky. */
export function aggregateLuck(seasons: ReadonlyArray<LuckSeason>): LuckAggregate {
  const n = Math.max(0, ...seasons.map((s) => s.rows.length));
  const byLuck = new Array<number>(n).fill(0);
  const bySkill = new Array<number>(n).fill(0);
  const champ = { pointsAbove: 0, winsAbove: 0, percentile: 0, pctN: 0 };
  const wins: number[] = [];
  const luck: number[] = [];
  const skill: number[] = [];
  const bots = new Map<string, { seats: number; pointsAbove: number; winsAbove: number; percentile: number; pctN: number }>();
  for (const season of seasons) {
    const rankBy = (key: (r: LuckSeason['rows'][number]) => number): number =>
      [...season.rows].sort((a, b) => key(b) - key(a) || cmp(a.tavern, b.tavern)).findIndex((r) => r.tavern === season.champion);
    byLuck[rankBy((r) => r.pointsAbove)]!++;
    bySkill[rankBy((r) => r.projected)]!++;
    for (const r of season.rows) {
      wins.push(r.wins);
      luck.push(r.pointsAbove);
      skill.push(r.projected);
      let b = bots.get(r.bot);
      if (b === undefined) bots.set(r.bot, (b = { seats: 0, pointsAbove: 0, winsAbove: 0, percentile: 0, pctN: 0 }));
      b.seats++;
      b.pointsAbove += r.pointsAbove;
      b.winsAbove += r.wins - r.expectedWins;
      if (r.meanPercentile !== null) {
        b.percentile += r.meanPercentile;
        b.pctN++;
      }
      if (r.tavern === season.champion) {
        champ.pointsAbove += r.pointsAbove;
        champ.winsAbove += r.wins - r.expectedWins;
        if (r.meanPercentile !== null) {
          champ.percentile += r.meanPercentile;
          champ.pctN++;
        }
      }
    }
  }
  const ratio = (a: number, b: number): number => (b === 0 ? 0 : a / b);
  const s = seasons.length;
  return {
    seasons: s,
    taverns: n,
    titlesByLuckRank: byLuck.map((c) => ratio(c, s)),
    titlesBySkillRank: bySkill.map((c) => ratio(c, s)),
    champion: { pointsAbove: ratio(champ.pointsAbove, s), winsAbove: ratio(champ.winsAbove, s), percentile: ratio(champ.percentile, champ.pctN) },
    correlation: { winsVsLuck: pearson(wins, luck), winsVsSkill: pearson(wins, skill), luckVsSkill: pearson(luck, skill) },
    byBot: Object.fromEntries(
      [...bots].map(([bot, b]) => [
        bot,
        { seats: b.seats, pointsAbove: ratio(b.pointsAbove, b.seats), winsAbove: ratio(b.winsAbove, b.seats), percentile: ratio(b.percentile, b.pctN) },
      ]),
    ),
  };
}

/** Pearson correlation; 0 when either side has no spread. */
export function pearson(xs: ReadonlyArray<number>, ys: ReadonlyArray<number>): number {
  const n = Math.min(xs.length, ys.length);
  if (n === 0) return 0;
  let mx = 0;
  let my = 0;
  for (let i = 0; i < n; i++) {
    mx += xs[i]!;
    my += ys[i]!;
  }
  mx /= n;
  my /= n;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i]! - mx;
    const dy = ys[i]! - my;
    sxy += dx * dy;
    sxx += dx * dx;
    syy += dy * dy;
  }
  return sxx === 0 || syy === 0 ? 0 : sxy / Math.sqrt(sxx * syy);
}
