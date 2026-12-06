using OsuLocalProfiles.Calc;
using OsuLocalProfiles.Tracker;

namespace OsuLocalProfiles.Tests;

/// <summary>
/// rosu-pp's osu!standard reworks (#66), built on the player's machine: dotnet/App/Calc/RosuHelper.cs.
/// What can be checked without Rust: which reworks there are, when a build is out of date, that
/// nothing prices in place of one that isn't built, and that taiko, catch and mania keep osu!'s pp.
/// </summary>
public sealed class RosuHelperTests : IDisposable
{
    private readonly string data = Directory.CreateTempSubdirectory("olp-rosu-").FullName;

    public void Dispose() => Directory.Delete(data, true);

    [Fact]
    public void A_rework_is_named_by_its_month_and_only_those_the_wrapper_prices_are_reworks()
    {
        Assert.Equal("2019-02", RosuHelper.Rework("rosu-pp:2019-02"));
        Assert.Equal("rosu-pp 2019-02", RosuHelper.Label("2019-02"));
        foreach (var other in new[] { "", "C:/osu", "rosu-pp:", "rosu-pp:2019-03", "rosu-pp:../x", "rosu-pp 2019-02" })
        {
            Assert.Null(RosuHelper.Rework(other));
        }
        Assert.Equal(14, RosuHelper.Reworks.Length);
        Assert.Equal([.. RosuHelper.Reworks.Order(StringComparer.Ordinal)], RosuHelper.Reworks);
    }

    [Fact]
    public void Every_rework_the_app_offers_is_one_the_wrapper_answers()
    {
        var main = File.ReadAllText(Path.Combine(Repo(), "tools", "RosuCalculator", "src", "main.rs"));
        foreach (var rework in RosuHelper.Reworks) Assert.Contains($"\"{rework}\" =>", main);
        Assert.Contains($"\"{RosuHelper.Protocol}\"", main);
        Assert.Subset(RosuHelper.Reworks.ToHashSet(), RosuHelper.ReadLazerMods.ToHashSet());
    }

    /// <summary>
    /// A rework reading only stable's bits is never asked about mods they can't carry; one reading
    /// lazer's mods is asked with them after the twelve numbers.
    /// </summary>
    [Fact]
    public void Only_a_rework_that_reads_lazer_mods_is_asked_about_mods_the_bits_cant_carry()
    {
        long[] fields = [64, 250, 200, 0, 0, 0, 1, 50, 0, 0, 0, 0];
        var rate = new OsuLocalProfiles.PpCalculator.ReworkMods("""[{"acronym":"DT","settings":{"speed_change":1.3}}]""", "the rework can't price DT with its settings changed");
        Assert.Equal("2025-11\tmap.osu\t64\t250\t200\t0\t0\t0\t1\t50\t0\t0\t0\t0\t" + rate.Lazer, RosuHelper.Request("2025-11", "map.osu", fields, rate));
        Assert.Equal(rate.BitsCantCarry, Assert.Throws<InvalidOperationException>(() => RosuHelper.Request("2022-09", "map.osu", fields, rate)).Message);
        var plain = new OsuLocalProfiles.PpCalculator.ReworkMods("""[{"acronym":"DT"}]""", null);
        Assert.EndsWith("\t" + plain.Lazer, RosuHelper.Request("2019-02", "map.osu", fields, plain));
    }

