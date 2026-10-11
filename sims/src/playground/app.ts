/**
 * The playground page: runs the real engine and bots in the browser.
 *
 * Plain TypeScript and DOM. The build script (../build-playground.ts) inlines
 * the season as `__PLAYGROUND_DATA__` ahead of this bundle. Every number on
 * the page comes from the engine or from `runMockSeason`, the same code the
 * CLI runs, so a seed here gives exactly the CLI's season.
 *
 * The Play tab seats you in one tavern against five bots (../season-steps.ts):
 * you draft, set lineups and claim waivers by hand, step the rest one action
 * at a time, and rewind to any earlier slot. While a playtest is open, every
 * other tab shows it instead of the seeded run.
 *
 * Rendering is string templates into a few containers, with event delegation
 * on `data-action` attributes. Pure helpers live in ./view.ts.
 */
import { BOT_IDS, keepsLineupPossible } from '@league-of-taverns/bots';
import type { BotId } from '@league-of-taverns/bots';
import {
  battleOdds,
  checkOdds,
  draftOrder,
  draftOrderSeed,
  evTtkBreakdown,
  lineHash,
  onTheClock,
  projectMission,
  rngFor,
  runMission,
  snakePickOwner,
  weekResults,
  weekSeed,
  validateLineup,
} from '@league-of-taverns/engine';
import type {
  CrEighths,
  EvTtkBreakdown,
  LeagueEvent,
  Lineup,
  Mission,
  NodeRecord,
  Party,
  Projection,
  RunResult,
} from '@league-of-taverns/engine';
import { aggregate, auditSeason, runMockSeason, runSeed, summarizeSeason, withWeeks, type MockSeasonResult, type RunSummary, type SeasonInput } from '../season-runner';
import {
  ReportContext,
  aggregateLuck,
  benchReport,
  luckReport,
  luckSeason,
  titleOdds,
  type BenchOption,
  type BenchRow,
  type LuckAggregate,
  type LuckRow,
  type LuckSeason,
  type TitleOddsPoint,
} from '../reports';
import { SeasonSteps, joinOrderForSlot, type Answer, type Decision, type Seat } from '../season-steps';
import { seasonInputFromData, type PlaygroundData } from './data';
import {
  actorLabel,
  aggregateRows,
  checkLabel,
  decidedBy,
  describeEntry,
  draftBoard,
  eventSummary,
  formatCr,
  formatModifier,
  layoutMission,
  partyFrom,
  pct,
  rostersAtLock,
  sampleMission,
  sameScore,
  scoreFraction,
  scoreHistogram,
  seedWords,
  signed,
  tavernIdFrom,
  topSkills,
  type GraphLayout,
  type SampleResult,
} from './view';

declare const __PLAYGROUND_DATA__: PlaygroundData;

// ── season data ────────────────────────────────────────────────────────────

const data = __PLAYGROUND_DATA__;
const input = seasonInputFromData(data);
const { config } = input;
const SCALE = config.scoring.pointsScale;
const BUDGET = config.budget.partyCr;
const poolIds = input.pool.map((p) => p.character.ref.id);
const crById = new Map(input.pool.map((p) => [p.character.ref.id, p.cr]));
const crOf = (id: string): CrEighths => {
  const cr = crById.get(id);
  if (cr === undefined) throw new Error(`"${id}" is not pooled`);
  return cr;
};
const simSeats: ReadonlyArray<Seat> = input.taverns.map((t) => ({ id: t.id, name: t.name, manager: { bot: t.bot } }));
/** The taverns on show: the playtest's while one is open, else the seeded run's. */
const seats = (): ReadonlyArray<Seat> => play.session?.seats ?? simSeats;
const seatOf = (id: string): Seat | undefined => seats().find((t) => t.id === id);
const tavernName = (id: string): string => seatOf(id)?.name ?? id;
const botOf = (id: string): string => {
  const seat = seatOf(id);
  return seat === undefined ? '?' : 'bot' in seat.manager ? seat.manager.bot : 'you';
};
/** The season on show: the playtest's (which may run longer, see `withWeeks`) while one is open, else the loaded one. */
const shown = (): SeasonInput => play.session?.input ?? input;
const weekList = (): ReadonlyArray<number> => [...shown().missions.keys()].sort((a, b) => a - b);
const layouts = new Map<string, GraphLayout>();

function missionOf(week: number): Mission {
  const m = shown().missions.get(week);
  if (m === undefined) throw new Error(`no mission for week ${week}`);
  return m.mission;
}
function environmentOf(week: number): string {
  return shown().schedule.find((s) => s.week === week)?.environment ?? '';
}
/** The graph layout of week `week`'s mission, computed once per mission. */
function layoutOf(week: number): GraphLayout {
  const mission = missionOf(week);
  let layout = layouts.get(mission.id);
  if (layout === undefined) layouts.set(mission.id, (layout = layoutMission(mission)));
  return layout;
}

// ── page state ─────────────────────────────────────────────────────────────

type Tab = 'play' | 'standings' | 'reports' | 'weeks' | 'lab' | 'draft' | 'pool' | 'events' | 'batch';
const TABS: ReadonlyArray<Tab> = ['play', 'standings', 'reports', 'weeks', 'lab', 'draft', 'pool', 'events', 'batch'];

interface Run {
  readonly seed: string;
  readonly result: MockSeasonResult;
  readonly ms: number;
  readonly sha256: string;
}

/** The run every tab but Play and Batch shows: the playtest while one is open, else `simRun`. */
let run: Run | null = null;
/** The last seeded run, kept while a playtest is open. */
let simRun: Run | null = null;
let tab: Tab = 'standings';
const weeksUi = { week: 1, tavern: input.taverns[0]?.id ?? '' };
const lab = {
  week: 1,
  roster: 'pool' as string,
  onlyRoster: false,
  filter: '',
  picks: [] as string[],
  captain: null as string | null,
  roll: null as { seed: string; result: RunResult } | null,
  sample: null as { seed: string; result: SampleResult; ms: number } | null,
  seeded: false,
};
const draftUi = { hot: null as string | null };
const reportsUi = { tavern: '' };
const poolUi = { filter: '', sort: 'pool' as 'pool' | 'cr' | 'owner' };
const eventsUi = { type: 'all', text: '', open: new Set<number>() };
const batchUi = {
  n: 50,
  running: false,
  done: 0,
  total: 0,
  seed: '',
  summaries: [] as RunSummary[],
  luck: [] as LuckSeason[],
  /** Season length for the next batch; `runWeeks` is the one the shown results used. */
  weeks: config.weeks,
  runWeeks: config.weeks,
  ms: 0,
  token: 0,
  error: null as string | null,
};

const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (el === null) throw new Error(`#${id} is missing`);
  return el as T;
};
const panel = $('panel');

// ── small helpers ──────────────────────────────────────────────────────────

function esc(value: unknown): string {
  return String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}
const num = (v: string | number, cls = ''): string => `<span class="num ${cls}">${esc(v)}</span>`;

function storageGet(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function storageSet(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* storage is a convenience only */
  }
}

/** A fresh random seed from the page's crypto, outside the engine. */
function cryptoSeed(prefix: string): string {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  return `${prefix}-${[...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
}
function cryptoRand(): number {
  const a = new Uint32Array(1);
  crypto.getRandomValues(a);
  return a[0]! / 2 ** 32;
}

function charLabel(id: string): string {
  const s = input.statsOf(id);
  return `${esc(id)} <span class="muted small">${esc(s.base.typeName)} · CR ${formatCr(crOf(id))}</span>`;
}

// ── mission graph ──────────────────────────────────────────────────────────

interface Overlay {
  readonly path?: ReadonlyArray<string>;
  readonly reach?: Readonly<Record<string, number>>;
  readonly outcomes?: ReadonlyMap<string, string>;
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

function graphSvg(layout: GraphLayout, overlay: Overlay = {}): string {
  const onPath = new Set(overlay.path ?? []);
  const pathEdges = new Set<string>();
  const path = overlay.path ?? [];
  for (let i = 1; i < path.length; i++) pathEdges.add(`${path[i - 1]}>${path[i]}`);
  const lost = path.length > 0 && overlay.outcomes?.get(path[path.length - 1]!) === 'lose' ? path[path.length - 1] : undefined;

  const edges = layout.edges
    .map((e) => {
      const on = pathEdges.has(`${e.from}>${e.to}`) ? ' on' : '';
      return `<path class="edge${on}" d="${e.d}"/>`;
    })
    .join('');
  const labels = layout.edges
    .filter((e) => e.on !== 'always')
    .map((e) => {
      const on = pathEdges.has(`${e.from}>${e.to}`) ? ' on' : '';
      return `<text class="elabel${on}" x="${e.lx}" y="${e.ly + 3}" text-anchor="middle">${esc(e.on)}</text>`;
    })
    .join('');
  const nodes = layout.nodes
    .map((n) => {
      const cls = [n.kind, onPath.has(n.id) ? 'on' : '', n.id === lost ? 'lost' : ''].filter(Boolean).join(' ');
      const reach = overlay.reach?.[n.id];
      const outcome = overlay.outcomes?.get(n.id);
      const reachText = reach === undefined ? '' : `<text class="reach" x="${n.x + n.w - 6}" y="${n.y + 14}" text-anchor="end">${reach >= 0.9995 ? '100' : (100 * reach).toFixed(reach < 0.1 ? 1 : 0)}%</text>`;
      const outText = outcome === undefined ? '' : `<text class="out ${outcome}" x="${n.x + n.w - 6}" y="${n.y + n.h - 7}" text-anchor="end">${esc(outcome)}</text>`;
      const rx = n.kind === 'start' || n.kind === 'end' ? 18 : 3;
      return (
        `<g class="node ${cls}"><title>${esc(n.id)}: ${esc(n.detail)}${reach === undefined ? '' : ` (reach ${pct(reach)})`}</title>` +
        `<rect x="${n.x}" y="${n.y}" width="${n.w}" height="${n.h}" rx="${rx}"/>` +
        `<text class="id" x="${n.x + 8}" y="${n.y + 18}">${esc(clip(n.id, reach === undefined ? 19 : 14))}</text>` +
        `<text class="detail" x="${n.x + 8}" y="${n.y + 35}">${esc(clip(n.detail, outcome === undefined ? 24 : 18))}</text>` +
        reachText +
        outText +
        `</g>`
      );
    })
    .join('');
  return (
    `<div class="graph"><svg width="${layout.width}" height="${layout.height}" viewBox="0 0 ${layout.width} ${layout.height}" role="img" aria-label="Mission graph">` +
    `${edges}${labels}${nodes}</svg></div>`
  );
}

function graphLegend(overlay: Overlay): string {
  const parts = ['columns are ranks; dashed boxes are battles'];
  if (overlay.path !== undefined) parts.unshift('<span><i></i>path taken</span>');
  if (overlay.reach !== undefined) parts.push('% = projected chance to reach the node');
  return `<div class="legend">${parts.map((p) => `<span>${p}</span>`).join('')}</div>`;
}

// ── roll log ───────────────────────────────────────────────────────────────

function rollLog(mission: Mission, run: RunResult, extra = ''): string {
  const byId = new Map(mission.nodes.map((n) => [n.id, n]));
  const rows = run.nodes.map((r: NodeRecord, i) => {
    const node = byId.get(r.node);
    if (r.kind === 'check') {
      const total = r.d20 + r.modifier;
      const meets = total >= r.dc;
      // A gated check nobody qualifies for fails whatever the die says (D-39).
      const gated = node?.kind === 'check' && node.check.requires !== undefined && meets && r.outcome === 'fail';
      const what = node?.kind === 'check' ? checkLabel(node.check) : '';
      return (
        `<tr><td class="n">${i + 1}</td><td>${esc(r.node)}<div class="muted small">${esc(what)}</div></td><td>${esc(r.actor)}</td>` +
        `<td><span class="die ${r.d20 === 20 ? 'hi' : r.d20 === 1 ? 'lo' : ''}">${r.d20}</span>${r.advantage ? ' <span class="tag brass">adv</span>' : ''}</td>` +
        `<td class="sum">${signed(r.modifier)} = <b>${total}</b> ${meets ? '≥' : '<'} DC ${r.dc}</td>` +
        `<td class="${r.outcome}">${r.outcome}${gated ? ' <span class="tag bad">gate</span>' : ''}</td></tr>`
      );
    }
    const what = node?.kind === 'battle' ? node.encounter.creatures.map((c) => `${c.count}× ${c.ref}`).join(', ') : '';
    const won = r.roll < r.pWin;
    return (
      `<tr><td class="n">${i + 1}</td><td>${esc(r.node)}<div class="muted small">${esc(what)}</div></td><td class="muted">party</td>` +
      `<td><span class="die">${r.roll.toFixed(3)}</span></td>` +
      `<td class="sum">roll ${won ? '<' : '≥'} pWin ${r.pWin.toFixed(3)}</td><td class="${r.outcome === 'win' ? 'pass' : 'fail'}">${r.outcome}</td></tr>`
    );
  });
  const score = run.dnf
    ? `DNF after ${run.checksPassed} of ${run.checksAttempted} checks passed: score 0`
    : `${run.checksPassed} of ${run.checksAttempted} checks passed: score ${scoreFraction(run.score)}`;
  return (
    `<div class="scroll"><table><thead><tr><th class="n">#</th><th>node</th><th>actor</th><th>die</th><th>sum</th><th>outcome</th></tr></thead>` +
    `<tbody>${rows.join('') || '<tr><td colspan="6" class="muted">No checks or battles.</td></tr>'}</tbody></table></div>` +
    `<p class="small"><b>${esc(score)}</b> → ${num(Math.round(run.score * SCALE))} points${extra}</p>` +
    `<p class="hint">Checks pass when d20 + modifier ≥ DC (no natural-20 rule; with advantage the higher of two d20s is shown). Battles are won when the roll is below pWin.</p>`
  );
}

function outcomesOf(run: RunResult): Map<string, string> {
  return new Map(run.nodes.map((n) => [n.node, n.outcome]));
}

// ── run bar ────────────────────────────────────────────────────────────────

function renderStatus(error: string | null, ms: number): void {
  const status = $('status');
  const errBox = $('run-error');
  if (error !== null || run === null) {
    status.innerHTML = `<span class="chip fail"><span class="dot"></span>Run failed</span><span class="chip">${num(ms.toFixed(0))} ms</span>`;
    errBox.hidden = false;
    errBox.textContent = error ?? 'No run.';
    return;
  }
  errBox.hidden = true;
  const { result } = run;
  const { audit, summary } = result;
  const replayChip = audit.replayMatches
    ? `<span class="chip ok" title="replayLog(ndjson) deep-equals the state built event by event"><span class="dot"></span>Replay matches</span>`
    : `<span class="chip fail"><span class="dot"></span>Replay differs</span>`;
  const verifyChip =
    audit.mismatches.length === 0
      ? `<span class="chip ok" title="verifyResolutions found no mismatches"><span class="dot"></span>Verify: 0 mismatches</span>`
      : `<span class="chip fail"><span class="dot"></span>Verify: ${audit.mismatches.length} mismatches</span>`;
  status.innerHTML =
    `<span class="chip">${num(summary.events)} events</span>${replayChip}${verifyChip}` +
    `<span class="chip">${num(run.ms.toFixed(0))} ms</span>` +
    `<span class="chip" title="sha256 of events.ndjson. Matches the CLI's events-1.ndjson for the same seed.">ndjson ${num(run.sha256.slice(0, 12))}</span>` +
    `<span class="chip brass">Champion: <b>${esc(tavernName(summary.champion.tavern))}</b> <span class="muted">${esc(summary.champion.bot)}</span></span>`;
}

