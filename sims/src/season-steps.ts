/**
 * The season loop as resumable steps.
 *
 * After setup (`season.created`, `character.pooled` × pool, `tavern.joined`
 * × taverns), a season is a fixed list of slots: every draft pick, then per
 * week each tavern's lineup, the lock, the reveal, each tavern's mission run
 * and the finalize, and before the last week each tavern's waiver claims and
 * the waiver resolution. A slot appends zero or more events through the
 * engine's `applyEvent`.
 *
 * Bot and system slots run on `step()`. A slot owned by a human seat waits
 * until `answer()` gets that seat's decision. Every slot boundary is a
 * rewind point: `rewind(n)` truncates the log back to just after slot n.
 *
 * `runMockSeason` (./season-runner.ts) steps an all-bot season to the end, and
 * the playground's Play tab seats a human and steps by hand. Both share this
 * loop, so a seed gives the same events either way, and the CLI's
 * byte-for-byte reproducibility covers the Play tab too.
 *
 * No I/O, no clock, no ambient randomness: the seed drives the bots'
 * randomness, the per-week dice salt and the event timestamps.
 */
import { botManager } from '@league-of-taverns/bots';
import type { BotId, BotManager, PublicView } from '@league-of-taverns/bots';
import {
  applyEvent,
  carriedLineup,
  cyrb128,
  draftOrder,
  draftOrderSeed,
  freeAgents,
  initialState,
  lineHash,
  onTheClock,
  projectMission,
  resolveWaivers,
  rngFor,
  runMission,
  serializeEvent,
  weekSeed,
} from '@league-of-taverns/engine';
import type {
  Actor,
  CrEighths,
  EffectiveStats,
  EventOf,
  EventType,
  LeagueEvent,
  LeagueState,
  Lineup,
  Mission,
  Party,
  PayloadByType,
  SeasonConfig,
  WaiverClaim,
} from '@league-of-taverns/engine';
import type { SeasonInput } from './season-runner';

// ── seats, slots, decisions ────────────────────────────────────────────────

/** A bot strategy, or a human manager as `tavern.joined` records one. */
export type SeatManager = { readonly bot: BotId } | { readonly githubId: number; readonly login: string };

export interface Seat {
  readonly id: string;
  readonly name: string;
  readonly manager: SeatManager;
}

export function isHuman(seat: Seat): boolean {
  return !('bot' in seat.manager);
}

export type Slot =
  | { readonly kind: 'pick'; readonly pick: number }
  | { readonly kind: 'lineup'; readonly week: number; readonly tavern: string }
  | { readonly kind: 'lock'; readonly week: number }
  | { readonly kind: 'reveal'; readonly week: number }
  | { readonly kind: 'run'; readonly week: number; readonly tavern: string }
  | { readonly kind: 'finalize'; readonly week: number }
  | { readonly kind: 'claims'; readonly week: number; readonly tavern: string }
  | { readonly kind: 'waivers'; readonly week: number };

/** What a human seat must decide before its slot can run. */
export type Decision =
  | { readonly kind: 'pick'; readonly tavern: string; readonly pick: number; readonly available: ReadonlyArray<string> }
  | { readonly kind: 'lineup'; readonly tavern: string; readonly week: number }
  | { readonly kind: 'claims'; readonly tavern: string; readonly week: number; readonly freeAgents: ReadonlyArray<string> };

/** A human seat's decision. A null lineup submits nothing, so the lock carries the last one over (or falls back). */
export type Answer =
  | { readonly kind: 'pick'; readonly character: string }
  | { readonly kind: 'lineup'; readonly lineup: Lineup | null }
  | { readonly kind: 'claims'; readonly claims: ReadonlyArray<{ readonly add: string; readonly drop: string | null }> };

