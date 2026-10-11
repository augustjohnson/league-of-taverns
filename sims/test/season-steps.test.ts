import { isDeepStrictEqual } from 'node:util';
import { draftOrder, draftOrderSeed, replayLog, rngFor, verifyResolutions } from '@league-of-taverns/engine';
import { describe, expect, it } from 'vitest';
import { loadMockSeason } from '../src/load';
import { describeEntry, tavernIdFrom } from '../src/playground/view';
import { runMockSeason, summarizeSeason, withWeeks } from '../src/season-runner';
import { SeasonSteps, joinOrderForSlot, type Seat } from '../src/season-steps';

// The season loop as resumable steps (sims/src/season-steps.ts): the same
// events as runMockSeason for bots, a human seat that waits for answers, and
// rewinds that land exactly on an earlier log.

const input = loadMockSeason();
const HUMAN = { githubId: 1, login: 'you' } as const;
const botSeats: Seat[] = input.taverns.map((t) => ({ id: t.id, name: t.name, manager: { bot: t.bot } }));
const withHuman: Seat[] = [...botSeats.slice(0, 5), { id: 'the-prancing-pony', name: 'The Prancing Pony', manager: HUMAN }];

/** Step to the end, answering every human decision with the value bot's suggestion. */
function playOut(season: SeasonSteps): number {
  let answers = 0;
  while (!season.done) {
    if (season.pending() === null) season.step();
    else {
      season.answer(season.suggest('value'));
      answers++;
    }
  }
  return answers;
}

describe('an all-bot season', () => {
  it('steps to the same NDJSON as runMockSeason with the same join order', () => {
    const seats = botSeats;
    const season = new SeasonSteps(input, seats, { seed: 'steps-1' });
    playOut(season);
    expect(season.pending()).toBeNull();
    expect(season.state.phase).toBe('complete');
    // runMockSeason shuffles join order per seed; with that order the two agree byte for byte.
    const sim = runMockSeason(input, { seed: 'steps-1' });
    const joinOrder = sim.events.flatMap((e) => (e.type === 'tavern.joined' ? [e.payload.tavern] : []));
    const again = new SeasonSteps(input, seats, { seed: 'steps-1', joinOrder });
    playOut(again);
    expect(again.ndjson).toBe(sim.ndjson);
  });

  it('never waits on a human', () => {
    const season = new SeasonSteps(input, botSeats, { seed: 'steps-2' });
    expect(playOut(season)).toBe(0);
    expect(season.history.every((e) => !e.human)).toBe(true);
  });
});

describe('a human seat', () => {
  it('waits for every pick, lineup and waiver round, and the season replays and verifies', () => {
    const season = new SeasonSteps(input, withHuman, { seed: 'human-1' });
    const kinds: string[] = [];
    while (!season.done) {
      const d = season.pending();
      if (d === null) season.step();
      else {
        kinds.push(d.kind);
        expect(d.tavern).toBe('the-prancing-pony');
        season.answer(season.suggest());
      }
    }
    const { rounds } = input.config.draft;
    expect(kinds.filter((k) => k === 'pick')).toHaveLength(rounds);
    expect(kinds.filter((k) => k === 'lineup')).toHaveLength(input.config.weeks);
    expect(kinds.filter((k) => k === 'claims')).toHaveLength(input.config.weeks - 1);
    expect(isDeepStrictEqual(replayLog(season.ndjson), season.state)).toBe(true);
    expect(verifyResolutions(season.events)).toEqual([]);
    const decided = season.events.filter((e) => ['draft.pick', 'lineup.set', 'waiver.claimed'].includes(e.type) && 'tavern' in e.payload && e.payload.tavern === 'the-prancing-pony');
    expect(decided.length).toBeGreaterThanOrEqual(rounds + input.config.weeks);
    expect(new Set(decided.map((e) => e.actor.kind))).toEqual(new Set(['manager']));
  });

  it('refuses step() while a decision is pending, and a mismatched answer', () => {
    const joinOrder = joinOrderForSlot(input.config, withHuman.map((s) => s.id), 'the-prancing-pony', 0);
    const season = new SeasonSteps(input, withHuman, { seed: 'human-2', joinOrder });
    expect(season.pending()?.kind).toBe('pick');
    expect(() => season.step()).toThrow(/human decision/);
    expect(() => season.answer({ kind: 'lineup', lineup: null })).toThrow(/pick/);
  });

  it('rejects an illegal answer without appending anything', () => {
    const joinOrder = joinOrderForSlot(input.config, withHuman.map((s) => s.id), 'the-prancing-pony', 1);
    const season = new SeasonSteps(input, withHuman, { seed: 'human-3', joinOrder });
    season.step(); // the bot in slot 1 picks first
    expect(season.state.draft.picks).toBe(1);
    const taken = [...season.state.owner.keys()][0]!;
    const before = { ndjson: season.ndjson, position: season.position };
    expect(() => season.answer({ kind: 'pick', character: taken })).toThrow();
    expect(season.ndjson).toBe(before.ndjson);
    expect(season.position).toBe(before.position);
    expect(season.pending()?.kind).toBe('pick');
  });

  it('accepts a null lineup, and the lock carries or falls back', () => {
    const season = new SeasonSteps(input, withHuman, { seed: 'human-4' });
    while (season.pending()?.kind !== 'lineup') {
      if (season.pending() === null) season.step();
      else season.answer(season.suggest());
    }
    season.answer({ kind: 'lineup', lineup: null });
    while (season.next?.kind !== 'reveal') season.step();
    const locked = season.state.lockedLineups.get(1)!.find((l) => l.tavern === 'the-prancing-pony')!;
    expect(locked.source).toBe('fallback');
    expect(locked.lineup).not.toBeNull();
  });
});