function doRun(seed: string): void {
  // The first run fires on a timer after load. If a playtest opened first,
  // only keep the result for when it closes; the page keeps showing the playtest.
  const playing = play.session !== null;
  const status = $('status');
  if (!playing) status.innerHTML = `<span class="chip">Running ${esc(seed)}…</span>`;
  const started = performance.now();
  let error: string | null = null;
  try {
    if (seed.length === 0 || seed.includes('/')) throw new Error('A seed must be non-empty and contain no "/".');
    const result = runMockSeason(input, { seed });
    const ms = performance.now() - started;
    simRun = { seed, result, ms, sha256: lineHash(result.ndjson) };
  } catch (e) {
    simRun = null;
    error = e instanceof Error ? e.message : String(e);
  }
  if (playing) return;
  run = simRun;
  if (run !== null) {
    lab.roll = null;
    lab.sample = null;
    eventsUi.open.clear();
    if (!lab.seeded) seedLab();
  }
  renderStatus(error, performance.now() - started);
  renderTab();
}

// ── tabs ───────────────────────────────────────────────────────────────────

function setTab(next: Tab): void {
  tab = next;
  storageSet('lot-playground-tab', next);
  for (const b of document.querySelectorAll<HTMLButtonElement>('#tabs button')) b.setAttribute('aria-selected', String(b.dataset.tab === next));
  renderTab();
}

function renderTab(): void {
  if (tab === 'batch') {
    panel.innerHTML = renderBatch();
    return;
  }
  if (tab === 'play') {
    panel.innerHTML = renderPlay();
    return;
  }
  if (run === null) {
    panel.innerHTML = '<p class="muted">No season loaded. Fix the seed and press Run.</p>';
    return;
  }
  switch (tab) {
    case 'standings':
      panel.innerHTML = renderStandings(run);
      break;
    case 'reports':
      panel.innerHTML = renderReports(run);
      break;
    case 'weeks':
      panel.innerHTML = renderWeeks(run);
      break;
    case 'lab':
      panel.innerHTML = renderLab(run);
      break;
    case 'draft':
      panel.innerHTML = renderDraft(run);
      break;
    case 'pool':
      panel.innerHTML = renderPool(run);
      break;
    case 'events':
      panel.innerHTML = renderEvents(run);
      break;
  }
}

// ── standings ──────────────────────────────────────────────────────────────

function renderStandings(r: Run): string {
  const { summary, state } = r.result;
  const weekly = (tavern: string): string =>
    summary.weeks.map((w) => w.results.find((x) => x.tavern === tavern)?.points ?? 0).join(' / ');
  const rows = summary.standings
    .map(
      (s) =>
        `<tr class="${s.rank === 1 ? 'champ' : ''}"><td class="n">${s.rank}</td><td><b>${esc(tavernName(s.tavern))}</b><div class="muted small">${esc(s.tavern)}</div></td>` +
        `<td><span class="tag">${esc(botOf(s.tavern))}</span></td><td class="n">${s.wins}-${s.losses}-${s.ties}</td><td class="n">${s.pointsFor}</td><td class="n">${s.pointsAgainst}</td><td class="n muted">${weekly(s.tavern)}</td></tr>`,
    )
    .join('');
  const champ = summary.champion;
  const champLabel = state.phase === 'complete' ? 'Champion' : 'Leader';
  const weeks = summary.weeks
    .map((w) => {
      if (!state.finalizedWeeks.has(w.week)) {
        return `<div class="stack"><h3>Week ${w.week} <span class="muted small">${esc(missionOf(w.week).id)} · ${esc(environmentOf(w.week))}</span></h3><p class="muted small">Not played yet.</p></div>`;
      }
      const results = new Map(weekResults(state, w.week).map((x) => [x.tavern, x]));
      const matchRows = w.matchups
        .map((m) => {
          const h = results.get(m.home);
          const a = results.get(m.away);
          if (h === undefined || a === undefined) return '';
          const by = decidedBy(h, a, config.scoring.tiebreakers);
          const cell = (t: string): string => `<span class="${m.winner === t ? 'win' : ''}">${esc(tavernName(t))}</span>`;
          return (
            `<tr><td>${cell(m.home)} <span class="muted">vs</span> ${cell(m.away)}</td>` +
            `<td class="n">${h.points} – ${a.points}</td><td class="n muted">${h.projected.toFixed(1)} – ${a.projected.toFixed(1)}</td>` +
            `<td>${m.winner === null ? '<span class="muted">tie</span>' : esc(tavernName(m.winner))}</td>` +
            `<td>${by === 'points' ? '<span class="muted">points</span>' : `<span class="tag brass">${esc(by)}</span>`}</td>` +
            `<td>${m.higherProjected === null ? '<span class="muted">level</span>' : m.higherProjected === m.winner ? '<span class="pass">yes</span>' : '<span class="fail">no</span>'}</td></tr>`
          );
        })
        .join('');
      const waivers =
        w.waivers.length === 0
          ? ''
          : `<p class="small muted">Waivers after week ${w.week}: ${w.waivers
              .map((x) => `${esc(tavernName(x.tavern))} +${esc(x.add)}${x.drop === null ? '' : ` −${esc(x.drop)}`} <span class="${x.awarded ? 'pass' : 'fail'}">${esc(x.reason)}</span>`)
              .join('; ')}</p>`;
      return (
        `<div class="stack"><h3>Week ${w.week} <span class="muted small">${esc(w.mission)} · ${esc(environmentOf(w.week))}</span></h3>` +
        `<div class="scroll"><table><thead><tr><th>matchup</th><th class="n">points</th><th class="n">projected</th><th>winner</th><th>decided by</th><th>higher proj. won</th></tr></thead><tbody>${matchRows}</tbody></table></div>${waivers}</div>`
      );
    })
    .join('');
  return (
    `<section class="card"><div class="row" style="justify-content:space-between"><h2>Standings</h2><span class="chip brass">${champLabel}: <b>${esc(tavernName(champ.tavern))}</b> <span class="muted">${esc(botOf(champ.tavern))}</span></span></div>` +
    `<div class="scroll"><table><thead><tr><th class="n">#</th><th>tavern</th><th>bot</th><th class="n">W-L-T</th><th class="n">PF</th><th class="n">PA</th><th class="n">weekly</th></tr></thead><tbody>${rows}</tbody></table></div>` +
    `<p class="hint">Ranked by wins, then points for, then points against. Ties in a matchup go to ${config.scoring.tiebreakers.map(esc).join(', then ')}.</p></section>` +
    `<section class="card"><h2>Matchups</h2>${weeks}</section>`
  );
}

// ── reports ────────────────────────────────────────────────────────────────

interface Reports {
  readonly odds: ReadonlyArray<TitleOddsPoint>;
  readonly luck: ReadonlyArray<LuckRow>;
  readonly bench: ReadonlyArray<BenchRow>;
  readonly ms: number;
}
/** One report per run object: a playtest makes a new one on every step, a seeded run keeps its own. */
const reportCache = new WeakMap<Run, Reports>();

function reportsOf(r: Run): Reports {
  let rep = reportCache.get(r);
  if (rep === undefined) {
    const started = performance.now();
    const ctx = new ReportContext(shown(), seats(), r.result.events, r.result.state);
    rep = { odds: titleOdds(ctx, { seed: r.seed }), luck: luckReport(ctx), bench: benchReport(ctx), ms: performance.now() - started };
    reportCache.set(r, rep);
  }
  return rep;
}

/** Each tavern's series colour (`--s1`…`--s8`), fixed by seat order so it never follows rank. */
function seriesVar(tavern: string): string {
  const i = seats().findIndex((s) => s.id === tavern);
  return `var(--s${(i < 0 ? 0 : i % 8) + 1})`;
}

function swatch(tavern: string): string {
  return `<i class="swatch" style="background:${seriesVar(tavern)}"></i>`;
}

const signedFixed = (x: number, digits = 1): string => (Math.abs(x) < 0.5 * 10 ** -digits ? (0).toFixed(digits) : signed(Number(x.toFixed(digits))));

function renderReports(r: Run): string {
  const rep = reportsOf(r);
  const { state } = r.result;
  const played = state.finalizedWeeks.size;
  return (
    `<p class="hint">Over ${played === 0 ? 'no finalized weeks yet' : `weeks 1–${played}`} of ${shown().config.weeks}. Computed in ${num(rep.ms.toFixed(0))} ms.</p>` +
    renderTitleOdds(rep.odds) +
    renderLuck(rep.luck) +
    renderBench(rep.bench)
  );
}

function renderTitleOdds(odds: ReadonlyArray<TitleOddsPoint>): string {
  const head = '<h2>Title odds</h2>';
  if (odds.length === 0) return `<section class="card">${head}<p class="muted">After the draft.</p></section>`;
  const weeks = shown().config.weeks;
  const taverns = seats().map((s) => s.id);
  const last = odds.at(-1)!;
  const order = [...taverns].sort((a, b) => last.odds.get(b)! - last.odds.get(a)! || taverns.indexOf(a) - taverns.indexOf(b));
  const label = (k: number): string => (k === 0 ? 'draft' : `W${k}`);

  // Chart: x = after the draft, after each week; y = P(title).
  const W = 720;
  const H = 260;
  const m = { l: 40, r: 150, t: 12, b: 28 };
  const x = (k: number): number => m.l + ((W - m.l - m.r) * k) / Math.max(1, weeks);
  const y = (p: number): number => m.t + (H - m.t - m.b) * (1 - p);
  const grid = [0, 0.25, 0.5, 0.75, 1]
    .map((p) => `<line class="grid" x1="${m.l}" x2="${W - m.r}" y1="${y(p)}" y2="${y(p)}"/><text class="tick" x="${m.l - 6}" y="${y(p) + 4}" text-anchor="end">${p * 100}%</text>`)
    .join('');
  const xTicks = Array.from({ length: weeks + 1 }, (_, k) => `<text class="tick" x="${x(k)}" y="${H - 8}" text-anchor="middle">${label(k)}</text>`).join('');
  const lines = taverns
    .map((t) => {
      const pts = odds.map((p) => `${x(p.afterWeek).toFixed(1)},${y(p.odds.get(t)!).toFixed(1)}`).join(' ');
      const dots = odds.map((p) => `<circle cx="${x(p.afterWeek).toFixed(1)}" cy="${y(p.odds.get(t)!).toFixed(1)}" r="3.5"/>`).join('');
      return `<g class="series" style="--c:${seriesVar(t)}"><polyline points="${pts}"/>${dots}</g>`;
    })
    .join('');
  // Direct labels at the latest point, nudged apart so they never overlap.
  const ends = order.map((t) => ({ t, y: y(last.odds.get(t)!) })).sort((a, b) => a.y - b.y);
  for (let i = 1; i < ends.length; i++) ends[i]!.y = Math.max(ends[i]!.y, ends[i - 1]!.y + 13);
  for (let i = ends.length - 1; i >= 0; i--) ends[i]!.y = Math.min(ends[i]!.y, i === ends.length - 1 ? H - m.b : ends[i + 1]!.y - 13);
  const endLabels = ends
    .map(
      ({ t, y: ly }) =>
        `<text class="end" x="${x(last.afterWeek) + 8}" y="${(ly + 4).toFixed(1)}">${esc(clip(tavernName(t), 18))} ${pct(last.odds.get(t)!, 0)}</text>`,
    )
    .join('');
  // Hover: one hit column per point, with every tavern's odds in its tooltip.
  const colW = (W - m.l - m.r) / Math.max(1, weeks);
  const hits = odds
    .map((p) => {
      const tip = `After ${p.afterWeek === 0 ? 'the draft' : `week ${p.afterWeek}`}\n${[...taverns]
        .sort((a, b) => p.odds.get(b)! - p.odds.get(a)!)
        .map((t) => `${tavernName(t)}: ${pct(p.odds.get(t)!)} · ${p.expectedWins.get(t)!.toFixed(2)} W`)
        .join('\n')}`;
      return `<rect class="hit" x="${x(p.afterWeek) - colW / 2}" y="${m.t}" width="${colW}" height="${H - m.t - m.b}"><title>${esc(tip)}</title></rect>`;
    })
    .join('');
  const svg = `<div class="scroll"><svg class="odds" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Title odds after the draft and each week">${grid}${xTicks}${lines}${endLabels}${hits}</svg></div>`;
  const legend = `<div class="legend">${taverns.map((t) => `<span>${swatch(t)}${esc(tavernName(t))}</span>`).join('')}</div>`;

  const cols = odds.map((p) => `<th class="n">${label(p.afterWeek)}</th>`).join('');
  const rows = order
    .map((t) => {
      const cells = odds
        .map((p, i) => {
          const v = p.odds.get(t)!;
          const prev = i === 0 ? null : odds[i - 1]!.odds.get(t)!;
          const move = prev === null || Math.abs(v - prev) < 0.005 ? '' : ` <span class="small ${v > prev ? 'pass' : 'fail'}">${v > prev ? '▲' : '▼'}</span>`;
          return `<td class="n" style="background:color-mix(in srgb, var(--brass-soft) ${(100 * v).toFixed(0)}%, transparent)">${pct(v, 0)}${move}</td>`;
        })
        .join('');
      return `<tr><td>${swatch(t)}<b>${esc(tavernName(t))}</b> <span class="tag">${esc(botOf(t))}</span></td>${cells}<td class="n">${last.expectedWins.get(t)!.toFixed(2)}</td></tr>`;
    })
    .join('');
  return (
    `<section class="card">${head}${legend}${svg}` +
    `<div class="scroll"><table><thead><tr><th>tavern</th>${cols}<th class="n">exp. wins</th></tr></thead><tbody>${rows}</tbody></table></div>` +
    `<p class="hint">After the draft and after each week, 2,000 simulated finishes. Played weeks count as played. Each remaining week every tavern fields what its own lineup strategy would pick from its roster at that point (yours: the best projection), and draws its points from that lineup's exact score distribution. Future waivers aren't modeled. Equal points go to the higher projection, else a coin. Champion = most wins, then points for, then points against.</p></section>`
  );
}

