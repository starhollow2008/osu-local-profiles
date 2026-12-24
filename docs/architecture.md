# Architecture

Why the code is the way it is. Each section records what was measured or decided, so the next
change doesn't undo it by accident. Roadmap numbers (5.xx) point to the fuller history in
`docs/roadmap.md`.

The app is C# in `dotnet/App/` since 1.33.0 (roadmap 5.82), ported from a Node app whose reasons
these are. A function named here in camelCase is the Node one, which the C# mostly keeps under
the same name in PascalCase; the scripts' and the Go launcher's are their own.

## osu! files

Verified against a corpus of about 2,400 real replays.

**lazer appends its own block to every `.osr`.** After the replay frames come an `int64` online
score id, an `int32` length, and LZMA-compressed JSON (`LegacyReplaySoloScoreInfo`) holding the
real mods, statistics and rank. The legacy header alone reports rank F for plays that ranked A,
which is why `osu-parsers` isn't used. lazer replays have version 30000001 or higher; stable
replays have no block. About a third of a typical lazer store is stable-format imports.

**lazer's accuracy isn't stable's formula.** It counts slider tails (150) and large ticks (30):
`sum(statistics × value) / sum(maximum_statistics × value)`, with the values in `HIT_VALUES`
(`dotnet/App/Calc/Grade.cs`).

**lazer stores files by SHA-256, not by beatmap MD5.** A score names its beatmap by MD5, so the
app builds an MD5 index in `osu_files` (`dotnet/App/Clients/Beatmaps.cs`) by reading every file in the
store once: about 63k files, 9s warm and 140s cold. Entries never change, so they're never re-read.
Stable's `Songs` is filtered by the `.osu` extension instead.

**The index runs beside the app, never before it.** `indexBeatmapFiles` works in 25ms slices and
commits before every pause. The connection is shared, and a transaction held across a pause would
swallow other writes. `Tracker.indexBeatmaps` puts it at the head of the ingest queue before the
watchers start, so no play resolves against a half-built index (roadmap 5.25).

**`online.db`** is a plain SQLite file lazer ships: `osu_beatmaps(beatmap_id, beatmapset_id,
checksum, approved, ...)`, about 234k rows, with `checksum` as the beatmap MD5. It's opened
read-only and may not exist on any platform. A second table, `osu_beatmapsets`, has submit and
ranked dates for ranked, approved and loved sets only.

**Never hold `online.db` open.** lazer refreshes it in place with an exclusive `File.OpenWrite`,
which fails on Windows while another process has it open (measured). `BeatmapResolver.fromOnline`
opens it per lookup, and `onlineBeatmaps` once per batch. A map ranked after the snapshot has no
status until lazer refreshes the file, so `refreshBeatmapStatuses` re-reads every played beatmap
when the file's mtime changes (`onlineDbStamp` in `kv`) and updates `map_status` and `ranked`. No
pp recalculation is needed: pp exists for every play regardless of status.

**A `.osu` section ends at the next line beginning with `[`**, never at the next `[`
(`osuSection`). `[` is ordinary inside values: mappers like `cRyo[iceeicee]`, artists tagged
`[CV. …]`, audio files named `[HD] …`. The old rule lost or corrupted 327 of 12,811 beatmap names
and filed 23 beatmaps under the wrong mode (roadmap 5.45).

## pp: osu!'s own code

`tools/PpCalculator/Program.cs` references the official `ppy.osu.Game.Rulesets.*` NuGet packages.
The app references that project and calls it in-process with JSON requests
(`dotnet/App/Calc/Official.cs`); built alone it is the pp helper, a separate process answering the
same requests one a line, which the app is checked against. "The helper" below is either.

**Hand the helper the replay file, not a reconstructed ScoreInfo.** `LegacyScoreDecoder` sets
`IsLegacyScore` from the replay version, adds the Classic mod to legacy scores (which selects
classic slider accuracy and legacy miss estimation), fills `MaximumStatistics` and reads lazer's
block. McOsu keeps no replay, so the app builds one (see McOsu below).

**The difficulty calculator is Relax-aware.** The same RX replay is 6.26★/110.93pp as played and
7.83★/238.54pp with the mod removed. Both are stored at ingest (`pp`/`stars` and
`pp_nomod`/`stars_nomod`), and `unrankedModPp` picks one.

**pp is calculated for every score, not just ranked ones.** Whether a score counts is decided at
query time (`dotnet/App/Calc/Eligibility.cs`), never stored. `scores` holds facts (`map_status`,
`mods_ranked`, `mods_countable`, both pp values), and `countsSql()` turns settings into the
predicate. There's one definition of "counts"; never write `ranked = 1` in a new query.

