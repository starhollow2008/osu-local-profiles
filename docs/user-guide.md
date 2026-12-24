# User guide

What each part of the app does. The README covers installing; `docs/architecture.md` covers how it
works inside.

## Running it

| Platform | Start it with | Where it lives while it runs |
| -------- | ------------- | ---------------------------- |
| Windows | double-click `osu! local profiles.exe` | the system tray |
| macOS | double-click `osu! local profiles` | the menu bar |
| Linux | run `./osu-local-profiles` (or `./start.sh`) | the system tray |

There's no console window. The icon's menu has **Open profile**, **Open log** and **Quit**, and on
Windows and Linux clicking the icon opens the page. The page has **Quit** at the top right, which
opens **Restart** and **Quit**, and a pause button to stop recording without closing. Restart is there
when the app was started from its icon, `start.sh`, or in a copy built from source, `start.bat` or
`npm start`. Starting the app again while it runs just opens the
page. Output goes to `data/logs/app.log`.

On Linux, a desktop with no tray (GNOME without the AppIndicator extension) gets no icon, but the
app still runs; start it again to open the page. With no desktop, `./start.sh` runs it in the
terminal.

**Options -> Launch on startup** (also in **Settings -> System**) starts the app in the tray when you sign in to your computer,
without opening the page; open it from the icon when you want it. It's off by default, and kept by
your system (Windows' startup apps, a macOS login agent, a Linux autostart entry), so turning it off
in Task Manager shows in the menu too. If you move the app's folder, turn it on again from the new
place. It's only in the downloaded app, not when run from source.

Windows may say it protected your PC from an unrecognised app, because the build isn't signed:
press **More info**, then **Run anyway**. It asks once.

macOS refuses the first launch for the same reason. Double-click `osu! local profiles`, close the
message, then in **System Settings -> Privacy & Security** press **Open Anyway** and confirm. (On
macOS 14 and earlier, right-click it and choose Open.) The launcher then lifts the quarantine from
the rest of its folder, so you don't need to allow apps from anywhere. Running
`xattr -dr com.apple.quarantine .` in the folder from Terminal does the same.

**The page opens straight away, even the first time.** On a first run the app reads your osu!
folder to match scores to beatmaps, which takes seconds to a few minutes depending on your library.
A bar at the top shows progress, and anything you play meanwhile is added, with pp, when it
finishes.

Plays set before a profile was created are never imported unless you ask, so switching the app on
doesn't pull in plays from your normal playstyle. See
[Importing plays you set while it was closed](#importing-plays-you-set-while-it-was-closed).

## Platform support

| Platform | State |
| -------- | ----- |
| **Windows** | Verified on both osu!lazer and osu!stable. |
| **Linux** | Tested and packaged on CI, but nobody has run it against a real osu! install yet. |
| **macOS** | The same, with Apple silicon and Intel builds. |

On Linux or macOS, `./app/osu-local-profiles-app --check-only`, run in the app's folder, reports
whether osu! was found and whether the pp calculator starts. If osu! isn't found, point
`installRoots` in `data/config.json` at it, and please open an issue with the path.

**osu!stable on macOS and Linux** runs under Wine, with no single layout. Wineskin bundles, plain
`~/.wine` prefixes, CrossOver bottles and osu-winello are all checked. Anything else needs
`installRoots`.

**Options -> Settings -> Tracking -> osu! folders** shows what was found and lets you add a folder by hand. If no osu!
install is found, the page still opens so you can point at one.

**osu!'s development client** (a Debug build of [ppy/osu](https://github.com/ppy/osu) run from
source) is found too, and tracked beside osu!lazer. It keeps its own folder next to lazer's
(`osu-development`, or `osu-development-2` and so on with `--debug-client-id`). Its plays count
toward the same profile, including mods you made yourself. It signs in to osu!'s development
server, so the account in its `game.dev.ini` counts as you.

## Plays that were never finished

osu! counts a play you quit, retried or failed, but osu!lazer only saves a replay for a map played
to the end. On one real session that was 26 of 45 counted plays with no replay. So the app reads
them from lazer's own session log, which records when osu! accepted each play.

That needs osu! to be signed in, which is also when osu! counts the play, so the two agree. These
plays have no accuracy, combo, mods or pp, because lazer never records any. They count toward your
play count, monthly play counts and Most Played, and show in Recent Plays as dimmed rows (see
[Unfinished plays in Recent Plays](#unfinished-plays-in-recent-plays)). You can remove them like a
score.

### Offline or signed out

Offline, osu! counts nothing, but lazer still logs `No token, skipping score submission`. The app
reads that line for solo plays that didn't reach a results screen, and matches the beatmap by the
name in the log, so this works without lazer's online beatmap database.

These count by default toward the play count, monthly play counts, Most Played, Recent Plays (as
**Not submitted**) and Total Play Time. osu! never received them, so counting them doesn't
contradict your osu! profile. To match your osu! profile exactly, turn off **Settings -> Tracking ->
Count plays osu! could not submit**; they're still recorded, so turning it back on loses nothing.
The log can't say whether osu! would have counted an attempt (it ignores a play with no hits), so
an attempt quit before hitting anything counts here.

**Import scores** can bring in attempts from before the app was running.

## osu!stable is different

Stable keeps less on disk than lazer, so the app also reads it while it runs, as overlay tools such
as tosu do: **Settings → Tracking → Read osu!stable while it runs**, on by default, on Windows. It only
reads, and the line under it says whether it's reading now.

- **A score arrives when you leave the results screen**, not when the play ends, because that's when
  stable writes the replay.
- **Plays you quit, failed or retried are counted while the app is running**, failed multiplayer plays
  included, read from the game as they happen. Stable writes no replay or log for them, so ones from
  before the app was running, or with reading turned off, can't be counted.
- **Slider breaks are counted while you play**, and **View Details** shows them beside the misses.
  A replay doesn't record them, so plays from before the app was running, or with reading turned
  off, show none. lazer scores show **slider tick** hits out of the map's total instead, as osu! does.
- **Each beatmap's ranked status is read from the game** when you select or play it, so its plays
  follow your *Include pp for unranked beatmaps* settings. With osu!stable and no osu!lazer, a beatmap
  you haven't selected since then still counts toward pp, as stable's files don't say whether it's
  ranked. Install osu!lazer alongside and every status resolves.

The page says the first two once, wherever a stable install is found, with **Don't show again**.
The evidence is in [roadmap.md](roadmap.md) under 5.12.

## McOsu is different

- **Only finished, passed plays are tracked.** McOsu keeps no record of fails, quits or retries, so
  they don't count in Recent Plays or toward the play count.
- **pp comes from osu!'s current pp system**, so it can differ from the pp McOsu shows.
- **McOsu plays have no replay to download.** McOsu doesn't save one.
- **McOsu-only mods (Nightmare and experimental mods) show as one MC mod.** Plays with it count
  toward pp only while [unranked mods are counted](#include-pp-for-unranked-mods).

## neki

[neki](https://nekigame.nekiak.com/) plays from an osu!stable folder and saves its replays there, or
in its own folder since neki 1.2.0. It's found wherever it was installed
(`AppData\Local\Programs\neki`) and its plays are tracked as **neki**, apart from stable's.

- **Plays are scored as osu!stable scores them**, with the Classic mod, as on stable.
- **neki's extra mods count as osu!lazer's**: Difficulty Adjust, Mirror, Random, Alternate and
  Single Tap, a custom rate as Double Time or Half Time at that speed, and No Lock as Classic with
  note lock off. Practice and Pitch change nothing. Plays with them count toward pp only while
  [unranked mods are counted](#include-pp-for-unranked-mods).
- **Quits and fails count as Not submitted plays**, the same as osu!lazer's offline attempts. They
  follow **Count plays osu! could not submit**. A retry in the middle of a play may leave nothing.
- **Import scores** brings in neki's quits and fails as far back as neki still lists them.

## neomod

[neomod](https://github.com/neomodnet/neomod) is a folder you unzip anywhere. On Windows it's found
wherever you've run it from, the next time the app starts. Otherwise add the folder with
`neomod.exe` in it under **Options -> Settings -> Tracking -> osu! folders**. Its plays are tracked as
**neomod**. Only the Windows x64 build has been looked at.

- **Plays are scored as osu!stable scores them**, with the Classic mod.
- **Fails, quits and retries are tracked once you turn on neomod's hidden `save_failed_scores`**:
  type `save_failed_scores 1` in neomod's console, which keeps it. They count as **Not submitted**,
  as neomod doesn't play on osu!'s servers. Without it, neomod keeps only passes.
- **Its speed and CS/AR/OD/HP settings count as Double Time, Half Time and Difficulty Adjust**, and
  Singletap, Alternate, Traceable and Freeze Frame as osu!lazer's mods. AR or OD locked to the speed counts as the Difficulty Adjust value it works
  out to. Its other experimental mods and note lock settings show as one **NEO** mod and don't
  change pp. A value past what Difficulty Adjust allows leaves a play without pp, and so does a
  speed outside 0.5x-2x, unless a rosu-pp rework from 2024 on calculates your pp.
- **neomod doesn't save Flip, Approach Different or Strict Tracking** with a play, so plays show
  without them.
- Plays with any of these count toward pp only while [unranked mods are
  counted](#include-pp-for-unranked-mods).
- The browser version keeps its plays in the browser, out of this app's reach.

## The profile page

Under the rank graph are osu!'s three figures: **Medals** (every medal across all modes), **pp**,
and [**Total Play Time**](#total-play-time).

**Settings -> Appearance -> Keep the section links at the top when scrolling** keeps the row of
section links under the cover at the top of the window. Off by default.

Long sections start at five rows with a **show more** button (see [Show more](#show-more)). Both
charts show values on hover, by day on the rank graph and by month on Play History.

**Recent** lists the profile's milestones: when it started, levels, new best performances and
medals. With your own osu! account linked (Profiles -> Import from osu!), it also shows where your
plays placed on osu!'s leaderboards, *Tangy achieved rank #488 on ...*, as osu!'s profile does, with
your name and the beatmap linking to their osu! pages. Only
plays this profile tracked count, so another playstyle's ranks stay out, and osu! posts these only
for high placings. They're asked for when the app starts and shortly after a play, and kept once
fetched. osu! lists only the newest 100 events, so ranks set while you were offline for a long
stretch may have gone.

Global rank is an estimate (see [Known limitations](#known-limitations)). Country rank
needs the osu! API: create an OAuth application in your osu! account settings and enter its ID and
secret in **Settings → Tracking → osu! API**. The global rank can come from there too.

The button at the right of the figures, **Show more details**, shows Ranked Play and Daily Challenge
(from a linked osu! account), Country Ranking, and the global rank coloured by its tier. In the first
view, only Country Ranking is on by default; **Settings -> Appearance** changes
each.

The page opens on the mode you played most recently.

The flag in the top right switches the page's language, and the first launch asks.

### Rearranging the page

Hover a section and use the arrows in its top right corner, or drag it by the grip. The order is
saved with the profile. A new profile starts as osu!'s does: me!, Recent, Scores, Historical, then
Recent Plays, Beatmaps and Medals. A profile from before 1.31.0 keeps the order it had. The arrows also work from the keyboard and on a touchscreen.

To hide a section, untick it under **Options -> Settings -> Appearance -> Profile sections**. It disappears
from the page, its tab and saved web pages, and comes back where it was when ticked again.

## Profiles

**Options -> Profiles** manages several playstyles side by side ("left hand", "mouse only"), each
with its own scores, pp, level and start date. Only the selected one records plays. Type a name and
press **Create & switch**, then choose **Start fresh** for an empty profile that tracks from now, or
**Duplicate** to start from a copy of another profile: its scores, settings, medals, favourites, link,
pictures and me!. Rename a profile in Edit profile. **Options -> Settings -> Profile** (or a
click on the avatar or the name) edits and resets the current profile, imports from an osu!
account, and has **Keep Favorite Beatmaps the same on every profile**.

Deleting a profile deletes its scores and asks for confirmation. The last profile can't be deleted;
use **Reset this profile** at the end of Edit profile instead.

### Editing the profile

Under *Edit profile*, or click the avatar or the name:

- **Name** renames the profile.
- **Country** is a two-letter code, shown as a flag.
- **Playstyle** shows under the name.
- **Picture** and **Banner** take a PNG, JPEG, WebP or GIF, or come from an osu! account (below).
  Both are per profile.

All optional. With no picture the page shows osu!'s guest avatar, and with no banner osu!'s default
one.

### Importing from an osu! profile

Under *Import from osu!*: type a username, user id or profile link, press **Look up**, tick what to
copy, and press **Import**. A bar shows how far it has got. You can close Profiles while it runs:
the import keeps going, and its bar moves to the top right of the page. **Stop** ends it after the
part in hand, and keeps what was already copied.

| What | Ticked to begin with |
| ---- | -------------------- |
| Avatar | yes |
| Banner | yes |
| Flag | yes |
| me! | yes (replaces this profile's me!) |
| Favorite beatmaps | no (added to the list) |
| Mapped beatmaps | no |
| Medals | no |
| Best performances and pinned scores | no |
| First place ranks | no |

**Mapped beatmaps** brings in the account's own beatmapsets, listed under **Beatmaps** after Favorite
Beatmaps as on osu!: Ranked, Loved, Guest Participation, Pending, Graveyarded and Nominated Ranked,
each only when it has any. From then on the app asks osu! for them again at most once a day, at a
launch or a switch to the profile. Unlinking the account removes them.

**Best performances and pinned scores** bring in up to 200 plays per mode, so a profile's pp and
accuracy match the website even for plays set on another PC. See
[Scores without a replay](#scores-without-a-replay).

**First place ranks** brings in every score you hold #1 on osu! with, in every mode, as scores of
the profile that count like best performances, and lists them under **First Place Ranks**, below
Best Performance. Each needs its beatmap to be priced, so thousands of first places on beatmaps you
don't have can take a while; it runs in the background like the rest of the import. After that the
list keeps itself current: a #1 you set while the app runs is added, osu!'s "lost first place" takes
one off (the score stays, and so do your pp and play count), and each launch asks osu! how many
you hold, reading the list again only when that changed. Losing first place is noticed the next time
the app starts or after your next ranked play, not the moment it happens.

**Medals** copies the medals the account already has, with their dates, but only the ones this app
has (see [Medals](#medals)). They join the medals your plays here earn, and a medal shows whichever
came first. Importing again replaces what the last import copied; resetting clears them.

Importing links the profile to that account, and is never automatic. A brand-new install offers it
once as an optional welcome; any way of closing it dismisses it for good. Nothing is sent to
`osu.ppy.sh` until you press a button, and there's no login or API key. If osu! is signed in on this
machine, its username is suggested, read from osu!'s own config file.

You can import someone else's account (an alt, a friend, a banner you like). It never decides which
plays are yours: that's whoever osu! says is signed in here, and replays other players set (ones you
watched) are left out on that basis. Plays with no name, lazer's `Guest`, and plays osu! never
received are always yours, unless the replay was copied in long after it was played, such as a
top play someone shared. Names osu! can't confirm, like a private server's, can be added under the
filter's [Player names](#player-names).

## The me! section

osu!'s description box, at the top of the page. Click it to write something; each profile has its
own.

It's written in **BBCode** with osu!'s toolbar (Bold, Italic, Strike Out, Header, Link, Spoiler Box,
lists, Image, Image Map and Font Size) and **Preview**. Paste or drop an image into the box, or press
Image with nothing selected, and it's stored with the profile. Up to 60,000 characters, so a page
imported from osu! arrives whole.

The app draws it with its own renderer: everything is escaped first, and only known tags become
formatting. An unknown or unclosed tag shows as typed, so a page imported from anyone's profile is
as safe as one you wrote.

## Scores

### Every score

Best Performance stops at 100, as on osu!. **scores**, beside **player info** at the top left, or
**All scores** beside the Scores heading, opens every score of the mode on a page of its own.

It starts as Best Performance without the cap: your best score on each beatmap, among those that
count toward pp, by pp. From there:

- **Best per beatmap** or **Every play**.
- **Sort** by pp, score, accuracy, combo, stars, misses, playcount, date played or beatmap, from the
  menu or by clicking a column's name. The arrow beside it turns the order round.
- **Search** finds every word you type in the artist, title, difficulty, tags or mapper. Mapper is
  osu!'s own record of who mapped the difficulty, so guest difficulties are found by the guest.
- **Filters**: scores that don't count toward pp as well, mods (a play needs all of those picked),
  grade, client, stars and the dates played.
- **Playcount** is every attempt on that beatmap, as Most Played counts it.
- It shows osu!'s rows; the button beside them, by Export, switches to a **table**.
- **Export** downloads the whole list as it stands, sorted and filtered, as CSV, Excel or JSON.
- It shows 100 at a time. **show more** adds the next ones, **show all** the rest, and the menu
  beside them changes how many at a time.

The list remembers how you left it, per profile. Each filter in use shows as a chip you can x out,
and **Reset** puts everything back but the table or rows choice and how many at a time.

### Pinning and removing scores

Every score row has a **⋯** menu.

- **Pin to profile** puts it under **Pinned Scores**, above Best Performance. Pins are per mode and
  don't have to be in your top 100. Reorder by dragging, or with **Move up** / **Move down**.
- **Remove from profile** takes the score out of every section and every total: pp, play count,
  ranked score, level, the charts and Most Played.

**Select**, on the page of every score, puts a tick box beside each row: tick several, or **Select
all shown**, then **Pin**, **Unpin** or **Remove** them at once.

A new score's notice says how much it moved your total pp, and so does removing a score or putting
one back.

Removing never deletes anything. Removed scores can be put back from **Options -> Settings ->
Removed scores**, one at a time or several with their tick boxes and **Put back selected**. (If the row were deleted, the replay still in osu!'s folder would be imported again
next time, as a new play.)

To delete one for good, press the **red minus** beside it in Removed scores, or **Delete all
permanently**. Only the replay's fingerprint is kept, so it's never imported again. A reset clears
those too.

### View Details

**View Details** opens the score like osu!'s score page, in a card over the profile: the beatmap,
cover, grade, osu!'s accuracy dial (or the big grade letter for an osu!stable score), mods, total
score, who played it, when and on which client, and every judgement.

Below that is the **pp breakdown**: how much came from aim, speed, accuracy and flashlight (taiko:
difficulty and accuracy; mania: difficulty; catch has none), with the osu! release that priced it.
Close the card with the X, Escape, or a click beside it. Its own **⋯** has Pin and the rest.

The score's **Global Rank** and **watch count** aren't shown, since a local profile has no
leaderboard.

**Every score has its own page** at `http://localhost:7272/scores/<number>`. The card's **⋯** menu
has **Copy link**, and **Save screenshot** / **Copy screenshot** for the card as a picture, made by
the Chrome or Edge already on your computer. A link keeps working after you switch profiles.

### Download Replay

Saves the score's replay to your Downloads folder, the exact file osu! wrote, named the way
osu!lazer names an exported replay (for example `Tangy playing Taylor Swift - Cruel Summer (funny)
[Seolv's Hard] (2026-09-10_20-36).osr`). Offered for any finished score with a replay. If osu! has
since deleted the file, the page says so.

### Two scoring scales

**Options -> Lazer scoring**, on by default as on osu!:

- **Lazer scoring** (on) is osu!'s standardised scale, where a nomod SS is 1,000,000.
- **Classic scoring** (off) is the older uncapped scale: stable's own number for a stable play, and
  osu!'s classic conversion for a lazer play.

Both come from osu!'s own code and are stored per score, so switching is instant. It changes every
row and card, Total Score, Ranked Score and the level together.

osu!stable plays are listed **with the Classic mod**, as on osu!, which adds CL to every stable score
before scoring it. That's display only: medals, play time and pp eligibility use the mods you chose.

## Medals

A Medals section like osu!'s, limited to medals a local profile can decide. Names, descriptions,
icons and thresholds are osu!'s own. They're grouped as on osu! (**Mod Introduction**, then **Skill
& Dedication**). Hover a medal for its card. A newly earned one appears in **Recent**, and the
page announces it.

What exists differs by mode, as on osu!:

| family | osu!standard | taiko, catch, mania |
|---|---|---|
| Combo | 500 / 750 / 1,000 / 2,000 | none |
| Plays | 5,000 / 15,000 / 25,000 / 50,000 | none |
| Hits | none | four tiers, per mode |
| Beatmap pass | 1★ to 10★ | 1★ to 8★ |
| Beatmap full combo | 1★ to 10★ | 1★ to 8★ |
| Rank | top 50,000 / 10,000 / 5,000 / 1,000 | the same |

A star medal is for its own star rating only: a 5.4★ pass earns the 5★ medal alone. The rating
includes your mods, and as on osu!, only a ranked or approved map counts (not qualified or loved),
with no mod that makes it easier or plays it for you, and on osu!mania no key mod or Dual Stages.

**Mod Introduction** is shared by every mode: your first pass with a mod on its own at default
settings (Easy, No Fail, Half Time, Hard Rock, Sudden Death, Perfect, Double Time, Nightcore,
Hidden, Flashlight, and Spun Out in osu!standard), plus lazer's **Conversion** and **Fun** mods.
Classic doesn't count as a second mod, Nightcore isn't Double Time, and a failed play earns nothing.

Medals are worked out from your scores, so removing a score removes a medal it earned. Medals
imported from osu! are the exception. **Rank** medals use the estimated rank. **Full combo** needs
the beatmap's maximum combo; scores tracked before that was recorded show as unknown, and **Other
settings** can recalculate them.

## Total Play Time

Counted as osu! counts it: for each play, the beatmap's length divided by the play's speed, or the
time from starting to submitting it, whichever is less. So DT counts two-thirds of the map, and
quitting after thirty seconds counts thirty seconds.

- A **finished score** counts the beatmap's length at the speed played.
- An **unfinished play** counts the time between osu! starting it and accepting it, from lazer's
  log, capped at the map's length. Unfinished plays tracked before 1.5.0 count nothing.

## Favorite Beatmaps

The **Beatmaps** section, as on osu!. In the **⋯** menu of any row in **Scores** or **Recent
Plays**, choose **Favorite this beatmap**. It appears as osu!'s beatmap card. Hover the difficulty
dots for each difficulty's name and star rating. The play button on the cover plays osu!'s short
preview of the song, streamed only when pressed.

While a preview plays, osu!'s audio bar appears in the bottom right corner: previous and next,
play/pause, seeking, volume, and autoplay of the next favourite. Your browser remembers the volume,
mute and autoplay.

**Every profile shares one list** by default. Turn that off under **Options -> Settings -> Profile
-> Every profile** and each profile keeps its own copy; turning it back on merges them. You can
**Import** any account's favorites from **Options -> Settings -> Profile**.

Favorites are never sent to osu!. Favouriting makes one request to `osu.ppy.sh` for the beatmap's
details, which are kept so the card works offline. With no connection the favourite is still saved,
and the card shows what your machine knows until it can be filled in.

## Play tracking filter

**Options -> Play tracking filter** (also in **Settings -> Tracking**) decides which plays this profile records at all.

It's **off by default**, and switching it on changes nothing by itself, since every criterion starts
wide open. There are eleven:

| | |
|---|---|
| **Beatmap rules** | Which beatmaps count, by title, artist, mapper and more. See [Beatmap rules](#beatmap-rules). |
| **Mode** | osu!, osu!taiko, osu!catch, osu!mania. |
| **Client** | osu!stable, osu!lazer, McOsu, neki, neomod. A stable play imported into lazer counts as stable. |
| **Player names** | The names the play was set under. See [Player names](#player-names). |
| **Difficulty** | The star rating as played, mods included. |
| **Mods** | Every mod in all four modes, each *may*, *must* or *must not* be used, plus a nomod badge. |
| **Categories** | Ranked, Qualified, Loved, Pending, Work in progress, Graveyarded, Never submitted. |
| **Length** | How long the beatmap runs at the speed played. |
| **Date added** | When the beatmap arrived on this machine. |
| **Date submitted** | When it was first uploaded to osu!. |
| **Date ranked** | When it was ranked, approved or loved. |

**A play the filter turns away isn't tracked**: no score, no pp, no play count. So the app tells you
each time: a line in the log, a message naming the criterion, a count in the Options menu, and a mark
on the menu entry while a filter is narrowing anything. It's also listed under [Plays not
tracked](#plays-not-tracked). **Import scores** applies the filter too, and can be told to
ignore it for one import.

### Player names

A play is tracked if it was set under a **ticked** name. The list shows the names found on your plays
and where osu! is signed in, with the clients and how many plays each has. Untick a name to stop
tracking it, or type one into the box and press **Add name**. **Every name** goes back to tracking
any name, including ones not seen yet. Once you untick a name, only the ticked names are tracked.

- **No name** is plays set signed out on stable or neomod, neki's and neomod's Guest, and lazer's
  `Guest`. All of them write no name, or the word Guest, so they're one box.
- **Names you add count as yours** even while the filter is off. That's how a private server's
  name, which osu! can't confirm, gets tracked at all.
- **Ticking a name doesn't bring back plays already turned away under it.** The next **Import past
  plays** does. **Track anyway** brings back one play at a time.
- lazer's fails and quits don't say who played them, so this never turns them away. neki's do, and
  are judged by it.

### Beatmap rules

A play is tracked if its beatmap matches **any** rule. Each rule is one or more conditions, and a
rule matches when **all** of them do. With no rules, every beatmap counts. A sentence under the rules
says what they track.

A condition is a field, a test (**contains**, **is** or **doesn't contain**) and what to look for.
Separate several values with commas; any one of them will do. Capitals don't matter.

| Field | What it looks at |
|---|---|
| **Any field** | The title, artist, difficulty name and beatmap set owner together. |
| **Title**, **Artist** | Including the song's original-language name. |
| **Difficulty name** | The difficulty's name, like "Insane". |
| **Mapper** | Whoever mapped that difficulty, guest difficulties included. |
| **Beatmap set owner** | Who made the beatmap set. |
| **Source**, **Tags** | The beatmap's Source and Tags. |

**Mapper** uses osu!'s own record of who mapped each difficulty. That record covers ranked, approved
and loved maps, when osu!lazer is installed, and it knows every account by its current name, so a
map made under an old name still counts. For other maps, Mapper looks for the name as the set owner,
in the difficulty name or in the tags, so add your old names too. For example, to track every
difficulty Blue Dragon mapped, under any of his names:

> **Rule 1:** Mapper is `Blue Dragon, Mismagius, Froslass`

To track only "Happy" by Justin Bieber, plus everything by one mapper:

> **Rule 1:** Title is `Happy` **and** Artist contains `Justin Bieber`
> **Rule 2:** Mapper is `Blue Dragon`

Filters from before beatmap rules kept working exactly as they did: their keywords became one rule,
**Any field contains** each keyword.

### The mods section

Click a mod to cycle it through three states:

- **may be used** (the starting state): the mod doesn't affect whether a play is tracked.
- **must be used**: every tracked play needs it.
- **must not be used**: no play with it is tracked.

So Hidden left alone with everything else set to *must not* tracks nomod and HD plays. The **nomod**
badge covers what the grid can't: *must* means only plays with no mods, *must not* means never a
nomod play. A sentence under the grid spells out the current selection.

Only which mods were on is compared, not their settings, and an osu!stable play is matched on the
mods you chose (not the Classic mod osu! adds). Autoplay and Cinema aren't listed, since they never
count.

### What it can't judge

- **Plays you quit, failed or retried** have no mods or star rating, so those two criteria don't
  judge them. Dropping them instead would make your play count disagree with osu!'s.
- **With osu!stable and no osu!lazer**, category and both submission dates have no source, so those
  sections say so and stay out of the way.
- **Beatmaps osu! has never ranked, approved or loved have no submitted or ranked date.** Both date
  criteria have an *include beatmaps with no date on record* box, on by default, so narrowing a year
  doesn't quietly stop tracking every graveyarded map.

### Plays not tracked

**Options -> Settings -> Plays not tracked** lists every play this profile turned away and
why: declined by the filter (naming the criterion), set by another player, or a replay that couldn't
be read. Each shows who set it and whether it was turned away while tracking, by Import scores,
or by the import at launch. It's the first place to look when a play never appeared.

**Track anyway** brings one play in regardless, as if you had just played it. It never adds a play
twice, and can't bring back a replay osu! has deleted. Tracking another player's replay asks twice.
The red minus deletes a play for good, as in Removed scores. The list keeps the newest 1,000, and a
reset empties it.

**It's me** appears beside Track anyway on a play set by another player. It asks osu! whether that
name is yours under another name; if it is, every name your account has had counts as yours, and the
plays turned away under them are tracked (the filter still applies).

## Importing plays you set while it was closed

Plays are only tracked while the app runs. **Options -> Import scores** covers the rest: pick
when you played, check what would be imported, then confirm.

- **A preset** (1 hour up to 1 day) imports from that long ago up to now.
- **All** imports every play osu! has kept on this computer. Checking reads every replay, so it can
  take a minute or two.
- **From** and **To** pick your own range. Tick **Earliest** to start from the oldest play, and
  **Now** (ticked by default) to run up to the present.
- Every osu! install is read. To leave a client out, untick it in the filter's **Client**; the
  dialog's **Play tracking filter** button opens it.
- The filter's [Player names](#player-names) decide whose plays it brings in, and it brings back
  plays turned away under a name ticked since.
- It reads osu!lazer's logs as well as replays, so a past session comes back whole: finished plays,
  counted quits and retries, and offline attempts. Each kind is its own tick box with its count.
- A play on a beatmap you no longer have is skipped, and the check says how many.

While it runs, **Import** becomes **Stop**, which ends it after the play in hand. The plays it
already brought in stay.

Only reach back as far as the session you actually played with this playstyle, or you'll pull in
plays from your normal one. It never runs by itself unless you turn on [Import plays set while the
app was closed](#import-plays-set-while-the-app-was-closed).

### Scores without a replay

The same dialog has three ways to add plays osu! no longer has a replay for:

- **Import replay files...** takes `.osr` files you have, for example downloaded from osu!'s website.
  Choose several, or drag them onto the dialog. The app keeps its own copy, so deleting yours loses
  nothing.
- **Import from a score link...** takes a score's link on osu.ppy.sh. **Check** shows the score and
  who set it, and **Import** brings it in.
- **Manually enter a score...** is the last resort: pick the beatmap, and it starts at a perfect,
  full-combo play. Choose whether it was played on osu!stable or osu!lazer, change the judgements and
  combo, press the mods it was set with (on osu!lazer, any mod, with its settings and Classic), and set
  the date. Everything is checked against the beatmap.

For all of these, and for best performances imported from your osu! account, pp is calculated here
from the score's numbers exactly as osu! calculates it, and recalculated here after a pp rework with
no internet needed. A beatmap you don't have is downloaded once and kept. If the real replay of one
of these plays turns up (on your computer, from Import scores, or a file you add), it takes that
score's place, keeping its pin.

A score you typed in is marked **Manually entered by hand** on every row, card and shared page.
Scores from osu! (by link, or with an account's best performances) carry no mark. None of these can
be downloaded as a replay. Any score osu! has gets **View osu! score link** in its ⋯ menu.

## Settings

**Options -> Settings** has a page per topic: **Profile**, **Scores & pp**, **Appearance**,
**Tracking**, **Calculator**, **Removed scores**, **Plays not tracked**, **Share & export** and
**System**. A change applies as soon as you make it. A setting marked **This profile** belongs to
the current profile; the rest are saved to `data/config.json` for every profile.

The settings below are on **Scores & pp**, except **Unfinished plays in Recent Plays** and
**Show more** (**Appearance**) and **Count plays osu! could not submit** (**Tracking**).

### Include pp for unranked mods

On by default for profiles made from 1.24.0; older profiles keep osu!'s rule (off) until you change
it. On, it counts plays osu! won't rank because of their mods: **Relax and Autopilot**, and **custom
rates** such as DT at 1.45x. Autoplay and Cinema never count.

Relax and Autopilot can be priced two ways:

| | one real RX replay | one real AP replay |
|---|---|---|
| **As osu! scores them** (default) | 6.26 stars, 111pp | 3.14 stars, 57pp |
| **As if the mod were off** | 7.83 stars, 239pp | 4.45 stars, 101pp |

Both are osu!'s own numbers; they differ because osu!'s difficulty calculation accounts for Relax.
The second makes "relax counts as nomod" true, but flatters the play, since relax reaches accuracy
and combo you couldn't by hand. Profiles made before 1.25.0 keep the second until you change it.
Both are stored, so switching is instant.

When a profile counts something osu! wouldn't, the page says so above Best Performance and marks the
affected rows.

### Include pp for unranked beatmaps

Six separate choices: Loved, Qualified, Pending, Work in progress, Graveyarded, and Never submitted
(a map that exists only on your machine). On for profiles made from 1.24.0, off for older ones. pp
still comes from osu!'s calculator. This and the mod setting are independent: a Loved map played
with Relax needs both.

### Unfinished plays in Recent Plays

Quit, retried and failed plays always count toward your play count, monthly play counts and Most
Played, as on osu!. This only decides how Recent Plays lists them:

| Setting | What Recent Plays shows |
| ------- | ----------------------- |
| Group retries on one map | *(default)* consecutive attempts on one beatmap as one row, with the count |
| Show every attempt | one row per attempt |
| Hide them | scores only |

These rows have no accuracy, mods or pp, and show dimmed with a "Didn't finish" note.

### Show more

How many rows each **show more** adds to Best Performance, Most Played Beatmaps, Recent Plays,
Recent and Favorite Beatmaps. 25 by default, as on osu!; type any number from 1 to 10,000.
Favorite Beatmaps counts rows of two cards. **All at once** shows the whole list in one press.

### Count plays osu! could not submit

On by default. See [Offline or signed out](#offline-or-signed-out).

### Import plays set while the app was closed

Off by default, because closing the app is how you stop tracking. Turn it on and every launch runs
[the import](#importing-plays-you-set-while-it-was-closed) over the time the app was closed, never
further back than when it last ran or before this profile started. The filter and duplicate checks
still apply, and it says what it brought in. Per profile.

### Show beatmap metadata in original language

Off by default, the same setting osu! has. On, artist and title read as the song writes them
(夜に駆ける rather than Yoru ni Kakeru) everywhere the page names a beatmap. It's also offered at
first launch and in the language menu.

### Font

**Nunito** by default, which comes with the app and is the closest free font to the one osu! uses.
It's drawn a little heavier than normal so small text looks as solid as on osu!'s site. **System
font** uses your computer's own font (Segoe UI on Windows) instead. **Torus** uses osu!'s own font if
you have it installed, and Nunito if you don't. If Torus is installed, the page switches to it the first
time it opens, and after that keeps whatever you choose.

**Custom…** asks for a font file (.ttf, .otf, .woff or .woff2) and uses it. The app keeps a copy in
`data/fonts/`, and the file then appears in the list by its name, so you can switch back to it
without choosing it again. Choosing another file replaces it. A font file usually holds one weight,
and the browser makes its own bold from it; a variable font has every weight and looks as intended.
Installed fonts are in `C:\Windows\Fonts` on Windows, or `/Library/Fonts` and `~/Library/Fonts`
on macOS. A backup doesn't include the font, as it doesn't include your settings, and a page saved
with **Share** uses Nunito.

**me! font** is only for the me! section. It's **Inter** by default, as on osu!'s site, and comes with
the app.

### Tangy's tweaks

Layout changes the app's creator likes better than osu!'s, all off by default: each section on a
background of its own, and a taller rank graph and stats. **Select all** gives the whole look, and
tweaks added in later versions are then on too.

### Custom CSS

Your own stylesheet, applied over the page's, for looks no setting covers: corner roundness, the
thumbnail's place, spacing, page width and so on. [docs/custom-css.md](custom-css.md) has examples.
Class names can change between versions. If it hides something you need, open the page with
`?safe` at the end of its address to leave it out.

### pp calculator

Says which osu! release's calculator prices your scores. After osu! reworks pp, a new version of this
app ships the new calculator, and **the first launch after updating recalculates every score** the old
one priced, in every profile, in the background. A score whose replay has been deleted keeps its old
pp. **Recalculate every score** does the whole thing on demand, with its progress in the top right
corner. While it runs, the button becomes **Stop**: the scores it hasn't reached keep the pp they had.

**Options -> pp calculator** prices a play on any beatmap you have. Under the result, **Net pp gain**
says what it would add to your total pp in that mode, weighted against your scores as a tracked play
would be.

#### pp from your own osu! source

If you run osu! from source (a clone of [ppy/osu](https://github.com/ppy/osu), perhaps with your own
pp changes or mods), the app can price every score with your code instead. Type the folder you cloned
ppy/osu into (the one with `osu.Game` in it, not osu!'s data folder) and press **Build and use**. It
needs git and the .NET 10 SDK.

- The app builds its own calculator from your clone into `data/pp-source/` (about 50MB). The first
  build takes a minute or so. It writes osu!'s usual `bin/` and `obj/` in your clone, which git
  ignores.
- **Every score in every profile is then recalculated with it**, including plays on mods only your
  source has.
- Each score says what priced it, for example **osu! source 325c8f5**, with `+` and a short code when
  your clone had uncommitted changes. After you change your source, **Rebuild** appears.
- **Use the release calculator again** switches back and recalculates everything.
- **rosu-pp reworks**: osu!standard pp as each pp rework from 2014 to 2026 calculated it, from
  rosu-pp. It needs Rust: **Get Rust** opens its installer's page when it isn't installed. **Build
  rosu-pp** builds it on this computer, downloading rosu-pp the first time, which takes a few minutes;
  then pick a rework and press **Use**. Every score is recalculated, as with your own source. Taiko,
  catch and mania keep osu!'s own pp, and the rank estimate means little while a rework is in use.
  The reworks from 2024 on also price a rate osu! has no pp for, above 2x or below 0.5x, as neki,
  neomod and McOsu can play.
- Every build is kept, under **Built before**: **Use** switches back to one without building it
  again, and the red minus deletes it. A build made by an earlier version of the app can't be used,
  only built again or deleted.
- It's all or nothing: a profile never mixes pp from two formulas. If your source won't build or
  start, nothing changes. If it won't start at a launch, no pp is stored until it does.

## The config file

`data/config.json` holds the settings that belong to this install rather than a profile.

| key | default | meaning |
|---|---|---|
| `profileName` | `Local Profile` | name of the *first* profile only; after that, manage profiles from the page |
| `port` | `7272` | local web server port |
| `openBrowser` | `true` | open the page in your default browser on start -- also **Options -> Settings -> System -> Open in browser on start** |
| `checkForUpdates` | `true` | ask GitHub at startup and once a day while running whether a newer release exists |
| `installRoots` | `[]` | explicit osu! paths if auto-detection fails |
| `country` | `""` | two-letter ISO code shown beside the profile name, as osu! shows one |
| `tagline` | `""` | what to call the playstyle, e.g. `left hand, mouse only` |
| `language` | `""` | the page's language, as one of osu!'s own codes (`de`, `pt-br`, `zh-tw`). Empty means never chosen, which is what lets the first launch ask |
| `originalMetadata` | `false` | show beatmap metadata in original language -- also the switch in the flag menu and **Options -> Settings** |
| `font` | `nunito` | the page's font: `nunito`, or `system` for your computer's own -- also **Options -> Settings -> Appearance -> Font** |
| `ppDecimals` | `0` | decimal places on every pp shown, from `0` (whole numbers, as on osu!) to `3` -- also **Options -> Settings -> Appearance -> Decimal places on pp** |
| `scoreBackgroundDim` | `60` | how dark a score row's beatmap background is, `0` to `100` percent -- also **Background dim** under **Show beatmap backgrounds on scores** |
| `scoreBackgroundBlur` | `0` | how blurred it is, `0` to `20` pixels -- also **Background blur** there |
| `scoreThumbnails` | `false` | the beatmap's square cover between a score's grade and its title -- also **Show beatmap thumbnails on scores** |
| `autoUpdate` | `false` | download new versions in the background and install them when you quit or next start -- also **Options -> Settings -> System -> Auto-update** |
| `sharedFavorites` | `true` | one Favorite Beatmaps list for every profile |

## Sharing and backing up

**Options -> Settings -> Share & export** saves the page and exports scores. Backing up and
restoring are in **Options -> Settings -> System**.

- **Save as a web page** saves the page as one `.html` file that works like it: show more, the mode
  tabs, View Details, medals, charts and previews all respond. It opens anywhere with no app. Nothing
  in it can change the profile, and it holds nothing about your computer.
- **Save as an image** makes a full-page PNG with the Chrome or Edge already on your machine.
- **Host on GitHub Pages** puts that web page on a free website of your own (see
  [Putting it online](#putting-it-online)).
- **Back up everything** downloads `osu-local-profiles-backup-<date>.zip`: every profile, with its
  scores, pictures and me! images, laid out like the `data` folder.
- **Back up to Google Drive** uploads the same zip to your own Google Drive, into a folder called
  **osu! local profiles backups**, when you quit the app and no backup was made in the last day.
  It keeps the newest 3 and deletes older ones; **Back up now** makes one whenever you like. A
  backup the app was stopped before finishing (the tray's Quit waits about 12 seconds) is made a
  minute after the next start. To restore one, download it from Drive and use **Restore from
  backup**. The app can only see the files it made in your Drive, nothing else there.
- **Restore from backup** takes that zip (or a `.db` from before 1.22.0), says which profiles it holds,
  and asks before doing anything. The app restarts to swap it in. The profiles it replaces are moved
  to `data/before-restore-<date and time>/`. Plays set between the backup and now aren't imported;
  use **Import scores** for those.
- **The data folder** is shown with an **Open folder** button. With the app closed, copying the folder
  is a complete backup too. (While it runs, recent writes can sit in `profiles.db-wal`.) `config.json`
  in that folder holds this install's settings, which is why backups leave it out.
- **Reset**, at the bottom of **System**, has four buttons. Each asks first, then restarts the app to
  finish, and none of them keeps a copy of what it clears:
  - **Reset settings** puts every setting back to its default, for the app and for each profile, and
    turns off **Launch on startup**. Profiles keep their scores, pictures, me!, country, tagline and
    linked osu! account.
  - **Reset profiles** deletes every profile with its scores, pictures and me!, and starts again with
    one new profile. The settings in `config.json` and the beatmap index are kept.
  - **Reset beatmap index** clears the list of beatmap files, which the next start builds again. It
    can take a while for a big library.
  - **Reset app** deletes everything in the data folder except `logs`, as if the app was just
    installed. A `port` you set in `config.json` is kept.
- **Export** has **.csv** and **.xlsx** buttons. The .csv is every score in the profile, all modes,
  highest pp first, with over 40 columns; delete what you don't want. The .xlsx has the same scores,
  then a sheet per mode, **Summary**, **Most played**, **Favorite beatmaps** and **Medals**, each with
  filters ready. Both follow this profile's settings, leave out removed scores, and use the page's
  language.
- **Export this profile's scores (JSON)** is for other tools. It isn't a backup and can't be
  restored from.

Replays on disk are the real source of truth (Recalculate every score reprices everything from
them), but these exports outlive the app.

### Putting it online

**Host on GitHub Pages** does it for you, free, on your own GitHub account:

1. **Connect** opens github.com and shows a code. Enter it there and approve. The app never sees
   your password, and asks only to make and update public repositories.
2. **Publish** makes a public repository called `osu-profile` and saves the page into it as
   `index.html`, on a `gh-pages` branch, which turns on Pages. A minute later it's at
   `https://<your-name>.github.io/osu-profile/`, shown under the button.
3. **Update** publishes it again. **Update after each new score** does that for you a minute after
   your last new score, while the app is running; it builds the page with the Chrome or Edge on your
   machine, as **Save as an image** does.

If you already have a repository called `osu-profile` that the app didn't make, it's left alone
and the app says so. **Disconnect** forgets the sign-in; the repository and the page stay. To
withdraw the app's access completely, revoke it at github.com/settings/applications.

A saved page is one file, so any other static host can serve it too.

### The live page is never shared

The page can reset and delete profiles without asking who's calling, so the app only answers
requests from this computer, with no setting to change that.

## Updating

The app checks GitHub for a newer version when it starts and once a day while it runs. When there is
one:

- **Update to 1.x.x** appears at the top of the page and the tray icon gets a dot. The dialog lists
  what each new version changes.
- **Download update** downloads it, with its progress in the dialog and in the top right of the
  page, which stays after the dialog is closed. **Restart to update** then installs it. **When I
  quit** downloads it now and installs it when you quit. The tray menu's **Update to 1.x.x and
  restart** does both in one go.
- After an update, the first start shows what it brought, once.
- An update waiting two weeks, or one marked important, is also mentioned at the foot of the page.

**Options -> Settings -> System -> Auto-update** downloads new versions in the background and installs them when you quit
or next start, never mid-session. It's off until you turn it on, and never downloads on a
connection Windows or Linux reports as metered (macOS isn't asked).

An update downloads the whole app, about 65MB, and never touches `data/`.
`"checkForUpdates": false` in `config.json` turns off every check.

## What it contacts

No osu! API credentials, no login, and nothing polls osu!. An offline play never reaches osu!'s API,
even after you reconnect, which is why the app reads local files.

| host | what for | if it fails |
|---|---|---|
| `assets.ppy.sh` | cover art and medal icons, and a linked account's banner | a drawn placeholder |
| `a.ppy.sh` | a linked account's avatar, when you import it | it says so |
| `b.ppy.sh` | a favourite's audio preview, when you press play | no preview |
| `osu.ppy.sh` | Look up, imports, score links, a new favourite's details, downloading a beatmap a score needs, and, with your own account linked, where your plays placed (at launch and after a play) | it says so, or Recent waits for the next try |
| GitHub | the update check, patch notes and the update download; with **Host on GitHub Pages** connected, publishing your page | no update notice; the page isn't published and it says why |
| Google | with **Back up to Google Drive** connected, signing in and uploading backups | no backup, and it says why |
| `data.ppy.sh` | the rank curves, at most once a day while **Update global rank estimates** is on | the curves it has keep working |

**Every request the app makes to osu! waits its turn, one a second at most**, which is what osu!
asks of anything reading it. A big import, such as thousands of favourites or hundreds of beatmaps
to download, takes minutes and shows how far it has got. If osu! asks the app to slow down, it
waits as long as osu! says. Cover art and previews are loaded by your browser for what's on screen,
as on osu!'s own site.

## Known limitations

- **Only osu!standard has been checked against known-correct pp.** taiko, catch and mania use the
  same osu! code and should be right, but nothing verifies them yet.
- **Global rank is an estimate.** It comes from a pp-to-rank curve built from data.ppy.sh's monthly
  player samples, which the app downloads itself while **Settings → System → Update global rank
  estimates** is on. See [maintaining.md](maintaining.md#refreshing-the-rank-curves).
- **A newly ranked map counts as unranked for a while.** Ranked status comes from osu!lazer's list of
  beatmaps, which lazer downloads about once a month. Once a newer list has the map, its plays are
  updated when the app next starts.
- **Country rank needs the osu! API**, and stops at your country's top 10,000. Further down it is
  shown only for a linked account with the same pp.
- **pp needs the beatmap.** A map you've never downloaded can't be priced offline, though a score
  imported from osu! downloads the one it needs.
- **Unfinished plays have no score, and are lazer-only.** They need osu! signed in, since the play only
  shows once osu! accepts it. A converted beatmap files under the beatmap's own mode, because the log
  never names the one it was played in.
- **osu!stable's unfinished plays aren't counted.** See [osu!stable is
  different](#osustable-is-different).