/** One completed slot (or the setup, at position 0). */
export interface HistoryEntry {
  /** Null for the setup. */
  readonly slot: Slot | null;
  /** The slot appended `events[from..to)`. */
  readonly from: number;
  readonly to: number;
  /** The state after the slot, with `lastHash` set. */
  readonly state: LeagueState;
  /** A human seat answered this slot. */
  readonly human: boolean;
}

export interface StepOptions {
  /** The bot randomness, the per-week dice salt and the timestamps. Non-empty, no `/`. */
  readonly seed: string;
  /** Tavern ids in join order; the draft order is the engine's seeded shuffle of it. Defaults to seat order. */
  readonly joinOrder?: ReadonlyArray<string>;
}

// ── time ───────────────────────────────────────────────────────────────────

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
/** Thursday 2027-01-07 00:00 UTC. Seasons start on a Thursday 0–519 weeks after it, picked by the seed. */
const EPOCH = Date.UTC(2027, 0, 7);

/** ISO-8601 UTC to the second, e.g. `2027-01-07T18:00:00Z`. Arithmetic only: never reads the clock. */
function iso(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 19)}Z`;
}

// ── the log ────────────────────────────────────────────────────────────────

/** Stamps envelopes, chains `prev`, folds every event through `applyEvent`, and keeps `lastHash` as `replayLog` does. */
class LogBuilder {
  readonly events: LeagueEvent[] = [];
  readonly lines: string[] = [];
  state: LeagueState = initialState();

  constructor(private readonly season: string) {}

  append<T extends EventType>(type: T, payload: EventOf<T>['payload'], actor: Actor, atMs: number): EventOf<T> {
    const prev = this.lines.length === 0 ? null : lineHash(this.lines.at(-1)!);
    const event = { v: 1, seq: this.state.lastSeq + 1, type, season: this.season, at: iso(atMs), actor, prev, payload } as unknown as EventOf<T>;
    const next = applyEvent(this.state, event);
    const line = serializeEvent(event);
    this.state = { ...next, lastHash: lineHash(line) };
    this.events.push(event);
    this.lines.push(line);
    return event;
  }

  /** Keep the first `n` events, with `state` (the state after them). */
  truncate(n: number, state: LeagueState): void {
    this.events.length = n;
    this.lines.length = n;
    this.state = state;
  }

  get ndjson(): string {
    return `${this.lines.join('\n')}\n`;
  }
}

// ── the season ─────────────────────────────────────────────────────────────

export class SeasonSteps {
  readonly seed: string;
  /** Every slot after setup, in order. */
  readonly slots: ReadonlyArray<Slot>;
  private readonly log: LogBuilder;
  private readonly entries: HistoryEntry[];
  private readonly seatById: ReadonlyMap<string, Seat>;
  private readonly bots: ReadonlyMap<string, BotManager>;
  private readonly start: number;

  constructor(
    readonly input: SeasonInput,
    /** In managers-file order: lineups, runs and claims go in this order. */
    readonly seats: ReadonlyArray<Seat>,
    options: StepOptions,
  ) {
    const { config } = input;
    const seed = options.seed;
    if (seed.length === 0 || seed.includes('/')) throw new Error(`sim seed must be non-empty with no "/", got ${JSON.stringify(seed)}`);
    this.seed = seed;
    this.seatById = new Map(seats.map((s) => [s.id, s]));
    if (this.seatById.size !== seats.length) throw new Error('seats: duplicate tavern id');
    this.bots = new Map(seats.flatMap((s) => ('bot' in s.manager ? [[s.id, botManager(s.manager.bot)] as const] : [])));
    this.start = EPOCH + (cyrb128(`${seed}::start`)[0] % 520) * WEEK;
    this.slots = slotsFor(config, seats);
    this.log = new LogBuilder(config.id);

    // Setup: the season, the pool, the taverns.
    const setupActor: Actor =
      input.commissioner === null ? { kind: 'system', workflow: 'mock-season' } : { kind: 'commissioner', ...input.commissioner };
    const preseason = this.start - 14 * DAY + 9 * HOUR;
    let k = 0;
    this.log.append(
      'season.created',
      { config, configSha256: input.configSha256, engineVersion: input.engineVersion, schedule: input.schedule },
      setupActor,
      preseason + k++ * SECOND,
    );
    for (const { character, cr } of input.pool) {
      this.log.append(
        'character.pooled',
        { character: character.ref.id, base: character.ref.base, cr, modifiers: character.modifiers },
        setupActor,
        preseason + k++ * SECOND,
      );
    }
    const joinOrder = options.joinOrder ?? seats.map((s) => s.id);
    if (joinOrder.length !== seats.length || !joinOrder.every((id) => this.seatById.has(id))) {
      throw new Error('joinOrder must list every seat exactly once');
    }
    for (const id of joinOrder) {
      const seat = this.seat(id);
      this.log.append('tavern.joined', { tavern: seat.id, name: seat.name, manager: seat.manager }, setupActor, preseason + k++ * SECOND);
    }
    this.entries = [{ slot: null, from: 0, to: this.log.events.length, state: this.log.state, human: false }];
  }

  get state(): LeagueState {
    return this.log.state;
  }

  get events(): ReadonlyArray<LeagueEvent> {
    return this.log.events;
  }

  /** The canonical log, one line per event, with a trailing newline. */
  get ndjson(): string {
    return this.log.ndjson;
  }

  /** Slots completed so far, which is also the index of the next slot. */
  get position(): number {
    return this.entries.length - 1;
  }

  /** The setup at 0, then one entry per completed slot. */
  get history(): ReadonlyArray<HistoryEntry> {
    return this.entries;
  }

  get next(): Slot | null {
    return this.slots[this.position] ?? null;
  }

  get done(): boolean {
    return this.next === null;
  }

  seat(tavern: string): Seat {
    const seat = this.seatById.get(tavern);
    if (seat === undefined) throw new Error(`no seat for tavern "${tavern}"`);
    return seat;
  }

  /** The human decision the next slot waits on, or null when it runs by itself (or the season is over). */
  pending(): Decision | null {
    const slot = this.next;
    if (slot === null) return null;
    switch (slot.kind) {
      case 'pick': {
        const tavern = this.onClock();
        return isHuman(this.seat(tavern)) ? { kind: 'pick', tavern, pick: slot.pick, available: freeAgents(this.state) } : null;
      }
      case 'lineup':
        return isHuman(this.seat(slot.tavern)) ? { kind: 'lineup', tavern: slot.tavern, week: slot.week } : null;
      case 'claims':
        return isHuman(this.seat(slot.tavern)) ? { kind: 'claims', tavern: slot.tavern, week: slot.week, freeAgents: freeAgents(this.state) } : null;
      default:
        return null;
    }
  }

  /** Run the next slot. Throws if the season is over or the slot waits on a human. */
  step(): HistoryEntry {
    if (this.pending() !== null) throw new Error('the next slot waits on a human decision: use answer()');
    return this.runSlot(null);
  }

  /** Answer the pending human decision and run its slot. Throws (and appends nothing) if the engine rejects it. */
  answer(answer: Answer): HistoryEntry {
    const decision = this.pending();
    if (decision === null) throw new Error('no human decision is pending');
    if (decision.kind !== answer.kind) throw new Error(`the pending decision is a ${decision.kind}, not a ${answer.kind}`);
    return this.runSlot(answer);
  }

  /** What `bot` would decide in the human's place: the pending decision's suggested answer. */
  suggest(bot: BotId = 'value'): Answer {
    const decision = this.pending();
    if (decision === null) throw new Error('no human decision is pending');
    const manager = botManager(bot);
    switch (decision.kind) {
      case 'pick':
        return { kind: 'pick', character: manager.draft.pick(this.viewFor(decision.tavern, `draft:${decision.pick}`), decision.available) };
      case 'lineup':
        return { kind: 'lineup', lineup: manager.lineup.lineup(this.viewFor(decision.tavern, `lineup:${decision.week}`), decision.week) };
      case 'claims':
        return { kind: 'claims', claims: manager.waivers.claims(this.viewFor(decision.tavern, `waivers:${decision.week}`), decision.freeAgents) };
    }
  }

  /** Go back to just after slot `position` (0 = the end of setup). */
  rewind(position: number): void {
    if (!Number.isInteger(position) || position < 0 || position > this.position) throw new Error(`cannot rewind to ${position} (at ${this.position})`);
    this.entries.length = position + 1;
    const entry = this.entries[position]!;
    this.log.truncate(entry.to, entry.state);
  }

  /** What a manager of `tavern` may see now, with bot randomness keyed by `decision`. */
  viewFor(tavern: string, decision: string): PublicView {
    return {
      state: this.state,
      tavern,
      statsOf: this.input.statsOf,
      schedule: this.input.schedule,
      missionFor: (week) => this.input.missions.get(week)?.mission ?? null,
      baseOf: this.input.baseOf,
      battleModel: this.input.battleModel,
      rng: rngFor(this.seed, `bot:${tavern}:${decision}`),
    };
  }

  // ── slots ────────────────────────────────────────────────────────────────

  private runSlot(answer: Answer | null): HistoryEntry {
    const slot = this.next;
    if (slot === null) throw new Error('the season is over');
    const from = this.log.events.length;
    const before = this.log.state;
    try {
      this.apply(slot, answer);
    } catch (e) {
      this.log.truncate(from, before);
      throw e;
    }
    const entry: HistoryEntry = { slot, from, to: this.log.events.length, state: this.log.state, human: answer !== null };
    this.entries.push(entry);
    return entry;
  }

  private apply(slot: Slot, answer: Answer | null): void {
    const { input } = this;
    const { config } = input;
    const log = this.log;
    const system = (workflow: string): Actor => ({ kind: 'system', workflow });
    const weekStart = (week: number): number => this.start + (week - 1) * WEEK;
    const run = (week: number): number => weekStart(week) + 18 * HOUR + 15 * MINUTE;

    switch (slot.kind) {
      case 'pick': {
        const tavern = this.onClock();
        if (log.state.draft.picks !== slot.pick) throw new Error(`draft is at pick ${log.state.draft.picks}, slot is pick ${slot.pick}`);
        const character =
          answer?.kind === 'pick' ? answer.character : this.bot(tavern).draft.pick(this.viewFor(tavern, `draft:${slot.pick}`), freeAgents(log.state));
        const draftStart = this.start - 10 * DAY + 18 * HOUR;
        log.append('draft.pick', { pick: slot.pick, tavern, character, auto: false }, this.actor(tavern), draftStart + slot.pick * HOUR);
        return;
      }
      case 'lineup': {
        const { week, tavern } = slot;
        const lineup = answer?.kind === 'lineup' ? answer.lineup : this.bot(tavern).lineup.lineup(this.viewFor(tavern, `lineup:${week}`), week);
        const i = this.seats.findIndex((s) => s.id === tavern);
        if (lineup !== null) log.append('lineup.set', { tavern, week, lineup }, this.actor(tavern), weekStart(week) + 17 * HOUR + i * MINUTE);
        return;
      }
      case 'lock': {
        const { week } = slot;
        const submitted = log.state.pendingLineups.get(week);
        const previous = log.state.lockedLineups.get(week - 1);
        const crOf = (id: string): CrEighths => {
          const entry = log.state.pool.get(id);
          if (entry === undefined) throw new Error(`"${id}" is not pooled`);
          return entry.cr;
        };
        const lineups = this.seats.map(({ id: tavern }): PayloadByType['lineup.locked']['lineups'][number] => {
          const own = submitted?.get(tavern);
          if (own !== undefined) return { tavern, lineup: own, source: 'submitted' };
          const last = previous?.find((entry) => entry.tavern === tavern)?.lineup ?? null;
          const roster = { tavern, characters: log.state.taverns.get(tavern)?.roster ?? [] };
          const lineup = carriedLineup(last, roster, crOf, config);
          if (lineup === null) return { tavern, lineup: null, source: 'none' };
          return { tavern, lineup, source: lineup === last ? 'carried' : 'fallback' };
        });
        log.append('lineup.locked', { week, lineups }, system('lineup-lock'), weekStart(week) + 18 * HOUR);
        return;
      }
      case 'reveal': {
        const { mission, sha256 } = this.scheduled(slot.week);
        log.append('mission.revealed', { week: slot.week, mission, sha256, salt: null }, system('weekly-run'), run(slot.week));
        return;
      }
      case 'run': {
        const { week, tavern } = slot;
        const lineup = log.state.lockedLineups.get(week)?.find((l) => l.tavern === tavern)?.lineup ?? null;
        if (lineup === null) return;
        const { mission } = this.scheduled(week);
        const party = partyOf(lineup, input.statsOf);
        const seed = weekSeed({ season: config.id, week, tavern, salt: this.seed });
        const result = runMission(party, mission, (node) => rngFor(seed, `roll:${node}`), input.baseOf, input.battleModel);
        const projection = projectMission(party, mission, input.baseOf, input.battleModel);
        // The reveal is at second 0 of the run, then one second per resolution.
        const r = 1 + (log.state.results.get(week)?.size ?? 0);
        log.append(
          'mission.resolved',
          {
            week,
            tavern,
            mission: mission.id,
            seed,
            engineVersion: input.engineVersion,
            battleModel: input.battleModel.id,
            lineup,
            run: result,
            projected: { expectedScore: projection.expectedScore, pDnf: projection.pDnf },
            points: Math.round(result.score * config.scoring.pointsScale),
            // Exact expected points (docs/rules.md §7), unrounded like the projection itself.
            projectedPoints: projection.expectedScore * config.scoring.pointsScale,
          },
          system('weekly-run'),
          run(week) + r * SECOND,
        );
        return;
      }
      case 'finalize': {
        const r = 1 + (log.state.results.get(slot.week)?.size ?? 0);
        log.append('week.finalized', { week: slot.week }, system('weekly-run'), run(slot.week) + r * SECOND);
        return;
      }
      case 'claims': {
        const { week, tavern } = slot;
        const claims =
          answer?.kind === 'claims' ? answer.claims : this.bot(tavern).waivers.claims(this.viewFor(tavern, `waivers:${week}`), freeAgents(log.state));
        let c = this.claimedThisWeek(week).size;
        claims.forEach(({ add, drop }, i) => {
          const claim = `w${week}-${tavern}-${i + 1}`;
          log.append('waiver.claimed', { claim, tavern, add, drop }, this.actor(tavern), weekStart(week) + 20 * HOUR + c++ * SECOND);
        });
        return;
      }
      case 'waivers': {
        const { week } = slot;
        const seqOf = this.claimedThisWeek(week);
        const claimAt = new Map([...seqOf].map(([claim, seq]) => [seq, claim]));
        const pending: WaiverClaim[] = log.state.waivers.pending.map((p) => {
          const seq = seqOf.get(p.claim);
          if (seq === undefined) throw new Error(`pending claim "${p.claim}" was not made this week`);
          return { tavern: p.tavern, add: p.add, drop: p.drop, seq };
        });
        const rosters = [...log.state.taverns.values()].map((t) => ({ tavern: t.id, characters: t.roster }));
        const resolved = resolveWaivers(pending, log.state.waivers.priority, rosters, new Set(freeAgents(log.state)), config);
        const outcomes = resolved.awards.map(({ claim, awarded, reason }) => ({ claim: claimAt.get(claim.seq)!, awarded, reason }));
        log.append('waiver.resolved', { week, outcomes, priorityAfter: resolved.priority }, system('waivers'), weekStart(week) + DAY + 12 * HOUR);
        return;
      }
    }
  }

  private onClock(): string {
    const tavern = onTheClock(this.state);
    if (tavern === null) throw new Error(`draft stalled at pick ${this.state.draft.picks}: nobody is on the clock`);
    return tavern;
  }

  private bot(tavern: string): BotManager {
    const bot = this.bots.get(tavern);
    if (bot === undefined) throw new Error(`no bot for tavern "${tavern}"`);
    return bot;
  }

  private actor(tavern: string): Actor {
    const { manager } = this.seat(tavern);
    return 'bot' in manager ? { kind: 'bot', strategy: manager.bot } : { kind: 'manager', githubId: manager.githubId, login: manager.login };
  }

  private scheduled(week: number): { readonly mission: Mission; readonly sha256: string } {
    const scheduled = this.input.missions.get(week);
    if (scheduled === undefined) throw new Error(`no mission for week ${week}`);
    return scheduled;
  }

  /** This week's claims so far: claim id → event seq (`resolveWaivers` orders a tavern's claims by seq). */
  private claimedThisWeek(week: number): Map<string, number> {
    const prefix = `w${week}-`;
    const seqOf = new Map<string, number>();
    for (const e of this.log.events) if (e.type === 'waiver.claimed' && e.payload.claim.startsWith(prefix)) seqOf.set(e.payload.claim, e.seq);
    return seqOf;
  }
}

/** Every slot after setup: `rounds × taverns` picks, then each week's lineups, lock, reveal, runs and finalize, and waivers between weeks. */
export function slotsFor(config: SeasonConfig, seats: ReadonlyArray<Seat>): ReadonlyArray<Slot> {
  const slots: Slot[] = [];
  for (let pick = 0; pick < config.draft.rounds * seats.length; pick++) slots.push({ kind: 'pick', pick });
  for (let week = 1; week <= config.weeks; week++) {
    for (const { id } of seats) slots.push({ kind: 'lineup', week, tavern: id });
    slots.push({ kind: 'lock', week }, { kind: 'reveal', week });
    for (const { id } of seats) slots.push({ kind: 'run', week, tavern: id });
    slots.push({ kind: 'finalize', week });
    if (week < config.weeks) {
      for (const { id } of seats) slots.push({ kind: 'claims', week, tavern: id });
      slots.push({ kind: 'waivers', week });
    }
  }
  return slots;
}

/**
 * A join order that seats `tavern` at draft slot `slot` (0-based) of the
 * engine's seeded draft order, the other taverns keeping their relative
 * order. The seeded shuffle depends only on the number of taverns, so this
 * just inverts it. With a manual draft order, returns `ids` unchanged.
 */
export function joinOrderForSlot(config: SeasonConfig, ids: ReadonlyArray<string>, tavern: string, slot: number): ReadonlyArray<string> {
  if (config.draft.order.mode !== 'seeded') return ids;
  if (!ids.includes(tavern)) throw new Error(`"${tavern}" is not among the taverns`);
  if (!Number.isInteger(slot) || slot < 0 || slot >= ids.length) throw new Error(`draft slot ${slot} is out of range`);
  const order = draftOrder(
    ids.map((_, i) => String(i)),
    config,
    rngFor(draftOrderSeed(config.id), 'order'),
  );
  const joinIndex = Number(order[slot]);
  const others = ids.filter((id) => id !== tavern);
  return [...others.slice(0, joinIndex), tavern, ...others.slice(joinIndex)];
}

function partyOf(lineup: Lineup, statsOf: (id: string) => EffectiveStats): Party {
  return { captain: lineup.captain, members: [lineup.captain, ...lineup.allies].map(statsOf) };
}
