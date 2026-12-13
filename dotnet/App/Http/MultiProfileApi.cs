using Microsoft.AspNetCore.Http;
using OsuLocalProfiles.Calc;
using OsuLocalProfiles.Settings;

namespace OsuLocalProfiles.Http;

/// <summary>
/// Read-only answers across several profiles: the Rankings leaderboard, and the Scores view with
/// more than one profile selected. Each profile is listed under its own settings and eligibility.
/// </summary>
internal static class MultiProfileApi
{
    internal sealed record Answer(object Body, int Status = 200);
    private sealed record ProfileView(long Id, string Name, string Country, string? AvatarUrl);

    private static ProfileView View(ServerOptions opts, Profile profile)
    {
        var settings = SettingsStore.Get(opts.Db, profile.Id, opts.Config.SettingsFallbacks());
        return new ProfileView(profile.Id, profile.Name, settings.Country, Identity.ImageUrl(opts.Paths.DataDir, profile.Id, "avatar"));
    }

    private static Eligibility EligibilityOf(ServerOptions opts, long profileId) =>
        Eligibility.Of(SettingsStore.Get(opts.Db, profileId, opts.Config.SettingsFallbacks()), opts.StatusKnown);

    /// <summary>The profiles asked for, comma-separated in <c>profiles</c>. Every one must exist.</summary>
    internal static (List<Profile>? Profiles, string? Error) RequestedProfiles(HttpRequest request, ServerOptions opts)
    {
        var ids = request.Query["profiles"].SelectMany(v => (v ?? "").Split(',', StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries))
            .Select(s => long.TryParse(s, System.Globalization.NumberStyles.None, System.Globalization.CultureInfo.InvariantCulture, out var id) ? id : 0)
            .ToList();
        if (ids.Count == 0) return (null, "profiles must contain one or more profile IDs");
        if (ids.Any(id => id <= 0)) return (null, "profiles must contain positive integer IDs");
        var available = Profiles.List(opts.Db).ToDictionary(p => p.Id);
        if (ids.Any(id => !available.ContainsKey(id))) return (null, "profiles contains an unknown profile ID");
        return ([.. ids.Distinct().Select(id => available[id])], null);
    }

    /// <summary>
    /// One page of the selected profiles' scores as one list, sorted and paged as one profile's
    /// list is (<see cref="Stats.ScoreListAcross"/>). <c>owners</c> says whose each row is.
    /// </summary>
    public static Answer ScoreList(HttpRequest request, ServerOptions opts, long currentProfileId)
    {
        var (profiles, error) = RequestedProfiles(request, opts);
        if (profiles is null) return new Answer(new { error }, 400);
        var mode = ProfileApi.Mode(request);
        var view = ExportApi.ViewOf(request, SettingsStore.Get(opts.Db, currentProfileId, opts.Config.SettingsFallbacks()));
        var offset = ExportApi.Offset(request);
        var limit = ProfileApi.Page(request, "limit", 50);
        var (rows, total) = Stats.ScoreListAcross(opts.Db, [.. profiles.Select(p => (p.Id, EligibilityOf(opts, p.Id)))],
            mode, view, offset, limit, ExportApi.MappedBy(opts));
        var choices = offset == 0
            ? Stats.CombineScoreListChoices(profiles.Select(p => Stats.ScoreListChoices(opts.Db, p.Id, mode)))
            : null;
        return new Answer(new
        {
            mode,
            offset,
            total,
            rows = rows.Select(r => r.Play).ToList(),
            owners = rows.Select(r => r.ProfileId).ToList(),
            profiles = profiles.Select(p => View(opts, p)).ToList(),
            choices,
        });
    }

    /// <summary>
    /// The selected profiles ranked by total pp, each with its estimated global rank as its own
    /// profile page gives it (<see cref="Ranks.Estimate"/>), kept until the database changes.
    /// </summary>
    public static Answer Leaderboard(HttpRequest request, ServerOptions opts)
    {
        var (profiles, error) = RequestedProfiles(request, opts);
        if (profiles is null) return new Answer(new { error }, 400);
        var mode = ProfileApi.Mode(request);
        var offset = ExportApi.Offset(request);
        var limit = ProfileApi.Page(request, "limit", 50);
        object Compute()
        {
            var ordered = profiles
                .Select(p => (Profile: View(opts, p), Stats: Stats.Compute(opts.Db, p.Id, mode, EligibilityOf(opts, p.Id))))
                .OrderByDescending(row => row.Stats.TotalPp).ThenBy(row => row.Profile.Id).ToList();
            return new
            {
                mode,
                offset,
                limit,
                total = ordered.Count,
                rows = ordered.Skip(offset).Take(limit).Select((row, index) => new
                {
                    rank = offset + index + 1,
                    profile = row.Profile,
                    stats = row.Stats,
                    globalRank = Ranks.Estimate(row.Stats.TotalPp, mode),
                }).ToList(),
            };
        }
        var key = $"leaderboard:{string.Join(",", profiles.Select(p => p.Id))}:{mode}:{offset}:{limit}";
        return new Answer(opts.Cache is { } cache ? cache.Remember(key, Compute) : Compute());
    }
}
