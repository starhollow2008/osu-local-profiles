# Plan: rank curves that update themselves

Status: built (2026-12-06), in the release after 1.38.1.

## The problem

The global rank estimate comes from four pp-to-rank curves, `dotnet/App/Calc/rank-tables/*.json`
(about 18 KB each, 73 KB in all), embedded in the app. data.ppy.sh publishes a new dump about
once a month, so today every month brings a release: the owner's maintenance job
(`docs/automated-maintenance.md`) downloads the dumps, rebuilds the curves and publishes a new
version, and every player downloads a ~36 MB zip to receive 73 KB of curve.

Two things are wrong with that:

- **It depends on the owner.** If the owner and the VM job stop, the curves freeze at the last
  release forever.
- **It costs players a full update a month** for a few kilobytes of data.

## The goal

Each install keeps its own curves current from data.ppy.sh, with nobody publishing anything,
for as long as data.ppy.sh keeps publishing in its current form. Offline, the app keeps working
exactly as now, with the newest curves it has.

pp reworks are out of scope: they change osu!'s calculator, which is compiled into the app, and
stay app releases (see *Not part of this* below).

## What the dumps hold, and why a few MB is enough

Each mode has two archives per dump, `<date>_performance_<mode>_random_10000.tar.bz2` and
`..._top_10000.tar.bz2`. Sizes for 2026_12_01:

| mode  | random  | top     |
| ----- | ------- | ------- |
| osu   | 1009 MB | 5354 MB |
| taiko | 196 MB  | 1200 MB |
| catch | 175 MB  | 1569 MB |
| mania | 421 MB  | 1880 MB |

Each archive is a tar of SQL table dumps, in name order. Measured in catch's random archive:

| table                          | uncompressed | compressed offset where it starts |
| ------------------------------ | ------------ | --------------------------------- |
| osu_beatmap_difficulty         | 65 MB        | 0.1 MB                            |
| osu_beatmap_difficulty_attribs | 66 MB        | 8.4 MB                            |
| osu_beatmap_failtimes          | 139 MB       | 20.9 MB                           |
| osu_beatmaps, osu_beatmapsets  | 101 MB       | 55.7 MB                           |
| osu_scores_fruits_high         | 78 MB        | 85.3 MB                           |
| osu_user_beatmap_playcount     | 171 MB       | 106.2 MB                          |
| **osu_user_stats_fruits**      | **1.6 MB**   | **141.6 MB** (of 175.4 MB)        |

The curve needs only the `osu_user_stats*` table: one row per player with `rank_score` (pp) and
`rank_score_index` (global rank). Everything else is scores, playcounts and beatmap data.

Two facts make it possible to fetch only that table:

1. **data.ppy.sh serves byte ranges** (`Accept-Ranges: bytes`; a ranged request answers 206 with
   exactly the bytes asked for).
2. **bzip2 compresses in independent blocks**, each about 900 KB of original data, starting with
   the 48-bit marker `0x314159265359` at any bit position. A block can be cut out, wrapped as a
   one-block stream (what `bzip2recover` does) and decompressed on its own.

So the app can download small slices, find the block where the stats table starts, and
download only the compressed bytes of that table.

**Measured (phase 1, 2026-12-06)**, with `--dev rank-dump`, every table byte-identical to a full
extraction:

| archive      | no hint | with last month's start |
| ------------ | ------- | ----------------------- |
| osu random   | 5.2 MB  | 3.9 MB                  |
| osu top      | 5.8 MB  | 4.5 MB                  |
| taiko random | 4.7 MB  | 2.8 MB                  |
| taiko top    | 5.3 MB  | 4.2 MB                  |
| catch random | 3.9 MB  | 2.8 MB                  |
| catch top    | 4.4 MB  | 4.4 MB                  |
| mania random | 4.4 MB  | 3.0 MB                  |
| mania top    | 5.0 MB  | 4.8 MB                  |
| **all**      | 38.6 MB | **30.4 MB**             |

About 7-8 MB a month per mode played; all four modes cost less than one app update (~36 MB).
Most of it is the search's probes, not the table. The table's start moved at most 1.5% of an
archive between November and December, so last month's start is a good first guess.

data.ppy.sh now and then answers a range request with the whole file (200) instead; asked again,
it answers the range. That response's body is never read, and the request is retried.

## Design

### 1. Finding the table (`RankDumpReader`)

Per archive:

1. `HEAD` for its length.
2. **Probe**: fetch a slice (about 1.5 MB) at an offset, find the first two block markers in it,
   cut out the block between them, decompress it. The text says which table that point is in:
   mysqldump writes `INSERT INTO \`<table>\`` at the start of every statement, and a tar header
   carries the next file's name.
3. **Search**: tables are in name order, so binary search on the offset until a probe lands in,
   or just before, the stats table. Then walk forward block by block from there, decompressing,
   until the tar header for `<table>.sql` and the end of that entry (its size is in the header)
   are both seen.
4. Hand the table's SQL to the existing parser logic.

A false marker (the 48-bit pattern occurring by chance inside compressed data) fails to decode
and is skipped. A block's own CRC is checked by the decoder.

