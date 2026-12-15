PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

-- A profile = one alternative playstyle being tracked (left hand, mouse only, ...).
CREATE TABLE IF NOT EXISTS profiles (
  id             INTEGER PRIMARY KEY,
  name           TEXT    NOT NULL UNIQUE,
  created_at     INTEGER NOT NULL,
  -- Scores older than this are ignored, so switching tracking on never retroactively
  -- imports plays you set with your normal playstyle earlier the same day.
  tracking_since INTEGER NOT NULL,
  default_mode   INTEGER NOT NULL DEFAULT 0,
  -- Its place in the Profiles list once the player has moved one. NULL until then, and on
  -- profiles made since, which follow the placed ones in the order they were made.
  position       INTEGER
);

-- Settings the user edits from the page, one row per key so that adding a setting later
-- never needs a migration. Values are JSON; see src/settings.ts for the key list.
CREATE TABLE IF NOT EXISTS profile_settings (
  profile_id INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  key        TEXT    NOT NULL,
  value      TEXT    NOT NULL,
  PRIMARY KEY (profile_id, key)
);

CREATE TABLE IF NOT EXISTS scores (
  id              INTEGER PRIMARY KEY,
  profile_id      INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  dedupe_key      TEXT    NOT NULL,
  mode            INTEGER NOT NULL,
  beatmap_md5     TEXT    NOT NULL,
  beatmap_id      INTEGER,
  client          TEXT    NOT NULL,
  mods_json       TEXT    NOT NULL,
  mods_label      TEXT    NOT NULL,
  count300        INTEGER NOT NULL,
  count100        INTEGER NOT NULL,
  count50         INTEGER NOT NULL,
  count_geki      INTEGER NOT NULL,
  count_katu      INTEGER NOT NULL,
  count_miss      INTEGER NOT NULL,
  statistics_json TEXT,
  max_statistics_json TEXT,
  accuracy        REAL    NOT NULL,
  max_combo       INTEGER NOT NULL,
  total_score     INTEGER NOT NULL,
  -- The same play on osu!'s two scales, both from osu!'s own code (see src/calc/official.ts):
  -- standardised, where a nomod SS is 1,000,000, and classic, the uncapped older scale.
  -- Null on rows tracked before these existed; those fall back to total_score until a
  -- recalculation fills them in.
  score_standard  INTEGER,
  score_classic   INTEGER,
  passed          INTEGER NOT NULL,
  grade           TEXT    NOT NULL,
  stars           REAL,
  pp              REAL,
  pp_source       TEXT,
  -- pp and star rating with Relax/Autopilot removed, so the play can be priced as if the
  -- mod had not been on. Only set when the score actually carries one; both values come
  -- from osu!'s own calculators, given a different mod list. See src/calc/pp.ts.
  pp_nomod        REAL,
  stars_nomod     REAL,
  -- osu!'s own parts of pp and of pp_nomod (Aim, Speed, Accuracy, ...), as JSON, and the osu!
  -- release whose calculator produced them. The version is what says whether a stored pp is
  -- the current algorithm's; NULL means it was stored before versions were recorded.
  pp_parts        TEXT,
  pp_nomod_parts  TEXT,
  pp_version      TEXT,
  -- The beatmap's own maximum combo, as osu!'s difficulty calculator reports it. Needed to
  -- tell a full combo from a dropped-slider-end run.
  beatmap_max_combo INTEGER,
  -- The three facts that decide whether a score counts, kept separately so that changing a
  -- setting is a query and not a reingest:
  --   map_status     osu!'s `approved` enum, or -3 when the beatmap is not in online.db at
  --                  all (never submitted). NULL means the row predates these columns.
  --   mods_ranked    would osu! itself rank this mod combination, settings included?
  --   mods_countable could it ever count -- false only for Autoplay and Cinema.
  map_status      INTEGER,
  mods_ranked     INTEGER,
  mods_countable  INTEGER,
  -- The osu! release whose mod classes decided mods_ranked. NULL means osu! has not said: the
  -- row predates asking it, or the helper was unavailable, and a recompute will ask.
  mods_ranked_by  TEXT,
  -- Whether osu! itself would rank this score: the map and the mods both allow it.
  ranked          INTEGER NOT NULL DEFAULT 0,
  played_at       INTEGER NOT NULL,
  online_score_id TEXT,
  -- osu!stable's own id for the play, set only on a score imported from osu.ppy.sh. It is a
  -- different numbering scheme from online_score_id (which holds lazer's solo score id on an
  -- imported row), and a replay on disk may carry either, so both are matched when deciding
  -- whether an import and a replay are the same play. See src/tracker/online-import.ts.
  legacy_score_id TEXT,
  -- Who set the play, as the replay itself records it. osu! keeps the replays you watch in
  -- the same folders as the ones you set, so this is the only thing that tells them apart.
  --   player_name  the name written in the replay; '' when osu! recorded none (a signed-out
  --                stable play), 'Guest' for a lazer play made while not signed in.
  --   player_id    lazer's numeric user id. NULL on every osu!stable replay -- it has none.
  -- Both NULL on a row tracked before these existed, and on an imported score. See
  -- src/player-identity.ts.
  player_name     TEXT,
  player_id       INTEGER,
  -- When this score was taken from osu.ppy.sh rather than from a replay. NULL on every
  -- tracked score, which is what tells the two apart -- and what keeps a recompute away from
  -- a row it has no replay to recompute from.
  imported_at     INTEGER,
  -- Set when the replay behind this row is one this app built (src/built-replays.ts): 'link',
  -- a score imported from its osu! link, or 'manual', one entered by hand. Either is priced
  -- from that replay like any other; a 'manual' one is shown with "Manually entered by hand".
  -- NULL on a score from a replay osu! wrote -- and on one imported with best performances,
  -- which imported_at marks instead.
  origin          TEXT,
  replay_path     TEXT,
  -- osu!stable's slider breaks, counted while the app read the game as it was played
  -- (Tracker/SliderBreaks.cs). NULL on any score it didn't: a replay doesn't record them.
  slider_breaks   INTEGER,
  -- Removed from the profile by the user. A hide rather than a DELETE: the replay is still
  -- on disk, so a deleted row would be re-ingested and dedupe would no longer suppress it.
  hidden_at       INTEGER,
  -- Pinned to the profile, as on osu!. pin_order is the user's own ordering within a mode.
  pinned_at       INTEGER,
  pin_order       INTEGER,
  UNIQUE (profile_id, dedupe_key)
);
CREATE INDEX IF NOT EXISTS scores_profile_mode_pp ON scores (profile_id, mode, pp DESC);
CREATE INDEX IF NOT EXISTS scores_profile_played  ON scores (profile_id, played_at DESC);

