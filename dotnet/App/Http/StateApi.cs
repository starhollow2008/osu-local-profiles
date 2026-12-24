using System.Text.Json;
using OsuLocalProfiles.Calc;
using OsuLocalProfiles.Settings;
using OsuLocalProfiles.Update;

namespace OsuLocalProfiles.Http;

/// <summary>
/// <c>/api/state</c>: everything the page needs to start, apart from the profile's figures
/// (src/http/server.ts). The tracker's, the updater's and the osu! installs' fields are their
/// quiet starting values until phases 4 and 5 port them.
/// </summary>
internal static class StateApi
{
    /// <summary>The browser a screenshot would use, or null: src/http/screenshot.ts's candidates, remembered a few minutes.</summary>
    internal static class Browsers
    {
        private static (DateTime At, string? Found)? cache;

        private static IEnumerable<string> Candidates()
        {
            var candidates = new List<string>();
            if (OperatingSystem.IsWindows())
            {
                foreach (var root in new[] { "PROGRAMFILES", "PROGRAMFILES(X86)", "LOCALAPPDATA" }
                    .Select(Environment.GetEnvironmentVariable).Where(r => !string.IsNullOrEmpty(r)))
                {
                    candidates.Add(Path.Combine(root!, "Google/Chrome/Application/chrome.exe"));
                    candidates.Add(Path.Combine(root!, "Microsoft/Edge/Application/msedge.exe"));
                }
            }
            else if (OperatingSystem.IsMacOS())
            {
                candidates.AddRange([
                    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
                    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
                    "/Applications/Chromium.app/Contents/MacOS/Chromium",
                ]);
            }
            else
            {
                candidates.AddRange([
                    "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser",
                    "/usr/bin/microsoft-edge", "/usr/bin/brave-browser", "/snap/bin/chromium",
                    "/var/lib/flatpak/exports/bin/org.chromium.Chromium",
                    Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".local/share/flatpak/exports/bin/org.chromium.Chromium"),
                ]);
            }
            foreach (var candidate in candidates) if (File.Exists(candidate) || Directory.Exists(candidate)) yield return candidate;

