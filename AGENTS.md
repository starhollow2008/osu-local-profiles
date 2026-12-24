# osu! local profiles

The app is **osu! local profiles**, at `github.com/jonathant09/osu-local-profiles`, and that
is the only name anywhere. The previous one was scrubbed from the code, docs and every GitHub
release. Never reintroduce it, not even as a compatibility alias (roadmap 5.18).

## Rules that must not break

The reasons are in `docs/architecture.md`.

- **Removing a score is a hide, never a `DELETE`.** Set `scores.hidden_at`; every query over
  `scores` goes through `VisibleSql`. Deleting a removed score for good writes its
  `dedupe_key` to `deleted_scores` first, or it comes back as a new score on the next ingest.
- **One definition each, in `dotnet/App/Calc/Eligibility.cs`:** `CountsSql` for "counts toward
  pp" (never write `ranked = 1`), and `PpColumn`/`ScoreColumn` for the pp and score columns
  (never `s.total_score`).
- **Beatmap names go through `dotnet/App/Calc/Metadata.cs`**: `NameColumns` for what a naming
  query selects, `Names` for a row, `BeatmapName`/`BeatmapNameOriginal` for the joined
  `artist - title`. Never build that string by hand, and send the original-language name only
  where it differs from the romanised one (roadmap 5.55).
- **Incomplete plays live in `incomplete_plays`, never in `scores`.** A row of zeroes there
  corrupts accuracy, grades, ranked score, the level bar and medals.
- **Attempts osu! could not submit count only through `IncompleteSql`.** They're stored with
  `incomplete_plays.unsubmitted = 1` and always recorded, and counted when the profile's
  `countUnsubmittedAttempts` is on (the default). Never read `incomplete_plays` for a figure
  without it.
- **A `.osu` section ends at a line beginning with `[`** (`OsuSection`), never at the next `[`,
  which is ordinary inside values.
- **The play tracking filter decides what is written.** Off by default and widest when on. A fact
  it lacks never rejects a play. Every declined play is announced and recorded in
  `declined_plays`, which no figure reads. The only way back is Track anyway, one play at a time
  (`PlayTracker.TrackAnyway`, roadmap 5.61), never a setting. A re-ingest (`--dev ingest ... plain`)
  must not pass a filter. A filter saved with the old `keywords` must keep reading as the same
  rule, *Any field contains* each term, matching exactly what it did (`TrackingFilter.Coerce`,
  roadmap 5.74).
- **The server refuses non-loopback requests, with no switch.** Don't bring back
  `shareOnNetwork`. It listens on `127.0.0.1` and `[::1]` both, and still refuses the rest in code.
- **`/api/quit` refuses any `Origin` but the app's own page** (`Server.IsOwnPage`), or any website open
  in the browser could stop the app.
- **This repo is AGPL-3.0-or-later, as osu-web is, so osu-web's files may be used.** Its artwork
  arrives only through `npm run build:osu-web` into `web/osu-web/`, never edited (roadmap 5.57).
  Ported LESS/TSX names the osu-web file it came from. Anything new from a third party goes in
  `THIRD-PARTY-NOTICES.md`. Never, under any licence: `ppy/osu-resources` (CC-BY-NC), Torus or
  Venera, or the osu!/ppy logos. It can't return to MIT while it carries osu-web's files.
- **The feed icons come from `starhollow2008/osu-local-profiles-ext-media`** (CC BY 4.0), only through
  `npm run build:feed-icons` into `web/feed-icons/`, never edited and never fetched by the app. Keep
  the credit in `THIRD-PARTY-NOTICES.md`.
- **McOsu plays are built osu!stable replays, scored as stable** (`ScoredAsStable`, roadmap
  5.58). Never offered for download, since they hold no cursor data. McOsu's own mods
  (Nightmare, experimental) are one app-own mod, `MC`, never one each and never shown to osu!'s
  calculator.
- **Medals: osu!'s own definitions plus Mod Introduction only.** Don't add other medal groups
  without asking.
- **No play counter from osu!stable's `osu!.db` last-played time** without asking: it can't
  count retries or tell a fail from a pass.
- **The updater never touches `data/`**, swaps nothing until the new build is verified, refuses
  in a source checkout, and never relaunches the app anywhere it can't be stopped from. The tray
  launcher restarts it itself (`test/launcher.test.ts`); the swapper only ever starts a
  launcher, never the app (`TestRelaunchPlan` in `tools/launcher/swap_test.go`).
- **A waiting update installs only when asked, and only at a deliberate quit or a start**
  (roadmap 5.66): "When I quit" or Auto-update (off by default), never on a metered connection
  by itself, once per build (`attempts`). Never when stdin closes without `{"quit":true}`, which
  means the launcher died or the system is shutting down. Every swapper keeps `--no-relaunch`:
  an older app hands the swap to the newer one's.
