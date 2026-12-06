using OsuLocalProfiles.Clients;
using OsuLocalProfiles.Db;

namespace OsuLocalProfiles.Calc;

/// <summary>
/// How many keys a beatmap has in osu!mania, for the <c>[4K]</c> osu-web puts before a mania
/// difficulty's name (<c>Beatmap::getVersion</c> and <c>getDiffSize</c> in osu-web's
/// <c>app/Models/Beatmap.php</c>). Read from the <c>.osu</c> file once per beatmap into
/// <c>beatmaps.playmode</c> and <c>beatmaps.mania_keys</c>; <see cref="Metadata.VersionColumn"/>
/// puts it in front of the name.
/// </summary>
internal static class ManiaKeys
{
    /// <summary>
    /// A <c>.osu</c> file's own mode, and its key count when played in osu!mania: its circle size
    /// for a mania map, osu!'s conversion rule for an osu! one, and 0 for taiko and catch, which
    /// osu! never converts to mania. Every rounding is to even, as osu!'s C# and osu-web do.
    /// </summary>
    public static (int Playmode, int Keys) FromOsu(string text)
    {
        var mode = (int)(Number(Beatmaps.OsuSection(text, "[General]"), "Mode") ?? 0);
        var circleSize = Number(Beatmaps.OsuSection(text, "[Difficulty]"), "CircleSize") ?? 5;
        var rounded = (int)Math.Round(circleSize, MidpointRounding.ToEven);
        if (mode == 3) return (mode, Math.Max(1, rounded));
        if (mode != 0) return (mode, 0);

        long normal = 0, sliderOrSpinner = 0;
        foreach (var raw in (Beatmaps.OsuSection(text, "[HitObjects]") ?? "").Split('\n'))
        {
            var fields = raw.Split(',');
            if (fields.Length < 4 || !int.TryParse(fields[3].Trim(), out var type)) continue;
            if ((type & 1) != 0) normal++;
            else if ((type & (2 | 8)) != 0) sliderOrSpinner++;
        }
        var percentSliderOrSpinner = sliderOrSpinner / (double)Math.Max(1, sliderOrSpinner + normal);
        var accuracy = (int)Math.Round(Number(Beatmaps.OsuSection(text, "[Difficulty]"), "OverallDifficulty") ?? 0, MidpointRounding.ToEven);
        var keys = percentSliderOrSpinner < 0.2 ? 7
            : percentSliderOrSpinner < 0.3 || rounded >= 5 ? (accuracy > 5 ? 7 : 6)
            : percentSliderOrSpinner > 0.6 ? (accuracy > 4 ? 5 : 4)
            : Math.Clamp(accuracy + 1, 4, 7);
        return (mode, keys);
    }

    /// <summary>A <c>Key: value</c> line's number in a section, or null.</summary>
    private static double? Number(string? section, string key)
    {
        foreach (var raw in (section ?? "").Split('\n'))
        {
            var colon = raw.IndexOf(':');
            if (colon < 0 || raw[..colon].Trim() != key) continue;
            var value = Js.StringToNumber(raw[(colon + 1)..].Trim());
            return double.IsFinite(value) ? value : null;
        }
        return null;
    }

    /// <summary>
    /// Read one beatmap's mode and key count into its row. A file that can't be read is stored as
    /// 0 keys, so it is not read again.
    /// </summary>
    public static void Fill(Database db, string md5, string? osuPath)
    {
        int? playmode = null;
        var keys = 0;
        if (!string.IsNullOrEmpty(osuPath))
        {
            try
            {
                (playmode, keys) = FromOsu(Js.ReadFileUtf8(osuPath));
            }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException)
            {
                /* moved or deleted since it was indexed: unknown, and remembered as such */
            }
        }
        db.Run("UPDATE beatmaps SET playmode = ?, mania_keys = ? WHERE md5 = ?", playmode, keys, md5);
    }

    /// <summary>
    /// Every beatmap played in osu!mania that was cached before key counts were read. Beatmaps
    /// cached since are read as they are cached (<see cref="BeatmapResolver.Resolve"/>).
    /// </summary>
    public static long Backfill(Database db)
    {
        var rows = db.All("""
            SELECT md5, osu_path FROM beatmaps
             WHERE mania_keys IS NULL
               AND md5 IN (SELECT beatmap_md5 FROM scores WHERE mode = 3
                           UNION SELECT beatmap_md5 FROM incomplete_plays WHERE mode = 3)
            """, r => (Md5: r.GetString(0), Path: r.IsDBNull(1) ? null : r.GetString(1)));
        foreach (var (md5, path) in rows) Fill(db, md5, path);
        return rows.Count;
    }
}