function renderLuck(luck: ReadonlyArray<LuckRow>): string {
  const head = '<h2>Luck index</h2>';
  if (luck.every((l) => l.weeks.length === 0)) return `<section class="card">${head}<p class="muted">After the first week.</p></section>`;
  const span = Math.max(1, ...luck.map((l) => Math.abs(l.pointsAbove)));
  const bar = (v: number): string => {
    const w = (50 * Math.abs(v)) / span;
    return `<div class="dbar" title="${signedFixed(v)} points vs projection"><i class="${v >= 0 ? 'up' : 'down'}" style="${v >= 0 ? 'left:50%' : `right:50%`};width:${w.toFixed(1)}%"></i></div>`;
  };
  const rows = luck
    .map((l) => {
      const weekly = l.weeks
        .map(
          (w) =>
            `<span title="Week ${w.week}: ${w.points} vs ${w.projected.toFixed(1)} projected${w.percentile === null ? '' : `, ${pct(w.percentile, 0)} percentile`}${w.pWin === null ? '' : `, ${pct(w.pWin, 0)} to win, ${w.won === 1 ? 'won' : w.won === 0 ? 'lost' : 'tied'}`}" class="${w.points >= w.projected ? 'pass' : 'fail'}">${signedFixed(w.points - w.projected, 0)}</span>`,
        )
        .join(' ');
      const winsAbove = l.wins - l.expectedWins;
      return (
        `<tr><td>${swatch(l.tavern)}<b>${esc(tavernName(l.tavern))}</b></td>` +
        `<td class="n">${signedFixed(l.pointsAbove)}</td><td style="min-width:120px">${bar(l.pointsAbove)}</td>` +
        `<td class="n">${l.meanPercentile === null ? '–' : pct(l.meanPercentile, 0)}</td>` +
        `<td class="n">${signedFixed(l.checksAbove, 2)}</td><td class="n">${signedFixed(l.battlesAbove, 2)}</td>` +
        `<td class="n">${l.wins}</td><td class="n">${l.expectedWins.toFixed(2)}</td><td class="n ${winsAbove > 0.005 ? 'pass' : winsAbove < -0.005 ? 'fail' : ''}">${signedFixed(winsAbove, 2)}</td>` +
        `<td class="num small">${weekly}</td></tr>`
      );
    })
    .join('');
  return (
    `<section class="card">${head}` +
    `<div class="scroll"><table><thead><tr><th>tavern</th><th class="n">pts vs proj.</th><th></th><th class="n">pctile</th><th class="n">checks ±</th><th class="n">battles ±</th><th class="n">W</th><th class="n">exp. W</th><th class="n">W ±</th><th>by week</th></tr></thead><tbody>${rows}</tbody></table></div>` +
    `<p class="hint"><b>Pts vs proj.</b> is the luck index: actual points minus the exact projection, summed. <b>Pctile</b> is where each week's score fell in that lineup's own score distribution, averaged (50% = average dice). <b>Checks ±</b> and <b>battles ±</b> are rolls won minus their chances, over the rolls actually made. <b>Exp. W</b> sums each matchup's pre-dice win chance, so <b>W ±</b> also counts who you drew and how they rolled.</p></section>`
  );
}

function renderBench(bench: ReadonlyArray<BenchRow>): string {
  const head = '<h2>Points on the bench</h2>';
  if (bench.every((b) => b.weeks.length === 0)) return `<section class="card">${head}<p class="muted">After the first week.</p></section>`;
  const human = play.session !== null ? play.human : '';
  if (!bench.some((b) => b.tavern === reportsUi.tavern)) reportsUi.tavern = human !== '' ? human : bench[0]!.tavern;
  const sameDice = bench.every((b) => b.weeks.every((w) => w.sameDice || w.played === null));
  const rows = bench
    .map(
      (b) =>
        `<tr class="click ${b.tavern === reportsUi.tavern ? 'sel' : ''}" data-action="rep-tavern" data-tavern="${esc(b.tavern)}">` +
        `<td>${swatch(b.tavern)}<b>${esc(tavernName(b.tavern))}</b> <span class="tag">${esc(botOf(b.tavern))}</span></td>` +
        `<td class="n">${b.projectedOnBench.toFixed(1)}</td><td class="n">${b.swapOnBench}</td><td class="n">${b.sameDiceOnBench}</td>` +
        `<td class="n ${b.flippable > 0 ? 'fail' : ''}">${b.flippable}</td></tr>`,
    )
    .join('');
  const sel = bench.find((b) => b.tavern === reportsUi.tavern)!;
  const ids = (xs: ReadonlyArray<string>): string => xs.map(esc).join(', ');
  const diff = (o: BenchOption | null, points: number, projected: number, showStarters = true): string => {
    if (o === null) return '<span class="muted">–</span>';
    const d = o.points === null ? null : o.points - points;
    const dp = o.projected - projected;
    return (
      `${o.points === null ? '' : `${num(o.points)} <span class="small ${d! > 0 ? 'pass' : 'muted'}">(${signed(d!)})</span>`} ` +
      `<span class="muted small">proj ${o.projected.toFixed(1)}${Math.abs(dp) >= 0.05 ? ` (${signedFixed(dp)})` : ''}</span>` +
      (showStarters ? `<div class="small muted">${ids(o.starters)}</div>` : '')
    );
  };
  const detail = sel.weeks
    .map((w) => {
      const same = (o: BenchOption | null): boolean => o !== null && w.played !== null && o.starters.every((id) => w.played!.includes(id));
      const better = (o: BenchOption | null): boolean => o !== null && (o.points === null ? o.projected > w.projected + 0.05 : o.points > w.points);
      const alt = (o: BenchOption | null): string =>
        o === null
          ? '<span class="muted">–</span>'
          : same(o)
            ? '<span class="muted">what was played</span>'
            : !better(o)
              ? '<span class="muted">none better</span>'
              : diff(o, w.points, w.projected);
      const swap =
        w.bestSwap === null
          ? '<span class="muted">no legal swap</span>'
          : !better(w.bestSwap)
            ? '<span class="muted">none better</span>'
          : `<span class="fail">−${esc(w.bestSwap.out)}</span> <span class="pass">+${esc(w.bestSwap.in)}</span><div>${diff(w.bestSwap, w.points, w.projected, false)}</div>`;
      const result =
        w.won === null
          ? '<span class="muted">bye</span>'
          : `${w.won === 1 ? '<span class="pass">W</span>' : w.won === 0 ? '<span class="fail">L</span>' : 'T'} ${num(`${w.points}–${w.opponentPoints}`)}` +
            (w.flippable ? ' <span class="tag bad" title="With the same dice, a different lineup from this roster would have won">flippable</span>' : '');
      return (
        `<tr><td class="n">${w.week}</td>` +
        `<td class="wrap-ok">${w.played === null ? '<span class="muted">nobody</span>' : ids(w.played)}<div class="small muted">bench: ${w.bench.length === 0 ? '–' : ids(w.bench)}</div></td>` +
        `<td class="n">${w.points}<div class="small muted">proj ${w.projected.toFixed(1)}</div></td>` +
        `<td>${swap}</td><td class="wrap-ok">${alt(w.bestSameDice)}</td><td class="wrap-ok">${alt(w.bestProjected && { ...w.bestProjected, points: null })}</td><td>${result}</td></tr>`
      );
    })
    .join('');
  return (
    `<section class="card">${head}` +
    `<div class="scroll"><table><thead><tr><th>tavern</th><th class="n" title="Σ projected points the best projected lineup had over the one played">proj. left</th><th class="n" title="Σ same-dice points the best single swap would have added">best swap</th><th class="n" title="Σ same-dice points the best lineup would have added">hindsight</th><th class="n">flippable</th></tr></thead><tbody>${rows}</tbody></table></div>` +
    `<h3>${swatch(sel.tavern)}${esc(tavernName(sel.tavern))} by week <span class="muted small">click a tavern above</span></h3>` +
    `<div class="scroll"><table><thead><tr><th class="n">wk</th><th>played</th><th class="n">pts</th><th>best swap</th><th>best lineup, same dice</th><th>best lineup, projected</th><th>result</th></tr></thead><tbody>${detail}</tbody></table></div>` +
    `<p class="hint">A benched character never rolled, so there are two lenses. <b>Projected</b> compares exact expected points: what the roster at the lock could have been expected to score, the call you could have made before the dice. <b>Same dice</b> reruns the week's seed: every node of the mission has its own fixed roll, so another party meets the same d20s at the same nodes (it may take a different path and meet other nodes' rolls). That is hindsight with the luck held fixed. <b>Best swap</b> trades one starter for one bench character; <b>flippable</b> marks a loss a different lineup would have won with the same dice.` +
    (sameDice ? '' : ' Some weeks could not be replayed from their seed, so they show projections only.') +
    `</p></section>`
  );
}

// ── weeks ──────────────────────────────────────────────────────────────────

function lineupCard(lineup: Lineup | null, source: string): string {
  if (lineup === null) return '<p class="muted">No lineup this week: the tavern scores 0.</p>';
  const ids = [lineup.captain, ...lineup.allies];
  const total = ids.reduce((s, id) => s + crOf(id), 0);
  const items = ids
    .map((id, i) => `<li>${i === 0 ? '<span class="cap" title="captain">C</span>' : ''}${charLabel(id)}</li>`)
    .join('');
  return (
    `<ul class="stack" style="list-style:none;margin:0;padding:0">${items}</ul>` +
    `<p class="small">CR total ${num(formatCr(total))} of B = ${num(formatCr(BUDGET))} <span class="tag">${esc(source)}</span></p>` +
    crMeter(total)
  );
}

function crMeter(total: number): string {
  const over = total > BUDGET;
  return `<div class="meter ${over ? 'over' : ''}" title="CR ${formatCr(total)} / ${formatCr(BUDGET)}"><div style="width:${Math.min(100, (100 * total) / BUDGET).toFixed(1)}%"></div></div>`;
}

function renderWeeks(r: Run): string {
  const { state } = r.result;
  const week = weeksUi.week;
  const mission = missionOf(week);
  const locked = state.lockedLineups.get(week) ?? [];
  const resolved = state.results.get(week);
  const weekOptions = weekList().map((w) => `<option value="${w}" ${w === week ? 'selected' : ''}>Week ${w}: ${esc(missionOf(w).id)}</option>`).join('');
  const tavernOptions = seats().map((t) => `<option value="${esc(t.id)}" ${t.id === weeksUi.tavern ? 'selected' : ''}>${esc(t.name)}</option>`).join('');

  const table = locked
    .map(({ tavern, lineup, source }) => {
      const res = resolved?.get(tavern);
      return (
        `<tr class="click ${tavern === weeksUi.tavern ? 'sel' : ''}" data-action="pick-tavern" data-tavern="${esc(tavern)}">` +
        `<td>${esc(tavernName(tavern))}</td><td><span class="tag">${esc(botOf(tavern))}</span></td><td class="muted">${esc(source)}</td>` +
        `<td class="wrap-ok small">${lineup === null ? '—' : `<span class="cap">C</span>${esc(lineup.captain)}, ${lineup.allies.map(esc).join(', ')}`}</td>` +
        `<td class="n">${res === undefined ? '—' : `${res.run.checksPassed}/${res.run.checksAttempted}`}</td>` +
        `<td class="n"><b>${res?.points ?? 0}</b></td><td class="n muted">${res === undefined ? '—' : res.projectedPoints.toFixed(1)}</td>` +
        `<td>${res?.run.dnf === true ? '<span class="fail">DNF</span>' : ''}</td></tr>`
      );
    })
    .join('');

  const entry = locked.find((l) => l.tavern === weeksUi.tavern);
  const res = resolved?.get(weeksUi.tavern);
  let detail = '<p class="muted">Pick a tavern.</p>';
  if (entry !== undefined) {
    let projection: Projection | null = null;
    if (entry.lineup !== null) {
      const party = partyFrom(entry.lineup.captain, entry.lineup.allies, input.statsOf);
      projection = projectMission(party, mission, input.baseOf, input.battleModel);
    }
    const overlay: Overlay = {
      ...(res === undefined ? {} : { path: res.run.path, outcomes: outcomesOf(res.run) }),
      ...(projection === null ? {} : { reach: projection.reach }),
    };
    const seedCheck =
      res === undefined
        ? ''
        : weekSeed({ season: config.id, week, tavern: weeksUi.tavern, salt: r.seed }) === res.seed
          ? ' <span class="tag">= weekSeed(season, week, tavern, salt = sim seed)</span>'
          : ' <span class="tag bad">does not match weekSeed</span>';
    detail =
      `<div class="cols"><div class="stack"><span class="label">Locked lineup</span>${lineupCard(entry.lineup, entry.source)}</div>` +
      (res === undefined
        ? ''
        : `<div class="stack"><span class="label">Result</span><div class="kv">` +
          `<div><span class="label">points</span><span class="v">${res.points}</span></div>` +
          `<div><span class="label">projected</span><span class="v">${res.projectedPoints.toFixed(1)}</span></div>` +
          `<div><span class="label">P(DNF)</span><span class="v">${pct(res.projected.pDnf)}</span></div>` +
          `<div><span class="label">score</span><span class="v">${res.run.dnf ? 'DNF' : scoreFraction(res.run.score)}</span></div></div>` +
          `<p class="small muted">Dice seed ${num(res.seed)}${seedCheck}</p></div>`) +
      `</div>` +
      graphSvg(layoutOf(week), overlay) +
      graphLegend(overlay) +
      (res === undefined ? '' : `<h3>Roll log</h3>${rollLog(mission, res.run)}`);
  }

  return (
    `<section class="card"><div class="row"><h2>Week ${week}</h2><span class="muted">${esc(mission.id)} · ${esc(environmentOf(week))}</span></div>` +
    `<div class="row"><label class="label" for="wk-week">Week</label><select id="wk-week" data-action="wk-week">${weekOptions}</select>` +
    `<label class="label" for="wk-tavern">Tavern</label><select id="wk-tavern" data-action="wk-tavern">${tavernOptions}</select></div>` +
    `<div class="scroll"><table><thead><tr><th>tavern</th><th>bot</th><th>source</th><th>lineup</th><th class="n">checks</th><th class="n">pts</th><th class="n">proj</th><th></th></tr></thead><tbody>${table}</tbody></table></div></section>` +
    `<section class="card"><h2>${esc(tavernName(weeksUi.tavern))}</h2>${detail}</section>`
  );
}

// ── lineup lab ─────────────────────────────────────────────────────────────

/** Start the lab on week 1 with the champion's locked lineup, so it opens with real numbers. */
function seedLab(): void {
  if (run === null) return;
  lab.seeded = true;
  lab.roster = run.result.summary.champion.tavern;
  loadLocked();
}

function loadLocked(): void {
  if (run === null || lab.roster === 'pool') return;
  const entry = run.result.state.lockedLineups.get(lab.week)?.find((l) => l.tavern === lab.roster);
  if (entry?.lineup == null) return;
  lab.picks = [entry.lineup.captain, ...entry.lineup.allies];
  lab.captain = entry.lineup.captain;
  lab.roll = null;
  lab.sample = null;
}

function labRosterIds(events: ReadonlyArray<LeagueEvent>): { ids: ReadonlyArray<string>; owner: ReadonlyMap<string, string> } {
  const rosters = rostersAtLock(events, lab.week);
  const owner = new Map<string, string>();
  for (const [tavern, ids] of rosters) for (const id of ids) owner.set(id, tavern);
  const ids = lab.roster === 'pool' ? poolIds : (rosters.get(lab.roster) ?? []);
  return { ids, owner };
}

function labParty(): Party | null {
  if (lab.picks.length === 0) return null;
  const captain = lab.captain !== null && lab.picks.includes(lab.captain) ? lab.captain : lab.picks[0]!;
  return partyFrom(
    captain,
    lab.picks.filter((p) => p !== captain),
    input.statsOf,
  );
}

function renderLab(r: Run): string {
  const weekOptions = weekList().map((w) => `<option value="${w}" ${w === lab.week ? 'selected' : ''}>Week ${w}: ${esc(missionOf(w).id)}</option>`).join('');
  const rosterOptions =
    `<option value="pool" ${lab.roster === 'pool' ? 'selected' : ''}>Whole pool (ownership ignored)</option>` +
    seats().map((t) => `<option value="${esc(t.id)}" ${t.id === lab.roster ? 'selected' : ''}>${esc(t.name)} (roster at week ${lab.week} lock)</option>`).join('');
  return (
    `<section class="card"><div class="row"><h2>Lineup lab</h2><span class="muted small">Pick any four, mark a captain, and see the engine's odds live.</span></div>` +
    `<div class="row"><label class="label" for="lab-week">Mission</label><select id="lab-week" data-action="lab-week">${weekOptions}</select>` +
    `<label class="label" for="lab-roster">Validate against</label><select id="lab-roster" data-action="lab-roster">${rosterOptions}</select>` +
    `<label class="small"><input type="checkbox" id="lab-only" data-action="lab-only" ${lab.onlyRoster ? 'checked' : ''} ${lab.roster === 'pool' ? 'disabled' : ''}> list only this roster</label>` +
    `<button type="button" data-action="lab-load" ${lab.roster === 'pool' ? 'disabled' : ''}>Load its locked lineup</button>` +
    `<button type="button" data-action="lab-clear">Clear</button></div>` +
    `<div class="cols"><div class="stack"><span class="label">Party (lineup order)</span><div id="lab-party">${renderLabParty()}</div></div>` +
    `<div class="stack"><div class="row"><span class="label">Candidates</span><input type="text" id="lab-filter" placeholder="Filter by id, base or skill" value="${esc(lab.filter)}" data-action="lab-filter"></div>` +
    `<div id="lab-cands" class="scroll" style="max-height:340px;overflow-y:auto">${renderLabCandidates(r)}</div></div></div></section>` +
    `<div id="lab-analysis" class="panel">${renderLabAnalysis(r)}</div>`
  );
}