- **A release is its four zips and nothing else** (roadmap 5.69): no update parts, manifests or
  notes files beside them. Anything the app needs to know about a release goes on its page.
- **The app never outlives its tray launcher.** It stops when the launcher closes its stdin
  (`Instance.StopWhenLauncherCloses`). `start.sh` and the `.command` keep their names, which people start
  the app by.
- **A watcher only gets paths through `WatchablePath`** (`dotnet/App/Tracker/Watchers.cs`). A
  non-canonical path broke watching on Windows.
- **A score's INSERT and recompute's UPDATE are generated from the row object**, with
  `PricedColumns` in `dotnet/App/Tracker/Pricing.cs` for what pricing decides, shared by both.
  Never hand-align placeholders.
- **Web modules stay bundleable** (named imports, `export function/const/class`, no
  `export let`), and every served image goes through `assetUrl()` or a relative `url()` in a
  stylesheet, which Share inlines (`inlineCssUrls`).
- **me! BBCode is hostile:** escaped first, only tags written in `web/js/bbcode.js`, every
  attribute validated. Add a case to `test/bbcode.test.ts` with any new tag.
- **The launcher runs the app beside it**, by absolute path, never one from PATH. Anything
  started through `cmd` gets its line as written, with `&` and `^` escaped (`Instance.Command`).

## Tray launcher: Go, in `tools/launcher/`

What a package opens: `osu! local profiles.exe`, `.app`, or `osu-local-profiles`. It runs the
app with no console and keeps a tray (menu bar) icon, as a separate process.

- `npm run check` builds and runs it, so it needs Go on PATH; without Go those tests skip.
- Decisions go in `plan.go`, pure and tested for every OS from any machine.
- Icons are committed; `npm run build:icons` remakes them from `web/favicon.svg`.
- The macOS build (cgo) can't be compiled on Windows; CI's macOS runner is its only check.

## Docs

For roadmap work, search [`docs/roadmap.md`](docs/roadmap.md) for the entry; don't read it
whole. Update it only when the task changes its status. Read only the relevant sections of
[`docs/architecture.md`](docs/architecture.md).

The app is C#, in `dotnet/` (roadmap 5.82: ported from the Node app, which 1.33.0 replaced).
[`docs/csharp-port.md`](docs/csharp-port.md) has how it was ported, and the JavaScript
behaviour it keeps on purpose (*JavaScript in C#*).

Rank-curve refreshes and pp reworks are released by a daily job on the owner's VM
([`docs/automated-maintenance.md`](docs/automated-maintenance.md)). Its agent follows that page.

## Checks

Run both before every commit:

- `npm run check:port`: the app's tests (`dotnet/App.Tests`, xUnit).
- `npm run check`: typecheck plus the Node tests of everything else: the page's modules, the
  packaging, the tray launcher and the build scripts. Tests alone:
  `node --test "test/**/*.test.ts"` (the quoted glob is required).

`npm start` runs the app from this checkout on its `data/` (`start.bat` on Windows). The
scripts that check the app use its own code through `--dev` commands (`scripts/dev-app.mjs`,
`dotnet/App/DevCommands.cs`).

## pp: osu!'s own calculator, unless the player builds another

`tools/PpCalculator/` wraps the `ppy.osu.Game.Rulesets.*` NuGet packages. The app references
it and calls it in-process with its JSON requests (`dotnet/App/Calc/Official.cs`); built alone,
it is the separate helper the app is checked against.

- Hand it the replay file, never a reconstructed ScoreInfo. McOsu writes none, so hand it the
  stable replay the app built for the play (`data/mcosu/`, `Clients/Mcosu.cs`), with a custom
  rate or override as the request's `mods`. A score from its osu! link or entered by hand is the
  same: a replay built from its numbers (`BuiltReplays` in `ScoreEntry.cs`, `data/replays/`), priced and
  repriced here offline, never osu!'s pp re-fetched (roadmap 5.64). Built replays are never
  offered for download.
- No fallback calculator. No calculator means store no pp and say so.
- The only other calculators are ones the player builds on their own machine, never shipped: the
  same helper built from their osu! source (`dotnet/App/Calc/SourceHelper.cs`, roadmap 5.70), and
  rosu-pp's osu!standard reworks from 2014 to 2026 (`dotnet/App/Calc/RosuHelper.cs`,
  `tools/RosuCalculator/`, #66), which cargo fetches when they are built. Either prices the whole app,
  every score is recalculated on a switch, and it never stands in for the release when it fails.
  A rework prices osu!standard alone, through osu!'s own code (`Program.Respond`'s `rework`); taiko,
  catch and mania keep osu!'s pp, each score labelled by what priced it. A package never carries
  rosu-pp, built or not, only the wrapper's source.
