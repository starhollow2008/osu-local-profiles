using System.Text.Json;
using Microsoft.AspNetCore.Http;
using OsuLocalProfiles.Calc;
using OsuLocalProfiles.Db;
using OsuLocalProfiles.Settings;

namespace OsuLocalProfiles.Http;

/// <summary>
/// Answers worth keeping until the database changes: <c>remember</c> in src/http/server.ts.
/// Stamped with <c>total_changes()</c>, which moves with every row this connection writes, and
/// <c>PRAGMA data_version</c>, which moves when another connection commits, so nothing has to
/// remember to clear it.
/// </summary>
internal sealed class ProfileCache(Database db)
{
    private readonly Dictionary<string, (string Version, object? Value)> cache = [];
    private readonly Lock gate = new();

    public T Remember<T>(string key, Func<T> compute)
    {
        lock (gate)
        {
            if (cache.TryGetValue(key, out var hit) && hit.Version == db.DataVersion()) return (T)hit.Value!;
            var value = compute();
            // Stamped after computing: reading a beatmap's length for the first time is a write.
            if (cache.Count > 64) cache.Clear();
            cache[key] = (db.DataVersion(), value);
            return value;
        }
    }
}

internal sealed record Aggregates(
    ProfileStats Stats, MedalSummary Medals, int MedalTotal, HistoryResult History, double MostPlayedCount);

/// <summary>The profile page's one big read: <c>/api/profile</c> in src/http/server.ts.</summary>
internal static class ProfileApi
{
    /// <summary>osu! only ever weights the top 100 plays, so Best Performance cannot be longer.</summary>
    private const int TopPlays = 100;

    /// <summary>
    /// A paged section's row count from the query: the fallback when absent or not a number,
    /// otherwise a whole number from 1 to <see cref="SettingsStore.MaxPageRows"/>.
    /// </summary>
    public static int Page(HttpRequest request, string name, int fallback)
    {
        if (!request.Query.TryGetValue(name, out var values) || values.Count == 0) return fallback;
        var raw = values[0] ?? "";
        if (Js.Trim(raw).Length == 0) return fallback;
        var asked = Js.StringToNumber(raw);
        if (!double.IsFinite(asked)) return fallback;
        return (int)Math.Min(Math.Max(Math.Floor(asked), 1), SettingsStore.MaxPageRows);
    }

    /// <summary><c>Number(mode ?? '0') || 0</c>: anything that is not a number is osu!standard.</summary>
    public static double Mode(HttpRequest request)
    {
        var raw = request.Query.TryGetValue("mode", out var values) && values.Count > 0 ? values[0] ?? "" : "0";
        var mode = Js.StringToNumber(raw);
        return double.IsNaN(mode) || mode == 0 ? 0 : mode;
    }

    public static object Answer(HttpRequest request, ServerOptions opts, ProfileCache cache, long profileId)
    {
        var db = opts.Db;
        var mode = Mode(request);
        var settings = SettingsStore.Get(db, profileId, opts.Config.SettingsFallbacks());
        var e = Eligibility.Of(settings, opts.StatusKnown);
        var favorites = new FavoriteScope(profileId, opts.Config["sharedFavorites"] is { ValueKind: System.Text.Json.JsonValueKind.True });

        var rulesKey = $"{profileId}:{Js.NumberToString(mode)}:{JsonText.Stringify(e)}";
        var aggregates = cache.Remember($"aggregates:{rulesKey}", () =>
        {
            var medals = Medals.Compute(db, profileId, mode, e);
            return new Aggregates(
                Stats.Compute(db, profileId, mode, e),
                medals,
                Medals.EarnedCount(db, profileId, e, (mode, medals)),
                // Every event, newest first; the request slices off the page it asked for.
                History.Build(db, profileId, mode, int.MaxValue, e,
                    [.. History.MedalEvents(medals.Medals), .. History.RankActivityEvents(db, profileId, mode)]),
                Stats.MostPlayedTotal(db, profileId, mode, e));
        });
        var (stats, medalSummary, medalTotal, history, mostPlayedCount) = aggregates;
        // This total follows a presentation setting, unlike the other aggregates. Keep it under
        // its own key so changing the incomplete-play display does not invalidate unrelated work.
        var recentTotal = cache.Remember($"recentTotal:{rulesKey}:{settings.ShowIncompleteInRecent}",
            () => Stats.RecentPlayTotal(db, profileId, mode, e, settings.ShowIncompleteInRecent));
        var table = Ranks.Table(mode);