function renderLabParty(): string {
  const captain = labParty()?.captain ?? null;
  const slots = [0, 1, 2, 3].map((i) => {
    const id = lab.picks[i];
    if (id === undefined) return `<div class="slot empty"><span>${i === 0 ? 'C' : '·'}</span><span class="who">Empty: add from the list</span><span></span><span></span></div>`;
    const isCap = id === captain;
    return (
      `<div class="slot"><span>${isCap ? '<span class="cap">C</span>' : `<button type="button" class="link small" data-action="lab-captain" data-id="${esc(id)}" title="Make captain">make C</button>`}</span>` +
      `<span class="who">${charLabel(id)}</span>` +
      `<span>${i > 0 ? `<button type="button" class="link small" data-action="lab-up" data-id="${esc(id)}" title="Move up">up</button>` : ''}</span>` +
      `<button type="button" class="link small" data-action="lab-remove" data-id="${esc(id)}">remove</button></div>`
    );
  });
  const total = lab.picks.reduce((s, id) => s + crOf(id), 0);
  return `<div class="pick-list">${slots.join('')}</div><p class="small">CR total ${num(formatCr(total))} of B = ${num(formatCr(BUDGET))}</p>${crMeter(total)}`;
}

function renderLabCandidates(r: Run): string {
  const { ids: rosterIds, owner } = labRosterIds(r.result.events);
  const ids = lab.roster !== 'pool' && lab.onlyRoster ? rosterIds : poolIds;
  const q = lab.filter.trim().toLowerCase();
  const rows = ids
    .filter((id) => {
      if (q === '') return true;
      const s = input.statsOf(id);
      return id.includes(q) || s.base.slug.includes(q) || s.base.typeName.toLowerCase().includes(q) || topSkills(s).some((t) => t.skill.includes(q));
    })
    .map((id) => {
      const s = input.statsOf(id);
      const chosen = lab.picks.includes(id);
      const full = lab.picks.length >= 4;
      const moves = Object.entries(s.speeds)
        .filter(([k]) => k !== 'walk')
        .map(([k, v]) => `${k} ${v}`)
        .join(', ');
      return (
        `<tr class="${chosen ? 'sel' : ''}"><td><button type="button" class="${chosen ? '' : 'primary'} small" data-action="${chosen ? 'lab-remove' : 'lab-add'}" data-id="${esc(id)}" ${!chosen && full ? 'disabled' : ''}>${chosen ? 'remove' : 'add'}</button></td>` +
        `<td>${esc(id)}<div class="muted small">${esc(s.base.typeName)}</div></td><td class="n">${formatCr(crOf(id))}</td>` +
        `<td class="small">${topSkills(s)
          .map((t) => `${esc(t.skill.replaceAll('_', ' '))} ${signed(t.modifier)}`)
          .join(', ')}</td><td class="small muted">${esc(moves || '—')}</td><td class="small">${esc(owner.has(id) ? tavernName(owner.get(id)!) : 'free agent')}</td></tr>`
      );
    })
    .join('');
  return `<table><thead><tr><th></th><th>character</th><th class="n">CR</th><th>best skills</th><th>moves</th><th>owner (wk ${lab.week} lock)</th></tr></thead><tbody>${rows || '<tr><td colspan="6" class="muted">No match.</td></tr>'}</tbody></table>`;
}

function breakdownTable(b: EvTtkBreakdown): string {
  const f = (x: number): string => (Number.isFinite(x) ? x.toFixed(2) : String(x));
  return (
    `<table class="small"><thead><tr><th></th><th class="n">party</th><th class="n">foes</th></tr></thead><tbody>` +
    `<tr><td>DPR</td><td class="n">${f(b.partyDpr)}</td><td class="n">${f(b.foeDpr)}</td></tr>` +
    `<tr><td>eHP</td><td class="n">${f(b.partyEhp)}</td><td class="n">${f(b.foeEhp)}</td></tr>` +
    `<tr><td>target AC</td><td class="n">${f(b.partyTargetAc)}</td><td class="n">${f(b.foeTargetAc)}</td></tr>` +
    `<tr><td>TTK (rounds to win)</td><td class="n">${f(b.ttkParty)}</td><td class="n">${f(b.ttkFoe)}</td></tr>` +
    `<tr><td>logit</td><td class="n" colspan="2">${f(b.logit)}</td></tr>` +
    `<tr><td>pWin</td><td class="n" colspan="2"><b>${b.pWin.toFixed(3)}</b></td></tr></tbody></table>`
  );
}

function distributionBars(projection: Projection, sample: SampleResult | null): string {
  const support = projection.distribution.map(([s]) => s);
  const hist = sample === null ? null : scoreHistogram(sample.scores, support);
  const max = Math.max(...projection.distribution.map(([, p]) => p), ...(hist === null || sample === null ? [] : hist.counts.map((c) => c / sample.n)), 1e-9);
  const rows = projection.distribution
    .map(([score, p], i) => {
      const sampled = hist === null || sample === null ? null : hist.counts[i]! / sample.n;
      const label = `${scoreFraction(score)}${sameScore(score, 0) && projection.pDnf > 0 ? '*' : ''}`;
      return (
        `<div class="bar"><span class="num">${esc(label)}</span><div class="track ${sampled === null ? '' : 'two'}">` +
        `<div class="fill" style="width:${((100 * p) / max).toFixed(1)}%"></div>` +
        (sampled === null ? '' : `<div class="fill alt" style="width:${((100 * sampled) / max).toFixed(1)}%"></div>`) +
        `</div><span class="num small">${pct(p)}${sampled === null ? '' : `<br><span class="muted">${pct(sampled)}</span>`}</span></div>`
      );
    })
    .join('');
  const legend =
    hist === null
      ? '<p class="hint">Bars: projected probability of each final score.</p>'
      : `<p class="hint">Upper bar: projected. Lower grey bar: sampled share.${hist.other > 0 ? ` <span class="fail">${hist.other} samples hit no projected score.</span>` : ''}</p>`;
  return `<div class="bars">${rows}</div>${projection.pDnf > 0 ? '<p class="hint">* score 0 includes every DNF.</p>' : ''}${legend}`;
}

function renderLabAnalysis(r: Run): string {
  const mission = missionOf(lab.week);
  const layout = layoutOf(lab.week);
  const party = labParty();
  if (party === null) {
    return `<section class="card"><p class="muted">Add characters to see odds for ${esc(mission.id)}.</p>${graphSvg(layout)}${graphLegend({})}</section>`;
  }
  const captain = party.captain;
  const allies = lab.picks.filter((p) => p !== captain);
  const lineup = { captain, allies } as unknown as Lineup;
  const { ids: rosterIds } = labRosterIds(r.result.events);
  const rosterView = { tavern: lab.roster === 'pool' ? 'the pool' : lab.roster, characters: rosterIds };
  const violations = validateLineup(lineup, rosterView, crOf, config);
  const projection = projectMission(party, mission, input.baseOf, input.battleModel);

  const nodes = [...mission.nodes].sort((a, b) => a.rank - b.rank);
  const checkRows = nodes
    .flatMap((n) => {
      if (n.kind !== 'check') return [];
      const o = checkOdds(party, n.check);
      const gate = n.check.requires === undefined ? '<span class="muted">—</span>' : o.eligible ? '<span class="pass">met</span>' : '<span class="fail">unmet: auto-fail</span>';
      return [
        `<tr><td>${esc(n.id)}</td><td class="small">${esc(checkLabel(n.check))}</td><td>${esc(o.actor)}${o.actor === captain ? ' <span class="cap">C</span>' : ''}</td>` +
          `<td class="n">${signed(o.modifier)}</td><td>${o.advantage ? '<span class="tag brass">adv</span>' : ''}</td><td>${gate}</td><td class="n"><b>${pct(o.pPass)}</b></td><td class="n muted">${pct(projection.reach[n.id] ?? 0)}</td></tr>`,
      ];
    })
    .join('');
  const battleRows = nodes
    .flatMap((n) => {
      if (n.kind !== 'battle') return [];
      const { pWin } = battleOdds(party, n.encounter, input.baseOf, input.battleModel);
      const foes = n.encounter.creatures.map((c) => ({ stats: input.baseOf(c.ref), count: c.count }));
      const details =
        input.battleModel.id === 'ev-ttk-v0'
          ? `<details><summary>DPR, eHP and TTK for ${esc(n.id)}</summary>${breakdownTable(evTtkBreakdown(party, foes))}</details>`
          : '<span class="muted small">No breakdown for this battle model.</span>';
      return [
        `<tr><td>${esc(n.id)}</td><td class="small wrap-ok">${esc(n.encounter.creatures.map((c) => `${c.count}× ${c.ref}`).join(', '))}</td>` +
          `<td class="n"><b>${pct(pWin)}</b></td><td class="n muted">${pct(projection.reach[n.id] ?? 0)}</td></tr>` +
          `<tr><td colspan="4" style="white-space:normal">${details}</td></tr>`,
      ];
    })
    .join('');

  const rollOverlay: Overlay =
    lab.roll === null ? { reach: projection.reach } : { reach: projection.reach, path: lab.roll.result.path, outcomes: outcomesOf(lab.roll.result) };

  const sample = lab.sample;
  let sampleBlock = '';
  if (sample !== null) {
    const exp = projection.expectedScore;
    const variance = projection.distribution.reduce((s, [x, p]) => s + p * x * x, 0) - exp * exp;
    const se = Math.sqrt(Math.max(0, variance) / sample.result.n);
    const z = se === 0 ? 0 : (sample.result.mean - exp) / se;
    sampleBlock =
      `<div class="kv"><div><span class="label">sampled mean</span><span class="v">${(sample.result.mean * SCALE).toFixed(1)}</span></div>` +
      `<div><span class="label">projected mean</span><span class="v">${(exp * SCALE).toFixed(1)}</span></div>` +
      `<div><span class="label">sampled DNF</span><span class="v">${pct(sample.result.dnfs / sample.result.n)}</span></div>` +
      `<div><span class="label">gap</span><span class="v">${z.toFixed(2)} SE</span></div></div>` +
      `<p class="small">${Math.abs(z) <= 3 ? '<span class="chip ok"><span class="dot"></span>Within 3 standard errors</span>' : '<span class="chip fail"><span class="dot"></span>More than 3 standard errors apart</span>'} ` +
      `<span class="muted">${sample.result.n.toLocaleString()} runs in ${sample.ms.toFixed(0)} ms, seed ${num(sample.seed)}</span></p>`;
  }

  return (
    `<section class="card"><div class="row" style="justify-content:space-between"><h2>${esc(mission.id)}</h2><span class="muted small">captain breaks ties, then lineup order</span></div>` +
    (violations.length === 0
      ? `<p class="okline">validateLineup: legal${lab.roster === 'pool' ? ' (ownership not checked)' : ''}</p>`
      : `<div><span class="label">validateLineup</span><ul class="violations">${violations.map((v) => `<li><span class="mono">${esc(v.code)}</span>: ${esc(v.message)}</li>`).join('')}</ul></div>`) +
    `<div class="kv"><div><span class="label">expected points</span><span class="v">${(projection.expectedScore * SCALE).toFixed(1)}</span></div>` +
    `<div><span class="label">P(DNF)</span><span class="v">${pct(projection.pDnf)}</span></div>` +
    `<div><span class="label">expected score</span><span class="v">${projection.expectedScore.toFixed(4)}</span></div></div>` +
    graphSvg(layout, rollOverlay) +
    graphLegend(rollOverlay) +
    `</section>` +
    `<div class="cols"><section class="card"><h3>Checks</h3><div class="scroll"><table><thead><tr><th>node</th><th>check</th><th>actor</th><th class="n">mod</th><th>adv</th><th>gate</th><th class="n">pass</th><th class="n">reach</th></tr></thead><tbody>${checkRows || '<tr><td colspan="8" class="muted">None.</td></tr>'}</tbody></table></div>` +
    `<h3>Battles</h3><div class="scroll"><table><thead><tr><th>node</th><th>encounter</th><th class="n">pWin</th><th class="n">reach</th></tr></thead><tbody>${battleRows || '<tr><td colspan="4" class="muted">None.</td></tr>'}</tbody></table></div></section>` +
    `<section class="card"><h3>Score distribution</h3>${distributionBars(projection, sample?.result ?? null)}` +
    `<div class="row"><button type="button" class="primary" data-action="lab-roll">Roll once</button><button type="button" data-action="lab-sample">Roll 1,000</button></div>${sampleBlock}</section></div>` +
    (lab.roll === null ? '' : `<section class="card"><h3>One roll <span class="muted small">seed ${esc(lab.roll.seed)}</span></h3>${rollLog(mission, lab.roll.result)}</section>`)
  );
}

function refreshLab(parts: { party?: boolean; cands?: boolean; analysis?: boolean } = { party: true, cands: true, analysis: true }): void {
  if (run === null || tab !== 'lab') return;
  if (parts.party === true) $('lab-party').innerHTML = renderLabParty();
  if (parts.cands === true) $('lab-cands').innerHTML = renderLabCandidates(run);
  if (parts.analysis === true) $('lab-analysis').innerHTML = renderLabAnalysis(run);
}

function labRoll(): void {
  const party = labParty();
  if (party === null) return;
  const seed = cryptoSeed('lab');
  const result = runMission(party, missionOf(lab.week), (node) => rngFor(seed, `roll:${node}`), input.baseOf, input.battleModel);
  lab.roll = { seed, result };
  refreshLab({ analysis: true });
}

function labSample(): void {
  const party = labParty();
  if (party === null) return;
  const seed = cryptoSeed('lab');
  const started = performance.now();
  const result = sampleMission(party, missionOf(lab.week), input.baseOf, input.battleModel, 1000, seed);
  lab.sample = { seed, result, ms: performance.now() - started };
  refreshLab({ analysis: true });
}

// ── draft board ────────────────────────────────────────────────────────────

function renderDraft(r: Run): string {
  const { state, summary } = r.result;
  const order = state.draft.order;
  const rows = draftBoard(order, summary.draft);
  const head = order
    .map(
      (t, i) =>
        `<th class="${draftUi.hot === t ? 'hot' : ''}"><button type="button" class="link" data-action="draft-hot" data-tavern="${esc(t)}">Slot ${i + 1}</button><div style="text-transform:none;letter-spacing:0;font-size:12.5px;color:var(--ink)">${esc(tavernName(t))}</div><span class="tag">${esc(botOf(t))}</span></th>`,
    )
    .join('');
  const body = rows
    .map(
      (row) =>
        `<tr class="${row.direction}"><td class="rd">R${row.round} ${row.direction === 'ltr' ? '→' : '←'}</td>${row.cells
          .map((c) => {
            if (c === null) return '<td></td>';
            const s = input.statsOf(c.character);
            return `<td class="${draftUi.hot === c.tavern ? 'hot' : ''}"><span class="pk">#${c.pick + 1}</span> <span class="ch">${esc(c.character)}</span><div class="muted small">${esc(s.base.typeName)} · CR ${formatCr(crOf(c.character))}</div></td>`;
          })
          .join('')}</tr>`,
    )
    .join('');
  return (
    `<section class="card"><div class="row"><h2>Draft board</h2><span class="muted small">${summary.draft.length} picks, ${rows.length} rounds, snake order. Click a slot to highlight its picks.</span></div>` +
    `<div class="scroll"><table class="draft"><thead><tr><th>round</th>${head}</tr></thead><tbody>${body}</tbody></table></div>` +
    `<p class="hint">Odd rounds run left to right and even rounds right to left (shaded), so the end slots pick twice in a row at each turn. The order is the engine's seeded shuffle of the join order; this runner shuffles join order per sim seed.</p></section>`
  );
}

