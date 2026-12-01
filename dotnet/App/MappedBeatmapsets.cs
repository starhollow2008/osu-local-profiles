using OsuLocalProfiles.Clients;
using OsuLocalProfiles.Db;
using OsuLocalProfiles.Settings;

namespace OsuLocalProfiles;

/// <summary>
/// The beatmapsets a linked osu! account mapped, under Beatmaps after Favorite Beatmaps, as osu-web's
/// profile lists them (#64, <c>profile-page/beatmapsets.tsx</c>): ranked, loved, guest participation,
/// pending, graveyarded and nominated, each in osu!'s own order and only when it has any. Nothing
/// without a linked account.
/// </summary>
/// <remarks>
/// Asked for when the account is imported from with Mapped beatmaps ticked, and from then on at most
/// once a day, at a launch or a switch to the profile, as Recent's leaderboard ranks are; offline, the page shows what was last fetched.
/// Each list is replaced whole, so a set that moved from pending to ranked moves here too. Their
/// details are <c>beatmapset_details</c>, which favourites share, so a card is drawn the same either way.
/// </remarks>
internal static class MappedBeatmapsets
{
    /// <summary>osu-web's sections after Favourite Beatmaps, in its order, by the name its API takes.</summary>
    public static readonly string[] Kinds = ["ranked", "loved", "guest", "pending", "graveyard", "nominated"];

    /// <summary>How long a fetch is kept before a launch or a switch asks again.</summary>
    public const double RefreshAfterMs = 24 * 60 * 60_000;

    /// <summary>Every list, asked for now and kept in place of the last. Throws when osu! can't be asked.</summary>
    public static async Task<int> Fetch(Database db, OsuWeb osu, long profileId, double userId, CancellationToken stop = default)
    {
        var lists = new List<(string Kind, List<BeatmapsetDetails> Sets)>();
        foreach (var kind in Kinds)
        {
            stop.ThrowIfCancellationRequested();
            lists.Add((kind, await osu.FetchUserBeatmapsets(userId, kind)));
        }
        var now = Js.Now();
        db.Transaction(() =>
        {
            db.Run("DELETE FROM mapped_beatmapsets WHERE profile_id = ?", profileId);
            foreach (var (kind, sets) in lists)
            {
                for (var i = 0; i < sets.Count; i++)
                {
                    Favorites.SaveDetails(db, sets[i], now);
                    db.Run("INSERT OR IGNORE INTO mapped_beatmapsets (profile_id, kind, position, beatmapset_id) VALUES (?, ?, ?, ?)",
                        profileId, kind, i, sets[i].Id);
                }
            }
            db.Run("""
                INSERT INTO mapped_beatmapsets_fetched (profile_id, user_id, fetched_at) VALUES (?, ?, ?)
                ON CONFLICT(profile_id) DO UPDATE SET user_id = excluded.user_id, fetched_at = excluded.fetched_at
                """, profileId, userId, now);
        });
        return lists.Sum(l => l.Sets.Count);
    }

    /// <summary>
    /// The lists asked for again when they are a day old, or were fetched for another account than the
    /// one linked now. Only for a profile that asked for them once, by importing with Mapped beatmaps
    /// ticked. Quiet: offline, or osu! not answering, keeps what there was. Whether it asked.
    /// </summary>
    public static async Task<bool> Refresh(Database db, OsuWeb osu, long profileId)
    {
        var userId = SettingsStore.Get(db, profileId).LinkedUserId;
        if (userId <= 0) return false;
        var last = db.FirstRow("SELECT user_id, fetched_at FROM mapped_beatmapsets_fetched WHERE profile_id = ?", profileId);
        if (last is null) return false;
        if (last.Num("user_id") == userId && Js.Now() - (last.Num("fetched_at") ?? 0) < RefreshAfterMs) return false;
        try
        {
            await Fetch(db, osu, profileId, userId);
            return true;
        }
        catch (Exception e) when (e is not OutOfMemoryException)
        {
            return false;
        }
    }

    /// <summary>Gone with the link.</summary>
    public static void Clear(Database db, long profileId) => db.Transaction(() =>
    {
        db.Run("DELETE FROM mapped_beatmapsets WHERE profile_id = ?", profileId);
        db.Run("DELETE FROM mapped_beatmapsets_fetched WHERE profile_id = ?", profileId);
    });

    /// <summary>
    /// Each list with anything in it, in osu-web's order: its kind, how many, and the first
    /// <paramref name="page"/>(kind) as cards. A set whose details have gone is left out.
    /// </summary>
    public static List<object> View(Database db, long profileId, Func<string, long> page)
    {
        var view = new List<object>();
        foreach (var kind in Kinds)
        {
            var count = Convert.ToInt64(db.Scalar("SELECT COUNT(*) FROM mapped_beatmapsets WHERE profile_id = ? AND kind = ?", profileId, kind));
            if (count == 0) continue;
            var items = db.All("SELECT beatmapset_id FROM mapped_beatmapsets WHERE profile_id = ? AND kind = ? ORDER BY position LIMIT ?",
                    r => r.GetInt64(0), profileId, kind, page(kind))
                .Select(id => Favorites.Card(db, id))
                .OfType<Dictionary<string, object?>>()
                .ToList();
            view.Add(new { kind, count, items });
        }
        return view;
    }
}
