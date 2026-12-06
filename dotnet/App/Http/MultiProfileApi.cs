using Microsoft.AspNetCore.Http;
using OsuLocalProfiles.Calc;
using OsuLocalProfiles.Settings;

namespace OsuLocalProfiles.Http;

/// <summary>Read-only score lists spanning the profiles selected in the Scores and Rankings views.</summary>
internal static class MultiProfileApi
{
    internal sealed record Answer(object Body, int Status = 200);
    private sealed record ProfileView(long Id, string Name, string Country, string? AvatarUrl);

    private static ProfileView View(ServerOptions opts, Profile profile)
    {
        var settings = SettingsStore.Get(opts.Db, profile.Id, opts.Config.SettingsFallbacks());
        return new ProfileView(profile.Id, profile.Name, settings.Country, Identity.ImageUrl(opts.Paths.DataDir, profile.Id, "avatar"));
    }

    /// <summary>Resolve comma-separated or repeated profile IDs. Every requested ID must exist.</summary>
    private static (List<Profile>? Profiles, string? Error) RequestedProfiles(HttpRequest request, ServerOptions opts)
    {
        var raw = request.Query.TryGetValue("profiles", out var values) ? values : request.Query["profileIds"];
        var ids = raw.SelectMany(v => (v ?? "").Split(',', StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries))
            .Select(s => long.TryParse(s, System.Globalization.NumberStyles.None, System.Globalization.CultureInfo.InvariantCulture, out var id) ? id : 0)
            .ToList();
        if (ids.Count == 0) return (null, "profiles must contain one or more profile IDs");
        if (ids.Any(id => id <= 0)) return (null, "profiles must contain positive integer IDs");
        var available = Profiles.List(opts.Db).ToDictionary(p => p.Id);
        if (ids.Any(id => !available.ContainsKey(id))) return (null, "profiles contains an unknown profile ID");
        return (ids.Distinct().Select(id => available[id]).ToList(), null);
    }

    private static Func<string, List<double>>? MappedBy(ServerOptions opts) =>
        opts.Tracker is { } tracker ? tracker.Beatmaps.BeatmapsMappedBy : null;

    public static Answer ScoreList(HttpRequest request, ServerOptions opts)
    {
        var (profiles, error) = RequestedProfiles(request, opts);
        if (profiles is null) return new Answer(new { error }, 400);
        var mode = ProfileApi.Mode(request);
        var offset = Offset(request);
        var limit = ProfileApi.Page(request, "limit", 50);
        var choices = Stats.CombineScoreListChoices(profiles.Select(profile =>
            Stats.ScoreListChoices(opts.Db, profile.Id, mode)));
        var output = profiles.Select(profile =>
        {
            var settings = SettingsStore.Get(opts.Db, profile.Id, opts.Config.SettingsFallbacks());
            var view = ExportApi.ViewForMultiProfile(request, settings);
            var eligibility = Eligibility.Of(settings, opts.StatusKnown);
            var all = Stats.ScoreListAll(opts.Db, profile.Id, mode, view, eligibility, MappedBy(opts));
            return new
            {
                profile = View(opts, profile),
                total = all.Count,
                rows = all.Skip(offset).Take(limit).ToList(),
            };
        }).ToList();
        return new Answer(new { mode, offset, limit, choices = offset == 0 ? choices : null, profiles = output });
    }

    public static Answer Leaderboard(HttpRequest request, ServerOptions opts)
    {
        var (profiles, error) = RequestedProfiles(request, opts);
        if (profiles is null) return new Answer(new { error }, 400);
        var mode = ProfileApi.Mode(request);
        var rows = new List<(ProfileView Profile, ProfileStats Stats)>();
        foreach (var profile in profiles)
        {
            var settings = SettingsStore.Get(opts.Db, profile.Id, opts.Config.SettingsFallbacks());
            var eligibility = Eligibility.Of(settings, opts.StatusKnown);
            rows.Add((View(opts, profile), Stats.Compute(opts.Db, profile.Id, mode, eligibility)));
        }
        var ordered = rows.OrderByDescending(row => row.Stats.TotalPp).ThenBy(row => row.Profile.Id).ToList();
        var offset = Offset(request);
        var limit = ProfileApi.Page(request, "limit", 50);
        return new Answer(new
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
            }).ToList(),
        });
    }

    private static int Offset(HttpRequest request)
    {
        var raw = request.Query.TryGetValue("offset", out var values) && values.Count > 0 ? values[0] ?? "" : "";
        var number = Js.StringToNumber(raw);
        return double.IsFinite(number) && number > 0 ? (int)Math.Min(Math.Floor(number), int.MaxValue / 2) : 0;
    }
}