// ── pool ───────────────────────────────────────────────────────────────────

function renderPool(r: Run): string {
  return (
    `<section class="card"><div class="row"><h2>Pool</h2><span class="muted small">${poolIds.length} characters, base + modifiers as the engine sees them</span></div>` +
    `<div class="row"><input type="text" id="pool-filter" placeholder="Filter by id, base, owner or skill" value="${esc(poolUi.filter)}" data-action="pool-filter">` +
    `<label class="label" for="pool-sort">Sort</label><select id="pool-sort" data-action="pool-sort">` +
    ['pool', 'cr', 'owner'].map((k) => `<option value="${k}" ${poolUi.sort === k ? 'selected' : ''}>${k === 'pool' ? 'pool order' : k === 'cr' ? 'CR, high first' : 'owner'}</option>`).join('') +
    `</select></div><div id="pool-table" class="scroll">${renderPoolTable(r)}</div></section>`
  );
}

function renderPoolTable(r: Run): string {
  const { state, summary } = r.result;
  const draftedBy = new Map(summary.draft.map((d) => [d.character, d]));
  const q = poolUi.filter.trim().toLowerCase();
  const items = input.pool.map((p, i) => {
    const id = p.character.ref.id;
    const s = input.statsOf(id);
    const owner = state.owner.get(id) ?? null;
    return { id, i, s, p, owner, drafted: draftedBy.get(id) ?? null };
  });
  const filtered = items.filter(({ id, s, owner, drafted }) => {
    if (q === '') return true;
    const hay = [id, s.base.slug, s.base.typeName, owner ?? 'free agent', drafted?.tavern ?? '', ...topSkills(s).map((t) => t.skill)].join(' ').toLowerCase();
    return hay.includes(q);
  });
  if (poolUi.sort === 'cr') filtered.sort((a, b) => b.p.cr - a.p.cr || a.i - b.i);
  if (poolUi.sort === 'owner') filtered.sort((a, b) => (a.owner ?? '~').localeCompare(b.owner ?? '~') || a.i - b.i);
  const rows = filtered
    .map(({ id, s, p, owner, drafted }) => {
      const speeds = Object.entries(s.speeds).map(([k, v]) => `${k} ${v}`).join(', ');
      const senses = Object.entries(s.senses).map(([k, v]) => `${k} ${v}`).join(', ');
      const moved = drafted !== null && owner !== drafted.tavern;
      return (
        `<tr><td><b>${esc(id)}</b></td><td>${esc(s.base.typeName)}<div class="muted small">${esc(s.base.slug)}</div></td><td class="n">${formatCr(p.cr)}</td>` +
        `<td>${drafted === null ? '<span class="muted">undrafted</span>' : `${esc(tavernName(drafted.tavern))}<div class="muted small">pick #${drafted.pick + 1}</div>`}</td>` +
        `<td>${owner === null ? '<span class="muted">free agent</span>' : esc(tavernName(owner))}${moved ? ' <span class="tag brass">waivers</span>' : ''}</td>` +
        `<td class="small wrap-ok">${p.character.modifiers.length === 0 ? '<span class="muted">—</span>' : p.character.modifiers.map((m) => esc(formatModifier(m))).join('<br>')}</td>` +
        `<td class="small">${topSkills(s)
          .map((t) => `${esc(t.skill.replaceAll('_', ' '))} ${signed(t.modifier)}`)
          .join('<br>')}</td>` +
        `<td class="n small">${s.base.ac} / ${s.base.hp}</td><td class="small muted">${esc(speeds)}${senses ? `<br>${esc(senses)}` : ''}</td>` +
        `<td class="n small">${s.battleBonus === 0 ? '' : signed(s.battleBonus)}</td></tr>`
      );
    })
    .join('');
  return `<table><thead><tr><th>character</th><th>base</th><th class="n">CR</th><th>drafted by</th><th>owner at end</th><th>modifiers</th><th>best 3 skills</th><th class="n">AC / HP</th><th>speeds, senses</th><th class="n">battle</th></tr></thead><tbody>${rows || '<tr><td colspan="10" class="muted">No match.</td></tr>'}</tbody></table>`;
}

// ── event log ──────────────────────────────────────────────────────────────

function renderEvents(r: Run): string {
  const types = [...new Set(r.result.events.map((e) => e.type))];
  return (
    `<section class="card"><div class="row" style="justify-content:space-between"><h2>Event log</h2>` +
    `<div class="row"><button type="button" class="primary" data-action="copy-ndjson">Download events.ndjson</button><span id="copy-msg" class="small muted" aria-live="polite"></span></div></div>` +
    `<p class="hint">Downloads are blocked here, so the button copies the NDJSON (${r.result.ndjson.length.toLocaleString()} bytes) to your clipboard. Paste it into a file to diff against the CLI's events-1.ndjson.</p>` +
    `<textarea id="ndjson-fallback" readonly hidden></textarea>` +
    `<div class="row"><label class="label" for="ev-type">Type</label><select id="ev-type" data-action="ev-type"><option value="all">all (${r.result.events.length})</option>${types
      .map((t) => `<option value="${esc(t)}" ${eventsUi.type === t ? 'selected' : ''}>${esc(t)} (${r.result.events.filter((e) => e.type === t).length})</option>`)
      .join('')}</select>` +
    `<input type="text" id="ev-text" placeholder="Filter text, e.g. a tavern or character" value="${esc(eventsUi.text)}" data-action="ev-text"></div>` +
    `<div id="ev-list" class="scroll">${renderEventList(r)}</div></section>`
  );
}

function renderEventList(r: Run): string {
  const q = eventsUi.text.trim().toLowerCase();
  const rows = r.result.events
    .filter((e) => eventsUi.type === 'all' || e.type === eventsUi.type)
    .map((e) => ({ e, summary: eventSummary(e), actor: actorLabel(e.actor) }))
    .filter(({ e, summary, actor }) => q === '' || `${e.type} ${actor} ${summary}`.toLowerCase().includes(q) || JSON.stringify(e.payload).toLowerCase().includes(q))
    .map(({ e, summary, actor }) => {
      const open = eventsUi.open.has(e.seq);
      return (
        `<tr class="click ${open ? 'sel' : ''}" data-action="ev-toggle" data-seq="${e.seq}"><td class="n">${e.seq}</td><td class="mono small">${esc(e.type)}</td><td class="small muted">${esc(actor)}</td><td class="small wrap-ok">${esc(summary)}</td><td class="small muted mono">${esc(e.at)}</td></tr>` +
        (open ? `<tr><td colspan="5"><pre class="json">${esc(JSON.stringify(e, null, 2))}</pre></td></tr>` : '')
      );
    })
    .join('');
  return `<table><thead><tr><th class="n">seq</th><th>type</th><th>actor</th><th>summary</th><th>at</th></tr></thead><tbody>${rows || '<tr><td colspan="5" class="muted">No events match.</td></tr>'}</tbody></table>`;
}

function copyNdjson(): void {
  if (run === null) return;
  const text = run.result.ndjson;
  const msg = $('copy-msg');
  const fallback = (): void => {
    const area = $<HTMLTextAreaElement>('ndjson-fallback');
    area.hidden = false;
    area.value = text;
    area.focus();
    area.select();
    msg.textContent = 'Clipboard unavailable: the log is selected below, press Ctrl+C or Cmd+C.';
  };
  try {
    navigator.clipboard.writeText(text).then(
      () => {
        msg.textContent = `Copied ${run?.result.events.length ?? 0} events to your clipboard.`;
      },
      fallback,
    );
  } catch {
    fallback();
  }
}

// ── batch ──────────────────────────────────────────────────────────────────

function renderBatch(): string {
  const b = batchUi;
  const seed = simRun?.seed ?? (($('seed') as HTMLInputElement).value || 'sim-1');
  let results = '';
  if (b.error !== null) results = `<div class="error">${esc(b.error)}</div>`;
  else if (b.summaries.length > 0 && !b.running) {
    const totals = aggregate(b.summaries);
    const { header, rows } = aggregateRows(totals);
    const hp = totals.higherProjectedWins;
    results =
      `<div class="scroll"><table><thead><tr>${header.map((h, i) => `<th class="${i === 0 ? '' : 'n'}">${esc(h)}</th>`).join('')}</tr></thead><tbody>` +
      rows.map((r) => `<tr>${r.map((c, i) => `<td class="${i === 0 ? '' : 'n'}">${esc(c)}</td>`).join('')}</tr>`).join('') +
      `</tbody></table></div>` +
      `<p>Higher-projected tavern won ${num(`${hp.wins}/${hp.matchups}`)} matchups (${num(pct(hp.share))}).</p>` +
      `<p>DNF rate: ${num(pct(totals.dnfRate))} of mission runs; tavern-weeks with no lineup: ${num(totals.noLineupWeeks)}.</p>` +
      `<p>Titles by seat: ${Object.entries(totals.titlesByTavern)
        .map(([t, n]) => `${esc(tavernName(t))} ${num(n)}`)
        .join(', ')}</p>` +
      `<p class="hint">${totals.runs} seasons of ${b.runWeeks} weeks from seed ${esc(b.seed)} in ${(b.ms / 1000).toFixed(2)} s (${(b.ms / totals.runs).toFixed(1)} ms/season, luck included). ` +
      (b.runWeeks === config.weeks
        ? `Same as <span class="mono">mock-season -- --runs ${totals.runs} --seed ${esc(b.seed)}</span>.</p>`
        : `Stretched from the mock season's ${config.weeks} by repeating its missions, like the Play tab; the CLI has no equivalent.</p>`) +
      renderBatchLuck(aggregateLuck(b.luck));
  }
  const progress = b.total === 0 ? 0 : (100 * b.done) / b.total;
  return (
    `<section class="card"><div class="row"><h2>Batch</h2><span class="muted small">Many seasons with the CLI's aggregate table</span></div>` +
    `<div class="row"><label class="label" for="batch-n">Seasons</label><input type="number" id="batch-n" min="10" max="200" step="10" value="${b.n}" style="width:6em" data-action="batch-n">` +
    `<label class="label" for="batch-weeks">Weeks</label><select id="batch-weeks" data-action="batch-weeks">${[3, 6, 9, 12]
      .map((w) => `<option value="${w}" ${w === b.weeks ? 'selected' : ''}>${w}${w === config.weeks ? ' (mock season)' : ''}</option>`)
      .join('')}</select>` +
    `<span class="small muted">seeds ${esc(seed)}, ${esc(runSeed(seed, 2))}, …</span>` +
    `<button type="button" class="primary" data-action="batch-run" ${b.running ? 'disabled' : ''}>Run batch</button>` +
    `<button type="button" data-action="batch-cancel" ${b.running ? '' : 'disabled'}>Cancel</button></div>` +
    `<div class="progress" role="progressbar" aria-valuemin="0" aria-valuemax="${b.total}" aria-valuenow="${b.done}"><div id="batch-bar" style="width:${progress.toFixed(1)}%"></div></div>` +
    `<p class="small muted" id="batch-msg">${b.running ? `${b.done} of ${b.total} seasons…` : b.total === 0 ? 'Not run yet.' : `${b.done} of ${b.total} seasons.`}</p>` +
    `<div id="batch-results" class="stack">${results}</div></section>`
  );
}

function startBatch(): void {
  const b = batchUi;
  const n = Math.max(10, Math.min(200, Math.round(b.n) || 50));
  b.n = n;
  b.seed = simRun?.seed ?? ($('seed') as HTMLInputElement).value;
  b.total = n;
  b.done = 0;
  b.summaries = [];
  b.luck = [];
  b.runWeeks = b.weeks;
  const batchInput = withWeeks(input, b.runWeeks);
  b.error = null;
  b.running = true;
  b.ms = 0;
  const token = ++b.token;
  renderTab();
  const step = (): void => {
    if (token !== b.token) return;
    const sliceStart = performance.now();
    try {
      while (b.done < b.total && performance.now() - sliceStart < 40) {
        const res = runMockSeason(batchInput, { seed: runSeed(b.seed, b.done + 1) });
        b.summaries.push(res.summary);
        b.luck.push(luckSeason(res.summary, luckReport(new ReportContext(batchInput, simSeats, res.events, res.state))));
        b.done++;
      }
    } catch (e) {
      b.error = `Season ${b.done + 1} (seed ${runSeed(b.seed, b.done + 1)}) failed: ${e instanceof Error ? e.message : String(e)}`;
      b.running = false;
    }
    b.ms += performance.now() - sliceStart;
    if (b.done >= b.total) b.running = false;
    if (tab === 'batch') {
      if (b.running) {
        $('batch-bar').style.width = `${((100 * b.done) / b.total).toFixed(1)}%`;
        $('batch-msg').textContent = `${b.done} of ${b.total} seasons…`;
      } else {
        renderTab();
      }
    }
    if (b.running) setTimeout(step, 0);
  };
  setTimeout(step, 0);
}

function renderBatchLuck(l: LuckAggregate): string {
  if (l.seasons === 0) return '';
  const par = 1 / Math.max(1, l.taverns);
  const top = Math.max(par, ...l.titlesByLuckRank, ...l.titlesBySkillRank);
  const w = (x: number): string => `${((100 * x) / top).toFixed(1)}%`;
  const ordinal = (r: number): string => `${r}${r === 1 ? 'st' : r === 2 ? 'nd' : r === 3 ? 'rd' : 'th'}`;
  const bars = l.titlesByLuckRank
    .map(
      (luck, i) =>
        `<div class="bar" title="The ${ordinal(i + 1)} luckiest tavern won ${pct(luck)} of titles; the ${ordinal(i + 1)} strongest by projection won ${pct(l.titlesBySkillRank[i]!)}">` +
        `<span class="num">${ordinal(i + 1)}</span>` +
        `<div class="track two"><div class="fill" style="width:${w(luck)}"></div><div class="fill alt" style="width:${w(l.titlesBySkillRank[i]!)}"></div><i class="par" style="left:${w(par)}"></i></div>` +
        `<span class="num">${pct(luck, 0)} · ${pct(l.titlesBySkillRank[i]!, 0)}</span></div>`,
    )
    .join('');
  const r = (x: number): string => (x < 0 ? `−${Math.abs(x).toFixed(2)}` : x.toFixed(2));
  const { correlation: c } = l;
  const botRows = Object.entries(l.byBot)
    .map(
      ([bot, b]) =>
        `<tr><td>${esc(bot)}</td><td class="n">${b.seats}</td><td class="n">${signedFixed(b.pointsAbove)}</td><td class="n">${pct(b.percentile, 0)}</td><td class="n">${signedFixed(b.winsAbove, 2)}</td></tr>`,
    )
    .join('');
  return (
    `<h3>Luck</h3>` +
    `<div class="kv"><div><span class="label">champion vs projection</span><span class="v">${signedFixed(l.champion.pointsAbove)} pts</span></div>` +
    `<div><span class="label">champion's dice</span><span class="v">${pct(l.champion.percentile, 0)} pctile</span></div>` +
    `<div><span class="label">champion vs exp. wins</span><span class="v">${signedFixed(l.champion.winsAbove, 2)} W</span></div></div>` +
    `<p class="small">Who won the title, by rank within the season. <span class="legend" style="display:inline-flex"><span><i></i>by luck (points above projection)</span><span><i class="alt"></i>by strength (total projected points)</span><span><i class="par"></i>par ${pct(par, 0)}</span></span></p>` +
    `<div class="bars luck-ranks">${bars}</div>` +
    `<p>Across ${num(l.seasons * l.taverns)} tavern-seasons, final wins correlate with strength at r = ${num(r(c.winsVsSkill))} and with luck at r = ${num(r(c.winsVsLuck))} ` +
    `<span class="muted">(strength vs luck r = ${num(r(c.luckVsSkill))}; near 0 means they don't overlap)</span>.</p>` +
    `<div class="scroll"><table><thead><tr><th>bot</th><th class="n">seats</th><th class="n">pts vs proj.</th><th class="n">pctile</th><th class="n">W vs exp.</th></tr></thead><tbody>${botRows}</tbody></table></div>` +
    `<p class="hint">Per tavern-season means. Luck should wash out by manager: pts vs proj. near 0 and pctile near 50% for every bot. W vs exp. should sit near 0 too, since expected wins come from the same exact distributions. A bot that stays lucky over many seasons points to a bias in the projection, not a skill.</p>`
  );
}

