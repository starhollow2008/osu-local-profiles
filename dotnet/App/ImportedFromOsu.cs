using OsuLocalProfiles.Calc;
using OsuLocalProfiles.Db;

namespace OsuLocalProfiles;

/// <summary>
/// What Import from osu! copied into a profile that nothing else there takes out again: its scores,
/// medals, first places and mapped beatmaps. The rest (pictures, flag, me!, team, links) is edited or
/// removed in Edit profile, and favourites with their own Remove all.
/// </summary>
internal static class ImportedFromOsu
{
    public static readonly string[] Kinds = ["scores", "medals", "firstPlaces", "mappedBeatmaps"];

    /// <summary>
    /// A score taken from osu!: one still on osu!'s own figures, or one priced here on a replay built
    /// from them, as a score added by its link is too. Never one with a replay of its own.
    /// </summary>
    private const string FromOsu = "(s.imported_at IS NOT NULL OR s.origin = 'link')";

    /// <summary>How many of each the profile has.</summary>
    public static Dictionary<string, long> Counts(Database db, long profileId)
    {
        long Count(string sql) => Convert.ToInt64(db.Scalar(sql, profileId));
        return new()
        {
            ["scores"] = Count($"SELECT COUNT(*) FROM scores s WHERE s.profile_id = ? AND {FromOsu} AND {Eligibility.VisibleSql()}"),
            ["medals"] = Count("SELECT COUNT(*) FROM imported_medals WHERE profile_id = ?"),
            ["firstPlaces"] = Count("SELECT COUNT(*) FROM first_places WHERE profile_id = ?"),
            ["mappedBeatmaps"] = Count("SELECT COUNT(*) FROM mapped_beatmapsets WHERE profile_id = ?"),
        };
    }

    /// <summary>
    /// Take one kind out. Scores are hidden, as removing one is, so they can be put back; the bonus pp
    /// borrowed with them goes. False when <paramref name="what"/> is none of <see cref="Kinds"/>.
    /// </summary>
    public static bool Remove(Database db, long profileId, string what)
    {
        switch (what)
        {
            case "scores":
                db.Transaction(() =>
                {
                    db.Run($"""
                        UPDATE scores SET hidden_at = ?, pinned_at = NULL, pin_order = NULL
                         WHERE id IN (SELECT s.id FROM scores s WHERE s.profile_id = ? AND {FromOsu} AND {Eligibility.VisibleSql()})
                        """, Js.Now(), profileId);
                    db.Run("DELETE FROM imported_standing WHERE profile_id = ?", profileId);
                });
                return true;
            case "medals":
                db.Serialized(() => db.Run("DELETE FROM imported_medals WHERE profile_id = ?", profileId));
                return true;
            case "firstPlaces":
                db.Transaction(() =>
                {
                    db.Run("DELETE FROM first_places WHERE profile_id = ?", profileId);
                    // Without its count, a launch does not read the list again.
                    db.Run("DELETE FROM first_place_counts WHERE profile_id = ?", profileId);
                });
                return true;
            case "mappedBeatmaps":
                MappedBeatmapsets.Clear(db, profileId);
                return true;
            default:
                return false;
        }
    }
}
