using OsuLocalProfiles.Calc;
using OsuLocalProfiles.Settings;

namespace OsuLocalProfiles.Tests;

/// <summary>
/// The [4K] osu-web puts before a mania difficulty's name (dotnet/App/Calc/ManiaKeys.cs), and the
/// names the profile's lists show with it.
/// </summary>
public sealed class ManiaKeysTests
{
    /// <summary>A .osu file with this mode, circle size and OD, and these hit object types.</summary>
    private static string Osu(int mode, string cs, string od, params int[] types) => string.Join("\r\n", [
        "osu file format v14",
        "",
        "[General]",
        $"Mode: {mode}",
        "",
        "[Metadata]",
        "Title:x [y]",
        "Version:NM",
        "",
        "[Difficulty]",
        $"CircleSize:{cs}",
        $"OverallDifficulty:{od}",
        "",
        "[HitObjects]",
        .. types.Select((type, i) => $"256,192,{i * 100},{type},0"),
    ]);

    private static int[] Objects(int circles, int sliders) => [.. Enumerable.Repeat(1, circles), .. Enumerable.Repeat(2, sliders)];

    [Fact]
    public void A_mania_map_has_its_circle_size_in_keys_rounded_to_even()
    {
        Assert.Equal((3, 4), ManiaKeys.FromOsu(Osu(3, "4", "8", 1, 128)));
        Assert.Equal((3, 7), ManiaKeys.FromOsu(Osu(3, "7", "8")));
        Assert.Equal((3, 4), ManiaKeys.FromOsu(Osu(3, "4.5", "8")));
        Assert.Equal((3, 6), ManiaKeys.FromOsu(Osu(3, "5.5", "8")));
        Assert.Equal((3, 1), ManiaKeys.FromOsu(Osu(3, "0", "8")));
    }

    /// <summary>osu-web's getDiffSize for a convert, which follows osu!'s ManiaBeatmapConverter.</summary>
    [Fact]
    public void An_osu_map_converts_by_osus_own_rule_and_taiko_and_catch_have_none()
    {
        // Under 20% sliders and spinners: 7K whatever else.
        Assert.Equal((0, 7), ManiaKeys.FromOsu(Osu(0, "4", "2", Objects(9, 1))));
        // Under 30%, or a circle size of 5 or more: 7K above OD 5, else 6K.
        Assert.Equal((0, 7), ManiaKeys.FromOsu(Osu(0, "4", "6", Objects(3, 1))));
        Assert.Equal((0, 6), ManiaKeys.FromOsu(Osu(0, "4", "5", Objects(3, 1))));
        Assert.Equal((0, 6), ManiaKeys.FromOsu(Osu(0, "5", "4", Objects(1, 1))));
        // Over 60%: 5K above OD 4, else 4K.
        Assert.Equal((0, 5), ManiaKeys.FromOsu(Osu(0, "4", "5", Objects(1, 3))));
        Assert.Equal((0, 4), ManiaKeys.FromOsu(Osu(0, "4", "4", Objects(1, 3))));
        // Between: OD + 1, from 4 to 7. Spinners count with sliders.
        Assert.Equal((0, 5), ManiaKeys.FromOsu(Osu(0, "4", "4", 1, 1, 2, 8)));
        Assert.Equal((0, 7), ManiaKeys.FromOsu(Osu(0, "4", "9", 1, 1, 2, 8)));
        Assert.Equal((0, 4), ManiaKeys.FromOsu(Osu(0, "4", "2", 1, 1, 2, 8)));

        Assert.Equal((1, 0), ManiaKeys.FromOsu(Osu(1, "4", "5")));
        Assert.Equal((2, 0), ManiaKeys.FromOsu(Osu(2, "4", "5")));
    }

    /// <summary>
    /// A score's beatmap is converted to the score's mode, as osu-web's ScoreTransformer does, so every
    /// mania score has its keys; a beatmap shown in its own mode, as Most Played lists them, only a
    /// mania map. A name that already says its keys keeps it as it is.
    /// </summary>
    [Fact]
    public void Mania_plays_name_their_keys_and_a_name_that_says_them_is_left_alone()
    {
        using var h = new TempDb();
        var folder = Path.Combine(h.Folder, "maps");
        Directory.CreateDirectory(folder);
        void Map(string md5, string version, string osu)
        {
            var path = Path.Combine(folder, $"{md5}.osu");
            File.WriteAllText(path, osu);
            h.Db.Run("INSERT INTO beatmaps (md5, artist, title, version, osu_path, cached_at) VALUES (?, 'a', 't', ?, ?, 0)", md5, version, path);
        }
        Map("mania", "NM", Osu(3, "4", "8", 1));
        Map("named", "4K Normal", Osu(3, "4", "8", 1));
        Map("convert", "Insane", Osu(0, "4", "8", Objects(9, 1)));
        long Play(string md5, int mode, string key)
        {
            h.Db.Run("""
                INSERT INTO scores
                  (profile_id, dedupe_key, mode, beatmap_md5, client, mods_json, mods_label,
                   count300, count100, count50, count_geki, count_katu, count_miss,
                   accuracy, max_combo, total_score, passed, grade, pp, ranked, played_at)
                 VALUES (?,?,?,?,'lazer','[]','None',100,0,0,0,0,0,1.0,100,500000,1,'X',100,1,?)
                """, h.ProfileId, key, mode, md5, Js.Now());
            return Convert.ToInt64(h.Db.Scalar("SELECT last_insert_rowid()"));
        }
        Play("mania", 3, "1");
        Play("named", 3, "2");
        Play("convert", 3, "3");
        Play("convert", 0, "4");

        // Cached before key counts were read: startup reads the ones played in mania.
        Assert.Equal(3, ManiaKeys.Backfill(h.Db));
        Assert.Equal(0, ManiaKeys.Backfill(h.Db));

        var e = Eligibility.Of(SettingsStore.Get(h.Db, h.ProfileId));
        string? Version(IEnumerable<Play> plays, string md5) => (string?)plays.First(p => (string?)p.BeatmapMd5 == md5).Version;
        var mania = Stats.TopPlays(h.Db, h.ProfileId, 3, 10, e);
        Assert.Equal("[4K] NM", Version(mania, "mania"));
        Assert.Equal("4K Normal", Version(mania, "named"));
        Assert.Equal("[7K] Insane", Version(mania, "convert"));
        Assert.Equal("Insane", Version(Stats.TopPlays(h.Db, h.ProfileId, 0, 10, e), "convert"));

        var mostPlayed = Stats.MostPlayed(h.Db, h.ProfileId, 3, 10, e);
        Assert.Equal("[4K] NM", (string?)mostPlayed.First(m => (string?)m.BeatmapMd5 == "mania").Version);
        Assert.Equal("Insane", (string?)mostPlayed.First(m => (string?)m.BeatmapMd5 == "convert").Version);

        // A file gone since it was cached has no keys to say, and is not read again.
        h.Db.Run("UPDATE beatmaps SET mania_keys = NULL WHERE md5 = 'mania'");
        File.Delete(Path.Combine(folder, "mania.osu"));
        Assert.Equal(1, ManiaKeys.Backfill(h.Db));
        Assert.Equal("NM", Version(Stats.TopPlays(h.Db, h.ProfileId, 3, 10, e), "mania"));
        Assert.Equal(0, ManiaKeys.Backfill(h.Db));
    }
}