// ── play ───────────────────────────────────────────────────────────────────

/** The human seat's manager in `tavern.joined`. The engine never checks who an actor is, so any positive id will do. */
const HUMAN = { githubId: 1, login: 'you' } as const;
/** Bot seats beside yours: the first five taverns of the season's managers file. */
const OPPONENTS = Math.min(5, input.taverns.length);
const BOT_BLURB: Readonly<Record<BotId, string>> = {
  random: 'drafts at random',
  'cr-greedy': 'drafts the highest CR left',
  'skill-coverage': 'drafts to cover the most skills',
  value: 'drafts the best strength and skills per CR',
  'projection-off': 'value drafts, max-CR lineups (ignores the mission)',
};

/** How far a Continue goes. Each one also stops at your next decision, and every one but `end` stops when the draft ends. */
type Until = 'action' | 'run' | 'session' | 'end';

const play = {
  session: null as SeasonSteps | null,
  human: '',
  autopilot: false,
  error: null as string | null,
  confirmQuit: false,
  setup: {
    name: 'The Wandering Hearth',
    slot: 'random',
    /** Season length. The mock season has 3 missions; longer playtests repeat them in order. */
    weeks: 6,
    seed: '',
    bots: input.taverns.slice(0, OPPONENTS).map((t) => t.bot),
  },
  pickUi: { filter: '', sort: 'suggested' as 'suggested' | 'cr' | 'pool' },
  lineupUi: { key: '', picks: [] as string[], captain: null as string | null },
  claimsUi: { key: '', list: [] as Array<{ add: string; drop: string | null }>, add: '', drop: '' },
  suggestion: null as { key: string; answer: Answer } | null,
  showAll: false,
};

/** Identifies the session's exact spot, so per-decision UI resets after any step or rewind. */
function spotKey(s: SeasonSteps): string {
  return `${s.position}:${s.state.lastHash ?? ''}`;
}

/** The value bot's answer to the pending decision, computed once per spot. */
function suggestion(s: SeasonSteps): Answer | null {
  if (s.pending() === null) return null;
  const key = spotKey(s);
  if (play.suggestion?.key !== key) play.suggestion = { key, answer: s.suggest('value') };
  return play.suggestion.answer;
}

function startPlay(): void {
  const st = play.setup;
  const name = st.name.trim() || 'My Tavern';
  const opponents = input.taverns.slice(0, OPPONENTS).map((t, i): Seat => ({ id: t.id, name: t.name, manager: { bot: st.bots[i] ?? t.bot } }));
  const human = tavernIdFrom(name, opponents.map((o) => o.id));
  // You go last in seat order, so each week the bots' lineups and runs come before yours.
  const all: Seat[] = [...opponents, { id: human, name, manager: HUMAN }];
  const slot = st.slot === 'random' ? Math.floor(cryptoRand() * all.length) : Number(st.slot) - 1;
  const seed = st.seed.trim() || seedWords(cryptoRand);
  try {
    const joinOrder = joinOrderForSlot(
      config,
      all.map((t) => t.id),
      human,
      slot,
    );
    play.session = new SeasonSteps(withWeeks(input, st.weeks), all, { seed, joinOrder });
  } catch (e) {
    play.error = e instanceof Error ? e.message : String(e);
    renderTab();
    return;
  }
  st.seed = seed;
  play.human = human;
  play.error = null;
  play.confirmQuit = false;
  play.showAll = false;
  weeksUi.tavern = human;
  lab.roster = human;
  lab.picks = [];
  lab.captain = null;
  lab.roll = null;
  lab.sample = null;
  eventsUi.open.clear();
  afterPlayChange();
}

function quitPlay(): void {
  play.session = null;
  play.error = null;
  play.confirmQuit = false;
  run = simRun;
  weeksUi.tavern = input.taverns[0]?.id ?? '';
  weeksUi.week = Math.min(weeksUi.week, config.weeks);
  lab.week = Math.min(lab.week, config.weeks);
  lab.seeded = false;
  lab.roster = 'pool';
  if (run !== null) seedLab();
  eventsUi.open.clear();
  ($('run-form') as HTMLFormElement).hidden = false;
  renderStatus(run === null ? 'No run.' : null, 0);
  renderTab();
}

/** Rebuild `run` from the session so every tab shows the playtest, then redraw. */
function afterPlayChange(): void {
  const s = play.session;
  if (s === null) return;
  const events = [...s.events];
  const ndjson = s.ndjson;
  const summary = summarizeSeason(s.seats, s.seed, s.state, events);
  run = { seed: s.seed, result: { events, ndjson, state: s.state, summary, audit: auditSeason(events, ndjson, s.state) }, ms: 0, sha256: lineHash(ndjson) };
  renderPlayStatus(s);
  renderTab();
}

function renderPlayStatus(s: SeasonSteps): void {
  ($('run-form') as HTMLFormElement).hidden = true;
  $('run-error').hidden = true;
  const audit = run?.result.audit;
  const ok = audit !== undefined && audit.replayMatches && audit.mismatches.length === 0;
  $('status').innerHTML =
    `<span class="chip brass">Playtest: <b>${esc(tavernName(play.human))}</b></span>` +
    `<span class="chip">seed ${num(s.seed)}</span>` +
    `<span class="chip">${esc(phaseLabel(s))}</span>` +
    `<span class="chip">step ${num(s.position)} of ${num(s.slots.length)}</span>` +
    `<span class="chip">${num(s.events.length)} events</span>` +
    (ok
      ? `<span class="chip ok" title="replayLog(ndjson) deep-equals the state built step by step, and verifyResolutions finds no mismatches"><span class="dot"></span>Replay and verify ok</span>`
      : `<span class="chip fail"><span class="dot"></span>Replay or verify failed</span>`);
}

function phaseLabel(s: SeasonSteps): string {
  const slot = s.next;
  if (slot === null) return 'Season complete';
  if (slot.kind === 'pick') {
    const n = s.seats.length;
    return `Draft · round ${Math.floor(slot.pick / n) + 1} of ${config.draft.rounds} · pick ${slot.pick + 1} of ${config.draft.rounds * n}`;
  }
  const stage = { lineup: 'lineups', lock: 'lineup lock', reveal: 'mission reveal', run: 'mission runs', finalize: 'mission runs', claims: 'waiver claims', waivers: 'waivers' }[slot.kind];
  return `Week ${slot.week} of ${s.input.config.weeks} · ${stage}`;
}

/** Who or what acts next, in words. */
function nextLabel(s: SeasonSteps): string {
  const slot = s.next;
  if (slot === null) return 'nothing: the season is complete.';
  const who = (tavern: string): string => (tavern === play.human ? 'you' : `${tavernName(tavern)} (${botOf(tavern)})`);
  switch (slot.kind) {
    case 'pick':
      return `${who(onTheClock(s.state) ?? '?')}, pick #${slot.pick + 1}`;
    case 'lineup':
      return `${who(slot.tavern)}, setting a lineup for week ${slot.week}`;
    case 'lock':
      return `week ${slot.week} lineups lock`;
    case 'reveal':
      return `week ${slot.week} mission (${missionOf(slot.week).id}) is revealed`;
    case 'run':
      return `${who(slot.tavern)}, running ${missionOf(slot.week).id}`;
    case 'finalize':
      return `week ${slot.week} is finalized`;
    case 'claims':
      return `${who(slot.tavern)}, making waiver claims`;
    case 'waivers':
      return `week ${slot.week} waivers resolve`;
  }
}

/** Is it your move, so Continue can't run (autopilot answers lineups and claims for you)? */
function waitingOnYou(s: SeasonSteps): Decision | null {
  const d = s.pending();
  return d !== null && (!play.autopilot || d.kind === 'pick') ? d : null;
}

function advance(until: Until): void {
  const s = play.session;
  if (s === null) return;
  play.error = null;
  try {
    while (!s.done && waitingOnYou(s) === null) {
      if (s.pending() !== null) s.answer(s.suggest('value'));
      else s.step();
      if (stopsHere(until, s)) break;
    }
  } catch (e) {
    play.error = e instanceof Error ? e.message : String(e);
  }
  afterPlayChange();
}

function stopsHere(until: Until, s: SeasonSteps): boolean {
  if (until === 'action') return true;
  const last = s.history.at(-1)!;
  if (last.slot === null || until === 'end') return false;
  if (last.slot.kind === 'pick' && s.state.draft.complete) return true;
  if (until === 'run') return last.slot.kind === 'run' && last.to > last.from;
  return last.slot.kind === 'finalize';
}

function answerPlay(answer: Answer): void {
  const s = play.session;
  if (s === null) return;
  try {
    s.answer(answer);
    play.error = null;
  } catch (e) {
    play.error = e instanceof Error ? e.message : String(e);
  }
  afterPlayChange();
}

function rewindPlay(position: number): void {
  const s = play.session;
  if (s === null || position < 0 || position > s.position) return;
  s.rewind(position);
  play.error = null;
  afterPlayChange();
}

/** The position just before your latest decision, or null if you haven't made one. */
function beforeMyLast(s: SeasonSteps): number | null {
  for (let i = s.history.length - 1; i > 0; i--) if (s.history[i]!.human) return i - 1;
  return null;
}

function renderPlay(): string {
  const s = play.session;
  if (s === null) return renderPlaySetup();
  const d = s.pending();
  let decision = '';
  if (d?.kind === 'pick') decision = renderPickDecision(s, d);
  else if (d?.kind === 'lineup' && !play.autopilot) decision = renderLineupDecision(s, d);
  else if (d?.kind === 'claims' && !play.autopilot) decision = renderClaimsDecision(s, d);
  else if (s.done) decision = renderPlayFinal(s);
  return renderPlayControls(s) + decision + `<div class="cols">${renderPlayTavern(s)}${renderPlayTimeline(s)}</div>`;
}

function renderPlaySetup(): string {
  const st = play.setup;
  const n = OPPONENTS + 1;
  const slotOptions = ['random', ...Array.from({ length: n }, (_, i) => String(i + 1))]
    .map((v) => `<option value="${v}" ${st.slot === v ? 'selected' : ''}>${v === 'random' ? 'Random' : `Slot ${v}${v === '1' ? ' (first)' : v === String(n) ? ' (last)' : ''}`}</option>`)
    .join('');
  const rows = input.taverns
    .slice(0, OPPONENTS)
    .map((t, i) => {
      const bot = st.bots[i] ?? t.bot;
      return (
        `<tr><td>${esc(t.name)}</td><td><select data-action="play-bot" data-i="${i}" aria-label="Bot for ${esc(t.name)}">` +
        BOT_IDS.map((b) => `<option value="${b}" ${b === bot ? 'selected' : ''}>${b}</option>`).join('') +
        `</select></td><td class="small muted">${esc(BOT_BLURB[bot])}</td></tr>`
      );
    })
    .join('');
  return (
    `<section class="card"><div class="row"><h2>Start a playtest</h2><span class="muted small">You manage one tavern against ${OPPONENTS} bots in ${esc(config.id)}.</span></div>` +
    `<p class="hint">You make every pick of the snake draft, set each week's lineup and file waiver claims; the bots and the weekly run do the rest when you press Continue. Nothing is saved: reloading the page forgets the playtest.</p>` +
    `<div class="row"><label class="label" for="play-name">Your tavern</label><input type="text" id="play-name" data-action="play-name" value="${esc(st.name)}" maxlength="40" style="width:16em">` +
    `<label class="label" for="play-slot">Draft slot</label><select id="play-slot" data-action="play-slot">${slotOptions}</select>` +
    `<label class="label" for="play-weeks">Season</label><select id="play-weeks" data-action="play-weeks">${[3, 6, 9, 12]
      .map((w) => `<option value="${w}" ${st.weeks === w ? 'selected' : ''}>${w} weeks${w === config.weeks ? ' (the mock season)' : w === 6 ? ' (like season-01)' : ''}</option>`)
      .join('')}</select>` +
    `<label class="label" for="play-seed">Seed</label><input type="text" id="play-seed" data-action="play-seed" value="${esc(st.seed)}" spellcheck="false" autocomplete="off" style="width:13em;font-family:var(--font-num)">` +
    `<button type="button" data-action="play-new-seed">New seed</button></div>` +
    `<h3>Opponents</h3><div class="scroll"><table><thead><tr><th>tavern</th><th>bot</th><th>style</th></tr></thead><tbody>${rows}</tbody></table></div>` +
    `<p class="hint">The mock season has ${config.weeks} hand-built missions (${weekList()
      .map((w) => esc(missionOf(w).id))
      .join(', ')}); a longer season plays them again in that order. Every bot but projection-off sets lineups by the exact projection on the open mission and claims waivers that raise it. The seed drives the bots' randomness and the dice.</p>` +
    (play.error === null ? '' : `<div class="error">${esc(play.error)}</div>`) +
    `<div class="row"><button type="button" class="primary" data-action="play-start">Start the draft</button></div></section>`
  );
}