**Which mods are ranked is osu!'s answer.** `rankedByOsu` asks the helper (`"type": "ranked"`),
which builds osu!'s own mod objects and reads `Mod.Ranked`. It differs by ruleset (MR is ranked
only in mania, HR everywhere but mania), by setting (a speed change unranks DT, a pitch change
doesn't) and between releases. A hand-kept list missed AL, SG, TC, BL, NS, AC, MU, SW, CO, FI and
4K-9K, and counted CL chosen on lazer. `scores.mods_ranked_by` holds the release that answered;
NULL means unranked and stale until a recompute. The Classic mod the decoder adds to stable plays
isn't part of the question.

**Removing a score is a hide, never a DELETE.** The replay is still on disk, and a deleted row
would come back as a new play the next time the file is noticed. `scores.hidden_at` is set
instead, and `visibleSql()` filters it from every query. A removed score leaves the play count and
level bar too.

**Deleting a removed score for good keeps its key.** The row goes, but its `dedupe_key` is written
to `deleted_scores` first, and ingest and Import scores refuse any key listed there
(`wasDeleted`). Never delete a score row any other way.

**Every pp value carries its osu! release.** The helper reports the `ppy.osu.Game` version on its
ready line and on every answer, with a `breakdown`. Both are stored (`scores.pp_version`,
`pp_parts`, `pp_nomod_parts`), and the parts must belong to the pp beside them.

**No fallback calculator.** `rosu-pp` was removed on purpose: reimplementations lag osu!'s
reworks. When the helper is down, no pp is stored and the app says so. The only other calculator
is the same helper built from the player's own osu! source (below), which replaces the release
for the whole app and never stands in for it.

**The app ships trimmed only when proven identical, on each platform, for each build** (roadmap
5.60, docs/csharp-port.md phase 7). Full `PublishTrimmed` (113MB to 36MB) breaks inside osu!'s own
graph (5.44). The trimmed app is `TrimMode=partial`, which trims only .NET's own libraries, plus
the natives in `SLIM_PRUNE_NATIVES`: 70MB against 149MB on Windows. `buildCheckedApp` first checks
the untrimmed app against the full helper, and fails the build on any difference, then the trimmed
app against the untrimmed one, with `scripts/pp-parity.mjs` over generated plays (`scripts/pp-parity-corpus.mjs`): beatmaps for all
four rulesets built to reach every slider curve, BPM change, spinner, drumroll, juice stream and
hold, with stable, lazer and McOsu replays, every mod per ruleset, the ranked-mods question and
ten error paths, and then `scripts/api-parity.mjs` on data the untrimmed app made by importing
them. About 1,800 pp requests in under 30 seconds, the same on every machine, with nothing
private and nothing to download; the app's own requests are built by its own code
(`--dev pp-requests`). A fully trimmed build fails it. The trimmed app ships only if every answer
matches; otherwise the untrimmed one ships with the reason. CI's `package-native` job builds it on
all four platforms on every push. `--live` adds this machine's own replays. Only compare a
platform's builds with each other. Unseeded Random and Target Practice are never sent, since osu! prices them
differently on every run.

**After a pp rework,** bump the package versions in `PpCalculator.csproj`: the app and the helper
both build from it. Installs reprice themselves (below).

**pp from the player's own osu! source** (roadmap 5.70; `dotnet/App/Calc/SourceHelper.cs`,
`dotnet/App/PpSource.cs`). The same `Program.cs` is built against a clone of ppy/osu: a generated
project in `data/pp-source/project/` with `ProjectReference`s to the clone's `osu.Game` and
rulesets in place of the NuGet packages (what osu-tools' UseLocalOsu does), published
framework-dependent for this machine into `data/pp-source/<version>/` and pruned by the shipped
helper's own lists (`scripts/build-pp-helper.mjs`). It's 49MB, where unpruned it was 649MB twice
over. It needs the .NET SDK, which anyone building osu! has. A source build reports osu!'s
placeholder `0.0.0`, so its version is `source <commit>` plus `+<hash>` of every change git sees
(`git diff HEAD --binary` and untracked files): an uncommitted formula edit must change the
label, or recalculation wouldn't notice it. `config.ppSource` names the folder only once its
helper has started. `Tracker.switchCalculator` swaps between ingests and reprices every score with
a replay (not only `outdatedPpSql`'s: a custom-mod play the release couldn't price is exactly one
to reprice). A build or start that fails changes nothing, and at launch a configured source with
no working helper means no calculator (`startupCalculator`), never the release.

**A source helper is rebuilt when this app's `Program.cs` changes.** It answers only what the
`Program.cs` it was built from knew, and an update never touches `data/pp-source/`, so a helper
built before a request was added (the pp calculator's `judgements`, and its slider ends and ticks)
quietly can't answer it. `helper.json` records `program`, a hash of that file
(`SourceHelper.ProgramStamp`, line endings aside). One without it, or with another, is outdated:
Settings says so and Rebuild builds it again, though the source's version is unchanged
(`SourceHelper.IsCurrent`). The running helper can't be replaced in place, so the rebuild keeps its
staging folder's name. Until then it still prices every score; only what it can't answer is missing.

**`Program.cs` is written for current osu!; older source gets exceptions, not a different base.**
Something it uses that older osu! lacks goes in `SourceHelper.SourceFeatures`: a constant, and the
file and the texts, any one of which shows a source has it or needs no stand-in. A source without
it is built with that constant defined, and `Program.cs` leaves the use out under `#if !<constant>`,
answering without it or as that osu! did: before osu! 2025.804.0 the `difficulty` request's
`settings` are worked out as song select did from 2023.1218.0 (`SongSelectSettings`, issue #36),
and are empty before that. The release never defines one, so its build
is unchanged. Not reflection: a call by name isn't checked by the compiler and a trimmed build can
lose it. A clone from before osu! moved to .NET 10 pins SDK 8 in its global.json, which can't build
the helper, so that one is built from the project's folder instead (`SourceHelper.BuildDirectory`).
Checked by hand against ppy/osu `bea61d2` (December 2024): `scripts/pp-parity.mjs` against the
release, where every request is answered, with the same fields.

**A new calculator reprices what the old one priced, once, on its first launch.**
`Tracker.recalculateAfterUpdate` runs after the index and catch-up (an unindexed beatmap prices as
missing). It picks `outdatedPpSql` across every profile, hidden scores included, and runs once per
release (`kv` `pp_recalculated_for`, written when it finishes): a score whose replay is gone stays
on the old release rather than being retried and announced every launch. It's queued
`RECALCULATE_BATCH` scores at a time, so a live play waits seconds, not minutes. Settings'
Recalculate every score is the same run over every score. Progress goes to every page as tracker
events, since nobody pressed a button for the automatic one.

## Incomplete plays: over half of plays leave no replay

**osu! counts plays it never keeps.** `SubmittingPlayer.submitScore` submits on a fail, a quit or
a retry, with no minimum object count. It needs a token, at least one non-miss judgement, and a
total above zero. Quitting before hitting anything is the only discard
(`No hits registered, skipping score submission`).

**lazer keeps a score only for a map played to the end.** `Player.prepareAndImportScoreAsync`
imports when the map was completed and passed, or when the fail screen's Save replay is pressed.
A solo fail, a quit or a retry writes nothing. Measured: 54 plays started, 45 counted by osu!, 19
replays written.

**Every rank-F replay is multiplayer.** `MultiplayerPlayer.PerformFail` suppresses failing, so the
map plays to the end and imports normally. All 22 F replays in the corpus judged 100% of their
hit objects.

**Incomplete plays come from lazer's logs**, `<lazer>/logs/<session>.runtime.log` and
`.network.log`. `Score submission completed!` means osu! accepted the play, so the play count
agrees with the website by construction. A pass shows as the screen stack logging
`suspended <Player> (waiting on <...>ResultsScreen)`; on the test session that fired 19 times
against 19 replays. Log timestamps are UTC. The beatmap id is in the network log's submission
`PUT`, joined to the runtime log by token. Multiplayer submits through `/rooms/...` and resolves to
no id, but always writes a replay anyway.

**`incomplete_plays` rows are never in `scores`.** An abandoned play has no accuracy, combo, mods,
pp or score, and a row of zeroes in `scores` corrupts weighted accuracy, grade counts, ranked
score, the level bar and medals. Counting them isn't optional, since osu! counts them;
`showIncompleteInRecent` (`yes`, `collapse`, `no`) only controls listing. `hitsPerPlay` divides by
scored plays only.

**Every figure that reads unfinished plays goes through `incompleteSql(e)`**: play count, monthly
play counts, Most Played, Recent Plays, Total Play Time and modes with plays.

**They can be removed like a score.** `setIncompleteHidden` sets `incomplete_plays.hidden_at`,
which `incompleteSql` excludes. A collapsed Recent Plays row carries every attempt's id
(`IncompletePlay.ids`), and Removed scores folds them back by shared `hidden_at`. Deleting one for
good writes `incomplete:<dedupe_key>` to `deleted_scores` (`deletedIncompleteKey`), prefixed so it
can never match a replay's key.

**Offline or signed out, osu! counts nothing, but lazer still logs it** (roadmap 5.45). With no
token, `SubmittingPlayer.submitScore` logs `No token, skipping score submission` just before the
gameplay screen exits. That line against a `SoloPlayer#N` screen that didn't reach results is an
*unsubmitted attempt*. It's never inferred from a token merely being absent; a screen that had a
token is never one; `ReplayPlayer`, the skin editor's `EndlessPlayer` and multiplayer screens
never are. These are stored in `incomplete_plays` with `unsubmitted = 1`, keyed
`unsubmitted:<log session>:<screen>:<entered>` (screen numbers repeat within a day). They're
**always recorded**, because the log is only followed live, and **counted only through
`incompleteSql(e)`** when the profile's `countUnsubmittedAttempts` is on (the default, at the
user's call: osu! never received them, so counting them contradicts nothing osu! shows).

An attempt has no beatmap id, so it's matched by the log's `Game-wide working beatmap updated to`
name against `osu_files.name`, which is lazer's own `Artist - Title (Creator) [Version]` built
from each `.osu`, unique matches only. On 20 real logs it matched 59 of 59 attempts, with no
`online.db` needed.

**Import scores reads the logs too** (`dotnet/App/Tracker/Incomplete.cs`). Counted unfinished plays
and unsubmitted attempts are separate sources beside replays, and preview and import share
`checkIncompletePlay`/`checkUnsubmittedAttempt`, so the preview's numbers are the import's.

**osu!stable's unfinished plays aren't in any file** (measured on `b20260711.1`, roadmap 5.12). Its
logs say nothing about plays. The only trace is a per-beatmap "last played" time in `osu!.db`,
which can't count retries or tell a fail from a pass. Don't build a play counter on it.

**So they are read from the game while it runs** (`dotnet/App/Clients/Stable/`, ported from
[tosu](https://github.com/tosuapp/tosu), LGPL-3.0). `StableReader` finds tosu's patterns in
osu!stable's memory once it has started and follows tosu's pointers to the screen, the selected
beatmap (MD5, ids, ranked status), the play (mods, judgements, health) and the retry count; it only
reads. `StableSession` turns those frames into attempts that ended anywhere but a results screen (a
quit, a retry, a solo fail) or whose health ran out without No Fail (a multiplayer fail, which plays
on to the results with no replay), never a watched replay or one with nothing judged.
`Tracker/StableWatcher.cs` reads a few times a second on its own thread, only a 32-bit `osu!.exe`
(lazer's is 64-bit), and gives up on a process whose patterns never turn up: an osu! version tosu's
patterns don't match, said in Settings -> Tracking until osu! starts again. Attempts go through
`Incomplete.IngestStablePlay` like neki's, under a name that must be one of the profile's (spectating
is someone else's). Windows only: Linux's `/proc/<pid>/mem` needs ptrace rights a normal user lacks.
`readStableMemory` in config.json turns it off; on by default.

**Slider breaks are counted as the play happens**, since no replay records them. While a play is on,
the watcher reads ten times a second. A combo that fell with no new miss is tosu's slider break, but
here it counts only once the combo climbs again before any miss (or the play ends first): a slider
missed outright drops the combo at its head and is judged a miss at its end, which tosu's rule counts
as both. Two within one read count once. An osu! play that reaches the results is reported
(`StablePass`) with its numbers as its replay records them (MD5, score, max combo, 300/100/50/miss).
`Tracker/SliderBreaks.cs` joins the two whichever comes first: written straight to the score if its
replay is tracked already, otherwise kept an hour for `Ingest` to take. `scores.slider_breaks` is
NULL on any score that wasn't read live, which the page shows as no figure rather than 0. lazer has no
slider breaks to read: it records each missed slider tick, which its score already shows as
"slider tick" out of the map's total.

## Whose replay is it?

**osu! keeps the replays you watch in the same folders as the ones you set.** Stable caches a
downloaded replay in `Data/r`; lazer imports one into its store. Only the name inside tells them
apart. On one machine, 88 of 2,499 replays belonged to 62 other players, and a profile read
16,109pp because its top play was mrekk's 1,857pp Crystalia.

**Everything fails towards yours.** A wrongly tracked play can be seen and removed; a wrongly
refused one is gone. So `ownsPlay` refuses only on positive evidence, and these are always yours:

- **No name at all.** osu!stable writes an empty name for a play made signed out.
- **lazer's `Guest`**, its name for the local user when not signed in.
- **A name you used to have.** Stable replays carry no user id, only the name current when the
  play was set, so without osu!'s `previous_usernames` every pre-rename play looks like a
  stranger's.
- **A play osu! never accepted, written as it was played.** Stable's username is a line in a
  config file, so an offline play can carry any name, even a real player's. A replay downloaded from
  a leaderboard always has a score id (osu-web writes `legacy_best_id`; stable before 2014-07-21
  wrote it in 32 bits, which `parseReplay` reads). Measured: all 91 replays by other players had an
  id, and 258 of the owner's did not. But no id is not proof on its own: stable writes a play to
  `Data/r` as it ends, before osu! gives it one, and players share those files. So a replay with no
  id under a stranger's name counts as yours only if its file was written within
  `WRITTEN_AS_PLAYED_MS` (a day) of its play (`wasWrittenLater`: the arrival time live, the file's
  mtime otherwise). One imported into lazer years after its play is judged by its name (roadmap
  5.75, issue #4). McOsu's and built replays are exempt: this app writes them whenever it builds them.
- **A name listed as yours** (`Settings.ownNames`, added under the filter's Player names, and the
  names ticked there): a private server's, which osu! can't confirm. Listed names join an owner already known and never make one alone, or they'd
  turn away the signed-in account's plays.
- **A play set just now** (`setJustNow`). A replay arriving while tracking, set within
  `JUST_SET_MS` (5 minutes) before it arrived, was set here, whatever name it carries; a
  downloaded one carries the time it was set on osu!. After a rename osu! can remember the old
  sign-in name while every replay says the new one, and this alone keeps those plays. Live only.
  A differing lazer `user_id` still outweighs it.
- **Not knowing.** An identity nothing could establish never refuses anything.

**Who am I?** (`resolveIdentity`): whoever osu! says is signed in here (lazer's `game.ini` and
stable's `osu!.*.cfg`, both `Username`, via `detectLocalSessions`; both, if the clients are signed
in as different accounts). Failing that, the name behind at least 80% of the profile's own tracked
plays, over at least 10. Failing that, nobody, and nothing is refused. A lazer replay's `user_id`
settles it outright and survives renames; stable records none.

**A linked account isn't ownership.** Import from osu! lets a profile borrow a name, avatar and
banner, often someone else's. When the link decided ownership, a profile linked to another account
refused the real player's every submitted play while keeping their fails. Now a link counts only
when its name or a previous name matches a signed-in name. It then adds osu!'s previous usernames,
and its id only when every signed-in client is that account.

**"It's me"** on a play refused as another player's asks osu!, once on the press, whether that
name and the profile's are one account (`confirmSameAccount`). On a yes, the account's every name
goes into `accountNames`, which joins the profile's names only while one of them is signed in.
Plays refused under those names are then judged again by the ordinary ingest
(`Tracker.retrackOwnNames`), filter included; Track anyway stays the only way past the filter.
osu! being unreachable is an error, never a "not you".

`scores.player_name` and `player_id` record who set each play at ingest, so nothing later has to
reopen a replay that may be gone.

**The score id is read from wherever the replay keeps it.** lazer writes `0` in the legacy header
and the real id in its own block. `online_score_id` stores whichever is real.

**Removing ones already tracked** ran once per profile (`kv` `foreignScoresSwept:<id>`), only on a
linked account that's the one signed in and whose previous names were actually fetched
(`linkedNamesKnown`: an empty list can't be told from one nobody asked for). Every removal is a
hide, listed under Removed scores and reversible, which is what makes doing it unprompted
defensible.

## Importing an osu! account's own scores

A best performance may have been set years ago on another PC, on a map never installed here.
Nothing local can find it, but osu! has it.

**No credentials.** `/users/{id}/scores/best` and `/scores/pinned` answer JSON to anyone, like
`/beatmapsets/favourite`, paged with `?mode=&limit=100&offset=N` until a page comes back empty.
osu! keeps 200 best performances per ruleset, not the 100 its page shows.

**Stored with osu!'s pp, then priced here** (roadmap 5.64). The import stores osu!'s figure first
(`pp_source` `osu-web`), then builds each score into a replay from what osu! sent and puts that in
its row's place (`convertImportedScores`). From then on it's priced like any other score, so a
rework never leaves imported scores on old numbers. A score whose beatmap isn't installed keeps
osu!'s figures (which recompute leaves alone, `imported_at IS NOT NULL`) until the beatmap is
downloaded, after an import or on Recalculate every score, or installed.

**Star rating is stored only when the mods can't have changed it** (`RATING_NEUTRAL_MODS`). osu!
sends the unmodded rating, so an HR or DT play stores none rather than a wrong one.

### Deduplication

The same play can arrive from osu!'s record and from its replay, and the two share no key: a
replay knows its hash, osu! knows its score id. So both go through `findExistingScore`
(`dotnet/App/Tracker/OnlineImport.cs`):

1. **An online id**, which is conclusive. lazer and stable number scores differently, an imported
   row keeps both (`online_score_id`, `legacy_score_id`), and a replay carries whichever its client
   used, so ids are matched as a set against both columns. Stable's `0` isn't an id.
2. **The play itself**, for a stable replay from before 2014 with no id: same beatmap MD5, same
   total on some scale, same max combo, within 5 minutes. An imported row stores `total_score` on
   the scale its replay would carry, which is what makes the exact match possible.

**The best record of a play wins, in place.** `findExistingScore` reports how good the existing
row is (`RecordKind`: `osu` figures, a `built` replay, a `replay` osu! wrote), and a better one
replaces it with the same row id, pin and removal kept, and `imported_at` cleared. An equal or
worse record leaves it alone. A re-import only updates rows still on osu!'s figures, since osu!
reworks pp and re-ranks beatmaps.

**Replays are looked for right after an import** (`Tracker.attachLocalReplays`,
`dotnet/App/Tracker/Backfill.cs`). An import from osu! and a score link search every install's replay
folder for the replays of the plays they brought in, and ingest each one found in its row's place.
Only for rows with no replay osu! wrote (never one entered by hand), and only their own replays,
never "everything in the range". No filter or owner check, since the play is already in the
profile. Files older than the oldest wanted play are skipped by mtime, the rest are read a header
at a time, and only replays on a wanted beatmap are inflated.

### Borrowed bonus pp

osu! awards bonus pp for how many ranked beatmaps an account has ever played, so a profile holding
200 imported scores would land hundreds of pp short. The import records osu!'s own total
(`imported_standing`) and stores the shortfall: osu!'s total minus the weighted sum over
`TOP_PLAY_LIMIT` of the same scores. Measured: 7,380.07 − 6,931.85 = 448.22, landing the profile on
7,380.07 exactly. `computeStats` takes `max(earned, borrowed)`, so real plays take over gradually
with no backwards jump. A reset clears it. On a long-played account it may never be superseded,
which is right: `bonusPp` tops out at 413.894, while the borrowed figure also carries the tail past
the hundredth play.

## Live tracking starts at the launch

**A play set while the app was closed is never tracked when it opens.** Closing the app is how
people stop tracking (another playstyle, a warm-up, someone else on the keyboard), and catching up
at the next launch would overrule that irreversibly.

Each selected profile ingests live plays against its own `max(profile.trackingSince, liveSince)`,
with `liveSince` set by `start()`. `kv.trackingProfileIds` stores that selection; older databases
default to the active profile. The active profile is always in it: Track only adds others.
Replays, lazer's unfinished plays and unsubmitted attempts are judged separately for each
profile's filter and player identity; a replay is read and priced once (`SharedReplay`) whatever
the number of profiles. A switch tracks only the newly active profile, and the page warns when
that drops others. Import scores and the launch catch-up fill every selected profile, and report
the active one's counts. A play before a target's cutoff is `skipped: 'too-old'`. Toggling tracking off and on re-arms it. Each watcher also starts at "now"
on its own, but that's two promises in two files that an unrelated change could weaken; the cutoff
makes the promise once.

Import scores supplies its own `since` and is unaffected. `TrackerOptions.liveSince` exists
only for tests; nothing in the app passes it. The startup banner states the rule every launch.

### Catching up on the gap, when the profile asks

`importPlaysWhileClosed` (per profile, off by default) makes a launch import what was played while
the app was shut. It doesn't weaken the cutoff: `Tracker.catchUp` calls `Tracker.backfill`, so it's
an import with an import's filter, dedupe and owner check.

The gap is `[kv.lastRunAt, now]`, floored at the profile's `trackingSince` (`catchUpSince`).
`lastRunAt` is written at startup, at shutdown and on a 30-minute heartbeat. The heartbeat is slow
because every write resets `/api/profile`'s cache, and slowness is safe: a stamp left by a crash is
older than the real shutdown, so the next launch scans a little further back and dedupe turns away
the overlap. No stamp (a first launch) means no catch-up. It covers every source, and is announced
through the `caught-up` SSE event and a toast.

## Play tracking filter

Decides whether a play is **written**. A declined play is never a row of `scores` or
`incomplete_plays`; it's recorded in `declined_plays`, which no figure reads.

- Off by default, and switching it on narrows nothing, since every criterion starts widest.
  `filterNarrows` is separate from `enabled`.
- A fact the filter doesn't have never rejects a play. A quit or fail has no mods or star rating,
  so those two criteria don't judge it.
- A declined play is announced: a log line, an SSE `filtered` event, a toast naming the criterion,
  a count in `/api/state`, and a row in `declined_plays`.
- Nine criteria, matched against the replay, the `.osu` and `online.db`. The same answer at live
  ingest and in Import scores, unless that import is told otherwise: its checkbox (ticked by
  default, re-ticked every time the dialog opens) can run one import against
  `defaultTrackingFilter()`, which permits everything. `applyFilter` is absent-means-true on the API.
  Preview and import get the same answer.
- A re-ingest (`--dev ingest ... plain`) must not pass a filter.
- **Date added is the file's creation time, never mtime.** lazer imports keep mtimes from 2019-2021
  and were created in 2025; mtime is the beatmap's own age. With no creation time, mtime stands in.
- Star rating and length are judged as played, mods included. Beatmap dates and length are filled
  lazily on `beatmaps`: NULL is never looked up, 0 is looked up and unknowable. Tags and Source
  are filled the same way (`''` for none).

### Player names

Which names a play may be set under (roadmap 5.84): `TrackingFilter.Names`, null for every name,
and `NoName` for plays with none. A play goes by its name and, when lazer's `user_id` is the
signed-in account's, by that account's names too (`Players.FilterNames`), so a rename doesn't
break it. **No name** (`TrackingFilter.IsNoName`) is empty or `Guest`: stable and neomod signed
out, neki's and neomod's Guest, and lazer's.

- **The list is found, not stored** (`Players.Found`, `/api/identity` `names`): signed-in names,
  names on visible scores and on plays the filter turned away, the names added, and the names
  ticked. Another player's refused replays are left out.
- **Names added are `Settings.ownNames`**, edited only here (they were "Your other names" in Other
  settings and Import scores). Their controls stay live with the filter off, since they decide
  ownership too. Names added and ticked join an owner already known (`Players.Resolve`).
- **Nothing comes back by itself.** Saving names no longer re-judges declined plays
  (`RetrackOwnNames` runs only for "It's me"); Import scores judges every replay again, which
  brings back plays under a name ticked since.
- **lazer's unfinished plays have no name**, so the criterion never judges them. neki's carry
  `neki.recent.json`'s `profile` (`Recording.Player`), judged like a replay's.

### Beatmap rules

The filter's first criterion (roadmap 5.74): a play is tracked if its beatmap matches **any**
rule, and a rule matches when **all** its conditions do. A condition is a field, a test
(*contains*, *is*, *doesn't contain*) and one or more values, any of which will do. Every test
ignores case; values are stored as typed. `rulesMatch` in `dotnet/App/Settings/TrackingFilter.cs` is the only
definition.

- **Mapper** is osu!'s own record of who mapped that difficulty: `online.db`'s `beatmap_owners`,
  read fresh per play through `BeatmapResolver.beatmapMappers` (well under a millisecond). It
  includes guest difficulties and collabs, and names each account by its current name, since owners
  are recorded by user id: a difficulty mapped as Froslass reads as Blue Dragon. Only ranked,
  approved and loved sets have a record, and only with osu!lazer. Without one, Mapper falls back to
  the set owner (`Creator`), or the name as a whole word in the difficulty name or as a whole tag
  (`mapperMatches`). Measured on this machine: 294 guest difficulties, 100 naming the guest in the
  difficulty name, 176 in the tags, 114 in neither.
- **Beatmap set owner** is the `.osu` file's `Creator`, which is all the old keywords box knew as
  "the mapper": it names the set's host on every difficulty, guest difficulties included.
- **Any field** is the artist, title, difficulty name and set owner joined with spaces, exactly what
  the old keywords box searched, so a phrase can still run from one field into the next.
- Title and Artist also match the original-language names.
- **Old keywords carry over exactly.** A saved filter with `keywords` and no `rules` is read as one
  rule, *Any field contains* each term, which is the old test ("any term anywhere in those four").
  Checked on this machine: 11 keyword filters against 590 beatmaps, 0 answers differ. Such a filter
  is marked `fromKeywords` (never stored) until saved, so the dialog and a toast say it once. The
  filter never re-judges stored plays, so no change here can remove one.
- Empty conditions and empty rules are dropped when cleaned: an empty rule would match everything.
- A beatmap whose metadata could not be read at all is not judged on the rules.

### Plays not tracked, and Track anyway

A toast reaches only a visible tab, the launcher hides the console, the count resets at launch, and
an import declines hundreds of plays at once, so "why is my play missing?" had no answer a day
later. `dotnet/App/Tracker/Declined.cs` keeps what the app announces: plays the filter declined, replays
another player set, and replays that couldn't be read, from live tracking, Import scores and the
launch catch-up (`source`). Skips that are the app working as meant (duplicate, deleted for good,
before the cutoff) aren't kept.

- Recorded by whatever turned the play away, when its context names a `declines` source:
  `ingestScore`/`ingestReplayFile`, `settle` in `incomplete.ts`, and the import scan's
  `onOtherPlayer`. A preview, a re-ingest and Track anyway record nothing.
- One row per play (`UNIQUE (profile_id, kind, dedupe_key)`), at most `MAX_DECLINES` (1,000) per
  profile, newest kept. Each row is named when declined (`describe`), so it still reads if the
  beatmap goes.
- **A play tracked by any route leaves the list and never re-enters it.** `recordDecline` refuses a
  play already in the profile; without that, a play tracked anyway came back at the next import. A
  reset clears the list.
- Deleted for good (the red minus) as a removed score is: the key goes to `deleted_scores`,
  `incomplete:`-prefixed for an unfinished play. An unreadable replay has no such key (it's keyed
  `file:<path>`), so deleting one only takes it off the list.

**Track anyway** (`Tracker.trackAnyway`, `POST /api/declined`) is the one exception to "the filter's
decision stands": one play, pressed by name, never a setting. It re-ingests that play with a filter
that permits everything, no owner (`UNKNOWN_IDENTITY`) and no cutoff, and skips nothing else, so the
duplicate and deleted-for-good checks still hold. A replay is read again from its file (gone means
`missing`, still listed); an unfinished play is written from the `Recording` stored when it was
declined. The page asks twice before tracking someone else's play.

## Total Play Time

osu!'s server rule (`PlayValidityHelper.GetPlayLength`): per play,
`min(beatmap total_length / rate, ended_at - started_at)`, failed plays included. In
`dotnet/App/Calc/PlayTime.cs`, a finished score (which has no start time) uses length over rate, which is
the smaller side for a completed map anyway. An incomplete play uses token time to submission,
capped at the map's length. Rows from before `started_at` existed count nothing. Beatmap lengths
are read lazily into `beatmaps.length_ms` (0 means unreadable).

## Favorites

One request per favourite: `osu.ppy.sh/beatmapsets/<id>` embeds the whole set as
`<script id="json-beatmapset">`, cached in `beatmapset_details`. Offline, `localCard` in
`dotnet/App/Favorites.cs` builds the card from `online.db`, the beatmap cache and the profile's own
scores. Favourites survive a reset and are never written to osu!.

Shared by default (`config.sharedFavorites`). `FavoriteScope` picks the table, and
`syncFavoriteSharing` merges per-profile lists with the shared one once per switch (recorded in
`kv`), so nothing is lost. Removing a shared favourite removes it from every profile's own list.

Remove all favorite beatmaps (Settings → Profile, under the sharing switch) is `Favorites.Clear`,
`POST /api/favorites {"action":"clear","confirm":true}`: while shared, the shared list and every
profile's own, so switching sharing off cannot bring them back; otherwise the current profile's
alone. `beatmapset_details` is kept, so a set favourited again draws at once.

**Local Favorites transfer** (`POST /api/favorites`, `action: "import"`) accepts 1-1000 positive
`beatmapsetIds` in one transaction. An optional existing `profileId` pins the import to that profile;
otherwise it uses the active profile. It is an ID-only, idempotent import: IDs are saved even offline,
and missing details are queued for background enrichment rather than fetched by the request. The
durable, deduplicated queue is drained one set at a time after the API starts; transient failures
retry with capped exponential backoff, with no maximum attempt count, while a confirmed missing set
is marked failed. Startup scans all current favourites for missing details, which also catches
favourites copied or merged when sharing changes. The response includes
`added` and the current `favorites` IDs. The companion osu-local-favorites userscript checks
`GET /api/app` (`app: "osu-local-profiles"`), reads the active profile's `favoriteIds` from
`GET /api/profile`, captures the active profile from `GET /api/state`, and passes its `profileId`
with every batch so a profile switch cannot split one transfer. Automatic single-map changes
continue to use `add` and `remove`. Its privileged loopback request is not a reason to add CORS or
relax the server's loopback-only rule.

## osu! account link: no API, no credentials

`osu.ppy.sh/users/<name>` redirects to the numeric id and embeds the public user object as
`data-initial-data`, the same data as the API's `/users/{user}`, with no OAuth. It may change, so
`dotnet/App/Clients/OsuWeb.cs` fails loudly rather than returning an empty user. One request per button
press, copied into `data/`, nothing on a timer.

## Server: localhost only, checked on every request

The page can reset and delete profiles and remove scores with no auth, so `startServer` refuses
every non-loopback request, with no switch. `loadConfig` drops the old `shareOnNetwork` key
(`RETIRED_KEYS`). Don't bring it back.

**Don't bind to `127.0.0.1`.** It drops IPv6 loopback, and on Windows `localhost` resolves to `::1`
first, so the app would be unreachable from its own browser. It also makes `listen` async, which
breaks `server.address()` in tests.

`/api/quit`, `/api/restart`, `/api/update/*`, `PUT /api/restore`, `POST /api/restore/apply`, `POST /api/reset` and
`POST /api/data-folder/open` refuse any `Origin` but the app's own page (`isOwnPage`), or any
website open in the browser could call them.

## The page

Plain HTML, CSS and ES modules, with no framework and no build step. The page is data in, DOM out:
an SSE event triggers a refetch and a re-render of the affected block, which is plenty for a page
that changes when a play lands, and editing `web/` is just a reload.

**Tangy's tweaks are CSS alone** (`web/js/tweaks.js`, `web/css/tweaks.css`, Settings -> Appearance):
layout the owner prefers to osu!'s. Anything that changes what the page shows or does is an ordinary
setting. `config.json` keeps `tweaks: { look, changed }`, the look (`osu` or `tangy`) and what was
changed by hand in it, so a tweak added later is on for whoever has them all. Their selectors sit in
`:where()`, so custom CSS still wins.

**Custom CSS is a stylesheet, not settings.** Looks that come down to taste (corners, spacing, a
thumbnail's place) go in `data/custom.css` (`CustomCss`, `/api/custom-css`, Settings -> Appearance), linked
after the page's own as `/custom.css`, which is served empty when there is none. `?safe` disables the
link before the page draws (`web/js/custom-css.js`). Share inlines it as it does the page's own sheets,
so its link is written as theirs are. A backup leaves it out, as it leaves config.json out.
`docs/custom-css.md` keeps the variables and classes it can lean on, and recipes for the requests it
answers (#47, #49, #52, #53, #65).

**Another profile leaves the page as a reload would** (issue #34). `loadState` sees the id change
and `profileChanged` resets what a reload would: the ruleset, the pages shown, an open me! draft
and the Scores view, whose unsaved change is dropped rather than saved into the new profile.
Profile ids are never given out twice (`Profiles.Create`, `kv` `lastProfileId`), so a different id
is a different profile, and a profile's pictures and me! images are deleted with it. A picture's
address names its profile and the file's version (`Identity.ImageUrl`): one address for every
profile let the browser show the previous profile's from its cache. `loadProfile` drops an
answer a newer call has overtaken, and the banner is drawn by `loadState`, with the profile it
belongs to.

**Keep `[hidden] { display: none !important; }` in `web/css/base.css`.** A `display: grid` backdrop
once outranked the browser's low-specificity `[hidden]`, so the reset dialog was open on load with
Cancel, Escape and the backdrop all apparently dead. The destructive button was the only one that
worked, and it cost a user their tracked scores. `npm run ui` checks dialog visibility for this
reason.

**Use `--hsl-b*`, not `--hsl-d*`.** osu-web has two dark families and the profile page is built on
`b*`. A mistyped custom property makes the whole declaration invalid and silently falls back to
transparent, which reads as a slightly-off shade rather than an error, so `npm run ui` checks that
surfaces resolve to their token colours.

**`var()` doesn't work in SVG presentation attributes.** `stop-color="hsl(var(--x))"` is silently
dropped; `style="stop-color: hsl(var(--x))"` works, because inline style is parsed as CSS.

**The typeface is Nunito, drawn heavier than asked.** osu! uses Torus, which can't be shipped.
Nunito is the closest free face, and ships in `web/fonts/nunito/` (`web/css/fonts.css`). Measured
against osu.ppy.sh in the same browser: at 200px the two have the same stem at weight 400, but at
12-16px, where most of the page's text is, Torus snaps its stems to whole pixels and Nunito's blur
to grey, so Nunito at the same weight puts down about a fifth less ink and reads skinny. So each
`@font-face` band draws Nunito heavier than the weight asked for (`font-variation-settings`):
400 as 600, 600/700 as 700 (osu! only loads Torus up to SemiBold, so its 600 and 700 are the same
face), 800+ as 800, and 300, the big light figures, as asked, since it already matches. The bold
bands were 750 and 850 until the owner found them a little too heavy (2026-11-09). The CSS
everywhere else keeps osu-web's own weights. The one trade-off is large 400 text, like the 24px
name, which comes out a little heavier than osu!'s.

Settings -> Appearance -> Font can switch to the system's own font instead (`config.font`, `web/js/font.js`),
kept in `config.json` and `localStorage` like the language: `data-font="system"` on `<html>` brings
back the old font list at osu-web's weights as asked, and `data-font="torus"` puts an installed Torus
first. Torus is named only there: it used to lead every list, so with it installed no choice changed
anything (#55). So that a player who had it keeps seeing it, the page checks once for an installed
Torus by measuring text drawn in it (`fontInstalled`, `torusCheck` in `web/js/font.js`), makes it the
choice if found, and saves `fontTorusChecked` so the choice is theirs from then on. A config from before
the check lacks the key and reads as unchecked, as does a new install or Reset settings.

`data-font="custom"` is a font file the player chose (Custom… in the list). The page tries it with
`FontFace` before sending it, the server sniffs its type and keeps it alone in `data/fonts/`, named
by its content (`CustomFont`, `PUT /api/custom-font`), and `config.json` holds its name, the file's
own name for the list, and whether it has an `fvar` table (`customFontVariable`): a variable font is
declared for weights 1-1000 so it draws them, a single weight is left for the browser to embolden.
`web/js/font.js` writes the `@font-face` into a `<style>` of its own, never a stylesheet, so Share's
copy never carries the file (a font's licence rarely allows passing it on) and falls back to Nunito.
It is the install's, like the rest of `config.json`: a backup leaves it out and Reset settings
deletes it. The browser can't list installed fonts without a permission prompt, so a file is the
only way in. The score page asks `/api/app-config` for it,
so a score screenshot, rendered in a browser with no storage, agrees. Both pages wait for
`document.fonts.ready` before telling the screenshot renderer they're done, since Nunito's text isn't
drawn at all until it loads (`font-display: block`). A saved copy carries the font files, once per
weight band.

Settings -> Show star rating on scores (`config.starRating`) adds `· 6.18★` after a score
row's difficulty. It is off by default, as osu! shows none there, and an older `config.json`
without the key reads as off too. Every earlier version showed them, so an install that already
had a database when this one first started is told once, in a note under Scores
(`dotnet/App/ProfileWrites.cs`, `kv.starRatingNotice`: `pending`, then `done` when the note is closed
or the setting changed). A new install is never told. A saved copy keeps the sharer's choice and
never the note.

**Section headings stay block-level.** As `inline-block` they flowed "Top Ranks" and "Best
Performance" onto one line. `npm run ui` checks they stack.

### Charts

The rank and pp charts draw in a 0..100 space with `preserveAspectRatio="none"`, so they're responsive without
measuring the DOM, and everything inside is stretched by the container (a circle becomes an
ellipse). So axis labels, the hover marker and the tooltip are HTML positioned over the plot in
percentages, strokes use `vector-effect="non-scaling-stroke"`, and there are no dots. osu-web does
the same. The line is `@yellow` `#ffcc22` at 2px; tooltips read `Global Ranking #123` over
`40 days ago`, all from osu-web's source.

**Play History is the exception: it is laid out in pixels**, like osu-web's `LineChart`, because it
has real axes. `playHistoryChart` writes an empty `.line-chart` carrying the months, and
`bindCharts` measures it and draws the svg (gridlines, a y axis of whole numbers, month labels on a
45 degree slant) and redraws when the box changes size. The x ticks pick d3's way (every month,
every third, or every so many years), and under ten months every month is labelled on a desktop
width. The tooltip reads `Plays 430` over `March 2020`. Missing months are filled with zero, and
a lone month gets a zero month before it, as `profile-page/historical.tsx` does.

Section lists are paged by the server: the page asks for a size per section and gets totals.
"Show more" needs both "the page came back full" and "total > returned", because Recent Plays counts
plays but draws rows, and collapsed retries are several plays in one row.

### Shared web page = the page itself

Share -> Save as web page (`web/js/share-copy.js`) saves `index.html`, the CSS, the bundled modules
(`web/js/bundle.js`) and a snapshot of the API. `web/js/static-mode.js`, `main.js`'s first import,
serves the snapshot in place of the app with a stand-in `fetch` and a no-op `EventSource`. So:

1. Page modules must stay bundleable: named `import { } from './x.js'` and
   `export function / async function / const / class` only. `test/bundle.test.ts` bundles the real
   page and syntax-checks it, and `npm run ui` loads a real copy and clicks Show more.
2. Images the app serves go through `assetUrl()`, and stylesheet pictures through relative
   `url()`s, which `inlineCssUrls` turns into data URIs. A copy never contains install paths or
   other profiles, which is why the data folder's path has its own endpoint (`/api/data-folder`)
   rather than a field in `/api/state`.

The live feed is SSE, and a browser allows 6 connections per origin, so only a visible tab holds
the stream open (`web/js/main.js`), or open tabs starve the page itself.

### One tab, and the page while the app is stopped

The app can't see the browser's tabs, and waiting at a start to find out whether one reconnects was
turned down twice (#71, #72). So it opens its page at once, marked `?opened=start` or
`?opened=again` (`Browser.Page`, `openedURL` in the launcher), and the pages settle it over a
`BroadcastChannel` (`web/js/one-tab.js`). The tab that was in front as the new one opened stays, and
the new one closes, which puts Chrome and Edge back on it. With no such tab the new one stays and one
older profile tab closes. A browser lets a page close its own tab only while its history holds one
entry, so a tab that has visited Rankings stays open. Tabs opened by hand never ask, and one with a
dialog or a me! draft open is neither reloaded nor closed.

`web/sw.js` is a service worker only for a page loaded while the app is stopped, where the browser's
own error could neither reconnect nor be found by a new tab. The running page writes that page in its
language and colours into the browser's cache (`web/js/offline.js`). The worker answers for `/` and
`/scores/<id>` alone, asks the app first, keeps no copy of the app's pages, and removes itself when a page comes
without the `X-Osu-Local-Profiles` header, as another program has the port then.

## osu-web fidelity

Read `docs/osu-web-fidelity.md` before any "make it look more like osu!" work. It maps every
visible region to the osu-web file behind it and has the clone command for the gitignored
`reference/osu-web` checkout.

**osu-web's own files, under its licence** (roadmap 5.57). The project moved from MIT to
AGPL-3.0-or-later, osu-web's licence, so osu-web code and artwork can be used with credit. Up to
v1.22.0 stays MIT, and that notice is kept in `THIRD-PARTY-NOTICES.md`.

- **Artwork is vendored, never hand-copied.** `npm run build:osu-web`
  (`scripts/build-osu-web-art.mjs`) copies mod glyphs and badge blanks, GradeSmall badges, stable's
  `legacy-ranking-*@2x.png`, the guest avatar, the default banner and the four mode icons into
  `web/osu-web/` byte for byte from one osu-web commit (recorded in `web/osu-web/README.md`;
  `.gitattributes` keeps line endings untouched), and writes `web/css/osu-web-art.css`. The
  acronym-to-glyph table is read from osu-web's `mod.less`. `test/osu-web-art.test.ts` checks every
  mod in `mod-definitions.js` has a glyph.
- **Markup follows osu-web's.** `modPill()` builds `mod.tsx`'s DOM and `.mod` in `profile.css` is
  `mod.less` ported. `gradeBadge()` is `score-rank`, `legacyRank()` is `legacy-rank`, `guestAvatar()`
  is `avatar--guest`.
- **Still off limits:** `ppy/osu-resources` (CC-BY-NC, incompatible with the AGPL), Torus and Venera
  (licensed to osu!'s website alone), and the osu!/ppy logos (trademarks).

Flags come from Twemoji (CC-BY 4.0, where osu! got them too). The Recent feed's level-up and new
best icons are FlareonGhh's, from `starhollow2008/osu-local-profiles-ext-media` (CC BY 4.0), copied
byte for byte from one commit like osu-web's art (recorded in `web/feed-icons/README.md`).
Generated files: `web/js/mod-definitions.js` (`npm run build:mods`), `web/flags/`
(`npm run build:flags`), `web/feed-icons/` (`npm run build:feed-icons`), `web/osu-web/` and
`web/css/osu-web-art.css` (`npm run build:osu-web`).

## Medals: osu!'s definitions, not symmetric

`dotnet/App/Calc/medal-definitions.json` is generated by `scripts/build-medal-table.mjs` from osu!'s
profile-page payload. Don't hand-edit it.

- Combo and play-count medals exist for osu!standard only. taiko, catch and mania have hit-count
  medals instead.
- Star pass and FC medals are 1-10 in standard and 1-8 elsewhere. Following osu!'s
  `StarRatingMedalAwarder`, each is its own band (`n <= stars < n+1`), never the ones below; it
  needs a play that `countsSql`, never on Qualified or Loved, with no Difficulty Reduction or
  Automation mod (`modTypes.reduction`), no key mods or DS in mania, and taiko beatmap 19990 exempt.
- **Mod Introduction** is the only other group (the user chose it): the mod alone at its defaults,
  system mods and CL ignored, SO in standard only, NC and DC aren't DT and HT, passes only, and
  Conversion and Fun are lazer-only mod types.

The page shows icons only, grouped Mod Introduction then Skill & Dedication. The hover card is one
shared `#medalTooltip` positioned in window coordinates. The header's medal figure is account-wide
(`earnedMedalCount`). An earned medal is a Recent event (`medalEvents`), except rank medals
(`dated: false`).

Medals are derived from scores on every request and never stored, except what an Import from osu!
with Medals ticked copies (`imported_medals`, `dotnet/App/Calc/Medals.cs`): only slugs `isAppMedal`
knows, replaced whole per import, cleared by a reset. `computeMedals` takes whichever of derived
and imported is earlier and marks imported ones `fromOsu`. The server broadcasts `medals` before any
other event of that import, so pages don't toast dozens of old medals. A full combo needs
`beatmap_max_combo`, since lazer drops slider ends without breaking combo; rows without it are
unknown, never guessed.

## Global rank: estimated from a sampled curve

Rank comes from `dotnet/App/Calc/rank-tables/<mode>.json`, built by `scripts/build-rank-table.mjs` from
two data.ppy.sh dumps per mode, in which every user carries their real rank, so nothing needs
modelling: `performance_<mode>_random_10000`, a random sample across the whole ladder, and
`performance_<mode>_top_10000`, its top. The random sample alone stopped at its best player (#376 in
osu!standard, issue #23).

- **The best 1,000 are exact** to the dump: one point per player (`exact` in the table), read as a
  step, the rank of the best player the pp matches or beats. The top dump is ranked by its pp, not
  its stored `rank_score_index`, which osu! recomputes only now and then and which 2026_12_01's
  carried up to 11 places stale. A stored rank more than 10 off its pp order fails the build.
- **The rest is thinned** to about 300 points: the top dump down to #10,000, then the random
  sample. Interpolation is linear in log rank (6 orders of magnitude, against 3 for pp).

About 15-20KB per mode. It's labelled as an estimate. It's allowed where a second pp calculator
isn't, because a stale curve degrades gradually. Refresh it with a newer `--dump` (see
`docs/maintaining.md`).

**Each install also keeps its curves current itself** (`docs/rank-self-update.md`). When
data.ppy.sh lists a newer dump, the app reads only the stats table out of each of a played mode's
two archives, by range, without the rest (`Calc/RankDump.cs`): bzip2 blocks decode alone, and
tables sit in name order, so a binary search finds the table's block. That costs 3-5MB an archive
against 0.2-5.6GB for the whole thing. `Calc/RankCurve.cs` builds the curve as the script does
(`test/rank-curve.test.ts` holds them to the same answer), the maintenance job's checks must pass,
and the curve goes in `kv` (`rankTable:<mode>`, with where each table started, the next search's
first guess), so the profile cache moves with it. `Ranks.Table` uses whichever of it and the
embedded curve is from the newer dump. At most one check a day, none while every played mode's
curve is under 25 days old, and none with `updateRankEstimates` off. A failure keeps the curves
as they were and tries again the next day. `--check-only` decodes a sample block, so a trimmed
package that lost the decoder fails its build.

Country rank comes only from osu! API v2, once the player connects it with an OAuth application of
their own (**Settings -> Tracking -> osu! API**, `Clients/OsuApi.cs`). The ID and secret are kept in
`data/osu-api.json`, never in a backup and never sent to the page. `Calc/OnlineRanks.cs` finds where
the profile's pp would place in its country's performance ranking with a binary search over the
list's pages, in the background, and keeps the answer in `kv` (`onlineRank:<profile>:<mode>`) until
the pp or country changes or a day passes. Each list stops at 10,000 players. Past that, a linked
account at the same pp has the rank osu! gives it, and otherwise the page shows `-` and why. A failure
waits five minutes, doubling to an hour.

`globalRankSource: "osu-api"` takes the global rank from there too: from the global list, or past it
between the global ranks of the profile's neighbours in its country's list. With neither, it is the
app's own estimate.

## Watchers: never pass an unresolved path

On Windows, Node's `fs.watch` compared the filename from `ReadDirectoryChangesW` against the path it
was given and **aborted the process** on a mismatch: a junction, a drive substitution or an 8.3 short
name did it. CI runners hit it (`C:\Users\RUNNER~1\...`). The app still resolves a folder before
watching it (`WatchablePath` in `dotnet/App/Tracker/Watchers.cs`), and paths are reported against
the configured folder so nothing downstream sees two spellings.

**Watcher tests must let the watch come up before the first write.** macOS starts its FSEvents
thread at the first watch, and a write during startup isn't reported.

## osu!stable specifics

Verified on a real install.

- **The Songs folder can be moved.** Stable writes its path to `BeatmapDirectory` in
  `osu!.<user>.cfg`, which `stableSongs` (`dotnet/App/Clients/Detect.cs`) reads. A relative value resolves
  against the install; a stale one falls back to `<root>/Songs`.
- **The signed-in username** is in the cfg only if "remember" was ticked. Otherwise
  `detectLocalSessions` finds nothing and the page falls back to typing a name.
- **Ranked status for stable plays comes from lazer's `online.db`, and from the game itself.** A
  stable-only install resolves every beatmap to `UNRESOLVED_STATUS`; pp is unaffected.
  `BeatmapResolver.knowsStatus` is false and `countsSql` counts unresolved beatmaps too. Reading
  osu!stable while it runs (above) gives each beatmap selected or played its real status
  (`Beatmaps.ApplyStableStatus`, onto its scores as `RefreshStatuses` does), so those then follow the
  Scores & pp statuses; a map it hasn't seen still counts. Stable files pending, WIP and graveyard
  as one, so they become pending, and "not submitted" stays `UNRESOLVED_STATUS`, which a stable-only
  install still counts.
- **A beatmap downloaded mid-session** (osu!direct, every multiplayer pick you lacked) lands in a new
  `Songs` folder the replay watcher doesn't see. `SongsWatcher` (`dotnet/App/Tracker/Watchers.cs`)
  watches `Songs` itself, non-recursively (a recursive watch is an inotify watch per set folder on
  Linux), and indexes each new set's `.osu` files. A lookup that finds nothing calls
  `BeatmapResolver.onMiss` to flush first. A cached miss is never final: `resolve` looks again once
  the file is indexed, and `Tracker.repairScores` recalculates plays stored before their file was
  found.
- **Mods are the whole bitmask, per ruleset.** `decodeLegacyMods(bits, ruleset)` mirrors each
  ruleset's `ConvertFromLegacyMods`. It once read only bits 0-14, so ScoreV2 (bit 29) was stored as
  nomod; rows stored that way are re-decoded once (`legacyModsRedecoded` in `kv`).
- Stable writes no replay for a multiplayer fail, as for a solo one.

## Scores with no replay: from a link, or by hand

**pp never reads where anything happened** (roadmap 5.64). osu!'s calculator prices from
judgements, combo, mods and, for a stable play, the total stable recorded: everything a replay's
header and lazer's block hold. Cursor data never enters it. So a replay *built* from a score's
numbers gives the calculator exactly what the real one would. Measured: a 2015 stable score with no
replay anywhere, 175.697pp on osu! and 175.6969 here; a lazer score, 338.837 and 338.8372.

So these follow McOsu's arrangement rather than storing and re-fetching osu!'s pp: the user wanted
every score repriced here, offline, by one calculator.

- **Built replays** (`dotnet/App/ScoreEntry.cs`, written by `dotnet/App/Replays/ReplayWriter.cs`, shared with McOsu): a
  stable score from its link as a stable replay with its legacy id and stable's total; a lazer one
  as a lazer replay with its statistics, mods and settings in lazer's own block; a hand entry as a
  stable replay of the judgements typed. An app block (`osu-local-profiles:built`) records `origin`
  (`link`/`manual`) and whether the header's total is stable's (`legacyTotal`); without one, pricing
  gets `ignoreLegacyTotalScore`, as McOsu does. Kept in `data/replays/` (named by MD5) and in every
  backup.
- **Beatmaps**: one not installed is downloaded once from `osu.ppy.sh/osu/<id>` (no login), its MD5
  checked against the score's (osu! serves the current version, and a map updated since can't price
  the play), then kept in `data/beatmaps/`, indexed and backed up.
- **`scores.origin`** (`link`/`manual`, NULL otherwise) is written by ingest from the block. It
  drives `Play.source`, the "Manually entered by hand" tag on a typed-in score (the only tag a
  score carries: osu!'s own record of a play gets none, at the user's request), and the refusal
  of Download Replay. Recompute re-reads the file, so nothing else special-cases them.
- **A link** is read from the score page's `<script id="json-show">`, the same object `/scores/best`
  returns. **There are two id schemes:** a stable replay's online id is a legacy id, found only at
  `/scores/<ruleset>/<id>`; the same number at `/scores/<id>` is a different player's score.
  `parseScoreLink` keeps the form it was given. No filter or owner check: the user named this score.
- **By hand**, everything is checked before anything is kept: the ruleset, judgements adding up to
  the objects, mods that are the ruleset's stable mods, a date after osu!'s release, and the combo
  against osu!'s own maximum for the beatmap, priced first without writing (`Tracker.priceReplay`).
  No calculator, no entry: pp is never typed.
- **Manually enter a score** (`web/js/manual-entry.js`) is built from the pp calculator's parts
  (`web/js/beatmap-pick.js`): the same beatmap rows and ruleset icons, and judgements that start at
  a perfect play from the same `/api/pp-calculator` request, the best one worked out from the rest,
  with the combo full. A play is osu!stable's or osu!lazer's:
  - **osu!stable**: chips for each ruleset's stable mods, as the server checks them
    (`ScoreEntry.ManualMods`, sent in `/api/state`), sent as the text it has always taken, and kept
    as a stable replay.
  - **osu!lazer**: every mod the pp calculator offers, with their settings, Classic a mod in osu! and
    taiko, and in osu! the slider ends and ticks missed. Read exactly as the pp calculator reads a
    play with `client: "lazer"` (`PpCalculation.Read`) and kept as the lazer replay that builds
    (`Play.Replay`), in every ruleset: catch's drops and droplets and mania's judgements are lazer's
    own statistics, mania's perfect play counted as lazer counts it (a hold note's head and tail
    apart, the helper's `judgements`), and their maximum left to osu!'s decoder.

  The pp shown as you type is the pp calculator's for the same play, built as it will be kept.

## The pp calculator

Options -> pp calculator (`web/js/pp-calculator.js`, `dotnet/App/PpCalculation.cs`) prices a play
described by its numbers and **stores nothing**. It is a hand entry that is never imported:

- **Same calculator as the scores.** It goes through `Tracker.PriceReplay` on the tracker's queue,
  so it uses whichever calculator is in force, osu!'s release or the player's own source (roadmap
  5.70), and never interleaves with an ingest or a source helper's pipe.
- **With Classic, scored as stable, with any osu! mod.** The play is a built stable replay with no
  mods of its own, and the mods (with their settings: a custom speed, Difficulty Adjust) go beside it
  as `mods`, as McOsu's do. The grade comes back as osu! decoded the replay, before those mods, so
  `Silvered` applies Hidden, Flashlight and Fade In.
- **Without Classic (osu! and taiko), scored as lazer.** A built lazer replay whose block carries
  the mods, lazer's statistics and `maximum_statistics`, written out because the decoder would count
  a slider end as a 300. osu! adds slider ends and ticks missed. The helper's `judgements` answer
  gives the beatmap's slider ends and ticks (`PerfectPlay.Lazer`). Catch and mania are always Classic,
  which changes nothing there.
- **Classic starts as the profile says** (`ppCalcClassic`, off by default, ticked from the
  calculator). A score opened in it brings its own.
- **osu!stable's score** (osu! with Classic, and only stable's own mods: `EncodeLegacy`) goes in the
  replay's total, and `ignoreLegacyTotalScore` is dropped, so osu! works out the slider breaks from it
  (`OsuLegacyScoreMissCalculator`) as it does for a stable score. Without it, osu! guesses them from
  the combo. A stable score's detail carries it (`stableScore`), so opening one prices it as stored.
- **Combo is asked for in osu! and catch only.** Taiko's and mania's calculators never read it, so
  their combo field and slider are hidden and no combo is sent (`comboCounts`).
- **Mods that change no pp** (`PpCalculation.NoPp`, measured and re-checked by a test) aren't offered
  (issue #50). Manual entry and the play tracking filter still offer every mod: there they are part
  of a score, not of its pp.
- **Mods are in osu-web's order everywhere they are picked** (issue #50), which is osu!'s:
  `database/mods.json` lists each ruleset's by type and then as osu! offers them. The rulesets don't
  all agree (osu! has DA before RD, taiko RD before DA), so `build-mod-table.mjs` keeps each one's
  list as `MOD_ORDER`, and the table itself is in one merged order for the tracking filter, which
  shows every ruleset at once. `inModOrder` in `badges.js` sorts by them. A score's own mods are
  shown in the order the score has them, as osu-web does.
- **A mod with a seed** (Random, Target Practice) always has one. Without it osu! rolls a new layout
  every time it prices, so the pp changed with every request. Choosing one picks a seed as osu! does,
  shown and editable beside the mod's other settings; a score opened brings its own, and a cleared one
  gets a new one. The server takes a seed only as a whole number in osu!'s int range.
- **It starts at a perfect play.** The helper's `judgements` request counts a perfect play on osu!'s
  converted beatmap for the ruleset and mods, in stable's counters: osu! and mania by object (a hold
  is one), taiko and catch by osu!'s own judgements (notes; fruits, drops and droplets). The page
  keeps the best judgement as whatever the others leave, so the total always matches. A source build
  older than the request can't answer it, and then every judgement is typed: a beatmap chosen says to
  rebuild (`PpCalculation.CountsNeedRebuild`), accuracy is disabled with a hint under the judgements
  to rebuild, and osu! without Classic says to rebuild (`PpCalculation.NeedsRebuild`).
- **Beatmaps**: searched across every client's index (artist, title, mapper, difficulty), a link
  downloaded as for a score link, or a `.osu` file, which is kept in `data/beatmaps/` and indexed.
- **With nothing typed, it suggests the beatmaps played most recently** (`GET /api/beatmaps/recent`,
  `ScoreEntry.RecentPage`): this profile's finished and unfinished plays, latest first, as the profile
  counts them (`VisibleSql`, `IncompleteSql`), a page at a time, only those whose file is here.
- **Each beatmap found has its star rating** without mods, in its own ruleset
  (`POST /api/beatmaps/stars`), from the calculator in use and never the index's (osu!'s API knows
  only some): filled in after the rows are drawn, a few at a time, and kept by the tracker for as long
  as the same calculator is in use (`Tracker.BeatmapStars`).
- **The beatmap, and a full combo.** Beside the result, the beatmap as osu-web's beatmapset page shows
  one (length, BPM, circles, sliders, a bar for each setting and the star rating), with these mods: the helper's
  `difficulty` request, which is osu!'s song select (`GetBeatmapAttributesForDisplay`: AR and OD as a
  rate mod makes them feel, mania's key count), with the length and BPM at the mods' rate
  (`/api/pp-calculator/describe`). Over it, as the osu! pp extension has it, a full combo priced at 100,
  99, 98 and 95%. Both are asked for again only when the beatmap, ruleset, mods or Classic change.
- **The beatmap chosen last stays.** Closed and opened again from Options, it is as it was left, priced
  again; opened from a score, it is that score.
- **Net pp gain** (#58) is the profile's total in the play's ruleset with and without it
  (`PpChange.Total`, `dotnet/App/Calc/PpChange.cs`). Whether the play counts is
  `Eligibility.CountsSql` run over a one-row stand-in with the beatmap's stored status and the
  calculator's `ranked`, so "counts" still has one definition. The same totals say what a new score
  did, in its live notice, and what a removal or restore did (#62): `ppChange` per ruleset.

### Kept builds, duplicated profiles and a mapper's beatmaps

**Every build from source is kept** (#54): `data/pp-source/builds.json` lists them, with the one a
launch starts still `helper.json`, written by the switch itself (`SourceHelper.Choose` beside
`setSource`) so the two never disagree. `PpSource.Use` reuses a current build of the folder instead
of building again, and `UseBuild` switches to any kept one; one built from older helper code
(`Outdated`) is refused. A sweep removes only folders no build points at.

**A duplicated profile copies every table with a `profile_id`** (`Profiles.Duplicate`, #51), found
from the schema rather than listed, so a table added later is copied too; a row's own id is given
afresh. Its me! text is pointed at its own copies of the images (`Identity.CopyFiles`).

**A mapper's beatmapsets** (#64, `MappedBeatmapsets`) are osu-web's `users/{id}/beatmapsets/{kind}`
lists, in its order, kept whole per profile in `mapped_beatmapsets` with their details in
`beatmapset_details`, as favourites' are. Asked for only once an import has ticked Mapped beatmaps,
then at most daily at a launch or a switch, as rank events are.

### rosu-pp's reworks: built by the player, never shipped

Settings -> Calculator can price osu!standard with rosu-pp's reworks from 2014 to 2026 (#66). The
wrapper is `tools/RosuCalculator/`, by cooperative3035; a package carries its three source files and
nothing else, and `RosuHelper.Build` has cargo build it into `data/rosu-pp/`, fetching rosu-pp, its
older versions and the July 2026 fork then. It runs as one process, one score per tab-separated line
(`RosuProcess`), since a process per score made a recalculation take minutes.

It is not a second calculator beside osu!'s. osu!'s own code still reads the replay, mods and
judgements, and `Program.Respond` hands only osu!standard's numbers to the rework, for its pp and
stars. The reworks from 2024 on (`RosuHelper.ReadLazerMods`) are handed the mods as lazer writes
them, with their settings, so a custom rate or Difficulty Adjust is priced as played. The older ones
read only the legacy bits, and a mod those can't carry is refused (`RosuHelper.Request`). Taiko, catch and mania are priced by osu! as
ever, so a score's `pp_version` is the rework's label or osu!'s release by ruleset
(`OfficialCalculator.VersionFor`), and "outdated" compares each against what prices its own ruleset
(`Recompute.PricedByOtherSql`). A build from an older wrapper (`RosuHelper.Stamp`) is refused until
built again. In use, it is config.json's `ppSource` as `rosu-pp:2019-02`, and a launch without its
build prices nothing.

### Stop

Import scores, Settings' Recalculate every score and Import from osu! each have a Stop (#56,
`POST /api/stop`, `dotnet/App/Stopper.cs`). A job takes a token as it starts and looks at it between
one play or score and the next, so what it did stays and nothing is half-written: imported plays are
kept, scores not reached keep their pp, and scores from osu! not yet priced here are priced at the
next start, as when a download fails. Imports queued together share a token. A switch of calculator
and the recalculation after an update can't be stopped: both promise every score.

## McOsu

McOsu writes **no replays and no log** (roadmap 5.58), only its own `scores.db` (and `scoresvr.db`
for VR), rewritten after each play it keeps: finished, not failed, score above zero, not Autoplay or
AP+RX. Fails, quits and retries leave nothing, so they can't be counted.

- **Each play becomes a built osu!stable replay** in `data/mcosu/<md5>-<unix seconds>.osr`: the
  entry's judgements, combo, total and mods, no cursor data, then the app's own block
  (`MCOSU_BLOCK` plus JSON of what the bitmask can't hold). osu!'s decoder treats it as a stable
  replay and ignores the block. From there it's an ordinary replay for dedupe
  (`mcosu:<md5>:<ms>`), import and recalculation. It survives deletion in McOsu. **Never offered for
  download** (`has_replay`, `replayAvailable`, `replayDownload`).
- **Live:** `McosuWatcher` watches the McOsu folder (through `watchablePath`), remembers what was
  there at start, and builds a replay for each new entry. Import scores builds the range first
  (`buildMcosuReplays`). McOsu's copies of stable scores (`isImportedLegacyScore`) are never built.
- **Mods are what osu! would write** (`mcosuMods`): speed from what was played, not the bits (the
  speed slider sets none); overrides as Difficulty Adjust after EZ/HR, since osu! applies mods in
  order; Nightmare (Cinema's bit in McOsu) and the experimental mods as the app's own **MC**, never
  shown to osu!'s calculator. A value past DA's limits stores no pp, since osu! would clamp rather
  than refuse. A speed outside 0.5x-2.0x goes to the pp helper as played, which refuses it for
  osu!'s calculator for the same reason (`Program.OutsideOsu`, for neki and neomod too) and hands
  it to a rosu-pp rework from 2024 on, the ones that read a rate; older reworks refuse it.
- **The stable total is withheld** (`ignoreLegacyTotalScore`) where McOsu's multipliers for its bits
  differ from osu!'s for the priced mods (`legacyTotalComparable`). osu! uses the total to estimate
  combo breaks.
- **Scored as stable everywhere** (`scoredAsStable`). The player name is McOsu's `name` setting and
  is left out of `dominantTrackedName`. Found on every launch from Steam's libraries, outside
  `missing()`, so it never triggers a drive walk.

## neki

A closed-source client that plays like osu!stable (roadmap 5.83), measured on 2026-11-10 and, for
1.2.0, on 2026-11-13. It plays from a stable folder (`OsuFolder` in `neki.ini`). Before 1.2.0 it
wrote its replays into that folder's `Data\r`, so `Clients/Neki.cs` decides which plays there are
its. Since 1.2.0 it writes them into its own `data\replays`, in the same format under the same
names, and its first start moves there the ones it wrote before (`moved-from-osu.txt` lists them).

- **Its replays are in two folders** (`OsuInstall.ReplayDirs`): the stable folder's `Data\r`,
  which `PlayTracker.Distinct` watches once whichever install named it, and `OwnReplayDir`, neki's
  own. Both stay: a neki older than 1.2.0 still writes into the first. The second is named
  whether or not it exists, because neki updates itself and may make it while the app runs:
  `NekiWatcher` has `ReplayWatcher.WatchNewFolders` look whenever `neki.recent.json` changes,
  which is before the replay is written.
- **A play is neki's** (`NekiPlays.Claims`) when its replay is in neki's own folder, or its lazer
  block says `client_version: "neki"`, or `neki.recent.json` lists its beatmap at its exact moment
  (written before the replay), or `scores.neki.db` holds its replay hash and stable's own
  `scores.db` does not: neki copies stable's scores into its own. A stable replay neki wrote is
  otherwise stable's byte for byte. `Ingest.WithClient` files it, for ingest and the Check preview
  alike.
- **Replays 1.2.0 moved are followed** (`FollowNekiReplays`, at every start): a score or declined
  play whose replay left `Data\r` and is in neki's folder under the same name has its
  `replay_path` pointed there, or it could not be priced again or downloaded.
- **An extra mod or a custom rate makes neki write lazer's format** for what is a stable play:
  stable's total in the header, lazer's mod JSON in the block (No Lock is CL with
  `classic_note_lock: false`), and `user_id: 1`, which `Players.ReplayPlayer` ignores. Read as a
  lazer play it scored 8,642. So it is priced from a stable copy (`Osr.StableCopy`, frames kept,
  block dropped) with neki's mods as the request's `mods` (`PriceOptions.AsStable`), as McOsu's
  are: classic 54,612 and standardised 877,225, pp unchanged. CL is left to osu!'s decoder and out
  of the ranked question, as stable's is, and stable's total is withheld where the mods are not
  stable's own, since neki's multipliers for them are unknown.
- **Scored as stable everywhere** (`ScoredAsStable`). The filter judges its mods without CL, its
  name is left out of `DominantTrackedName`, and it never asks osu! about a rank.
- **Fails and quits are in `neki.recent.json`** (`passed`, `quit`, how far in), never in a replay.
  They are attempts osu! never received (`unsubmitted = 1`, `neki:<md5>:<ms>`), counted through
  `IncompleteSql`, filed under the mode neki played, live through `NekiWatcher` and in Import past
  plays. How many plays the file keeps is unknown.
- **Once neki is found**, plays tracked from its folder before it was a client are relabelled
  (`RelabelNekiPlays`), and its lazer-format ones repriced. A saved filter that tracked stable
  tracks neki too, once (`PinNekiClient`).

## neomod

An open-source fork of McOsu (roadmap 5.85), read from its source. A portable folder: everything
is beside `neomod.exe` (`Clients/Neomod.cs`).

- **Its replays are its own version of stable's.** `replays\` (or `replays\<server>\`) holds
  `<player id>-<unix seconds>.osr`: stable's layout and LZMA frames under version 40000000, then,
  after the online id, neomod's mods record (`Replay::Mods::pack_and_write`), then its settings as
  text. `Osr.Parse` files anything from 40000000 up as `neomod` and reads the record
  (`Neomod.ReadFacts`); osu!'s decoder would take the version as lazer's and fail, so pricing uses
  a stable copy (`Osr.StableCopy`, `PriceOptions.AsStable`) with the mods as the request's `mods`.
- **Its mods** (`Neomod.Mods`): stable's as they are, the speed as DT/NC/HT/DC at its rate, the
  CS/AR/OD/HP overrides as DA after EZ and HR (unpriced past DA's extended limits, and for CS below
  0), and the experimental mods lazer has under lazer's names: MR (neomod's Flip Up/Down is
  lazer's *vertical* reflection, though neomod's own lazer importer maps it by name), SG, AL, TC,
  ST, FR, AD. The rest are one app-own mod, **NEO**, never shown to osu!'s calculator, as McOsu's MC,
  with a note lock other than stable's (`notelock_type` 2). Bit 30, late 300s under Half Timing
  Window, is on in every play by default and is nothing alone.
- **An override locked to the speed is DA's value before it** (`Neomod.UnlockedAr`/`UnlockedOd`,
  as `GameRules::arWithSpeed`): AR 9 held at 1.6x is DA AR 6.6 with DT 1.6x. The map's own AR or
  OD locked, with no override, would need the map, so it is NEO and unpriced.
- **neomod never records Flip** for its own plays, nor Approach Different, Strict Tracking,
  Reverse Sliders, Fading Cursor or First Person (`Mods::from_cvars` leaves them out). The
  mirror bits only come from scores it imported from McOsu.
- **Stable's total is withheld** unless every priced mod is stable's and neomod's multiplier for
  them (its own speed curve, `getScoreV1ScoreMultiplier`) is stable's.
- **Only passes are kept**, unless its hidden `save_failed_scores` is on: then a fail, a quit or a
  retry is a replay too, grade F in `neomod_scores.db`, which `Neomod.Failed` reads so it is never
  stored as a pass. It is an unfinished play instead (`Incomplete.IngestNeomodFail`, the
  `incomplete` outcome of `Ingest.Score`), unsubmitted as neki's are: neomod plays on its own
  servers, never osu!'s.
- **Found** by its folder (`neomod.exe`), from configured roots, the usual unzip places, where
  Windows remembers running it (`Discover.RunHistoryRoots`: MuiCache and the Program Compatibility
  Assistant's list, read on every launch, which find McOsu outside Steam too), shortcuts and the walk. Its beatmaps are its `songs_folder` (`cfg\osu.cfg`, copied from stable's
  `BeatmapDirectory`: absolute, or under `osu_folder`, `Neomod.Songs`) and its `maps\`. Replays downloaded from a server's leaderboard land in the same folder and are
  judged by their names like any other.

### Classic for McOsu, neki and neomod

All three are filed as stable (`ScoredAsStable`) and shown with CL, and that is what osu!'s
calculator needs: CL is how it knows a play has stable's judgements only, with no slider-tail or
tick statistics, so it estimates slider accuracy instead of reading it. Their replays carry
stable's six counters and nothing more, so CL is right for pricing whatever else is on. Two things
to keep in mind when reviewing it: CL's other parts (note lock, early fade, classic health) are
display only here, so a client's note lock setting (neki's No Lock, neomod's `notelock_type`)
changes nothing priced; and neomod already has unused slider-head and slider-tail accuracy flags,
so if it ever judges sliders lazer's way, its plays would stop being stable's.

## osu!'s development client

A Debug build of ppy/osu is tracked **beside** release lazer (roadmap 5.68): `OsuInstall.development`,
with its own slot in `installsFrom` and `discoverInstalls`.

- It's recognised by its realm, `client_<schema>.realm` (`DEVELOPMENT_REALM`, `lazerRealm`). The
  number is osu!'s realm schema version and moves, so never match a fixed name. Release builds never
  write one, and a folder with both is development.
- It's looked for on every launch (`lazerDevelopmentCandidates`: `osu-development`, then
  `osu-development-<n>`, beside lazer's `osu`), outside `missing()`. Its `storage.ini` is followed.
- Its account is `game.dev.ini`'s, read first in `detectLocalSessions`. Everything else (`files/`,
  `logs/`, `online.db`) is lazer's.
- Nothing records which of the two lazers a score came from.

## Windows: only verified platform

macOS and Linux are written and covered by CI, but have never run against a real osu! install.
Releases have carried `osx-arm64` and `linux-x64` zips since 1.10.0 and `osx-x64` since 1.21.0.

1. Behaviour that varies by platform sits behind a pure function that takes the platform.
   `dotnet/App/Clients/Detect.cs` takes a `DetectEnvironment` and never reads `process` directly.
2. A platform-specific list must fail loudly when it matches nothing. The pp helper's pruning
   matches by base name across `.dll`/`.dylib`/`.so` and warns when nothing is pruned.

**The launcher runs the app beside it**, by absolute path (`tools/launcher/launcher.go`). The
old `.bat` needed `.\node.exe`, because `cmd` searches PATH for a bare name when
`NoDefaultCurrentDirectoryInExePath` is set (Claude Code's shell sets it). The root `start.bat` is
for development only. Test a `.bat` as `.\x.bat`.

**A `cmd` line is passed as written.** Quoted by the C runtime's rules, as Node did, `start ""`
arrives as `start "\"\""`, since `cmd` doesn't unescape. `Instance.Command` builds the line as a
pure function, with `&` and `^` escaped.

**macOS: one approval, then the launcher lifts quarantine.** Browsers and Archive Utility quarantine
every unpacked file, and Gatekeeper refuses each unsigned one as it loads: the app and its native
libraries are ad-hoc signed. After the `.app` is approved once (macOS 15: Privacy & Security -> Open
Anyway), it runs `xattr -dr com.apple.quarantine <folder>` when the app still carries the
attribute. Updates never carry quarantine, since the app downloads them itself. The real fix is Developer ID signing and notarization ($99 a year), not done.

`config.installRoots` is the escape hatch for layouts nobody anticipated (stable under unusual Wine
wrappers, say).

**Every folder added is tracked; a found one only for a client none was added for** (issue #35,
`Discover.Run`). With nothing added, that is one of each client, as before. Adding a folder still
stops the one found for that client, since the usual reason to add one is that the wrong one was
found. Options -> Settings -> Tracking -> osu! folders' **Track** (`OsuFolders.Track`) adds a found folder and keeps the one
being tracked for that client, so two osu!stable folders are two clicks. The tracker already ran
over every install, a replay in two folders is one score (`dedupe_key`), and lazer's realm is only
detected, never read, so nothing past discovery is per client. One calculator still prices every
score, whichever folder it came from.

## Updater: rewrites the app's own folder

`dotnet/App/Update/`, and the swap in `tools/launcher/swap.go`.

**Four safety properties:**

1. **`data/` is never touched.** `dataDir()` is `<install>/data`, and the swap steps around it.
2. **Nothing is deleted while still needed.** Outgoing files are moved to `.rollback-<stamp>/`,
   which the swap deletes once the new build is on disk and its manifest reads back. The way back
   from a bad release is to download the previous one.
3. **Nothing is swapped until the new build is verified**: download size, unpacked tree shape, and
   the version in its `package.json`.
4. **A source checkout refuses** (`start.bat` runs `dotnet run`). Both `.git` and a missing
   `app/osu-local-profiles-app` are checked.

**The swap runs from the staged build, by its own launcher** (`--apply-update`), because the
running app is locked on Windows.

**Relaunch only somewhere the app can be stopped from, or not at all.** A copy started with nothing
to stop it keeps tracking and holds the port, findable only in a process list. Up to 1.13.2 it came
back exactly so on macOS and Linux.

- **The tray launcher restarts the app itself, on every platform.** It runs the app with
  `OSU_LOCAL_PROFILES_LAUNCHER=tray`; the app passes `--launcher-restarts` to the swapper, writes
  its pid to `data/update/swapper.pid` and exits 75 (`RESTART_EXIT_CODE`). The launcher waits for
  that pid, releases its instance lock, starts the launcher now at its own path (the new release's)
  and exits. `test/launcher.test.ts` runs the real launcher through this.
- **A running launcher can be swapped on Windows.** Renaming a running `.exe` works; deleting one
  fails with `EPERM` (measured). The swap renames, and a rollback copy still holding the old exe is
  swept by `pruneUpdateLeftovers`.
- **`start.sh` with no desktop** keeps a terminal loop: `OSU_LOCAL_PROFILES_LAUNCHER=restarts`, wait
  for the pid, run itself again.
- **Otherwise the swapper relaunches, per `relaunchPlan`** (pure, in `tools/launcher/plan.go`).
  Windows: the launcher exe. macOS: `open -n` on the bundle (without `-n`, a launcher still exiting
  is only brought forward). Linux: the launcher when `DISPLAY` or `WAYLAND_DISPLAY` is set, else no
  relaunch, noted in `data/update.log`. Never the app directly. This is reached only when the
  app was started without a launcher.
- **The swapper is the new release's; the launcher is the old one's.** `swapperFor` starts the
  staged release's tray launcher with `--apply-update` (`tools/launcher/swap.go`), and an app
  from 1.33.0 on hands every swap over that way. `test/launcher.test.ts` runs it.
- `verifyStaged` requires the app, `app/osu-local-profiles-app`, and the tray launcher in a
  downloaded build, since the relaunch depends on the launcher.
- **Releases before 1.33.0 can't update in the app** since 1.39.0. They ran Node, and asked the
  download for its `node` runtime, `src/` and `scripts/apply-update.mjs`; releases from 1.33.0
  to 1.38 carried stand-ins under those names, and none does now. Whatever an install has that the
  new release lacks goes with the rollback, so an update clears those stand-ins and the old Node
  files, and `Updater.PruneLeftovers` clears them at startup from a release extracted over an
  older one (`Updater.NodeLeftovers`).

**The zip reader is our own** (`dotnet/App/Zip.cs`), which avoids a dependency and Windows-only
`tar.exe`. It refuses zip64 and path traversal, handles the backslash separators our packager
writes, and restores Unix permission bits.

**`pruneUpdateLeftovers` at startup** clears the staged tree in `data/update/` (the swap can't
delete the folder it's running from) and any rollback left over, but keeps `data/update.log` and a
waiting build that's still newer than the running version.

**Checked at startup, then daily while running** (`keepCheckingForUpdates`, roadmap 5.65), by the
wall clock, looked at every 10 minutes since a timer doesn't count sleep: due 24h after a check, 1h
after a failed one. A newer release is broadcast once (`update` SSE event) and offered by the tray
through `/api/app`'s `update` (`offeredVersion`). `checkForUpdates: false` turns it all off. A
failed check shows nothing.

**Installing ahead of time, and at quit** (roadmap 5.66):

- **A release is its four zips and nothing else** (5.69). 5.66 also published each package in parts
  with a manifest, which put 21 extra files on every release page, several of them zips that looked
  like the download and wouldn't run, so the user had it taken out. An update downloads the full
  zip, which 1.27.0 installs fall back to when they find no parts.
- **Waiting builds.** `prepareUpdate` stages into `data/update/<version>` and writes
  `data/update/ready.json` (`requested: auto | user`, `attempts`). It installs at a deliberate quit
  (`installAtQuit`, swapper `--no-relaunch`) or at the next start (`installAtStart`, before anything
  is tracked), and only if the user asked ("When I quit") or Auto-update is on. **One attempt
  each**: a start that finds `attempts > 0` still on the old version drops it, or a failing swap
  would stop the app ever starting.
- **A deliberate quit** is the page's Quit, Ctrl+C, or the tray's Quit, which writes
  `{"quit":true}` down stdin before closing it (`stopWhenLauncherCloses`). The launcher dying or the
  system shutting down closes stdin with no such line, and never starts a swap that could be cut off
  halfway.
- **Metered connections.** The launcher reads the system's answer (Windows
  `GetNetworkConnectivityHint`, NetworkManager's `Metered` over D-Bus; macOS isn't asked) and writes
  `{"metered":...}` on change. Auto-update never downloads on a metered connection; a download the
  user asks for does.
- **`--no-relaunch` is permanent.** An older app hands the swap to the new release's swapper, so
  every later swapper (`tools/launcher/swap.go`) must keep understanding it.
- **Patch notes.** Before an update: each release page's own lines, which `releaseNotes` writes from
  the CHANGELOG, including `<!-- important -->` (`notesFromBody`), fetched in one API request per new
  version found (`fetchRecentReleases`). After one: `release-notes.json` in the package
  (`notesJson`), shown since `kv.lastSeenVersion` (`dotnet/App/Update/Notes.cs`). `nudgeFor` shows the
  notice at the foot of the page for an important version, or once the oldest missing one is 14 days
  old; dismissed, it stays away 7 days unless something important comes out.

## Asking osu!

Everything the app itself asks of an osu! domain goes through `fetchWithTimeout` in
`dotnet/App/Clients/OsuWeb.cs`, and so through one `RequestGate` (roadmap
5.78): turns start a second apart, in order, which is osu!'s own ask ("no more than 60 requests per
minute", osu.ppy.sh/docs). A 429 holds the whole gate for its `Retry-After` (1 s to 5 min, a minute
without one), is retried twice, then fails as `SlowDown`, which every caller lets through rather than
calling it unreachable. The 10 s timeout starts with the request, not the wait. Long runs say how far
they have got over SSE (`osu-progress`): favourites read, the mode being read, beatmaps downloaded.
The browser's own loads (covers, previews, me! images) don't pass through it.

**Rank events** (`dotnet/App/RankEvents.cs`, roadmap 5.79) are the one network read that isn't a button
press: `/users/<id>/recent_activity?limit=100` (public JSON; osu! serves at most the newest 100) once
at start, once after linking, and `ASK_AFTER_PLAY_MS` after the last of a run of plays osu! could rank
(not McOsu, not a fail). Never on a timer. Only for the linked account when it's the player's own
(`rankAccount`), and an event is kept only against a play of this profile: same beatmap and mode,
within `MATCH_WINDOW_MS`, joined by `dedupe_key` so a reingest keeps it.

**Daily Challenge and Ranked Play** (`dotnet/App/OnlineStats.cs`), which Show more details shows
as osu-web does (`detail-stats-v2`), are read at the same moments, for the same account, and only
then: the profile page of each ruleset the profile plays (`/users/<id>/<ruleset>`, its
`daily_challenge_user_stats` and `matchmaking_stats`) at start, after linking and on a profile
switch, and after plays only for the rulesets played. A pool whose rating has settled also reads
osu-web's chart for it (`/matchmaking-pools/<pool>/user-chart/<id>`). Kept per profile and ruleset in
`online_stats`, so the page shows the last read offline, and shown as osu! gave it: no figure of the
app's own reads it. A profile with no linked account of the player's own draws the same boxes with
dashes. The page's half is `web/js/detail-stats.js`, and Share carries only the tier badges its copy
shows (`tierBadges`), not all 77.

## Launcher: a tray icon

`tools/launcher/` (Go, `fyne.io/systray`) is what a package opens: `osu! local profiles.exe`,
`osu! local profiles.app` or `osu-local-profiles`. Built by `scripts/build-launcher.mjs`, so a
package needs Go.

**Why Go:** one codebase gives a small native binary for all three systems, the app stays a plain
console program (which is how it was kept free of native modules while it was Node), and no GUI
toolkit or webview ships. Windows and Linux need no cgo; macOS
does (Cocoa), so like the rest of a package it builds only on a Mac.

**It's the app's off switch, so it must never lose the app:**

- The app's stdin is a pipe whose write end only the launcher holds. Tray Quit closes it, and so
  does the system when the launcher dies however it dies. The app's `stopWhenLauncherCloses` then
  shuts down.
- Quit escalates to a kill after 15 seconds.
- Exit 0 ends the launcher. Exit 75 is an update. Anything else keeps the icon with **Start again**
  and the log, and shows the log's last lines in a dialog.

**Finding it again:** a second start finds the instance lock taken (a named mutex per folder on
Windows, `flock` on `data/launcher.lock` elsewhere, both released however the process ends) and
opens the first copy's page once `/api/app` answers. A start that finds `/api/app` answering on the
port (another folder, or `npm start`) opens that page. The app makes the same check when started
on its own (`dotnet/App/Instance.cs`).

**No console:** output goes to `data/logs/app.log`, and the previous run's to `app.previous.log`.

**Per platform:**

- **Windows:** GUI subsystem (`-H windowsgui`), and the app runs with `CREATE_NO_WINDOW`, which its
  children (the source helper, `cmd` for the browser) share. go-winres embeds the icon, version and a
  DPI-aware manifest. Unsigned, so SmartScreen asks once.
- **macOS:** a bundle with `LSUIElement` (no Dock icon), plus `setActivationPolicy:Accessory` for a
  bare binary, and a template icon. Signed ad hoc as a bundle, since an unsigned one downloaded on
  Apple silicon reads as damaged. A quarantined bundle opened in place is App Translocated (run from
  a random read-only copy with no `data/` beside it); the launcher finds the real path
  (`SecTranslocateCreateOriginalPathForURL`), lifts the quarantine there, `open -n`s it and exits.
- **Linux:** StatusNotifierItem over D-Bus. With no `org.kde.StatusNotifierWatcher` (plain GNOME
  without the AppIndicator extension) it runs without an icon and says so with `notify-send`.
  `start.sh` with no desktop runs the app in its terminal.

**Starting with the computer** (`dotnet/App/StartWithComputer.cs`, roadmap 5.77) registers the launcher, never the
runtime, with `--startup`: a Run value in `HKCU` on Windows, a LaunchAgent running `open -a` on macOS,
an XDG autostart entry on Linux. The entry is the only record of the setting, so it can't disagree
with what happens at sign-in, and it counts as on only when it starts this copy's launcher. Windows'
is read with `reg export` (UTF-16), since `reg query` prints in the console code page and mangles a
non-ASCII path; Task Manager turning it off (`StartupApprovedRun`, an odd first byte) reads as off.
A `--startup` launcher opens no page, not even a running copy's, and sets `OSU_LOCAL_PROFILES_STARTUP`
on the app's first start only (`runtimeEnv`), so the app opens no page either; a restart for an
update is not a startup.

**`OSU_LOCAL_PROFILES_NO_TRAY`** runs it with no icon and no dialogs, with messages on stderr. That's
how tests drive it.

Icons are committed in `tools/launcher/icon/`, rendered from `web/favicon.svg` by
`npm run build:icons`.

Not run on real hardware: the macOS and Linux builds (CI compiles and runs them headless), the tray
itself, Gatekeeper and translocation.

## me! (BBCode): never trusted

`web/js/bbcode.js` is our own renderer; osu-web's is server-side PHP, and only the tag meanings are
taken. me! can be imported from anyone's profile, so the text is treated as hostile:

- Escaped first, never parsed as HTML.
- Every tag emitted is one written in that file.
- Every argument is validated: colours by pattern, sizes as numbers, links and images by scheme.
- A failed or unclosed tag stays visible as text.

Pasted images go in `data/about-images/<profile>/`, named by content (`dotnet/App/ProfileWrites.cs`), and
`[img]` accepts only that exact local shape.

## Export to a spreadsheet

`dotnet/App/Export/Tables.cs` turns the profile into tables of cells: scores (every mode, pp descending,
no pp last), per-mode scores, Summary, Most played, Favorite beatmaps and Medals. Every query is the
page's own (`visibleSql`, `countsSql`, `ppColumn`, `scoreColumn`, `names`), so the export is what the
profile shows.

- `csv.ts` writes the scores for Excel: a BOM, CRLF, local `yyyy-mm-dd hh:mm:ss`, and a `'` before
  text starting with `= + - @` (formula injection from beatmap metadata).
- `xlsx.ts` writes SpreadsheetML by hand through `writeZip`: inline strings only (never evaluated),
  dates as serial days, a frozen bold header, an autofilter with `_xlnm._FilterDatabase`, and column
  widths. No library: the minimal part set opened cleanly in Excel 16 and openpyxl.
- It's in the page's language: the page sends `?lang=`, and `dotnet/App/I18n.cs` reads the page's
  own `web/i18n/*.json` (English for a missing key). Keys are literal, and `scripts/build-i18n.mjs`
  scans `dotnet/App/Export/` for them. osu!'s own names (modes, clients, grades, judgements, medals) stay as
  osu! writes them.

## Backup and restore

`dotnet/App/Backup.cs`. A backup is `profiles.db` (a `VACUUM INTO` snapshot, since in WAL mode the file
alone can miss writes), the pictures and `about-images/`, under their `data/` names. `isProfileFile`
is the one list of what that is, and a restore writes nothing else, whatever the zip holds.
`config.json` is left out: install settings are wrong on another machine.

**A restore never swaps a running app's database.** The handle is shared by the tracker, the server
and the `total_changes()`-stamped caches. The upload is checked (a read-only probe for `profiles`
and `scores` before `openDb`, which would create them in any SQLite file) and staged in
`data/restore/`. Applying writes `ready` and exits `RESTART_EXIT_CODE`, and `applyPendingRestore`
swaps it in before `openDb`. Only when what started the app starts it again on that code (`OnRestart`,
`Instance.LauncherRestarts`): the tray launcher, or the loops in `start.sh`, `start.bat` and
`npm start` (`scripts/start.mjs`). `start.sh` says "Installing the update" only when a swapper pid is
there. A stale `update/swapper.pid` is removed first, or the launcher would wait on whatever process
owns that pid now. The page's Restart (issue #43, `/api/restart`) is the same exit with nothing to
apply, and is offered only where `app.restarts` says so. The app never starts a copy of itself,
which no terminal or tray icon could stop.

- Nothing is deleted: replaced files move to `data/before-restore-<local time>/`, a failed move is
  undone, and staging is dropped either way so a bad backup isn't retried every launch.
- **A restore marks the app as running now** (`markRunning`). Otherwise the restored `kv.lastRunAt`
  is the backup's, and `importPlaysWhileClosed` would import everything since as a gap.

## GitHub Pages and Google Drive

`dotnet/App/Cloud/`, both off until the player connects them, and both theirs: their GitHub account,
their Drive. The app's own registrations (`CloudClients`) are public by design and ship in every
copy: GitHub's OAuth app (jonathant09, device flow, no secret, tokens that don't expire, since
refreshing would need a secret) and Google's "Desktop app" client in the `osu-local-profiles` Cloud
project, whose secret Google doesn't treat as one. Each sign-in is kept in `data/github.json` or
`data/google.json`, which `Backup.IsProfileFile` never takes. The privacy policy Google's consent
screen links to is `privacy.html` on the `gh-pages` branch.

**GitHub Pages** (`GitHubPages`) asks for `public_repo` through the device flow and publishes to one
repository, `osu-profile`. A repository of that name the app didn't make (no `Marker` in its
description) is never written to. The page goes on a `gh-pages` branch, made the first time as one
commit of the page and a `.nojekyll`, because that branch turns Pages on by itself: GitHub's Pages API
wants the `repo` scope, private repositories and all. Pages is asked for only when the repository's
`has_pages` is still false a few seconds after the branch is made: asked while it is turning on,
GitHub runs two builds at once and emails the owner about the one that fails. `index.html` is the Save as a web page copy: from the page for
Publish, and for auto-update (a minute after the last new score, `PagesAutoUpdate`) built by the page
itself in the headless browser Share's image uses (`Screenshot.ShareCopy`, `window.buildShareCopy`
under `?export=1`), so it needs no tab open. One publish at a time.

**Google Drive** (`GoogleDrive`) signs in with PKCE, Google sending the browser back to
`/api/cloud/google/callback` on the address the page uses (`LoopbackHost`), with a one-time state.
The scope is `drive.file`: the app sees only the files it made, so pruning to `Keep` can't touch
anything else, and Google needs no verification for it. A backup is `Backup.Create`'s zip, uploaded
resumably into its own folder (made again if deleted). It runs at a deliberate quit once a day is up
(`DueAtQuit`), after the tracker has stopped and before the server does. The tray's Quit is followed
by the launcher's kill 15 seconds later, so that one gets 12 seconds and a quit from the page 2
minutes; one that doesn't finish is `Unfinished` and runs a minute into the next start.

Every `/api/cloud` change refuses any `Origin` but the app's own page (`IsOwnPage`), or a website
open in the browser could publish or disconnect.

## Reset

`dotnet/App/AppReset.cs` (issue #48): Settings -> System -> Reset settings, profiles, beatmap index,
or app. Like a restore it never runs under a live database. `POST /api/reset` writes the parts to
`data/reset.json` and restarts, and the next start applies them. The files half runs after the
already-running check and before `config.json` is read for good, and the database half runs right
after the database opens. The request is deleted before anything is cleared, so a reset that fails
part way isn't tried again at every start. Nothing is set aside: a reset is meant.

- **Settings**: `config.json` back to its defaults except what isn't a page setting (`port`,
  `profileName`, `discoveredRoots`, `searchedForInstalls`, and the `country`/`tagline` fallbacks).
  `profile_settings` loses every row but `SettingsStore.IdentityKeys`, which are who a profile is.
  Launch on startup is turned off.
- **Profiles**: `Profiles.DeleteAll` (the cascade takes every profile's rows), the shared favourites,
  the pictures, `about-images/` and `replays/`, then one new profile through `Profiles.Create`, never
  `SeedFirst`, which would hand out a deleted profile's id (issue #34).
- **Index**: `osu_files` and `not_beatmaps` emptied and `beatmaps.osu_path` cleared. `beatmaps` itself
  stays: scores whose beatmap is gone still need its name.
- **App**: everything in `data/` but `logs/`, which the launcher holds open. A port set by hand in
  `config.json` is written back, alone: the page waiting for the restart is on it.

## Score scales

osu!'s profile page has a lazer scoring switch (on by default); off shows the uncapped classic
scale. Both come from osu!'s code through the helper (`GetDisplayScore(Standardised)`,
`GetDisplayScore(Classic)`, `LegacyTotalScore`) and are stored in `scores.score_standard` and
`score_classic`. Classic shows `legacyTotalScore ?? classicScore`, osu-web's own rule.

`scoreColumn(e)` in `dotnet/App/Calc/Eligibility.cs` is the only place a query names a score column. Don't
write `s.total_score` in a new query (it's the raw replay number, a fallback only).

**Stable scores are listed with CL.** osu! adds Classic to every legacy score before scoring it, so
`withClassicMod` (`dotnet/App/Calc/Pp.cs`) adds it when building rows and cards. `mods_json` keeps what the
player chose.

**The wide INSERT and UPDATE are generated from the row.** Ingest's INSERT and recompute's UPDATE take
their column lists from the row object, so no value can be bound to the wrong column. What pricing a
replay decides (pp, stars, status, the ranked flags, pp parts) is one definition, `pricedColumns` in
`dotnet/App/Tracker/Pricing.cs`; `BEATMAP_PRICED` is the part a recompute keeps when the `.osu` is gone.
Hand-aligned placeholders once let a recompute "update" 45 rows and write nothing (roadmap 5.40).

## Beatmap names in their original language

osu!'s "prefer metadata in original language". `beatmaps.artist_unicode` and `title_unicode` come
from the `.osu`'s `ArtistUnicode` and `TitleUnicode`; `''` means looked and there's none, NULL means
never looked. `backfillOriginalMetadata` fills the NULLs in one sliced pass after the beatmap index,
with no transaction of its own because the connection is shared.

`dotnet/App/Calc/Metadata.cs` is the only definition: `NAME_COLUMNS` for what a naming query selects,
`names()` for a row, and `beatmapName`/`beatmapNameOriginal` for the joined `artist - title` that
Recent, medals and Removed scores carry. Don't build `artist - title` by hand in a new query.

**Both names go to the page, and the page chooses** (`web/js/metadata.js`), as osu-web does.
Choosing on the server would put a display preference in `/api/profile`'s cache key and make a
checkbox cost a round trip. The original-language name is sent only when it differs, so `??` is the
whole rule on the page. The choice lives in `config.originalMetadata` and in `localStorage`, like
the language, because config arrives with the first API response, after the first paint.
