# sims

Headless mock seasons with bot managers, for balance testing. Everything here
is a consumer of `engine/` and `bots/`. Sims never use rules that the live
league doesn't use.

- `src/mock-season.ts` plays seasons and writes event logs (the CLI).
- `src/season-steps.ts` is the season loop as resumable steps (`SeasonSteps`):
  a fixed list of slots (each pick; per week each lineup, the lock, the
  reveal, each run, the finalize; each tavern's waiver claims and the
  resolution). Bots and the system fill their slots on `step()`; a human
  seat's slot waits for `answer()`; `rewind(n)` returns to any slot boundary.
- `src/season-runner.ts` is the season as pure functions:
  `seasonParts` (a loaded season as plain JSON-safe data), `seasonInput`
  (parts → a run-ready `SeasonInput`), `prepareSeason` (both),
  `runMockSeason(input, { seed }) → { events, ndjson, state, summary, audit }`
  (an all-bot `SeasonSteps` stepped to the end), `summarizeSeason` (also
  mid-season), `withWeeks` (a season stretched to n weeks) and `aggregate`. Tests call it directly. It imports nothing from Node, so
  the browser playground bundles it.
- `src/reports.ts` is the playground's season reports (drafts): `luckReport`
  (points above projection, score percentile, checks and battles won above
  their chances, wins above expected), `titleOdds` (Monte Carlo of the rest
  of the season after the draft and each week) and `benchReport` (points left
  on the bench, by projection and with the same dice), over a shared
  `ReportContext`; `luckSeason` and `aggregateLuck` roll luck up over a batch.
- `src/load.ts` reads a season folder through the scripts loaders
  (`@league-of-taverns/scripts/lib/*`, a workspace dependency).
- `src/balance-report.ts` aggregates the output (T9.3).
- `src/playground/` is the browser playground, and `src/build-playground.ts`
  builds it (see below).

## Mock seasons

```
pnpm --filter @league-of-taverns/sims mock-season -- [--dir sims/fixtures/mock-season] [--runs 1] [--seed sim-1] [--out sims/output/<run-id>]
```

Paths are relative to the repo root. The default `--out` is
`sims/output/<seed>-x<runs>`. Each run writes `events-<n>.ndjson`, and the
batch writes `summary.json` (per season: standings, champion, each tavern's
bot, weekly points and lineups, draft picks, waiver outcomes; aggregate:
titles, mean points, win and DNF rates per bot, and how often the
higher-projected tavern won its matchup), plus a table on the console.

Each season is built event by event through the engine's `applyEvent`
(`season.created` → `character.pooled` → `tavern.joined` → draft →
per week `lineup.set` / `lineup.locked` / `mission.revealed` /
`mission.resolved` / `week.finalized` → waivers between weeks), then replayed
from its NDJSON with `replayLog` and audited with `verifyResolutions`. Any
disagreement, or any event the engine rejects, stops the run.

Seeds: run 1 uses `--seed` itself and run n uses `<seed>~<n>`, so
`--runs 1 --seed <that>` reproduces any one season. The seed drives bot
randomness, the dice (`weekSeed` salted with the sim seed, D-13) and the event
timestamps. The draft order is the engine's seeded shuffle of the join order,
and the runner shuffles the join order per sim seed, so each seat's draft slot
varies across runs.

Output goes to `sims/output/` and is git-ignored. To share a result, commit the
command and seed, not the output, because the output is reproducible from them.

## Playground

A single self-contained HTML page that runs the real engine and bots in the
browser, for testing by hand that the league behaves as you expect.

```
pnpm --filter @league-of-taverns/sims playground -- [--dir sims/fixtures/mock-season] [--out sims/output/playground/index.html]
```

Then open `sims/output/playground/index.html` directly in a browser (no server
needed). The file is git-ignored and about 0.7 MB. It loads seed `sim-1` on
open. The tabs:

- **Run bar:** any seed, Run, New seed; event count, the replay check
  (`replayLog` deep-equals the built state), the verify check
  (`verifyResolutions` finds no mismatches), run time, the NDJSON sha256 and
  the champion.