function renderPlayControls(s: SeasonSteps): string {
  const blocked = s.done || waitingOnYou(s) !== null;
  const dis = blocked ? 'disabled' : '';
  const mine = beforeMyLast(s);
  const yourTurn = waitingOnYou(s) !== null;
  return (
    `<section class="card play-controls"><div class="row" style="justify-content:space-between"><h2>${esc(tavernName(play.human))}</h2><span class="chip brass">${esc(phaseLabel(s))}</span></div>` +
    `<p class="${yourTurn ? 'yourturn' : 'small'}">${yourTurn ? '<b>Your turn.</b> ' : ''}Next up: ${esc(nextLabel(s))}</p>` +
    `<div class="row"><span class="label" style="width:5.5em">Continue</span>` +
    `<button type="button" class="primary" data-action="play-go" data-until="action" ${dis} title="Run the next slot: one pick, one lineup, one mission run, one tavern's claims...">1 action</button>` +
    `<button type="button" data-action="play-go" data-until="run" ${dis} title="Until the next tavern finishes its mission run (or the draft ends)">1 tavern session</button>` +
    `<button type="button" data-action="play-go" data-until="session" ${dis} title="Until the week is final (or the draft ends)">1 session</button>` +
    `<button type="button" data-action="play-go" data-until="end" ${dis} title="Until the season is over">End of season</button></div>` +
    `<div class="row"><span class="label" style="width:5.5em">Rewind</span>` +
    `<button type="button" data-action="play-undo" ${s.position === 0 ? 'disabled' : ''}>Undo 1 action</button>` +
    `<button type="button" data-action="play-undo-mine" ${mine === null ? 'disabled' : ''}>Undo my last decision</button>` +
    `<button type="button" data-action="play-restart" ${s.position === 0 ? 'disabled' : ''}>Restart the draft</button>` +
    `<button type="button" data-action="play-quit">${play.confirmQuit ? 'Click again to quit' : 'Quit playtest'}</button></div>` +
    `<label class="small"><input type="checkbox" data-action="play-auto" ${play.autopilot ? 'checked' : ''}> Autopilot: the value bot sets my lineups and waiver claims (I still make every pick)</label>` +
    `<p class="hint">Continue always stops when it is your decision. Bots are deterministic for a seed, so after a rewind they choose the same again unless your changes give them a reason not to. Every other tab shows this playtest until you quit.</p>` +
    (play.error === null ? '' : `<div class="error">${esc(play.error)}</div>`) +
    `</section>`
  );
}

function movesOf(id: string): string {
  return Object.entries(input.statsOf(id).speeds)
    .filter(([k]) => k !== 'walk')
    .map(([k, v]) => `${k} ${v}`)
    .join(', ');
}

function skillsOf(id: string): string {
  return topSkills(input.statsOf(id))
    .map((t) => `${esc(t.skill.replaceAll('_', ' '))} ${signed(t.modifier)}`)
    .join(', ');
}

/** The draft order as frozen by the first pick, or as it would be if the draft started now. */
function draftOrderNow(s: SeasonSteps): ReadonlyArray<string> {
  return s.state.draft.order.length > 0 ? s.state.draft.order : draftOrder([...s.state.taverns.keys()], config, rngFor(draftOrderSeed(config.id), 'order'));
}

function renderPickDecision(s: SeasonSteps, d: Extract<Decision, { kind: 'pick' }>): string {
  const n = s.seats.length;
  const total = config.draft.rounds * n;
  const sugg = suggestion(s);
  const suggested = sugg?.kind === 'pick' ? sugg.character : null;
  const roster = s.state.taverns.get(d.tavern)?.roster ?? [];
  const order = draftOrderNow(s);
  const mine = Array.from({ length: total }, (_, p) => p).filter((p) => snakePickOwner(order, p) === d.tavern);
  const view = s.viewFor(d.tavern, 'ui');
  return (
    `<section class="card decision"><div class="row" style="justify-content:space-between"><h2>You're on the clock: pick #${d.pick + 1}</h2>` +
    `<span class="muted small">round ${Math.floor(d.pick / n) + 1} of ${config.draft.rounds} · your picks ${mine.map((p) => (p === d.pick ? `<b>#${p + 1}</b>` : `#${p + 1}`)).join(' ')}</span></div>` +
    `<div class="cols"><div class="stack"><span class="label">Your roster (${roster.length} of ${config.roster.size})</span>${rosterList(roster)}</div>` +
    `<div class="stack"><span class="label">Suggested by the value bot</span>` +
    (suggested === null
      ? '<p class="muted">None.</p>'
      : `<p>${charLabel(suggested)}</p><div class="row"><button type="button" class="primary" data-action="play-pick" data-id="${esc(suggested)}">Draft ${esc(suggested)}</button></div>`) +
    `<p class="hint">A starting four must fit under B = CR ${formatCr(BUDGET)}. A pick flagged "no legal four" leaves too little cheap talent in the pool for you to field one.</p></div></div>` +
    `<div class="row"><input type="text" id="play-filter" placeholder="Filter by id, base or skill" value="${esc(play.pickUi.filter)}" data-action="play-filter">` +
    `<label class="label" for="play-sort">Sort</label><select id="play-sort" data-action="play-sort">` +
    (['suggested', 'cr', 'pool'] as const)
      .map((k) => `<option value="${k}" ${play.pickUi.sort === k ? 'selected' : ''}>${k === 'suggested' ? 'suggestion first, then CR' : k === 'cr' ? 'CR, high first' : 'pool order'}</option>`)
      .join('') +
    `</select><span class="muted small">${d.available.length} available</span></div>` +
    `<div id="play-avail" class="scroll" style="max-height:460px;overflow-y:auto">${renderAvailable(d, suggested, view)}</div></section>`
  );
}

function renderAvailable(d: Extract<Decision, { kind: 'pick' }>, suggested: string | null, view: ReturnType<SeasonSteps['viewFor']>): string {
  const q = play.pickUi.filter.trim().toLowerCase();
  const ids = d.available.filter((id) => {
    if (q === '') return true;
    const st = input.statsOf(id);
    return id.includes(q) || st.base.slug.includes(q) || st.base.typeName.toLowerCase().includes(q) || topSkills(st).some((t) => t.skill.includes(q));
  });
  const index = new Map(d.available.map((id, i) => [id, i]));
  if (play.pickUi.sort !== 'pool') ids.sort((a, b) => (play.pickUi.sort === 'suggested' ? Number(b === suggested) - Number(a === suggested) : 0) || crOf(b) - crOf(a) || index.get(a)! - index.get(b)!);
  const rows = ids
    .map((id) => {
      const st = input.statsOf(id);
      const keeps = keepsLineupPossible(view, id, d.available);
      return (
        `<tr class="${id === suggested ? 'sel' : ''}"><td><button type="button" class="primary small" data-action="play-pick" data-id="${esc(id)}">Draft</button></td>` +
        `<td><b>${esc(id)}</b>${id === suggested ? ' <span class="tag brass">suggested</span>' : ''}<div class="muted small">${esc(st.base.typeName)}</div></td>` +
        `<td class="n">${formatCr(crOf(id))}</td><td class="small">${skillsOf(id)}</td><td class="n small">${st.base.ac} / ${st.base.hp}</td>` +
        `<td class="small muted">${esc(movesOf(id) || '—')}</td><td class="n small">${st.battleBonus === 0 ? '' : signed(st.battleBonus)}</td>` +
        `<td>${keeps ? '' : '<span class="tag bad" title="After this pick, the cheapest characters likely left for you cannot make a starting four under B">no legal four</span>'}</td></tr>`
      );
    })
    .join('');
  return `<table><thead><tr><th></th><th>character</th><th class="n">CR</th><th>best skills</th><th class="n">AC / HP</th><th>moves</th><th class="n">battle</th><th></th></tr></thead><tbody>${rows || '<tr><td colspan="8" class="muted">No match.</td></tr>'}</tbody></table>`;
}

function rosterList(ids: ReadonlyArray<string>): string {
  if (ids.length === 0) return '<p class="muted small">Nobody yet.</p>';
  return `<ul class="stack" style="list-style:none;margin:0;padding:0;gap:4px">${ids.map((id) => `<li>${charLabel(id)}</li>`).join('')}</ul>`;
}

function renderLineupDecision(s: SeasonSteps, d: Extract<Decision, { kind: 'lineup' }>): string {
  const ui = play.lineupUi;
  const sugg = suggestion(s);
  const suggested = sugg?.kind === 'lineup' ? sugg.lineup : null;
  const key = spotKey(s);
  if (ui.key !== key) {
    ui.key = key;
    ui.picks = suggested === null ? [] : [suggested.captain, ...suggested.allies];
    ui.captain = suggested?.captain ?? null;
  }
  const roster = s.state.taverns.get(d.tavern)?.roster ?? [];
  const mission = missionOf(d.week);
  const captain = ui.captain !== null && ui.picks.includes(ui.captain) ? ui.captain : (ui.picks[0] ?? null);
  const allies = ui.picks.filter((p) => p !== captain);
  const lineup = captain !== null && ui.picks.length === 4 ? ({ captain, allies } as unknown as Lineup) : null;
  const violations = lineup === null ? [] : validateLineup(lineup, { tavern: d.tavern, characters: roster }, crOf, config);
  const party = captain === null ? null : partyFrom(captain, allies, input.statsOf);
  const projection = party === null ? null : projectMission(party, mission, input.baseOf, input.battleModel);
  const suggestedPoints =
    suggested === null ? null : projectMission(partyFrom(suggested.captain, suggested.allies, input.statsOf), mission, input.baseOf, input.battleModel).expectedScore * SCALE;
  const total = ui.picks.reduce((sum, id) => sum + crOf(id), 0);
  const last = s.state.lockedLineups.get(d.week - 1)?.find((l) => l.tavern === d.tavern)?.lineup ?? null;
  const rows = roster
    .map((id) => {
      const on = ui.picks.includes(id);
      return (
        `<tr class="${on ? 'sel' : ''}"><td><input type="checkbox" data-action="play-lu-toggle" data-id="${esc(id)}" ${on ? 'checked' : ''} ${!on && ui.picks.length >= 4 ? 'disabled' : ''} aria-label="Start ${esc(id)}"></td>` +
        `<td>${id === captain ? '<span class="cap" title="captain">C</span>' : on ? `<button type="button" class="link small" data-action="play-lu-cap" data-id="${esc(id)}">make C</button>` : ''}</td>` +
        `<td><b>${esc(id)}</b><div class="muted small">${esc(input.statsOf(id).base.typeName)}</div></td><td class="n">${formatCr(crOf(id))}</td><td class="small">${skillsOf(id)}</td>` +
        `<td class="small muted">${esc(movesOf(id) || '—')}</td></tr>`
      );
    })
    .join('');
  const status =
    lineup === null
      ? `<p class="muted small">Pick four starters (${ui.picks.length} of 4).</p>`
      : violations.length === 0
        ? '<p class="okline">Legal lineup</p>'
        : `<ul class="violations">${violations.map((v) => `<li><span class="mono">${esc(v.code)}</span>: ${esc(v.message)}</li>`).join('')}</ul>`;
  return (
    `<section class="card decision"><div class="row" style="justify-content:space-between"><h2>Set your lineup for week ${d.week}</h2><span class="muted small">${esc(mission.id)} · ${esc(environmentOf(d.week))}</span></div>` +
    `<div class="cols"><div class="stack"><div class="scroll"><table><thead><tr><th>start</th><th>C</th><th>character</th><th class="n">CR</th><th>best skills</th><th>moves</th></tr></thead><tbody>${rows}</tbody></table></div>` +
    `<p class="small">CR total ${num(formatCr(total))} of B = ${num(formatCr(BUDGET))}</p>${crMeter(total)}${status}</div>` +
    `<div class="stack"><div class="kv"><div><span class="label">expected points</span><span class="v">${projection === null ? '—' : (projection.expectedScore * SCALE).toFixed(1)}</span></div>` +
    `<div><span class="label">P(DNF)</span><span class="v">${projection === null ? '—' : pct(projection.pDnf)}</span></div>` +
    `<div><span class="label">value bot's pick</span><span class="v">${suggestedPoints === null ? '—' : suggestedPoints.toFixed(1)}</span></div></div>` +
    graphSvg(layoutOf(d.week), projection === null ? {} : { reach: projection.reach }) +
    graphLegend(projection === null ? {} : { reach: projection.reach }) +
    `</div></div>` +
    `<div class="row"><button type="button" class="primary" data-action="play-lu-submit" ${lineup !== null && violations.length === 0 ? '' : 'disabled'}>Submit lineup</button>` +
    `<button type="button" data-action="play-lu-suggest" ${suggested === null ? 'disabled' : ''}>Reset to the value bot's pick</button>` +
    `<button type="button" data-action="play-lu-none" title="${last === null ? 'The lock fills in the highest-CR legal four from your roster' : "The lock carries last week's lineup over if it is still legal"}">Submit nothing</button></div>` +
    `<p class="hint">The captain breaks ties on checks, then lineup order. Submitting nothing ${last === null ? 'lets the lock pick your highest-CR legal four' : "carries last week's lineup over"}. Open the Lineup lab tab for per-check odds and battle breakdowns.</p></section>`
  );
}

function renderClaimsDecision(s: SeasonSteps, d: Extract<Decision, { kind: 'claims' }>): string {
  const ui = play.claimsUi;
  const key = spotKey(s);
  const roster = s.state.taverns.get(d.tavern)?.roster ?? [];
  const byCr = [...d.freeAgents].sort((a, b) => crOf(b) - crOf(a));
  if (ui.key !== key) {
    ui.key = key;
    ui.list = [];
    ui.add = byCr[0] ?? '';
    ui.drop = roster.at(-1) ?? '';
  }
  const sugg = suggestion(s);
  const suggested = sugg?.kind === 'claims' ? sugg.claims : [];
  const claimText = (c: { add: string; drop: string | null }): string => `+${esc(c.add)}${c.drop === null ? '' : ` <span class="muted">drop</span> ${esc(c.drop)}`}`;
  const priority = s.state.waivers.priority.indexOf(d.tavern) + 1;
  return (
    `<section class="card decision"><div class="row" style="justify-content:space-between"><h2>Waiver claims after week ${d.week}</h2>` +
    `<span class="muted small">your waiver priority: ${priority} of ${s.state.waivers.priority.length}</span></div>` +
    `<div class="cols"><div class="stack"><span class="label">Your claims, in preference order</span>` +
    (ui.list.length === 0
      ? '<p class="muted small">None yet.</p>'
      : `<ol class="stack" style="margin:0;padding-left:1.4em;gap:4px">${ui.list.map((c, i) => `<li>${claimText(c)} <button type="button" class="link small" data-action="play-cl-remove" data-i="${i}">remove</button></li>`).join('')}</ol>`) +
    `<div class="row"><label class="label" for="play-cl-add">Add</label><select id="play-cl-add" data-action="play-cl-addsel">${byCr
      .map((id) => `<option value="${esc(id)}" ${id === ui.add ? 'selected' : ''}>${esc(id)} (CR ${formatCr(crOf(id))})</option>`)
      .join('')}</select>` +
    `<label class="label" for="play-cl-drop">Drop</label><select id="play-cl-drop" data-action="play-cl-dropsel"><option value="" ${ui.drop === '' ? 'selected' : ''}>nobody</option>${roster
      .map((id) => `<option value="${esc(id)}" ${id === ui.drop ? 'selected' : ''}>${esc(id)} (CR ${formatCr(crOf(id))})</option>`)
      .join('')}</select>` +
    `<button type="button" data-action="play-cl-add" ${ui.add === '' ? 'disabled' : ''}>Add claim</button></div></div>` +
    `<div class="stack"><span class="label">The value bot would claim</span>` +
    (suggested.length === 0 ? '<p class="muted small">Nothing.</p>' : `<ol style="margin:0;padding-left:1.4em">${suggested.map((c) => `<li>${claimText(c)}</li>`).join('')}</ol>`) +
    `<div class="row"><button type="button" data-action="play-cl-suggest" ${suggested.length === 0 ? 'disabled' : ''}>Use these</button></div>` +
    `<span class="label">Your roster</span>${rosterList(roster)}</div></div>` +
    `<div class="row"><button type="button" class="primary" data-action="play-cl-submit" ${ui.list.length === 0 ? 'disabled' : ''}>Submit ${ui.list.length} claim${ui.list.length === 1 ? '' : 's'}</button>` +
    `<button type="button" data-action="play-cl-none">No claims this week</button></div>` +
    `<p class="hint">Claims resolve by rolling priority: the highest-priority tavern gets its first claim that still works, then drops to the bottom. Rosters hold ${config.roster.size}, so on a full roster a claim needs a drop. Free agents are listed by CR.</p></section>`
  );
}

