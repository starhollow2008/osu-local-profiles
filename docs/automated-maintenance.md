# Automated maintenance

The two things this app has to keep up with, the rank curves and osu!'s pp, are followed by a
daily job on the owner's VM. It publishes a release when osu!'s pp changes, with nobody involved.
New rank curves are merged into `main` without a release: installs build their own from each
new dump (`docs/rank-self-update.md`), and the merged curves ship with the next release, so a
new install starts near-current.
This page is how it works and, from [The procedure](#the-procedure) on, the instructions the
job's agent follows. Doing either by hand is still in `docs/maintaining.md`.

## How it runs

`osu-maintenance.timer` starts `osu-maintenance.service` every day at 14:00 UTC (and at the
next boot when the VM was off then). That runs `tools/maintenance/run.sh` as `osubot`, a user
with no sudo, holding a GitHub token for this repository only and a Claude Code token. Most runs
find nothing new and take a few seconds. The VM runs other things, so the service yields to them:
low CPU and disk priority, memory reclaimed from it first above 6GB and capped at 8GB (its
biggest run, a rank refresh, peaked at 5GB), and the first thing killed if the VM runs out.

1. `run.sh` checks both tokens, so one that stops working is reported within a week rather than
   the month an update is next due: the GitHub token every run, and Claude Code's once a week,
   since asking it costs a little each time (the owner's vm-ops tests it daily too). A refused
   Claude Code token opens the issue *Maintenance: Claude Code can't sign in* with the steps to
   renew it, and the check runs every day until it signs in again and closes it. An expired
   GitHub token can't open an issue; GitHub emails the owner a week before a token expires.
2. It clones `main` and runs `tools/maintenance/check.mjs`, which compares the newest
   data.ppy.sh dump and the newest osu! NuGet packages with the checkout, and looks for a release
   an earlier run merged but never tagged. Nothing to do means it stops there, with no agent
   started.

   A source that stops publishing, or renames what it publishes, would look like a quiet day
   forever, so the check also dates each source's newest release from its name. Over 90 days
   old (`OSU_MAINT_STALE_DAYS`), or nothing on the page recognised, opens the issue *Maintenance:
   no new rank dump on data.ppy.sh* or *Maintenance: no new osu! version on NuGet*, once, and
   the first run that finds something newer closes it. A source that can't be reached at all
   fails the run, which opens the failure issue below.
3. A new osu! version is priced by `run.sh` itself, as step 2 of the procedure does: both
   helpers built and `scripts/pp-parity.mjs` run on them. Most versions change no pp, and one
   that answers every question identically is recorded as not a rework, so it isn't due again
   and starts no agent. Anything else (an answer differs, a build or helper fails, osu! moved to
   a newer .NET) is left due for the agent, which runs the comparison again itself.
4. When something is still due, it starts Claude Code in the clone with what was found, and the
   agent follows the procedure below: a branch, a pull request, every CI check passed, a rebase
   merge, and a tag when it releases.
   The tag's `release.yml` run builds and publishes the release as for any other.
5. The agent writes a result file. A failure, or no result at all, opens an issue titled
   *Automated maintenance failed* (or comments on the open one), which GitHub emails the owner.
   An agent that stopped because it couldn't sign in opens the sign-in issue instead. A release
   is also emailed, through the VM's own alerts (`vm-alert`, from the owner's `oracle-vm` setup)
   when it has them.

   After the agent fails, it isn't started again for a week while that issue is open, since the
   same failure every day would cost a full agent run each time. Closing the issue lets the next
   run try at once.

The agent runs on the newest Opus at high effort (`--model opus --effort high`), and the token
checks on the newest Sonnet at medium. Both names are aliases that move to each new release, and
Claude Code's background calls are pointed at Sonnet (`ANTHROPIC_DEFAULT_HAIKU_MODEL=sonnet`), so
nothing runs on Haiku.

On the VM:

```
sudo systemctl start osu-maintenance            # run now
journalctl -u osu-maintenance -e                # the last run
ls ~osubot/osu-maintenance/logs                 # every run's log and agent transcript
systemctl list-timers osu-maintenance.timer     # when it runs next
sudo systemctl disable --now osu-maintenance.timer
```

A test run, as `osubot`: `OSU_MAINT_BRANCH=<branch> OSU_MAINT_DRY_RUN=1 ~/osu-maintenance/run.sh`
does the work in a clone and publishes nothing, and `OSU_MAINT_CHECK_ONLY=1` stops where the
agent would start and says what for. `OSU_MAINT_FORCE_DUMP=2026_09_01` makes the rank
refresh due against a dump already used, which rewrites the same curves, and `OSU_MAINT_FORCE_PP=1`
prices the current osu! version against itself, which must come out identical (not a rework), so
`run.sh` stops there without starting the agent unless something else is due.

Setting the VM up, or after changing `run.sh` or the units: `sudo bash
tools/maintenance/setup-vm.sh`, then `sudo bash tools/maintenance/set-secrets.sh` for the tokens.

## The procedure

You are running unattended. Nobody will answer a question, so never ask one. When something
isn't covered here, or doesn't look the way this page says it should, stop and report a failure
with what you found. A late release is fine. A wrong one goes to every user's updater.

The prompt gives you the mode (`publish` or `dry-run`), the result file's path and the check's
JSON: `release.due` with `release.version`, `rank.due` with `rank.latest` (a dump date such as
`2026_10_01`), and `pp.due` with `pp.current` and `pp.latest` (osu! versions such as
`2026.1020.0`). `run.sh` has already compared the two osu! versions: `pp.due` is true only when
it didn't find them identical, and `pp.knownNotRework` when it did (or an earlier run did), so
there's no pp step to do.

### Rules

- AGENTS.md applies. This job is the owner's standing decision to refresh the rank curves and
  follow pp reworks without asking, which is the exception to "never run it automatically" in
  `docs/maintaining.md`.
- Change only what these steps name. Fix nothing else you notice; mention it in the summary.
- Never push to `main`, force-push it, delete or move a tag, or edit or delete a release. Never
  commit dumps, `.sql` files, replays or beatmaps. Never print the tokens in `GH_TOKEN` and
  `CLAUDE_CODE_OAUTH_TOKEN`.
- Don't open issues: `run.sh` does, from your result.
- Wait for a command you ran in the background through its own output or notification, never by
  looping on `pgrep -f` (the loop's own command line matches, so it never ends). Leave nothing
  running when you write the result: `run.sh` stops you 10 minutes after it appears.
- In `dry-run` mode, do everything up to and including the local commits and `npm run check`,
  then skip [Publish](#6-publish) and [Tag](#7-tag) and write the result with status `dry-run`.

### 0. An unfinished release, when `release.due`

An earlier run merged `v<release.version>` and stopped before tagging it. Do [Tag](#7-tag) for
that version now (in `dry-run` mode, only say you would). If nothing else is due, write the
result as `released` with that version. Otherwise carry on from step 1 for a new release, and
name both versions in the summary.

### 1. Branch and build

```
git switch -c bot/maintenance-<today>
npm ci
```

### 2. pp, when `pp.due`

A new osu! version is only shipped when it changes pp. Prove which by asking the old and new
helpers the same questions:

Runs never overlap, so the two helpers go in fixed folders beside the clone:

1. `rm -rf ~/osu-maintenance/work/pp-old ~/osu-maintenance/work/pp-new`, then
   `node scripts/build-pp-helper.mjs ~/osu-maintenance/work/pp-old` builds the current
   version.
2. Set all five `PackageReference` versions in `tools/PpCalculator/PpCalculator.csproj` to
   `pp.latest`. If the build reports `NU1202 ... supports: net<N>`, osu! moved to a newer .NET:
   install it with `~/dotnet-install.sh --channel <N>.0 --install-dir ~/.dotnet` and make every
   change step 1 of *Keeping pp current* in `docs/maintaining.md` lists. If it reports `NU1605`
   (a downgrade) for one of the patched packages pinned below the osu! ones, osu! now asks for a
   newer one itself: delete that pin, keep the deletion with the version bump, and build again.
   An entry in `tools/PpCalculator/NuGetAudit.props` whose package osu! has moved past goes too.
3. `node scripts/build-pp-helper.mjs ~/osu-maintenance/work/pp-new` builds the new one.
4. `node scripts/pp-parity.mjs ~/osu-maintenance/work/pp-old ~/osu-maintenance/work/pp-new`.
   It prints that the two versions differ and leaves out the `version` field every answer
   carries; everything else must match exactly.
   - **Exit 0, every answer identical:** not a rework. Undo every change from this section
     (`git checkout -- .` before anything else is changed) and record `ppEvaluated` as
     `pp.latest` with `ppRework: false`.
   - **Exit 1 with pp, star rating or difficulty values different:** a rework. Keep the changes
     and record `ppRework: true`.
   - **Anything else** (only errors or ranked mods differ, a helper won't start): stop and
     report a failure.

For a rework, find what to call it: osu!'s news post announcing the deployment
(https://osu.ppy.sh/home/news), and the ppy/osu release tag for the version (`<version>` or
`<version>-lazer`). Its month is the month osu! deployed it, from the news post, or the
release's month when there is none. Read the `osu.Game.Rulesets.*/Difficulty` diff between the
two tags so the changelog can say what changed.

### 3. Rank curves, when `rank.due`

```
node scripts/build-rank-table.mjs all --dump <rank.latest>
```

This streams two archives per mode, a random sample and the top 10,000, up to their stats tables:
several gigabytes in all (osu!'s top dump alone was 5.3GB in 2026_11_05), so it takes a while.
Afterwards, each of `dotnet/App/Calc/rank-tables/*.json` must name the new dump, with `exact`
1000, about as many points as before (roughly 1,300), rank falling as pp rises, and its last
point at #1. Set `DEFAULT_DUMP` in `scripts/build-rank-table.mjs` and the dump named
in `docs/maintaining.md` (the examples and "All four modes currently use ...") to it. Nothing of
the download may be left behind: check that `git status` shows only those files changed.

### 4. README, CHANGELOG and version

**Only when this run releases:** a rework, or `release.due`. A rank refresh alone is not
released: installs build their own curves from each dump (`docs/rank-self-update.md`), and these
ship with the next release. For a refresh alone, skip this step, commit only the curves in step 5,
merge in step 6, skip [Tag](#7-tag), and write the result as `merged`.

In `README.md`:

- A rework: the `pp version` badge's month and year (`pp%20version-<Month>%20<Year>`), and the
  **pp:** line under *Last Updated*: the version, its release link, and "which includes the
  <Month Year> pp rework".
- A refresh, when this run releases anyway: the **Global rank estimate:** line, as the dump's
  month and year (`2026_10_01` is October 2026), still linking to https://data.ppy.sh/.

In `CHANGELOG.md`, a new section above the newest one, in its style (a bold lead saying what
changed on its own, then a plain sentence or two):

- A rework: `**pp is calculated by osu! <version>, with the <Month Year> pp rework.**`, what it
  changed for players, and that every score is recalculated on the first launch after updating.
  Put `<!-- important -->` on its own line in the section.
- A refresh, when this run releases anyway: `**Global rank estimates use osu!'s <Month Year> ranking data.**`
- Every commit since the last `v*` tag that changes the app (`feat`, `fix`, `perf`, and a
  `style` that changes what players see) and has no entry yet gets one, written from its commit
  and diff, keeping any `Reported in` and `By ... in` credit lines its commit names. Small related
  changes can share an entry. Docs, tests and chores get none. They ship in this release.

The version: the next minor (`1.31.0` to `1.32.0`) for a rework or when any unreleased commit is
a `feat`, otherwise the next patch. A refresh alone has none. If the newest CHANGELOG section is already a version newer
than `package.json`'s, it's unreleased: add to it and use its version.

### 5. Commit and check

Commits, each ending in a `Co-Authored-By:` trailer for the model you are, as earlier commits do:

- a rework: `feat(pp): osu! <version>, with the <Month Year> pp rework`
- a refresh: `chore: rank curves from data.ppy.sh's <dump> dump`
- `docs: README and changelog for <version>` (a release only)
- `npm version <version> --no-git-tag-version`, committed as `chore: release v<version>` (a release only)

Then `npm run check` and `npm run check:port` must pass, and
`dotnet run --project dotnet/App -c Release -- --check-only` must print
`No osu! installation found` and `pp: osu!'s official calculator` (this VM has no osu!). The
app prices plays with the same `tools/PpCalculator/` code in-process, so the version bump is
all a rework needs. If any fails because of this run's changes, fix it once; otherwise, or if
that fails too, stop and report a failure.

### 6. Publish

```
git push -u origin HEAD
gh pr create --base main --title "Maintenance: <what changed>, v<version>" --body "<what changed and why>"
gh pr checks <number> --watch --interval 60
```

If it says no checks are reported yet, wait a minute and run it again; it exits 8 while any is
still pending. Every check must pass: CI on three systems, its `package-native` builds of the
release on all four platforms (each checks the app's pp against the full helper on every parity
request, and ships trimmed only where that answers as untrimmed: a warning on the run says a
platform fell back), and `pp helper` when a rework changed the csproj. A failure: leave
the pull request open, comment on it with what failed, and report a failure.

When they pass, `gh pr merge <number> --rebase --delete-branch`. If it can't merge because
`main` moved on: `git fetch origin`, `git rebase origin/main`, `npm run check`, `git push
--force-with-lease`, and wait for the checks again. A second time, report a failure.

### 7. Tag

```
git fetch origin main --tags
git log origin/main -1 --format=%H --grep="^chore: release v<version>$"
git tag v<version> <that commit>
git push origin v<version>
```

Then wait for that tag's `Release` run (`gh run list --workflow release.yml --limit 3`, then
`gh run watch <id> --interval 60`) and check that `gh release view v<version> --json assets`
lists four zips. A failed run: report a failure with its link. Don't delete the tag.

### 8. Result

Always write the result file, even when stopping early:

```json
{
  "status": "released | merged | nothing | dry-run | failed",
  "version": "1.32.0, or null when nothing was released",
  "ppEvaluated": "the version priced in step 2, or null",
  "ppRework": true,
  "rankDump": "the dump the curves now use, or null",
  "summary": "Two or three plain sentences: what was found, what was done, links to the pull request and release. For a failure, what failed and where to look."
}
```

`merged` is a rank refresh merged into `main` with no release. `nothing` is a run where pp
turned out not to be a rework and no refresh was due. `run.sh`
records a `ppRework: false` version so it isn't priced again, and opens an issue for `failed`.