- A package's app must answer every `scripts/pp-parity.mjs` request as the full helper does,
  or the build fails. Trimmed builds (partially trimmed, extra natives pruned) only through
  `buildCheckedApp`, which ships the trimmed app only when it answers every pp and API parity
  request as the untrimmed one does on that platform, and the untrimmed one otherwise (roadmap
  5.60). The plays are generated (`scripts/pp-parity-corpus.mjs`): never commit or upload real
  replays or beatmaps for it. Never put trim settings in a project file, and never full
  trimming (5.44).
- Every pp carries its osu! release version and breakdown, and the parts must match the pp
  beside them.
- `docs/reference-links.md` has links to osu-web, ppy/osu and the API docs.

## Design constraints

- `/api/profile` is cached until the database changes (`total_changes()` stamp).
- No API polling. Local detection only. Works with no credentials and no network. The owner's
  exceptions: new rank curves from data.ppy.sh, at most once a day and only when a newer dump may
  be out, behind `updateRankEstimates` (`docs/rank-self-update.md`, 2026-12-06); favourites missing
  their details, queued at each start and fetched one at a time (`FavoriteMetadataWorker`); and a
  linked profile's public osu! details, fetched when the profile page shows none or a copy over a
  day old (2026-12-19); and osu! API v2's performance rankings, once the player connects it with an
  OAuth application of their own (`Calc/OnlineRanks.cs`, 2026-12-24). All of osu! goes
  through `OsuWeb`'s one gate, a second apart.
- No scan-and-import at startup unless the profile asked for it. Importing past plays is
  explicit: pick a range and press Import (Check, the preview, is optional). A launch imports the gap it was closed for only with
  `importPlaysWhileClosed` on (off by default), never further back than the app last ran, and
  through `PlayTracker.RunBackfill` like any other import (roadmap 5.56).
- Every write goes through one queue (`PlayTracker`, `dotnet/App/Tracker/Tracker.cs`), and every
  database call holds the database's one lock.
- The live feed is SSE, and a browser allows 6 connections per origin. Only a visible tab may
  hold the stream open, or open tabs starve the page itself (`web/js/main.js`).

## UI text

Option descriptions and hints are short, plain and human: say what it does in one sentence, or
a couple of words ("Optional", "Installation locations"). No copywriting: no dashes for dramatic
pauses, no grandiose asides, no explaining the app's reasoning, no "always/never/nothing is
lost". Don't restate the label, and mention a default only when it helps ("On by default.").
Every language gets the same (`web/i18n/*.json`).

Hints the owner rewrote, before and after:

- "Each profile is a separate playstyle with its own scores, pp and level. Only the selected one
  records the plays you set." → "Plays are only recorded to the current profile." (now "Plays are
  recorded to every profile with Track ticked.")
- "Relax and Autopilot only. "As osu! scores them" is osu!'s own pp calculator … so switching is
  instant." → "Relax and Autopilot only."
- "Every profile, with its scores, pictures and me! images, as one .zip file. Restore it below, on
  this computer or another." → "Back up all profiles into one .zip file, can be restored below."
- "Off by default. Closing the app is how you stop tracking, so a launch normally brings in
  nothing …" → "Off by default. If enabled, each launch imports plays that were set while it was
  closed."

Some long hints were cut entirely rather than shortened.

## UI checks

`npm run ui` drives the **running app** (`http://localhost:7272/`, or a URL given as an
argument) in headless Chrome via CDP and asserts computed style. Start the app first, or it
fails.

`[hidden] { display: none !important; }` in `web/css/base.css` is global. Keep it.

## Git

Conventional Commits, scope optional: `feat:`, `fix:`, `docs:`, `chore:`, `test:`,
`refactor:`, `perf:`, `style:`. Releases are `chore: release vX.Y.Z`.

History is linear: rebase onto `main`, don't merge it into a branch.

## Attribution (applies only to work done for jonathant09)

When the commit author, PR author or acting GitHub account is jonathant09 or an agent which acts
for jonathant09:

- Don't add a "Co-Authored-By:" trailer naming any AI agent.
- Don't add "Generated with …" or similar agent attribution to commits, PRs or comments.

For anyone else, follow their own settings and leave attribution as it is.

## Key entry points

- `dotnet/App/Program.cs`: application startup (`Startup.cs` for what it runs once)
- `tools/launcher/main.go`: the tray launcher (`launcher.go` runs the app, `tray.go` the icon)
- `dotnet/App/Replays/Osr.cs`: legacy and lazer replay parser
- `dotnet/App/Clients/Mcosu.cs`: McOsu's scores.db, the replays built from it, and its mods
- `dotnet/App/Tracker/Tracker.cs`: the tracker and its one write queue; `Ingest.cs` a replay
- `dotnet/App/Calc/Official.cs`: osu!'s calculator, in-process, from `tools/PpCalculator/`
- `dotnet/App/Http/Server.cs`: HTTP API and static serving
- `scripts/package.mjs`: a release package, checked as it is built