        return new
        {
            // Which profile this answers for, so the page never mistakes another profile's
            // medals for ones just unlocked (web/js/medals.js).
            profileId,
            mode,
            stats,
            // What the profile is counting, so the page can say when it is not scoring as osu! would.
            counting = new
            {
                e.IncludeUnrankedMods,
                e.PreferStrippedPp,
                e.ExtraMapStatuses,
                e.Scoring,
                e.CountUnresolved,
                e.CountUnsubmitted,
                // osu!stable read while it runs (Tracker/StableWatcher.cs): statuses arrive from the game,
                // so the unranked-beatmap settings apply to every beatmap it has seen.
                statusFromStable = opts.Tracker?.StableReadingState is { } reading
                    && reading is not (Tracker.StableReading.Off or Tracker.StableReading.Unsupported),
                // Priced by the player's own osu! source rather than a release: the one departure from
                // osu! that is about the formula itself, so the note has to say it.
                // A rosu-pp rework (#66) prices osu!standard alone, so the other modes are osu!'s as ever.
                ppSource = opts.PpSource is { } service && service.State().Source is { Length: > 0 } inUse
                    && (Calc.RosuHelper.Rework(inUse) is null || mode == 0) ? opts.CalculatorVersion : null,
            },
            rank = Js.IsString(opts.Config["globalRankProvider"], out var grp) && grp == "osudaily"
                ? CountryRanks.EstimateGlobalOsuDaily(db, stats.TotalPp, mode,
                    Js.IsString(opts.Config["osuDailyApiKey"], out var odKey) ? odKey : null,
                    () => opts.Events.Broadcast("country-rank", new { mode }),
                    allowFetch: opts.Config["updateRankEstimates"] is not { ValueKind: JsonValueKind.False })
                : grp == "osuv2"
                ? OsuApiV2Ranks.Global(db, profileId, stats.TotalPp, mode,
                    settings.Country,
                    Js.IsString(opts.Config["osuApiV2ClientId"], out var v2Id) ? v2Id : null,
                    Js.IsString(opts.Config["osuApiV2ClientSecret"], out var v2Secret) ? v2Secret : null,
                    () => opts.Events.Broadcast("country-rank", new { mode }),
                    allowFetch: opts.Config["updateRankEstimates"] is not { ValueKind: JsonValueKind.False })
                : Ranks.Estimate(stats.TotalPp, mode),
            countryRank = opts.Config["showCountryRank"] is { ValueKind: JsonValueKind.True }
                && !(Js.IsString(opts.Config["countryRankProvider"], out var countryRankProvider) && countryRankProvider == "disabled")
                ? Js.IsString(opts.Config["countryRankProvider"], out var countryProvider) && countryProvider == "osuv2"
                  ? OsuApiV2Ranks.Country(db, profileId, settings.Country, stats.TotalPp, mode,
                    settings.LinkedUserId,
                    Js.IsString(opts.Config["osuApiV2ClientId"], out var countryId) ? countryId : null,
                    Js.IsString(opts.Config["osuApiV2ClientSecret"], out var countrySecret) ? countrySecret : null,
                    () => opts.Events.Broadcast("country-rank", new { country = settings.Country }),
                    allowFetch: opts.Config["updateRankEstimates"] is not { ValueKind: JsonValueKind.False })
                  : CountryRanks.Estimate(db, settings.Country, stats.TotalPp, mode,
                    () => opts.Events.Broadcast("country-rank", new { country = settings.Country }),
                    allowFetch: opts.Config["updateRankEstimates"] is not { ValueKind: JsonValueKind.False })
                : null,
            // Players: what the page divides the rank by for its tier, as osu-web does (issue #30).
            rankSource = table is null ? null : new { table.Dump, table.Sampled, table.Players },
            imported = stats.BonusPpBorrowed ? Standing.Imported(db, profileId, mode) : null,
            // osu!'s Daily Challenge and Ranked Play for the linked account, as last read; null for none.
            online = OnlineStats.View(db, profileId, mode),
            medals = medalSummary,
            medalTotal,
            pinned = cache.Remember($"pinned:{rulesKey}", () => Stats.PinnedPlays(db, profileId, mode, e)),
            top = cache.Remember($"top:{rulesKey}:{Page(request, "top", 100)}",
                () => Stats.TopPlays(db, profileId, mode, Page(request, "top", 100), e)),
            // First Place Ranks (roadmap 5.87), under Best Performance as on osu!.
            firsts = cache.Remember($"firsts:{rulesKey}:{Page(request, "firsts", 5)}",
                () => Stats.FirstPlaceList(db, profileId, mode, Page(request, "firsts", 5), e)),
            // Recent Plays reads only the newest rows through an index, so it is not worth keeping.
            recent = Stats.RecentPlays(db, profileId, mode, Page(request, "recent", 25), e, settings.ShowIncompleteInRecent),
            mostPlayed = cache.Remember($"mostPlayed:{rulesKey}:{Page(request, "mostPlayed", 15)}",
                () => Stats.MostPlayed(db, profileId, mode, Page(request, "mostPlayed", 15), e)),
            // Favourites are the profile's, not a mode's, as osu!'s are the account's.
            favorites = Favorites.List(db, favorites, Page(request, "favorites", 6)),
            favoriteIds = Favorites.Ids(db, favorites),
            // The linked account's own beatmapsets, after the favourites, as osu-web lists them (#64).
            mapped = MappedBeatmapsets.View(db, profileId, kind => Page(request, $"mapped_{kind}", 6)),
            totals = new
            {
                top = Math.Min(stats.DistinctRankedBeatmaps, TopPlays),
                firsts = cache.Remember($"firstsTotal:{rulesKey}", () => Stats.FirstPlaceTotal(db, profileId, mode, e)),
                recent = recentTotal,
                mostPlayed = mostPlayedCount,
                events = history.EventsTotal,
                favorites = Favorites.Count(db, favorites),
            },
            ppHistory = history.Pp,
            // osu-web charts global rank here, so do the same wherever a curve exists.
            rankHistory = history.Pp.Select(p => new { p.At, rank = Ranks.Estimate(p.Pp, mode)?.Rank }).ToList(),
            monthlyPlaycounts = history.MonthlyPlaycounts,
            // The cached history holds every event; the page asked for this many.
            events = history.Events.Take(Page(request, "events", 15)).ToList(),
        };
    }
}
