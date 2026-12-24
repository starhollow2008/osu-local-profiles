# Third-party notices

osu! local profiles is licensed under the **GNU Affero General Public License v3.0 or later**
(see `LICENSE`). It includes artwork and styling from [ppy/osu-web](https://github.com/ppy/osu-web)
under the same licence, and a packaged build also bundles other people's software. All of it is
listed here.

This is a good-faith notice, not legal advice. If you redistribute a build, especially
commercially, check each component's terms against what's actually in `dist/<build>/app/`.

## What a release contains

| component | why it is there | licence |
|---|---|---|
| [Go](https://go.dev) runtime and standard library | compiled into the tray launcher | BSD-3-Clause |
| [fyne.io/systray](https://github.com/fyne-io/systray) | the launcher's tray / menu bar icon | Apache-2.0 |
| [godbus/dbus](https://github.com/godbus/dbus) | the tray icon on Linux | BSD-2-Clause |
| [golang.org/x/sys](https://pkg.go.dev/golang.org/x/sys) | the launcher's Windows system calls | BSD-3-Clause |
| [ppy/osu](https://github.com/ppy/osu) - `osu.Game*`, `osu.Framework`, `osuTK` | osu!'s real difficulty and pp code | MIT |
| [.NET 10 runtime](https://github.com/dotnet/runtime) and [ASP.NET Core](https://github.com/dotnet/aspnetcore) | run the app self-contained; its web server | MIT |
| [Microsoft.Data.Sqlite](https://github.com/dotnet/efcore) and [SQLite](https://sqlite.org) | the app's database | MIT; SQLite is public domain |
| [Realm](https://github.com/realm/realm-dotnet) | osu!'s model types are Realm objects, so it cannot be removed | Apache-2.0 |
| [SixLabors.ImageSharp](https://github.com/SixLabors/ImageSharp) | pulled in by osu!'s beatmap handling | Six Labors Split License (Apache-2.0 for open-source use) |
| [SharpCompress](https://github.com/adamhathcock/sharpcompress) | archive handling in osu!'s IO layer, and the replay block lazer appends | MIT |
| various osu! transitive dependencies | AutoMapper, MessagePack, Newtonsoft.Json, SQLitePCLRaw, Remotion.Linq and similar | individually permissive; see each package on NuGet |
| [tosu](https://github.com/tosuapp/tosu) (© Mikhail Babynichev and contributors) | reading osu!stable while it runs: its memory patterns and pointer offsets for the screen, the beatmap and its ranked status, the play, the retry count and replay watching (`packages/tosu/src/memory/stable.ts`), and its pattern scan (`packages/tsprocess`), ported to C# in `dotnet/App/Clients/Stable/` | LGPL-3.0, combined here under the AGPL-3.0 |

The rank curves in `dotnet/App/Calc/rank-tables/` are derived from osu!'s public
[data.ppy.sh](https://data.ppy.sh) dumps. They hold no personal data, only a pp-to-rank curve
computed from an anonymous sample.

## Artwork and data in the page itself

| component | where | licence |
|---|---|---|
| osu-web's mod glyphs and badge blanks, grade badges, stable's grade letters, guest avatar, the Solo Play, Ranked Play and Daily Challenge icons, and the Ranked Play tier badges | `web/osu-web/`, copied unmodified by `scripts/build-osu-web-art.mjs`; the commit is in `web/osu-web/README.md` | **AGPL-3.0-or-later**, © ppy Pty Ltd |
| osu-web's default profile banner (`c3.jpg`) | `web/osu-web/covers/`, copied unmodified by `scripts/build-osu-web-art.mjs` from the last osu-web commit that still had its built-in banners (`770e5d4`, before they moved to a database table in `6b22ecb`) | **AGPL-3.0-or-later**, © ppy Pty Ltd |
| osu-web's four ruleset icons (the mode switcher) | `web/osu-web/modes/`, each glyph's outline taken from osu-web's icon font `resources/fonts/extra/extra.svg` by `scripts/build-osu-web-art.mjs` and written, unchanged, into a font of its own (`modes.ttf`, by `scripts/truetype.mjs`); osu-web's font itself, which also holds the osu! logo, is not taken | **AGPL-3.0-or-later**, © ppy Pty Ltd |
| styling ported from osu-web's LESS, TSX and CoffeeScript (`mod.less`, `score-rank.less`, `legacy-rank.less`, `mod.tsx`, `game-mode.less`, `game-mode-link.less`, `playmode-tabs.tsx`, `tooltip-default.less`, `tooltip-default.coffee`, `osu-switch-v2.less` (checkboxes), and for Show more details `detail.tsx`, `detail-stats-v2/*.tsx`, `matchmaking.tsx`, `daily-challenge.tsx`, `matchmaking-tier-badge.tsx` and their LESS) | `web/css/profile.css`, `web/css/base.css`, `web/css/osu-web-art.css`, `web/js/badges.js`, `web/js/detail-stats.js`, `web/js/ranked-play.js`; each port names its source file | **AGPL-3.0-or-later**, © ppy Pty Ltd |
| [Nunito](https://github.com/googlefonts/nunito) typeface, the page's font | `web/fonts/nunito/`, the variable font's Latin, Latin Extended, Cyrillic and Vietnamese subsets as Google Fonts serves them, with `OFL.txt` | **SIL Open Font License 1.1**, © 2014 The Nunito Project Authors |
| [Inter](https://github.com/rsms/inter) typeface, me!'s font | `web/fonts/inter/`, the variable font's Latin, Latin Extended, Cyrillic, Cyrillic Extended, Greek, Greek Extended and Vietnamese subsets as Google Fonts serves them, with `OFL.txt` | **SIL Open Font License 1.1**, © 2020 The Inter Project Authors |
| The Recent feed's "new best" and "level up" icons | `web/feed-icons/`, copied unmodified by `scripts/build-feed-icons.mjs` from [starhollow2008/osu-local-profiles-ext-media](https://github.com/starhollow2008/osu-local-profiles-ext-media); the commit is in `web/feed-icons/README.md` | **CC BY 4.0**, © 2026 FlareonGhh |
| [Font Awesome Free](https://fontawesome.com) glyphs `edit`, `pencil-alt`, `chevron-down`, `chevron-up`, `users`, `user-plus`, `bell`, `ghost`, `check`, `trash` and `redo` | the me! empty state's pencil, the pencils that open the me! and banner editors, the cover toggle and profile-row move controls, the Show more details button, the follower and mapper's follower counters, the provisional Ranked Play note, the Daily Challenge tick, the Profiles dialog's delete buttons and the audio player's autoplay control, written as inline paths in `web/index.html`, `web/js/main.js`, `web/js/detail-stats.js` and `web/css/profile.css`. `users`, `user-plus`, `bell`, `ghost`, `check`, `trash`, `chevron-down`, `chevron-up` and `redo` are taken verbatim from Font Awesome Free **5.15.4** (`svgs/solid/`). `edit` and `pencil-alt` are taken verbatim from Font Awesome Free **5.15.4** (`svgs/regular/edit.svg`, `svgs/solid/pencil-alt.svg`), the version osu-web depends on. These are the icons osu-web's own profile page draws in these places, taken rather than redrawn, so they are osu!'s and not an approximation. The font, the CSS and the rest of the package are not taken | icons **CC-BY 4.0**, © Font Awesome |
| [Twemoji](https://github.com/jdecked/twemoji) country flags | `web/flags/*.svg`, generated by `scripts/build-flags.mjs` from `@twemoji/svg` | graphics **CC-BY 4.0**, © Twitter / the Twemoji contributors |
| mod names, types and setting labels | `web/js/mod-definitions.js`, generated by `scripts/build-mod-table.mjs` | facts taken from osu-web's `database/mods.json`, which osu-web generates from ppy/osu (MIT) |
| medal definitions | `dotnet/App/Calc/medal-definitions.json` | as above, from osu!'s own medal list |

The flags are the same artwork osu! uses: `ppy/osu-resources` generates its flag textures from
Twemoji. They're taken from Twemoji directly because osu-resources is **CC-BY-NC 4.0** and Twemoji
is not.

**osu-web's files are used under its own licence.** osu-web's README grants its code, design and
artwork to any project that credits it and is released under the AGPL, as this one is. Its images
are copied byte for byte into `web/osu-web/` and never edited (the ruleset icons, which osu-web has
only as icon-font glyphs, are written unchanged into a font of their own), and code taken from it names
the osu-web file it came from. `docs/osu-web-fidelity.md` sets out what may and may not be taken.

**Not covered by osu-web's licence, and not used here:** the "osu!" and "ppy" names and logos as
branding, which osu-web's README keeps outside its grant as trademarks; the Torus and Venera
typefaces (below); and anything from [ppy/osu-resources](https://github.com/ppy/osu-resources),
which is CC-BY-NC 4.0. "osu!" and "ppy" are trademarks of ppy Pty Ltd. This project is not
affiliated with or endorsed by ppy.

The **Torus** and **Venera** typefaces osu! uses are commercial (Paulo Goode / Monotype), licensed
by MyFonts to osu!'s website alone, and are **not bundled**. They're named first in the page's
font stack, so a machine that already has them uses them; others use Nunito, which ships with the
app, or the system's own font when Settings -> Appearance -> Font says so.

## Code first released under the MIT licence

Releases up to and including v1.22.0 were released under the MIT licence, and remain available
under it. Their code, including contributions made under it, continues here under the AGPL,
which the MIT licence permits; its notice is kept, as the MIT licence requires:

> Copyright (c) 2026 jonathant09
>
> Permission is hereby granted, free of charge, to any person obtaining a copy of this software
> and associated documentation files (the "Software"), to deal in the Software without
> restriction, including without limitation the rights to use, copy, modify, merge, publish,
> distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the
> Software is furnished to do so, subject to the following conditions:
>
> The above copyright notice and this permission notice shall be included in all copies or
> substantial portions of the Software.
>
> THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING
> BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
> NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM,
> DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
> OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

## What is left out of a build

The packaging script removes part of osu!'s dependency tree. One removal matters for licensing
rather than size:

- **The native BASS binaries** (`bass.dll`, `bass_fx.dll`, `bassmix.dll`, `basswasapi.dll`). BASS
  is [un4seen](https://www.un4seen.com/)'s commercial audio library, free for non-commercial use but
  not freely redistributable. This app never plays a sound and the native libraries only load on
  demand, so they're removed. The managed wrapper `ppy.ManagedBass` (MIT, by ppy) stays, because
  osu.Framework references it and the app won't start without it.

The rest is dead weight: `osu.Game.Resources.dll` (fonts, textures and audio samples), localisation
assemblies, and native libraries the app never loads. .NET's own libraries are partially
trimmed; osu!'s and every third-party library are shipped whole. Each build checks that the trimmed
app gives exactly the same answers as the untrimmed one before shipping it (`docs/roadmap.md` 5.60).

Some libraries ship even though pp doesn't need them, because osu.Framework's startup loads nearly
the whole assembly graph (NUnit, Sentry, OpenTabletDriver and others) and removing any of them stops
the app starting. Sentry is present but inert: nothing calls `SentrySdk.Init`, so no telemetry is
collected or sent.

## Built on a player's machine, never shipped

Settings -> Calculator can build `tools/RosuCalculator/` on a player's own machine, where cargo fetches
these then. None of them is distributed with this app, in source or built.

| Component | Source | License |
| --------- | ------ | ------- |
| rosu-pp and rosu-pp-older, by MaxOhn | crates.io, and https://github.com/MaxOhn/rosu-pp-older | MIT |
| rosu-pp's July 2026 rework, `third_party/rosu-pp-202607` | https://github.com/wassuemir/osu-pp-calculator | MIT (that folder's own license; the rest of that repository is not open source and is not used) |

## What this project does not do

- It never logs in to osu! and uses **no API credentials**.
- It never submits, changes or interferes with anything in your osu! account.
- It only **reads** replays and beatmaps on your disk, and never writes to osu!'s own files or
  databases (`online.db` is opened read-only).
- It does not automate, assist or alter play in any way.

The hosts it contacts are public and need no login: `assets.ppy.sh` and `b.ppy.sh` for cover art,
medal icons and song previews; `osu.ppy.sh` when you press a button that looks something up
or imports it, to download a beatmap a score needs, and, for a profile linked to your own osu!
account, to read that account's leaderboard places, Daily Challenge and Ranked Play at launch and
after plays; and GitHub, to check for updates, which
`"checkForUpdates": false` turns off.
