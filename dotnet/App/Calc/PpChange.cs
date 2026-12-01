using OsuLocalProfiles.Db;

namespace OsuLocalProfiles.Calc;

/// <summary>
/// What a score did to the profile's total pp, or what a play would do (#62, #58): the total as
/// <see cref="Stats.Compute"/> adds it up, with and without it. Counting goes through
/// <see cref="Eligibility.CountsSql"/>, a play that is not stored included, so there is still only
/// one definition of what counts.
/// </summary>
internal static class PpChange
{
    /// <summary>A play that is not stored: its beatmap and pp, and what <see cref="Eligibility.CountsSql"/> reads of it.</summary>
    public sealed record Play(string Md5, double Pp, object? MapStatus, bool? ModsRanked);

    /// <summary>
    /// The profile's total pp in a ruleset: its best per beatmap weighted, and the bonus. As if the
    /// scores in <paramref name="without"/> were not there, and with <paramref name="with"/> as one
    /// more, when it counts.
    /// </summary>
    public static double Total(Database db, long profileId, double mode, Eligibility e, IReadOnlyCollection<long>? without = null, Play? with = null)
    {
        var skip = without is { Count: > 0 } ? $"AND s.id NOT IN ({string.Join(",", without.Select(_ => "?"))})" : "";
        var best = new Dictionary<string, double>(StringComparer.Ordinal);
        foreach (var row in db.Rows($"""
            SELECT s.beatmap_md5, MAX({Eligibility.PpColumn(e)}) AS pp
              FROM scores s
             WHERE s.profile_id = ? AND s.mode = ? AND {Eligibility.CountsSql(e)} {skip}
             GROUP BY s.beatmap_md5
            """, [profileId, mode, .. (without ?? []).Cast<object?>()]))
        {
            best[row.Str("beatmap_md5") ?? ""] = row.Num("pp") ?? 0;
        }
        if (with is not null && Counts(db, e, with)) best[with.Md5] = Math.Max(best.GetValueOrDefault(with.Md5), with.Pp);

        var ranked = best.Values.OrderDescending().ToList();
        var weighted = Pp.WeightedTotal([.. ranked.Take(Pp.TopPlayLimit)]);
        var bonus = Math.Max(Pp.BonusPp(ranked.Count), Standing.ImportedBonusPp(db, profileId, mode) ?? 0);
        return weighted + bonus;
    }

    /// <summary>Whether a play that is not stored would count: <see cref="Eligibility.CountsSql"/> over a row of its own.</summary>
    public static bool Counts(Database db, Eligibility e, Play play) =>
        Convert.ToInt64(db.Scalar($"""
            SELECT {Eligibility.CountsSql(e)} FROM (
              SELECT NULL AS hidden_at, 1 AS passed, ? AS map_status, 0 AS ranked, ? AS mods_ranked,
                     1 AS mods_countable, ? AS pp, NULL AS pp_nomod) s
            """, play.MapStatus, play.ModsRanked is { } r ? (r ? 1 : 0) : null, play.Pp)) == 1;

    /// <summary>How much the total moves with these scores than without them, in each ruleset they are in.</summary>
    public static Dictionary<int, double> OfScores(Database db, long profileId, Eligibility e, IReadOnlyCollection<long> ids)
    {
        if (ids.Count == 0) return [];
        var modes = db.All($"SELECT DISTINCT mode FROM scores WHERE profile_id = ? AND id IN ({string.Join(",", ids.Select(_ => "?"))})",
            r => r.GetInt32(0), [profileId, .. ids.Cast<object?>()]);
        return modes.ToDictionary(mode => mode, mode => Total(db, profileId, mode, e) - Total(db, profileId, mode, e, without: ids));
    }

    /// <summary>Each ruleset's total, for a change measured before and after it (a removal, a restore).</summary>
    public static Dictionary<int, double> Totals(Database db, long profileId, Eligibility e, IEnumerable<int> modes) =>
        modes.Distinct().ToDictionary(mode => mode, mode => Total(db, profileId, mode, e));

    /// <summary>The rulesets these scores are in.</summary>
    public static List<int> Modes(Database db, long profileId, IReadOnlyCollection<long> ids) =>
        ids.Count == 0 ? [] : db.All($"SELECT DISTINCT mode FROM scores WHERE profile_id = ? AND id IN ({string.Join(",", ids.Select(_ => "?"))})",
            r => r.GetInt32(0), [profileId, .. ids.Cast<object?>()]);
}
