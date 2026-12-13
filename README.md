# osu! local profiles

<h3 align="center"><img height="28" alt="Status" src="https://img.shields.io/badge/status-e05d44?style=for-the-badge" align="top"> on an indefinite break from this project</h3>
<p align="center"><b>Issues and pull requests are closed for now. For important bugs, message me on Discord at <code>.tangy</code></b></p>
<br>

[![CI](https://github.com/jonathant09/osu-local-profiles/actions/workflows/ci.yml/badge.svg?branch=main&event=push)](https://github.com/jonathant09/osu-local-profiles/actions/workflows/ci.yml)
[![GitHub release](https://img.shields.io/github/v/release/jonathant09/osu-local-profiles)](https://github.com/jonathant09/osu-local-profiles/releases/latest)
[![License](https://img.shields.io/github/license/jonathant09/osu-local-profiles)](LICENSE)
[![Downloads](https://img.shields.io/github/downloads/jonathant09/osu-local-profiles/total)](https://github.com/jonathant09/osu-local-profiles/releases)
[![pp version](https://img.shields.io/badge/pp%20version-July%202026-ff66ab)](https://github.com/ppy/osu/releases)
[![Last updated](https://img.shields.io/github/release-date/jonathant09/osu-local-profiles?label=last%20updated)](https://github.com/jonathant09/osu-local-profiles/releases/latest)

App that automatically tracks scores in a local, offline browser page, resembling an official osu! profile. 

<p align="center">
  <img src="docs/images/profile.png" alt="Profile page" width="49%">
  <img src="docs/images/scores.png" alt="Scores" width="49%">
</p>

[Preview profile](https://jonathant09.github.io/osu-local-profiles/) | [r/osugame post](https://www.reddit.com/r/osugame/comments/1wphvn7/osu_local_profiles_app_stable_lazer_4_gamemodes/)

**Features**

- Fully offline, no API key needed
- Unranked and loved pp, plus unranked mods in lazer
- Import an existing osu! profile: name, scores, avatar, etc.
- Filter which plays are tracked: ranked status, mods, mapper, etc.
- Remove scores
- pp recalculated automatically for pp reworks

**Useful for**

- Multiple profiles without multi-accounting
- Alternative playstyles: mouse, tablet, etc.
- Rank speedruns and restriction challenges

**Supports**

| Clients                            | Game modes                    | Platforms             | Languages |
| ---------------------------------- | ----------------------------- | --------------------- | --------- |
| stable, lazer, McOsu, neki, neomod | standard, taiko, catch, mania | Windows, macOS, Linux | 16        |

**Last updated**

- **pp:** [osu! 2026.916.0](https://github.com/ppy/osu/releases/tag/2026.916.0), July 2026 pp rework
- **Global rank estimate:** [December 2026](https://data.ppy.sh/)

## Installation

1. [Download the latest release](https://github.com/jonathant09/osu-local-profiles/releases/latest) for your OS and unzip the folder.
2. Run the app as follows:

| Platform | Start                                      | Location when running |
| -------- | ------------------------------------------ | --------------------- |
| Windows  | run `osu! local profiles.exe`              | system tray           |
| macOS    | run `osu! local profiles`                  | menu bar              |
| Linux    | run `./osu-local-profiles` or `./start.sh` | system tray           |

3. It opens in your browser; if not, go to http://localhost:7272.

**Mac users:** To allow the app to run, go to **System Settings -> Privacy & Security -> Open Anyway**, or run `xattr -dr com.apple.quarantine .` in the folder from Terminal.

## Building from source

```
dotnet run --project dotnet/App   # runs the app from this folder, on its data/ (needs the .NET 10 SDK)
npm install                       # for the packaging scripts
npm run package -- --native       # builds the release package for this system
npm run check:port                # runs the C# tests
npm run check                     # typecheck plus the Node tests
```

Open <http://localhost:7272>. 
Go is only needed to build the tray launcher. Node.js 24 runs the packaging scripts and the tests of the page, the packaging and the launcher.

## Warnings for other clients

| Client     | Warnings |
| ---------- | -------- |
| osu!stable | • Scores are only tracked once you exit the results screen<br>• Incomplete plays (fail, quit, retry) and ranked status are read from the game while the app runs (Windows only, on by default in Settings → Tracking)<br>• Without lazer, a beatmap counts for pp until you've selected it in osu!stable |
| McOsu      | • McOsu-only mods (Nightmare and experimental mods) show as one **MC** mod<br>• Incomplete plays (fail, quit, retry) are not tracked<br>• pp may differ between McOsu and this app |
| neki       | • **Unranked maps count for pp** if lazer isn't installed, unless osu!stable has shown the map's status<br>• neki's extra mods count as lazer's mods (unranked)<br>• Quits and fails count as **Not submitted** |
| neomod     | • Incomplete plays (fail, quit, retry) are only tracked with neomod's hidden `save_failed_scores 1` on, as **Not submitted**<br>• neomod-only experimental mods show as one **NEO** mod<br>• pp may differ between neomod and this app |

## Technologies Used

| Technology                         | Used for                       |
| ---------------------------------- | ------------------------------ |
| C# / .NET 10                       | app, self-contained            |
| ASP.NET Core (Kestrel)             | the local web server           |
| Microsoft.Data.Sqlite              | profiles database              |
| Vanilla DOM, ES modules and CSS    | profile page                   |
| Official `ppy.osu.Game.Rulesets.*` | official pp calculator         |
| Go + `fyne.io/systray`             | tray and menu bar launcher     |
| GitHub Actions                     | CI and cross-platform releases |

## Online fetches (optional)

| host               | used for                                                      |
| ------------------ | ------------------------------------------------------------- |
| `assets.ppy.sh`    | beatmap cover art and medal icons                             |
| `a.ppy.sh`         | avatar, when importing an existing profile                    |
| `data.ppy.sh`      | global rank curves, at most once a day                        |
| `osu.ppy.sh`       | import existing profile details, scores, beatmaps             |
| `b.ppy.sh`         | song audio previews                                           |
| `github.com`       | app updates and patch notes                                   |
| `api.github.com`   | publishing your profile to GitHub Pages, when connected       |
| `googleapis.com`   | backups to your Google Drive, when connected                  |

## Play tracking flow for completed plays

App watches for a new `.osr` replay file:

```
  lazer:  %APPDATA%/osu/files/**        ─┐
  stable: <osu!>/Data/r/*.osr           ─┴─→ new file detected (file watcher)
                                                     │
                            first bytes look like a replay?
                                                     ▼
                   parse .osr  →  mods, hits, combo, score, timestamp
                                                     ▼
                  beatmap MD5  →  beatmap id + ranked status   (offline)
                                                     ▼
         local .osu  →  osu!'s own difficulty/pp calculator  →  pp   (offline)
                                                     ▼
                          store → recompute profile → live update
```

Stable's `Songs` folder is watched to detect beatmaps downloaded while the app is running

## Incomplete plays (fail, quit, retry) - *lazer, osu!stable, neki and neomod*

App reads from lazer's session log to track incomplete plays:

```
  lazer:  %APPDATA%/osu/logs/<session>.runtime.log  ──→ osu! accepted a submission
                             <session>.network.log  ──→ ...for this beatmap
                                        │
                    did it reach a results screen?  ──yes──→ it is a pass; its replay
                                        │                    is already being tracked
                                        no
                                        ▼
                   an unfinished play: counted, with no score attached
```

osu!stable keeps no record of them, so the app reads the game while it runs, as overlay tools do (ported from [tosu](https://github.com/tosuapp/tosu)). It only reads, on Windows:

```
  stable: osu!.exe's memory, a few times a second  ──→ screen, beatmap, play, retry count
                                        │
                    beatmap selected or played  ──→ its ranked status, onto its scores
                                        │
                    play left without a results screen, or health ran out
                    (quit, retry, fail)  ──→ an unfinished play: counted, with no score attached
```

neomod keeps its fails, quits and retries as replays (grade F) once its hidden `save_failed_scores` is on (`save_failed_scores 1` in its console). Those are tracked as unfinished plays rather than scores.

## Limitations

- pp reworks arrive as app updates: install them when offered, or turn on **Auto-update**
- Global rank is an estimate, from a curve built on data.ppy.sh's player samples (updated automatically)
- Country rank not supported (small sample size)
- Incomplete plays (fail, quit, retry) not supported in McOsu, in neomod only with its `save_failed_scores` on, and in osu!stable only while the app is running, on Windows.

## Contributing

Pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md).

## Credits

Thank you to [Sheppsu's project](https://github.com/Sheppsu/osu-score-tracker) and [Kariyu's video](https://youtu.be/5wVU4kYC3So) for the project inspiration.

- [FlareonGhh](https://github.com/starhollow2008/osu-local-profiles-ext-media) - Other icons provider: recent feed icons for level-ups and new bests (CC BY 4.0)
- [ppy/osu](https://github.com/ppy/osu) - official rulesets and performance calculator
- [ppy/osu-web](https://github.com/ppy/osu-web) - mod glyphs, grade badges, stable's grade letters, the guest avatar, default banner, mode icons, mod badge styling (AGPL-3.0-or-later, © ppy Pty Ltd), plus mod and medal definitions
- [data.ppy.sh](https://data.ppy.sh) - public ladder dumps behind the pp-to-rank curves
- [Twemoji](https://github.com/jdecked/twemoji) - country flag artwork
- [tosu](https://github.com/tosuapp/tosu) - how osu!stable is read while it runs: its memory patterns and pointer offsets (LGPL-3.0)
- [fyne.io/systray](https://github.com/fyne-io/systray), [godbus/dbus](https://github.com/godbus/dbus) and [golang.org/x/sys](https://pkg.go.dev/golang.org/x/sys) for the tray launcher
- [Nunito](https://github.com/googlefonts/nunito) - the page's font (SIL Open Font License)

Full license details in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

## License

[AGPL-3.0](LICENSE)

The page uses artwork and styling from [osu-web](https://github.com/ppy/osu-web) (© ppy Pty Ltd), under
osu-web's own AGPL-3.0 licence. See [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

osu!'s Torus and Venera fonts are not included and are only used if already installed on your PC. Otherwise, Nunito font is used by the app.

This app does **not** log in to osu!, use API credentials, submit anything to your account, or automate/assist gameplay in any way. Signing in to GitHub or Google is optional, only for hosting and backups.

"osu!" and "ppy" are trademarks of ppy Pty Ltd. This is an unofficial community project and is not affiliated with, endorsed by, or associated with osu! or ppy Pty Ltd.