describe('rewind', () => {
  it('lands exactly on the earlier log, and stepping on reproduces the same season', () => {
    const season = new SeasonSteps(input, withHuman, { seed: 'rewind-1' });
    const at = new Map<number, string>();
    while (!season.done) {
      at.set(season.position, season.ndjson);
      if (season.pending() === null) season.step();
      else season.answer(season.suggest());
    }
    const final = season.ndjson;
    for (const position of [80, 45, 3, 0]) {
      season.rewind(position);
      expect(season.position).toBe(position);
      expect(season.ndjson).toBe(at.get(position));
      expect(isDeepStrictEqual(replayLog(season.ndjson), season.state)).toBe(true);
    }
    playOut(season);
    expect(season.ndjson).toBe(final);
  });

  it('forks when a human answers differently', () => {
    const season = new SeasonSteps(input, withHuman, { seed: 'rewind-2' });
    while (season.pending()?.kind !== 'pick') season.step();
    const spot = season.position;
    const { available } = season.pending() as { available: ReadonlyArray<string> };
    season.answer({ kind: 'pick', character: available[0]! });
    playOut(season);
    const first = season.ndjson;
    season.rewind(spot);
    season.answer({ kind: 'pick', character: available[1]! });
    playOut(season);
    expect(season.ndjson).not.toBe(first);
    expect(verifyResolutions(season.events)).toEqual([]);
  });

  it('refuses positions out of range', () => {
    const season = new SeasonSteps(input, botSeats, { seed: 'rewind-3' });
    season.step();
    expect(() => season.rewind(2)).toThrow();
    expect(() => season.rewind(-1)).toThrow();
  });
});

describe('withWeeks', () => {
  it('returns the season itself at its own length', () => {
    expect(withWeeks(input, input.config.weeks)).toBe(input);
  });

  it('stretches the season by repeating its missions in order, and a human plays all of it', () => {
    const long = withWeeks(input, 6);
    expect(long.config.weeks).toBe(6);
    expect(long.config.trades.deadlineWeek).toBe(4);
    expect(long.schedule.map((w) => w.week)).toEqual([1, 2, 3, 4, 5, 6]);
    const base = input.config.weeks;
    for (let week = 1; week <= 6; week++) {
      const from = ((week - 1) % base) + 1;
      expect(long.missions.get(week)).toBe(input.missions.get(from));
      expect(long.schedule[week - 1]!.environment).toBe(input.schedule[from - 1]!.environment);
    }

    const season = new SeasonSteps(long, withHuman, { seed: 'long-1' });
    const kinds: string[] = [];
    while (!season.done) {
      const d = season.pending();
      if (d === null) season.step();
      else {
        kinds.push(d.kind);
        season.answer(season.suggest());
      }
    }
    expect(season.state.phase).toBe('complete');
    expect(season.state.finalizedWeeks).toEqual(new Set([1, 2, 3, 4, 5, 6]));
    expect(season.state.waivers.resolvedWeeks).toEqual(new Set([1, 2, 3, 4, 5]));
    expect(kinds.filter((k) => k === 'lineup')).toHaveLength(6);
    expect(kinds.filter((k) => k === 'claims')).toHaveLength(5);
    expect(isDeepStrictEqual(replayLog(season.ndjson), season.state)).toBe(true);
    expect(verifyResolutions(season.events)).toEqual([]);
    const summary = summarizeSeason(withHuman, 'long-1', season.state, season.events);
    expect(summary.standings.reduce((n, r) => n + r.wins + r.losses + r.ties, 0)).toBe(6 * 6);
  });

  it('runs an all-bot season of any length through runMockSeason', () => {
    for (const weeks of [1, 9]) {
      const { state } = runMockSeason(withWeeks(input, weeks), { seed: `long-${weeks}` });
      expect(state.finalizedWeeks.size).toBe(weeks);
    }
  });

  it('rejects a non-positive length', () => {
    expect(() => withWeeks(input, 0)).toThrow();
    expect(() => withWeeks(input, 2.5)).toThrow();
  });
});