-- Beatmap metadata, cached permanently (resolved offline from lazer's online.db where possible).
CREATE TABLE IF NOT EXISTS beatmaps (
  md5           TEXT PRIMARY KEY,
  beatmap_id    INTEGER,
  beatmapset_id INTEGER,
  artist        TEXT,
  title         TEXT,
  -- The same two as the .osu file's ArtistUnicode/TitleUnicode: the song's own script, which
  -- osu! shows when "prefer metadata in original language" is on. '' means the file was read
  -- and carried no original-language variant, so the romanised one above is the answer and
  -- nothing is re-read; NULL means never looked up. See originalMetadataBackfill.
  artist_unicode TEXT,
  title_unicode  TEXT,
  version       TEXT,
  creator       TEXT,
  status        INTEGER,
  stars         REAL,
  max_combo     INTEGER,
  osu_path      TEXT,
  cached_at     INTEGER NOT NULL,
  -- First hit object to last, in ms, read from the .osu file on first need. 0 means the file
  -- could not be read, so it is not tried again. See src/calc/play-time.ts.
  length_ms     INTEGER,
  -- The three dates the play tracking filter reads, each looked up once on first need, with
  -- the same convention as length_ms: NULL means never looked up, 0 means looked up and not
  -- knowable. See src/tracking-filter.ts.
  --   added_at     when the local .osu file was created, i.e. when osu! imported the beatmap.
  --   submitted_at online.db's osu_beatmapsets.submit_date.
  --   ranked_at    online.db's osu_beatmapsets.approved_date -- ranked, approved or loved.
  -- The last two exist only for sets online.db records, which is the ranked, approved and
  -- loved ones; every other set is legitimately 0 here.
  added_at      INTEGER,
  submitted_at  INTEGER,
  ranked_at     INTEGER,
  -- The .osu file's Tags and Source lines, for the filter's beatmap rules (roadmap 5.74), read
  -- once on first need: NULL means never looked up, '' means the file has none (or is gone).
  tags          TEXT,
  source        TEXT,
  -- The .osu file's own mode, and its key count when played in osu!mania, for the [4K] before a
  -- mania difficulty's name (Calc/ManiaKeys.cs). NULL keys means never read; 0 means the file
  -- could not be read, or is a taiko or catch map, which has none.
  playmode      INTEGER,
  mania_keys    INTEGER
);

-- MD5 -> path index of local .osu files. lazer stores files by SHA-256, so this is the
-- only way to find the beatmap for a score without opening its Realm database.
CREATE TABLE IF NOT EXISTS osu_files (
  path       TEXT PRIMARY KEY,
  md5        TEXT NOT NULL,
  -- 0 means this local file has no online id. Existing rows with NULL are backfilled once.
  beatmap_id INTEGER NOT NULL DEFAULT 0,
  -- lazer's own name for the beatmap, `Artist - Title (Creator) [Version]`, built from the
  -- file's [Metadata]. It is how an attempt osu! could not submit finds its beatmap: the log
  -- names the map and nothing else. '' when the file lacks one of the four; NULL on rows
  -- indexed before this existed, which the index backfills once. See md5ForBeatmapName.
  name       TEXT,
  size       INTEGER NOT NULL,
  indexed_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS osu_files_md5 ON osu_files (md5);

-- Paths already examined and found not to be .osu files, so rescans stay cheap.
-- WITHOUT ROWID, so the path is kept once rather than in the row and again in its index: for
-- lazer this holds every non-beatmap file in the store. See rebuildNotBeatmaps.
CREATE TABLE IF NOT EXISTS not_beatmaps (
  path TEXT PRIMARY KEY,
  size INTEGER NOT NULL
) WITHOUT ROWID;

-- Plays osu! counted that left no replay behind: a quit, a retry, or an HP fail outside
-- multiplayer. lazer imports a score only for a map played to the end, so these exist
-- nowhere on disk except lazer's own log -- see src/clients/lazer-log.ts.
--
-- Deliberately *not* rows in `scores`. An incomplete play has no accuracy, combo, mods, pp
-- or total score, and a row of zeroes in `scores` would quietly corrupt weighted accuracy,
-- the grade counts, ranked score, the level bar and every medal. The aggregates that should
-- include these plays -- the play count, the monthly play counts, Most Played and Recent
-- Plays -- read this table explicitly instead.
CREATE TABLE IF NOT EXISTS incomplete_plays (
  id          INTEGER PRIMARY KEY,
  profile_id  INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  -- lazer's submission token: server-issued and unique per play, so re-reading a log can
  -- never duplicate one. An attempt osu! could not submit has no token, and is keyed
  -- `unsubmitted:<log session>:<gameplay screen>:<started>` instead; see attemptKey.
  dedupe_key  TEXT    NOT NULL,
  mode        INTEGER NOT NULL,
  -- Both may be null: a play can be counted before its beatmap can be resolved locally.
  beatmap_md5 TEXT,
  beatmap_id  INTEGER,
  -- What the log called the beatmap, kept so a row is still readable when the map is not
  -- installed and nothing else can name it.
  beatmap_name TEXT,
  played_at   INTEGER NOT NULL,
  -- When osu! issued the play's token. With played_at (the submission) this is how long the
  -- play lasted, which is what Total Play Time needs. Null when the log was joined mid-play.
  started_at  INTEGER,
  online_score_id TEXT,
  -- 1 for an attempt osu! logged it had no token for -- played offline, signed out, or on a
  -- beatmap osu! cannot submit -- so osu! never counted it. Recorded either way; whether it
  -- counts is the profile's countUnsubmittedAttempts setting, read through incompleteSql().
  unsubmitted INTEGER NOT NULL DEFAULT 0,
  -- Removed from the profile by the user, exactly as on `scores`, so visibleSql() applies
  -- to this table verbatim.
  hidden_at   INTEGER,
  UNIQUE (profile_id, dedupe_key)
);
CREATE INDEX IF NOT EXISTS incomplete_profile_played
  ON incomplete_plays (profile_id, mode, played_at DESC);

-- The profile's Favorite Beatmaps, as osu! keeps favourites per account. This app's own:
-- nothing here is ever written to osu!. Kept by a reset, like the profile's settings --
-- they are curation, not tracked plays -- and removed with the profile.
CREATE TABLE IF NOT EXISTS favorite_beatmapsets (
  profile_id    INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  beatmapset_id INTEGER NOT NULL,
  favorited_at  INTEGER NOT NULL,
  PRIMARY KEY (profile_id, beatmapset_id)
);

-- A beatmapset as osu.ppy.sh describes it, fetched once when it is favourited: star ratings
-- and modes for every difficulty, and the explicit / spotlight / featured-artist flags that
-- nothing on this machine records. JSON, trimmed to what the card draws (see
-- src/clients/osu-web.ts). Shared by every profile.
CREATE TABLE IF NOT EXISTS beatmapset_details (
  beatmapset_id INTEGER PRIMARY KEY,
  data          TEXT    NOT NULL,
  fetched_at    INTEGER NOT NULL
);

-- Missing favorite metadata is durable work, separate from the local import transaction.
CREATE TABLE IF NOT EXISTS favorite_metadata_queue (
  beatmapset_id INTEGER PRIMARY KEY,
  attempts      INTEGER NOT NULL DEFAULT 0,
  next_attempt  INTEGER NOT NULL,
  state         TEXT    NOT NULL DEFAULT 'pending',
  last_error    TEXT,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS favorite_metadata_queue_ready
  ON favorite_metadata_queue (state, next_attempt, created_at);

-- The beatmapsets the linked osu! account mapped (#64), as its osu! profile lists them under
-- Beatmaps: ranked, loved, guest, pending, graveyard and nominated, each in osu!'s own order.
-- Asked for on an import from the account, then at most once a day; replaced whole each time,
-- and cleared by unlinking. Their details are beatmapset_details, as favourites' are.
CREATE TABLE IF NOT EXISTS mapped_beatmapsets (
  profile_id    INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  kind          TEXT    NOT NULL,
  position      INTEGER NOT NULL,
  beatmapset_id INTEGER NOT NULL,
  PRIMARY KEY (profile_id, kind, beatmapset_id)
);

-- When those were last asked for, and for which account.
CREATE TABLE IF NOT EXISTS mapped_beatmapsets_fetched (
  profile_id INTEGER PRIMARY KEY REFERENCES profiles(id) ON DELETE CASCADE,
  user_id    INTEGER NOT NULL,
  fetched_at INTEGER NOT NULL
);

-- The Favorite Beatmaps list every profile shares, used while config.json's sharedFavorites
-- is on (the default). syncFavoriteSharing in src/favorites.ts merges the per-profile lists
-- into it when sharing is switched on, and copies it back out when it is switched off.
CREATE TABLE IF NOT EXISTS shared_favorite_beatmapsets (
  beatmapset_id INTEGER PRIMARY KEY,
  favorited_at  INTEGER NOT NULL
);

-- Scores deleted for good from Settings' Removed scores. The row is gone; only its dedupe key
-- is kept, because the replay is still in osu!'s file store and would otherwise be ingested
-- again as a brand new score -- the reason a removal is a hide in the first place.
CREATE TABLE IF NOT EXISTS deleted_scores (
  profile_id INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  dedupe_key TEXT    NOT NULL,
  deleted_at INTEGER NOT NULL,
  PRIMARY KEY (profile_id, dedupe_key)
);

-- Plays the app turned away rather than tracked: declined by the play tracking filter, set by
-- another player, or a replay that could not be read. Live, by an import, or by the catch-up a
-- launch runs. Kept so "why is my play missing?" has an answer after the toast is gone, and so
-- one turned away by mistake can be tracked anyway -- see src/tracker/declined.ts.
--
-- Never read for a figure. Nothing here is a play of the profile's until it is tracked, which
-- writes it to `scores` or `incomplete_plays` like any other and takes its row out of here.
CREATE TABLE IF NOT EXISTS declined_plays (
  id             INTEGER PRIMARY KEY,
  profile_id     INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  -- 'score' for a replay, 'incomplete' for a play read out of lazer's log.
  kind           TEXT    NOT NULL,
  -- The key the play would be stored under, so the same play declined twice is one row; a
  -- replay that could not be read has none, and is keyed by its path instead.
  dedupe_key     TEXT    NOT NULL,
  -- 'filtered', 'another-player' or 'unparseable', and the filter's criterion for the first.
  reason         TEXT    NOT NULL,
  criterion      TEXT,
  -- The name written in the replay, whatever the reason. NULL for an unfinished play -- the log
  -- names nobody -- and for a replay that could not be read.
  player         TEXT,
  -- 'live', 'import' or 'catch-up': what was running when it was turned away.
  source         TEXT    NOT NULL,
  -- The beatmap as the announcement named it, both scripts (src/calc/metadata.ts), so a row
  -- still reads when the beatmap is gone. NULL for a replay that could not be read.
  title          TEXT,
  title_original TEXT,
  mode           INTEGER,
  played_at      INTEGER,
  declined_at    INTEGER NOT NULL,
  -- What tracking it anyway needs: a replay's file, or an unfinished play's JSON `Recording`,
  -- which is everything the log said about it.
  replay_path    TEXT,
  recording      TEXT,
  UNIQUE (profile_id, kind, dedupe_key)
);
CREATE INDEX IF NOT EXISTS declined_profile_at ON declined_plays (profile_id, declined_at DESC);

-- What osu! itself said a linked account stood at, per ruleset, when best performances were
-- last imported for it.
--
-- One number is the point: bonus_pp. osu! awards it for how many distinct ranked beatmaps an
-- account has ever played -- thousands -- while an import brings 200 scores, so a profile
-- computing its own bonus from those would read hundreds of pp and tens of thousands of
-- places below the real account. osu!'s total minus the weighted sum of the very scores it
-- handed over is that bonus exactly, so it is stored rather than guessed.
--
-- Borrowed, and the page says so. computeStats takes whichever bonus is larger, this one or
-- the profile's own, so importing a real play history supersedes it without anything having
-- to be cleared.
CREATE TABLE IF NOT EXISTS imported_standing (
  profile_id    INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  mode          INTEGER NOT NULL,
  bonus_pp      REAL    NOT NULL,
  -- osu!'s own figures at import time, kept so the page can show what it is borrowing from.
  osu_total_pp  REAL,
  osu_global_rank INTEGER,
  imported_at   INTEGER NOT NULL,
  PRIMARY KEY (profile_id, mode)
);

-- The medals an osu! account holds, copied by an import from osu! that asked for them: only the
-- ones this app awards (src/calc/medals.ts), each with the moment osu! awarded it. Borrowed, like
-- imported_standing: a profile's own plays still earn medals as ever, and computeMedals shows a
-- medal earned when either says so, from the earlier of the two. Replaced whole by each import
-- that asks for medals, and cleared by a reset. See src/imported-medals.ts.
CREATE TABLE IF NOT EXISTS imported_medals (
  profile_id    INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  slug          TEXT    NOT NULL,
  achieved_at   INTEGER NOT NULL,
  imported_at   INTEGER NOT NULL,
  PRIMARY KEY (profile_id, slug)
);

-- "achieved rank #488 on ...": the rank events of the profile's osu! account that match one of
-- the profile's own plays, the same beatmap and mode set within minutes of it. Read from osu!
-- after a play and once a launch, and kept, since osu! lists only its newest 100 events. Joined
-- to the play by dedupe_key, which survives a reingest where a score's id does not. Cleared by a
-- reset. See src/rank-events.ts (roadmap 5.79).
CREATE TABLE IF NOT EXISTS rank_events (
  profile_id    INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  event_id      INTEGER NOT NULL,
  dedupe_key    TEXT    NOT NULL,
  rank          INTEGER NOT NULL,
  grade         TEXT    NOT NULL,
  achieved_at   INTEGER NOT NULL,
  PRIMARY KEY (profile_id, event_id)
);

-- The beatmaps where the profile's player holds first place on osu!'s leaderboard (roadmap 5.87):
-- from an import of the account's first places, then kept current by its rank events (#1 for a
-- play here, first place lost) and, once a launch, osu!'s count. A row names a beatmap, not a
-- score: the page shows the profile's own best score on it, preferring the one osu! named. Losing
-- first place removes the row and nothing else. Cleared by a reset.
CREATE TABLE IF NOT EXISTS first_places (
  profile_id  INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  mode        INTEGER NOT NULL,
  beatmap_id  INTEGER NOT NULL,
  score_id    TEXT,
  since       INTEGER NOT NULL,
  PRIMARY KEY (profile_id, mode, beatmap_id)
);

-- How many first places osu! said the account held in a mode at the last full read of them: a row
-- per mode the profile imported first places for, which is what a launch asks osu! about again.
CREATE TABLE IF NOT EXISTS first_place_counts (
  profile_id  INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  mode        INTEGER NOT NULL,
  count       INTEGER NOT NULL,
  read_at     INTEGER NOT NULL,
  PRIMARY KEY (profile_id, mode)
);

-- osu!'s Daily Challenge and Ranked Play for the profile's linked account, as its public profile
-- page for a ruleset shows them (Show more details): read with the rank events, kept as JSON, and
-- shown as osu! gave them. A row per ruleset, since Ranked Play is per ruleset; Daily Challenge is
-- the account's, the same in each. Cleared by a reset.
CREATE TABLE IF NOT EXISTS online_stats (
  profile_id       INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  mode             INTEGER NOT NULL,
  daily_challenge  TEXT,
  ranked_play      TEXT,
  read_at          INTEGER NOT NULL,
  PRIMARY KEY (profile_id, mode)
);

CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