            // Then whatever is simply on PATH, as a shell would find it.
            var dirs = (Environment.GetEnvironmentVariable("PATH") ?? "").Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries);
            var extensions = OperatingSystem.IsWindows() ? (Environment.GetEnvironmentVariable("PATHEXT") ?? ".EXE").Split(';') : [""];
            foreach (var name in new[] { "google-chrome", "chromium", "chromium-browser", "microsoft-edge" })
            {
                foreach (var dir in dirs)
                {
                    foreach (var extension in extensions)
                    {
                        var candidate = Path.Combine(dir, name + extension);
                        if (File.Exists(candidate)) yield return candidate;
                    }
                }
            }
        }

        public static string? Find()
        {
            if (cache is { } hit && DateTime.UtcNow - hit.At < TimeSpan.FromMinutes(5)) return hit.Found;
            var found = Candidates().FirstOrDefault();
            cache = (DateTime.UtcNow, found);
            return found;
        }
    }

    /// <summary>
    /// The update's state, for the page: what the updater knows, plus whether the notice above the
    /// page shows, which depends on what dismissed it last (kept in the database), and, sent on the
    /// live feed, whether this is the first time this version was found.
    /// </summary>
    internal static Dictionary<string, object?> UpdateView(ServerOptions opts, bool? found = null)
    {
        var state = opts.Updater?.State() ?? new UpdateState(opts.Paths.Version(), null, false, null, null, null, null, false, [], Notes.ChangelogUrl,
            null, null, false, false, null, null, null, opts.Config["autoUpdate"] is { ValueKind: JsonValueKind.True });
        var view = new Dictionary<string, object?>();
        foreach (var (key, value) in Js.Entries(JsonText.From(state))) view[key] = value;
        view["nudgeShown"] = Notes.NudgeShown(state.Nudge, state.Notes, Notes.NudgeDismissal(opts.Db), Js.Now());
        if (found is { } f) view["found"] = f;
        return view;
    }

    /// <summary>Scores ingested before the eligibility columns, which a recompute can fill in (countStale).</summary>
    private static double StaleScores(Db.Database db, long profileId) => Convert.ToDouble(db.Scalar("""
        SELECT COUNT(*) AS n FROM scores
         WHERE profile_id = ? AND replay_path IS NOT NULL AND imported_at IS NULL
           AND (map_status IS NULL OR mods_ranked_by IS NULL)
        """, profileId));

    /// <summary>
    /// Scores a different osu! release priced, or one before the release was recorded, that their
    /// replay could price again (outdatedPpCount, outdatedPpSql).
    /// </summary>
    private static double OutdatedPp(Db.Database db, long profileId, string current, string? otherModes) => Convert.ToDouble(db.Scalar($"""
        SELECT COUNT(*) AS n FROM scores s
         WHERE s.profile_id = ? AND {Eligibility.VisibleSql()} AND s.replay_path IS NOT NULL AND s.imported_at IS NULL
           AND s.pp IS NOT NULL AND {Tracker.Recompute.PricedByOtherSql}
        """, profileId, current, otherModes ?? current));

    private static double Count(Db.Database db, string sql, params object?[] args) => Convert.ToDouble(db.Scalar(sql, args));

    public static object Answer(ServerOptions opts, long profileId, bool fromTray)
    {
        var db = opts.Db;
        var tracker = opts.Tracker;
        var profile = Profiles.Get(db, profileId)!;
        var settings = SettingsStore.Get(db, profileId, opts.Config.SettingsFallbacks());
        var version = opts.Paths.Version();
        var (hasAvatar, hasCover) = Identity.ImageState(opts.Paths.DataDir, profileId);

        var update = UpdateView(opts);

        return new
        {
            settings,
            linkedProfile = settings.LinkedProfile,
            app = new
            {
                version,
                update,
                // What this version brought, once, after an update.
                whatsNew = Notes.WhatsNew(db, version, opts.Paths.InstallDir, opts.Paths.DataDir),
                config = opts.Config.PageView(),
                launcher = fromTray ? "tray" : "terminal",
                // Whether Restart is offered: something started the app that will start it again.
                restarts = opts.OnRestart is not null,
                platform = Browser.Platform,
            },
            profile = new
            {
                id = profile.Id,
                name = profile.Name,
                country = settings.Country,
                tagline = settings.Tagline,
                createdAt = profile.CreatedAt,
                trackingSince = profile.TrackingSince,
                hasAvatar,
                hasCover,
                avatarUrl = Identity.ImageUrl(opts.Paths.DataDir, profileId, "avatar"),
                coverUrl = Identity.ImageUrl(opts.Paths.DataDir, profileId, "cover"),
                teamFlagUrl = Identity.ImageUrl(opts.Paths.DataDir, profileId, "team"),
            },
            profiles = Profiles.List(db),
            // A read-only copy tracks nothing: the tracker's fields as they are before anything is tracked.
            tracking = tracker?.IsTracking ?? false,
            scoresThisSession = tracker?.ScoresAdded ?? 0,
            playsFiltered = tracker?.PlaysFiltered ?? 0,
            playsRefused = tracker?.PlaysRefused ?? 0,
            filterNarrowing = TrackingFilter.Narrows(settings.TrackingFilter),
            indexing = tracker?.IndexState ?? new Tracker.IndexState(false, false, "indexing", 0, 0, 0, false, 0, null),
            importing = tracker?.ImportState ?? new Tracker.ImportState(false, "scanning", 0, 0, 0, 0, "import"),
            // Profiles -> Import from osu!, while it runs, so a page opened meanwhile shows it too.
            osuImport = opts.OsuImport.State,
            // Reading osu!stable while it runs (Tracker/StableWatcher.cs): null with no osu!stable here.
            stableReading = tracker?.StableReadingState,
            /*
             * Which osu! release prices scores, and how many of this profile's a different one priced:
             * after an update that brings a pp rework, the ones Settings offers to recalculate.
             */
            ppCalculator = new
            {
                version = opts.CalculatorVersion,
                // The reworks this computer can compare with, once rosu-pp is built on it.
                reworks = Calc.RosuHelper.Built(opts.Paths.DataDir) is not null ? Calc.RosuHelper.Reworks : [],
                rework = Calc.RosuHelper.Rework(opts.PpSource?.State().Source),
                // The player's own osu! source, when that is what prices (roadmap 5.70); null when the
                // page cannot offer it at all.
                source = opts.PpSource?.State(),
                recalculating = tracker?.IsRecalculating ?? false,
                // Settings' Recalculate every score, which Stop can end (#56); not a switch of calculator.
                recalculationStoppable = tracker?.RecalculationStop.Running ?? false,
                outdated = opts.CalculatorVersion is { } current ? OutdatedPp(db, profileId, current, tracker?.Calculator?.OtherModesVersion) : 0,
                // Options -> pp calculator: the mods it shows dimmed, by ruleset.
                noPp = PpCalculation.NoPp,
            },
            // Manually enter a score: each ruleset's osu!stable mods, and the pairs never on together.
            manualEntry = ScoreEntry.ManualMods,
            // The tracker's profile, as the Node app reads it.
            staleScores = tracker is null ? StaleScores(db, profileId) : tracker.StaleScores,
            // Removed scores, and each attempt of a removed unfinished play.
            hiddenScores = Count(db, """
                SELECT (SELECT COUNT(*) FROM scores WHERE profile_id = ? AND hidden_at IS NOT NULL)
                     + (SELECT COUNT(*) FROM incomplete_plays WHERE profile_id = ? AND hidden_at IS NOT NULL) AS n
                """, profileId, profileId),
            declinedPlays = Count(db, "SELECT COUNT(*) AS n FROM declined_plays WHERE profile_id = ?", profileId),
            unsubmittedAttempts = Stats.UnsubmittedAttemptCount(db, profileId),
            sharing = new { canScreenshot = Browsers.Find() is not null },
            defaultMode = settings.ProfileDefaultMode ?? Stats.MostRecentMode(db, profileId),
            modesWithPlays = Stats.ModesWithPlays(db, profileId, Eligibility.Of(settings, opts.StatusKnown)),
            // A brand-new install's one-time offer to import from an osu! account.
            welcome = db.Exists("SELECT 1 AS hit FROM kv WHERE key = ?", "welcomePending"),
            // An install from before star ratings were hidden, not yet told.
            starRatingNotice = ProfileData.StarRatingNoticePending(db),
            installs = opts.Installs.Select(i => new
            {
                kind = i.Kind,
                // osu!'s development client, a lazer of its own beside release lazer.
                development = i.Development,
                root = i.Root,
                hasOnlineDb = i.OnlineDb is not null,
            }),
            // Where mods are picked, the mods of these clients are offered without asking.
            clientsWithOwnMods = Clients.Torii.ClientsWithOwnMods(
                opts.Installs.Select(i => (i.Kind, i.Root)).Concat(opts.Folders?.Found() ?? []), opts.Machine),
        };
    }
}