    [Fact]
    public void A_build_from_an_older_wrapper_is_out_of_date_and_none_is_none()
    {
        var source = Path.Combine(data, "source");
        Directory.CreateDirectory(Path.Combine(source, "src"));
        File.WriteAllText(Path.Combine(source, "Cargo.toml"), "[package]\r\n");
        File.WriteAllText(Path.Combine(source, "Cargo.lock"), "");
        File.WriteAllText(Path.Combine(source, "src", "main.rs"), "fn main() {}\n");
        var stamp = RosuHelper.Stamp(source);
        Assert.Matches("^[0-9a-f]{12}$", stamp);
        // Line endings aside.
        File.WriteAllText(Path.Combine(source, "Cargo.toml"), "[package]\n");
        Assert.Equal(stamp, RosuHelper.Stamp(source));

        Assert.Null(RosuHelper.Built(data));
        Assert.False(RosuHelper.Outdated(data, source));

        var binary = Path.Combine(data, "rosu-pp", "build-1", "rework.exe");
        Directory.CreateDirectory(Path.GetDirectoryName(binary)!);
        File.WriteAllText(binary, "");
        File.WriteAllText(Path.Combine(data, "rosu-pp", "rosu.json"), JsonText.Stringify(new { binary, stamp, builtAt = 5 }));
        Assert.Equal((binary, stamp, 5d), RosuHelper.Built(data));
        Assert.False(RosuHelper.Outdated(data, source));

        File.WriteAllText(Path.Combine(source, "src", "main.rs"), "fn main() { /* changed */ }\n");
        Assert.True(RosuHelper.Outdated(data, source));
    }

    [Fact]
    public void Cargo_is_found_where_Rusts_installer_puts_it_even_off_the_PATH()
    {
        // Somewhere Rust isn't: nothing.
        if (Environment.GetEnvironmentVariable("CARGO_HOME") is not { Length: > 0 })
        {
            Assert.Null(RosuHelper.Cargo(home: data, path: false));
        }
        // This machine's own install, where there is one: found by its folder alone.
        var home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        var installed = Path.Combine(home, ".cargo", "bin", OperatingSystem.IsWindows() ? "cargo.exe" : "cargo");
        if (File.Exists(installed) && Environment.GetEnvironmentVariable("CARGO_HOME") is not { Length: > 0 })
        {
            Assert.Equal(Path.GetFullPath(installed), Path.GetFullPath(RosuHelper.Cargo(home: home, path: false)!));
        }
    }

    [Fact]
    public async Task A_rework_that_is_not_built_prices_nothing_never_osus_alone()
    {
        var (calculator, problem) = await PpSource.StartupCalculator("rosu-pp:2019-02", data);
        Assert.Null(calculator);
        Assert.Contains("has not been built", problem);
    }

    [Fact]
    public void Outdated_scores_are_measured_against_what_prices_their_own_ruleset()
    {
        using var h = new TempDb();
        long Add(int mode, string version)
        {
            h.Db.Run("""
                INSERT INTO scores
                  (profile_id, dedupe_key, mode, beatmap_md5, client, mods_json, mods_label,
                   count300, count100, count50, count_geki, count_katu, count_miss,
                   accuracy, max_combo, total_score, passed, grade, pp, ranked, played_at, replay_path, pp_version)
                 VALUES (?,?,?,'m','lazer','[]','None',1,0,0,0,0,0,1.0,1,1,1,'X',100,1,?,'r.osr',?)
                """, h.ProfileId, $"{mode}-{version}", mode, Js.Now(), version);
            return Convert.ToInt64(h.Db.Scalar("SELECT last_insert_rowid()"));
        }
        var std = Add(0, "rosu-pp 2019-02");
        var taiko = Add(1, "2026.916.0");
        var staleStd = Add(0, "2026.916.0");
        var staleTaiko = Add(1, "rosu-pp 2019-02");

        var outdated = Recompute.Batches(h.Db, "rosu-pp 2019-02", "2026.916.0").SelectMany(b => b.Ids).ToHashSet();
        Assert.Equal([staleStd, staleTaiko], outdated.Order());
        Assert.DoesNotContain(std, outdated);
        Assert.DoesNotContain(taiko, outdated);
        // With no rework, one label for every ruleset, as ever.
        Assert.Equal([std, staleTaiko], Recompute.Batches(h.Db, "2026.916.0").SelectMany(b => b.Ids).Order());
    }

    private static string Repo([System.Runtime.CompilerServices.CallerFilePath] string here = "") =>
        Path.GetFullPath(Path.Combine(Path.GetDirectoryName(here)!, "..", ".."));
}