Decoder: SharpCompress's `BZip2Stream` (MIT), already in the app through osu!'s packages and
already credited in `THIRD-PARTY-NOTICES.md`. No new dependency.

### 2. Building the curve (`RankCurveBuilder`)

A C# port of what `scripts/build-rank-table.mjs` does after it has the SQL: `columnsOf`, the
`rows` state machine, `pairsFrom`, `rankedByPp` (with its drift check), `monotonic`, `thin`,
`buildCurve`, and the same output shape (`RankTable`). The top 1,000 stay exact, one point per
player, exactly as now.

**Parity**: the port must produce byte-identical JSON to the script for the same SQL. A test
builds a curve from a small SQL fixture through both.

### 3. When it runs

- A check at most once a day, only when a played mode's curve is 25 days old or more (dumps
  come about monthly), first 3 minutes after the start, in the background.
- Only the modes some profile has a score in. A mode never played has no rank to estimate.
- It reads `https://data.ppy.sh/`'s index for the newest `<date>_performance_osu_random_10000`,
  as `latestDump()` does. Nothing newer: done until tomorrow.
- A newer dump: build all four modes, one archive at a time, never in parallel, with a pause
  between requests so it is gentle on data.ppy.sh.
- A failure (offline, data.ppy.sh down, a table renamed, a check failing) leaves the curves as
  they were, is logged, and is tried again the next day. The page already says which month's data
  an estimate is from, which is where a stale curve shows.
- A setting, **Update global rank estimates** (Settings -> System, beside update checks), on by
  default. Off means no request to data.ppy.sh, ever.

### 4. Storing and using a curve

- Stored in the database (`kv`, key `rankTable:<mode>`), written through the one write queue
  (`PlayTracker`). In the database rather than as files because `/api/profile` is cached until
  the database changes: a new curve then refreshes every page by itself, and backups carry it.
- `Ranks.Table` uses whichever is newer, the stored one or the embedded one, by dump date. A
  new release's embedded curves win over older stored ones, and the reverse.
- Every built curve must pass the checks the maintenance job does today before it is stored:
  names the expected dump, `exact` 1000, about as many points as the embedded curve (within
  half to double), rank never rising as pp rises, its last point #1. A curve that fails is
  thrown away and the failure logged.

### 5. What changes around it

- **The page** already says which dump an estimate is from (`rank.estimatedFrom`); no change
  needed beyond it now moving on its own.
- **The maintenance job** stops releasing for a rank refresh alone. It keeps committing new
  curves to `main` (so a new install starts near-current), and they ship with the next release
  that happens for another reason. `docs/automated-maintenance.md` updated to match, with a new
  result, `merged`, which the VM's installed `run.sh` only accepts once it is redeployed.
- **The README's** "Global rank estimate" line becomes "updated automatically from
  data.ppy.sh". The owner edits the README, so this is a suggestion to them.
- **AGENTS.md's** design constraint "No API polling" gains its one exception, which the owner
  approved on 2026-12-06: the monthly data.ppy.sh check above, behind its setting.
- `scripts/build-rank-table.mjs` stays, for the maintenance job and as the reference the C# port
  is tested against.

## Phases

1. **Prototype and measure** (this first): a dev command, `--dev rank-dump <date> <mode>
   <random|top>`, that finds and fetches the stats table with ranged requests and prints how many
   bytes it downloaded. Run on all eight December archives. If the total is more than about
   50 MB, stop and rethink before going further.
2. **Curve builder port**, with the parity test against the script.
3. **Storage and lookup**: `kv` tables, `Ranks.Table` choosing the newer, cache stamp moving.
4. **The scheduled check**, its setting (all 16 languages), its failure handling.
5. **Docs**: architecture, maintenance job, AGENTS.md exception, this plan's status.
6. **Release**: a normal release carries it; from then on the maintenance job's rank releases
   stop.

## Risks

- **data.ppy.sh changes format**: renamed tables (catch is already `fruits`), a new column
  order, a different compression. Columns are found by name, as the script does; anything else
  fails the checks, keeps the old curves, and is what the maintenance job (or the owner) would
  have to fix in a release anyway.
- **data.ppy.sh stops publishing or blocks ranged requests**: curves freeze at the last good
  one, which is today's behaviour after the owner stops.
- **Load on data.ppy.sh**: a few MB a month per install, at most once a month, spread over the
  day. Far less than one person downloading one archive.
- **SharpCompress leaves osu!'s dependencies**: the build fails at that release, and the decoder
  becomes a direct reference then.
- **Trimming**: the trimmed app keeps what it uses; the package check starts it, and a test that
  decodes a real bzip2 block runs against the published app as part of phase 1's dev command.

## Not part of this

**pp reworks.** osu!'s calculator is compiled into the app from its NuGet packages, trimmed and
checked against the full calculator, and osu! moves to newer .NET versions a self-contained app
can't load. Reworks come 2-3 times a year and stay releases. If the owner is gone, "build from
osu! source" (`dotnet/App/Calc/SourceHelper.cs`) already lets a player with the .NET SDK price
with a newer osu!; offering that when NuGet has a newer osu! is a possible follow-up.