function renderPlayFinal(s: SeasonSteps): string {
  const standings = run?.result.summary.standings ?? [];
  const mine = standings.find((r) => r.tavern === play.human);
  const champ = standings[0];
  return (
    `<section class="card decision"><h2>Season complete</h2>` +
    `<p>${champ === undefined ? '' : `Champion: <b>${esc(tavernName(champ.tavern))}</b>${champ.tavern === play.human ? ' — that is you!' : ` (${esc(botOf(champ.tavern))})`}. `}` +
    `${mine === undefined ? '' : `You finished <b>#${mine.rank}</b> of ${standings.length} at ${mine.wins}-${mine.losses}-${mine.ties} with ${mine.pointsFor} points.`}</p>` +
    `<div class="row"><button type="button" class="primary" data-action="play-new">New playtest</button>` +
    `<button type="button" data-action="play-undo-mine" ${beforeMyLast(s) === null ? 'disabled' : ''}>Undo my last decision</button></div></section>`
  );
}

function renderPlayTavern(s: SeasonSteps): string {
  const summary = run?.result.summary;
  const roster = s.state.taverns.get(play.human)?.roster ?? [];
  const rows = (summary?.standings ?? [])
    .map(
      (r) =>
        `<tr class="${r.tavern === play.human ? 'sel' : ''}"><td class="n">${r.rank}</td><td>${esc(tavernName(r.tavern))}</td><td><span class="tag">${esc(botOf(r.tavern))}</span></td>` +
        `<td class="n">${r.wins}-${r.losses}-${r.ties}</td><td class="n">${r.pointsFor}</td></tr>`,
    )
    .join('');
  const weeks = (summary?.weeks ?? [])
    .flatMap((w) => {
      const mine = w.results.find((x) => x.tavern === play.human);
      if (mine === undefined || !s.state.finalizedWeeks.has(w.week)) return [];
      const m = w.matchups.find((x) => x.home === play.human || x.away === play.human);
      const opp = m === undefined ? null : m.home === play.human ? m.away : m.home;
      const theirs = opp === null ? undefined : w.results.find((x) => x.tavern === opp);
      const verdict = m === undefined ? '' : m.winner === null ? 'tie' : m.winner === play.human ? '<span class="pass">won</span>' : '<span class="fail">lost</span>';
      return [
        `<tr><td>Wk ${w.week}</td><td class="n">${mine.points}</td><td>${opp === null ? '—' : `vs ${esc(tavernName(opp))} (${theirs?.points ?? 0})`}</td><td>${verdict}</td></tr>`,
      ];
    })
    .join('');
  return (
    `<section class="card"><h2>Standings</h2><div class="scroll"><table><thead><tr><th class="n">#</th><th>tavern</th><th>manager</th><th class="n">W-L-T</th><th class="n">PF</th></tr></thead><tbody>${rows}</tbody></table></div>` +
    (weeks === '' ? '' : `<h3>Your weeks</h3><div class="scroll"><table><tbody>${weeks}</tbody></table></div>`) +
    `<h3>Your roster</h3>${rosterList(roster)}</section>`
  );
}

function renderPlayTimeline(s: SeasonSteps): string {
  const LIMIT = 40;
  const entries = s.history.map((e, i) => ({ e, i })).reverse();
  const shown = play.showAll ? entries : entries.slice(0, LIMIT);
  const rows = shown
    .map(
      ({ e, i }) =>
        `<tr class="${i === s.position ? 'sel' : ''}"><td class="n muted">${i}</td><td class="wrap-ok small">${esc(describeEntry(e, s.events, tavernName))}${e.human ? ' <span class="tag brass">you</span>' : ''}</td>` +
        `<td>${i === s.position ? '<span class="muted small">now</span>' : `<button type="button" class="link small" data-action="play-rewind" data-pos="${i}">rewind here</button>`}</td></tr>`,
    )
    .join('');
  return (
    `<section class="card"><div class="row" style="justify-content:space-between"><h2>Timeline</h2><span class="muted small">newest first · rewinding drops everything after</span></div>` +
    `<div class="scroll" style="max-height:520px;overflow-y:auto"><table><tbody>${rows}</tbody></table></div>` +
    (entries.length > LIMIT ? `<button type="button" class="link small" data-action="play-show-all">${play.showAll ? 'Show the latest only' : `Show all ${entries.length}`}</button>` : '') +
    `</section>`
  );
}

// ── events wiring ──────────────────────────────────────────────────────────

function playClick(action: string, target: HTMLElement): void {
  const { id } = target.dataset;
  const s = play.session;
  if (action !== 'play-quit') play.confirmQuit = false;
  switch (action) {
    case 'play-new-seed':
      play.setup.seed = seedWords(cryptoRand);
      renderTab();
      return;
    case 'play-start':
      startPlay();
      return;
    case 'play-new':
      quitPlay();
      setTab('play');
      return;
    case 'play-show-all':
      play.showAll = !play.showAll;
      renderTab();
      return;
  }
  if (s === null) return;
  const d = s.pending();
  switch (action) {
    case 'play-go':
      advance((target.dataset.until ?? 'action') as Until);
      return;
    case 'play-undo':
      rewindPlay(s.position - 1);
      return;
    case 'play-undo-mine': {
      const to = beforeMyLast(s);
      if (to !== null) rewindPlay(to);
      return;
    }
    case 'play-restart':
      rewindPlay(0);
      return;
    case 'play-rewind':
      rewindPlay(Number(target.dataset.pos));
      return;
    case 'play-quit':
      if (play.confirmQuit || s.done) quitPlay();
      else {
        play.confirmQuit = true;
        renderTab();
      }
      return;
    case 'play-auto':
      play.autopilot = (target as HTMLInputElement).checked;
      renderTab();
      return;
    case 'play-pick':
      if (id !== undefined) answerPlay({ kind: 'pick', character: id });
      return;
  }
  const ui = play.lineupUi;
  if (d?.kind === 'lineup') {
    switch (action) {
      case 'play-lu-toggle':
        if (id === undefined) return;
        if (ui.picks.includes(id)) ui.picks = ui.picks.filter((p) => p !== id);
        else if (ui.picks.length < 4) ui.picks.push(id);
        if (ui.captain === null || !ui.picks.includes(ui.captain)) ui.captain = ui.picks[0] ?? null;
        renderTab();
        return;
      case 'play-lu-cap':
        if (id !== undefined) ui.captain = id;
        renderTab();
        return;
      case 'play-lu-suggest':
        ui.key = '';
        renderTab();
        return;
      case 'play-lu-none':
        answerPlay({ kind: 'lineup', lineup: null });
        return;
      case 'play-lu-submit': {
        const captain = ui.captain ?? ui.picks[0];
        if (captain === undefined || ui.picks.length !== 4) return;
        answerPlay({ kind: 'lineup', lineup: { captain, allies: ui.picks.filter((p) => p !== captain) } as unknown as Lineup });
        return;
      }
    }
  }
  const cl = play.claimsUi;
  if (d?.kind === 'claims') {
    switch (action) {
      case 'play-cl-add':
        if (cl.add !== '') cl.list.push({ add: cl.add, drop: cl.drop === '' ? null : cl.drop });
        renderTab();
        return;
      case 'play-cl-remove':
        cl.list.splice(Number(target.dataset.i), 1);
        renderTab();
        return;
      case 'play-cl-suggest': {
        const sugg = suggestion(s);
        if (sugg?.kind === 'claims') cl.list = sugg.claims.map((c) => ({ add: c.add, drop: c.drop }));
        renderTab();
        return;
      }
      case 'play-cl-none':
        answerPlay({ kind: 'claims', claims: [] });
        return;
      case 'play-cl-submit':
        answerPlay({ kind: 'claims', claims: cl.list });
        return;
    }
  }
}

panel.addEventListener('click', (ev) => {
  const target = (ev.target as HTMLElement).closest<HTMLElement>('[data-action]');
  if (target === null) return;
  const { action, id, tavern } = target.dataset;
  if (action?.startsWith('play-') === true) {
    playClick(action, target);
    return;
  }
  switch (action) {
    case 'pick-tavern':
      if (tavern !== undefined) {
        weeksUi.tavern = tavern;
        renderTab();
      }
      break;
    case 'lab-add':
      if (id !== undefined && lab.picks.length < 4 && !lab.picks.includes(id)) {
        lab.picks.push(id);
        if (lab.picks.length === 1) lab.captain = id;
        lab.roll = null;
        lab.sample = null;
        refreshLab();
      }
      break;
    case 'lab-remove':
      if (id !== undefined) {
        lab.picks = lab.picks.filter((p) => p !== id);
        if (lab.captain === id) lab.captain = lab.picks[0] ?? null;
        lab.roll = null;
        lab.sample = null;
        refreshLab();
      }
      break;
    case 'lab-captain':
      if (id !== undefined) {
        lab.captain = id;
        lab.roll = null;
        lab.sample = null;
        refreshLab({ party: true, analysis: true });
      }
      break;
    case 'lab-up':
      if (id !== undefined) {
        const i = lab.picks.indexOf(id);
        if (i > 0) {
          [lab.picks[i - 1], lab.picks[i]] = [lab.picks[i]!, lab.picks[i - 1]!];
          lab.roll = null;
          lab.sample = null;
          refreshLab({ party: true, analysis: true });
        }
      }
      break;
    case 'lab-load':
      loadLocked();
      renderTab();
      break;
    case 'lab-clear':
      lab.picks = [];
      lab.captain = null;
      lab.roll = null;
      lab.sample = null;
      refreshLab();
      break;
    case 'lab-roll':
      labRoll();
      break;
    case 'lab-sample':
      labSample();
      break;
    case 'rep-tavern':
      if (tavern !== undefined) {
        reportsUi.tavern = tavern;
        renderTab();
      }
      break;
    case 'draft-hot':
      if (tavern !== undefined) {
        draftUi.hot = draftUi.hot === tavern ? null : tavern;
        renderTab();
      }
      break;
    case 'ev-toggle': {
      const seq = Number(target.dataset.seq);
      if (eventsUi.open.has(seq)) eventsUi.open.delete(seq);
      else eventsUi.open.add(seq);
      if (run !== null) $('ev-list').innerHTML = renderEventList(run);
      break;
    }
    case 'copy-ndjson':
      copyNdjson();
      break;
    case 'batch-run':
      startBatch();
      break;
    case 'batch-cancel':
      batchUi.token++;
      batchUi.running = false;
      renderTab();
      break;
  }
});

panel.addEventListener('change', (ev) => {
  const target = ev.target as HTMLInputElement | HTMLSelectElement;
  switch (target.dataset.action) {
    case 'play-slot':
      play.setup.slot = target.value;
      break;
    case 'play-weeks':
      play.setup.weeks = Number(target.value);
      break;
    case 'play-bot':
      play.setup.bots[Number(target.dataset.i)] = target.value as BotId;
      renderTab();
      break;
    case 'play-sort':
      play.pickUi.sort = target.value as typeof play.pickUi.sort;
      renderTab();
      break;
    case 'play-cl-addsel':
      play.claimsUi.add = target.value;
      break;
    case 'play-cl-dropsel':
      play.claimsUi.drop = target.value;
      break;
    case 'wk-week':
      weeksUi.week = Number(target.value);
      renderTab();
      break;
    case 'wk-tavern':
      weeksUi.tavern = target.value;
      renderTab();
      break;
    case 'lab-week':
      lab.week = Number(target.value);
      lab.roll = null;
      lab.sample = null;
      renderTab();
      break;
    case 'lab-roster':
      lab.roster = target.value;
      if (lab.roster === 'pool') lab.onlyRoster = false;
      renderTab();
      break;
    case 'lab-only':
      lab.onlyRoster = (target as HTMLInputElement).checked;
      refreshLab({ cands: true });
      break;
    case 'pool-sort':
      poolUi.sort = target.value as typeof poolUi.sort;
      if (run !== null) $('pool-table').innerHTML = renderPoolTable(run);
      break;
    case 'ev-type':
      eventsUi.type = target.value;
      if (run !== null) $('ev-list').innerHTML = renderEventList(run);
      break;
    case 'batch-n':
      batchUi.n = Number(target.value);
      break;
    case 'batch-weeks':
      batchUi.weeks = Number(target.value);
      break;
  }
});

panel.addEventListener('input', (ev) => {
  const target = ev.target as HTMLInputElement;
  switch (target.dataset.action) {
    case 'play-name':
      play.setup.name = target.value;
      break;
    case 'play-seed':
      play.setup.seed = target.value;
      break;
    case 'play-filter': {
      play.pickUi.filter = target.value;
      const s = play.session;
      const d = s?.pending();
      if (s != null && d?.kind === 'pick') {
        const sugg = suggestion(s);
        $('play-avail').innerHTML = renderAvailable(d, sugg?.kind === 'pick' ? sugg.character : null, s.viewFor(d.tavern, 'ui'));
      }
      break;
    }
    case 'lab-filter':
      lab.filter = target.value;
      refreshLab({ cands: true });
      break;
    case 'pool-filter':
      poolUi.filter = target.value;
      if (run !== null) $('pool-table').innerHTML = renderPoolTable(run);
      break;
    case 'ev-text':
      eventsUi.text = target.value;
      if (run !== null) $('ev-list').innerHTML = renderEventList(run);
      break;
  }
});

$('tabs').addEventListener('click', (ev) => {
  const b = (ev.target as HTMLElement).closest<HTMLButtonElement>('button[data-tab]');
  if (b?.dataset.tab !== undefined && (TABS as ReadonlyArray<string>).includes(b.dataset.tab)) setTab(b.dataset.tab as Tab);
});

$('run-form').addEventListener('submit', (ev) => {
  ev.preventDefault();
  doRun(($('seed') as HTMLInputElement).value.trim());
});

$('new-seed').addEventListener('click', () => {
  const seed = seedWords(cryptoRand);
  ($('seed') as HTMLInputElement).value = seed;
  doRun(seed);
});

// Theme: auto → light → dark.
const THEMES = ['auto', 'light', 'dark'] as const;
function applyTheme(theme: (typeof THEMES)[number]): void {
  if (theme === 'auto') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = theme;
  $('theme').textContent = `Theme: ${theme}`;
}
let theme: (typeof THEMES)[number] = (THEMES as ReadonlyArray<string>).includes(storageGet('lot-playground-theme') ?? '')
  ? (storageGet('lot-playground-theme') as (typeof THEMES)[number])
  : 'auto';
applyTheme(theme);
$('theme').addEventListener('click', () => {
  theme = THEMES[(THEMES.indexOf(theme) + 1) % THEMES.length]!;
  storageSet('lot-playground-theme', theme);
  applyTheme(theme);
});

// ── boot ───────────────────────────────────────────────────────────────────

play.setup.seed = seedWords(cryptoRand);
$('subtitle').innerHTML =
  `Playground · <b>${esc(config.id)}</b> · ${config.weeks} weeks · ${input.taverns.length} bot taverns · ${poolIds.length} pooled · ` +
  `B = CR ${formatCr(BUDGET)} · engine ${esc(input.engineVersion)} · ${esc(input.battleModel.id)}`;
const savedTab = storageGet('lot-playground-tab');
if (savedTab !== null && (TABS as ReadonlyArray<string>).includes(savedTab)) {
  tab = savedTab as Tab;
  for (const b of document.querySelectorAll<HTMLButtonElement>('#tabs button')) b.setAttribute('aria-selected', String(b.dataset.tab === tab));
}
requestAnimationFrame(() => setTimeout(() => doRun(($('seed') as HTMLInputElement).value.trim() || 'sim-1'), 0));