- **Standings:** W-L-T, points for and against, each tavern's bot and the
  champion; every matchup with actual and projected points, the winner and the
  tiebreak that decided it; waiver outcomes.
- **Reports** (drafts, `src/reports.ts`): **title odds** after the draft and
  after each week (2,000 simulated finishes; played weeks count as played,
  each tavern fields its own strategy's lineup from its current roster and
  draws points from that lineup's exact distribution; future waivers aren't
  modeled), as a chart and a table; a **luck index** per tavern (points minus
  projection, the mean percentile of each week's score in its own
  distribution, checks and battles won minus their chances, and wins minus
  each matchup's pre-dice win chance); and **points on the bench** per
  tavern-week. A benched character never rolled, so the bench has two lenses:
  *projected* (the best lineup by exact expected points: the call you could
  have made) and *same dice* (rerun with the week's seed, where every mission
  node has its own fixed roll: hindsight with the luck held fixed). It shows
  the best one-for-one swap, the best lineups by each lens, and losses a
  different lineup would have won with the same dice.
- **Weeks:** a week's mission as a layered graph; a tavern's locked lineup,
  its path taken and each node's projected reach; the node-by-node roll log.
- **Lineup lab:** any four characters from the pool or a roster, any captain,
  any mission: `validateLineup`, CR vs B, `checkOdds` per check, `battleOdds`
  and the `evTtkBreakdown` per battle, the projection and its score
  distribution; Roll once, and Roll 1,000 against the projection.
- **Draft board, Pool, Event log** (filterable, pretty JSON, copy the NDJSON
  to the clipboard) and **Batch**: the CLI's aggregate table for 10–200
  seasons of 3 to 12 weeks (past the mock season's 3, `withWeeks` repeats its
  missions, which the CLI can't), plus luck over the batch: the champion's
  mean luck, the share of titles won by each luck rank and each strength rank
  (total projected points) against par, how strongly final wins track
  strength and luck, and each bot's mean luck (it should wash out to about 0
  and 50%; a bot that stays lucky points to a projection bias).
- **Play:** a playtest. Name your tavern, pick a draft slot (or random), a
  season length (default 6 weeks, like season-01; past the mock season's 3,
  `withWeeks` repeats its missions in order) and a seed, choose a bot for each
  of the five other taverns, and play the season by hand: every pick of the snake draft, each week's lineup (with the
  projection live and the value bot's pick prefilled) and waiver claims.
  Continue runs **1 action** (one slot), **1 tavern session** (to the next
  mission run), **1 session** (to the end of the week, or of the draft) or to
  the **end of season**, always stopping at your next decision; autopilot
  hands lineups and claims to the value bot. Rewind undoes one action, your
  last decision, the whole season back to the draft, or any timeline entry.
  Bots are deterministic for a seed, so a rewind replays them exactly until
  your choices differ. While a playtest is open every other tab shows it.
  Nothing is saved; reloading forgets it.

How it is built: `src/build-playground.ts` loads the season with the scripts
loaders (`loadMockSeasonParts`), serializes it with `serializeSeason`
(`src/playground/data.ts`: the config, schedule, taverns, pool, missions and
only the snapshot records used), bundles `src/playground/app.ts` with esbuild
as a minified browser IIFE, and inlines both into `src/playground/page.html`.
The page calls `seasonInputFromData`, which is the same `seasonInput` the CLI
uses, so a seed gives the same season, byte for byte: the engine avoids
`Math.exp`/`Math.log` (not bit-identical across JS engines) in favor of
`engine/src/internal/det-math.ts`, so the page's NDJSON hash matches the CLI's.

The page is written as an Artifact body: it starts with `<title>`, has no
doctype, html, head or body tags, makes no requests beyond Google Fonts, and
is pure ASCII so it reads right without a declared charset.
`src/playground/` is type-checked with DOM types by its own
`tsconfig.json`; pure view helpers live in `src/playground/view.ts` and are
tested in `test/playground.test.ts`.