describe('joinOrderForSlot', () => {
  it('seats the tavern at every draft slot of the seeded order', () => {
    const ids = withHuman.map((s) => s.id);
    for (let slot = 0; slot < ids.length; slot++) {
      const joinOrder = joinOrderForSlot(input.config, ids, 'the-prancing-pony', slot);
      expect([...joinOrder].sort()).toEqual([...ids].sort());
      const order = draftOrder(joinOrder, input.config, rngFor(draftOrderSeed(input.config.id), 'order'));
      expect(order.indexOf('the-prancing-pony')).toBe(slot);
    }
  });
});

describe('summarizeSeason', () => {
  it('summarizes a season in progress and labels the human seat', () => {
    const season = new SeasonSteps(input, withHuman, { seed: 'summary-1' });
    while (!season.state.finalizedWeeks.has(1)) {
      if (season.pending() === null) season.step();
      else season.answer(season.suggest());
    }
    const summary = summarizeSeason(withHuman, 'summary-1', season.state, season.events);
    expect(summary.standings).toHaveLength(6);
    expect(summary.standings.reduce((n, r) => n + r.wins + r.losses + r.ties, 0)).toBe(6);
    expect(summary.taverns.find((t) => t.tavern === 'the-prancing-pony')?.bot).toBe('human');
    expect(summary.weeks[0]!.matchups).toHaveLength(3);
    expect(summary.weeks[1]!.matchups).toHaveLength(0);
  });
});

describe('play view helpers', () => {
  it('makes kebab tavern ids that avoid taken ones', () => {
    expect(tavernIdFrom('The Prancing Pony', [])).toBe('the-prancing-pony');
    expect(tavernIdFrom("  Ye Olde Inn!!  ", [])).toBe('ye-olde-inn');
    expect(tavernIdFrom('Café Brûlé', [])).toBe('cafe-brule');
    expect(tavernIdFrom('***', [])).toBe('my-tavern');
    expect(tavernIdFrom('The Rusty Tankard', ['the-rusty-tankard', 'the-rusty-tankard-2'])).toBe('the-rusty-tankard-3');
  });

  it('describes every timeline entry in one line', () => {
    const season = new SeasonSteps(input, withHuman, { seed: 'describe-1' });
    playOut(season);
    const name = (id: string): string => withHuman.find((s) => s.id === id)?.name ?? id;
    const lines = season.history.map((e) => describeEntry(e, season.events, name));
    expect(lines[0]).toMatch(/set up/);
    expect(lines[1]).toMatch(/^Pick #1: .+ takes mock-/);
    expect(lines.some((l) => /^Wk 1 · .+ sets C mock-/.test(l))).toBe(true);
    expect(lines.some((l) => /^Wk 1 · Lineups lock \(6 submitted\)$/.test(l))).toBe(true);
    expect(lines.some((l) => /^Wk 2 · .+ scores \d+ \(projected/.test(l))).toBe(true);
    expect(lines.some((l) => /^Wk 1 · Waivers resolve: \d+ of \d+ claims awarded$/.test(l))).toBe(true);
    expect(lines.every((l) => l.length > 0 && !l.includes('\n'))).toBe(true);
  });
});
