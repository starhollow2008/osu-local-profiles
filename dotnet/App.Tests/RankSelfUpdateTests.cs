using System.Net;
using System.Text;
using OsuLocalProfiles.Calc;
using SharpCompress.Compressors;
using SharpCompress.Compressors.BZip2;

namespace OsuLocalProfiles.Tests;

/// <summary>
/// Rank curves the app keeps current itself (docs/rank-self-update.md): one table out of a dump
/// archive by range (Calc/RankDump.cs), the curve built from it (Calc/RankCurve.cs, checked against
/// scripts/build-rank-table.mjs in test/rank-curve.test.ts), and when to look (Calc/RankRefresh.cs).
/// </summary>
[Collection("Rank curves")]
public sealed class RankSelfUpdateTests
{
    /// <summary>Answers JavaScript itself gave on 2026-12-06: halves from the exact binary value, up.</summary>
    [Theory]
    [InlineData(1.005, 1.0)]
    [InlineData(2.675, 2.67)]
    [InlineData(0.125, 0.13)]
    [InlineData(8.345, 8.35)]
    [InlineData(123.455, 123.45)]
    [InlineData(0.005, 0.01)]
    [InlineData(1e-7, 0)]
    [InlineData(99999.995, 99999.99)]
    [InlineData(4.9999999, 5)]
    [InlineData(1234.5678, 1234.57)]
    [InlineData(7, 7)]
    public void ToFixed_rounds_as_JavaScript_does(double x, double expected) => Assert.Equal(expected, Js.ToFixed(x, 2));

    private static string Digits(Random random, int count)
    {
        var text = new StringBuilder(count);
        while (text.Length < count) text.Append(random.Next(1_000_000)).Append(',');
        return text.ToString(0, count);
    }

    private static byte[] Bzip2(byte[] data)
    {
        using var output = new MemoryStream();
        using (var bz = BZip2Stream.Create(output, CompressionMode.Compress, false, true, false)) bz.Write(data);
        return output.ToArray();
    }

    [Fact]
    public void Each_block_of_a_bzip2_file_decodes_alone_and_together_they_are_the_file()
    {
        var original = Encoding.ASCII.GetBytes(Digits(new Random(1), 2_500_000));
        var compressed = Bzip2(original);
        var markers = Bzip2Blocks.Markers(compressed);
        Assert.True(markers.Count(m => !m.End) >= 3, $"{markers.Count} markers: the test wants several blocks");
        Assert.True(markers[^1].End);

        var joined = new MemoryStream();
        for (var i = 0; i + 1 < markers.Count; i++)
        {
            joined.Write(Bzip2Blocks.Decode(compressed, markers[i].Bit, markers[i + 1].Bit) ?? throw new Xunit.Sdk.XunitException($"block {i} did not decode"));
        }
        Assert.Equal(original, joined.ToArray());
        // Cut anywhere else, it is not a block.
        Assert.Null(Bzip2Blocks.Decode(compressed, markers[0].Bit + 8, markers[1].Bit));
    }

    /// <summary>A tar of SQL files, in name order, as data.ppy.sh packs a dump.</summary>
    private static byte[] Tar(IEnumerable<(string Name, string Text)> files)
    {
        var tar = new MemoryStream();
        foreach (var (name, text) in files)
        {
            var body = Encoding.UTF8.GetBytes(text);
            var header = new byte[512];
            void Put(int at, string value) => Encoding.ASCII.GetBytes(value).CopyTo(header, at);
            Put(0, name);
            Put(100, "0000644\0");
            Put(108, "0000000\0");
            Put(116, "0000000\0");
            Put(124, Convert.ToString(body.Length, 8).PadLeft(11, '0') + "\0");
            Put(136, "00000000000\0");
            Put(148, "        ");
            header[156] = (byte)'0';
            Put(257, "ustar\0");
            Put(263, "00");
            Put(148, Convert.ToString(header.Sum(b => b), 8).PadLeft(6, '0') + "\0 ");
            tar.Write(header);
            tar.Write(body);
            tar.Write(new byte[(512 - body.Length % 512) % 512]);
        }
        tar.Write(new byte[1024]);
        return tar.ToArray();
    }

    private static string Filler(string table, Random random, int size)
    {
        var text = new StringBuilder($"CREATE TABLE `{table}` (\n  `id` int NOT NULL\n) ENGINE=InnoDB;\n");
        while (text.Length < size) text.Append($"INSERT INTO `{table}` VALUES ({Digits(random, 40_000)});\n");
        return text.ToString();
    }

    /// <summary>
    /// Serves one file by range, as data.ppy.sh does, counting what it sends. The first
    /// <paramref name="wholeFileAnswers"/> ranges are answered with the whole file instead, as
    /// data.ppy.sh now and then does, through a body that fails if anything reads it.
    /// </summary>
    private sealed class RangeServer(byte[] file, int wholeFileAnswers = 0) : HttpMessageHandler
    {
        public long Sent;
        private int ignored;

        private sealed class Untouchable : Stream
        {
            public override bool CanRead => true;
            public override bool CanSeek => false;
            public override bool CanWrite => false;
            public override long Length => throw new NotSupportedException();
            public override long Position { get => 0; set => throw new NotSupportedException(); }
            public override void Flush() { }
            public override int Read(byte[] buffer, int offset, int count) => throw new InvalidOperationException("the whole file was read");
            public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
            public override void SetLength(long value) => throw new NotSupportedException();
            public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
        }

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            if (request.Method == HttpMethod.Head)
            {
                var head = new HttpResponseMessage(HttpStatusCode.OK) { Content = new ByteArrayContent([]) };
                head.Content.Headers.ContentLength = file.Length;
                head.Headers.AcceptRanges.Add("bytes");
                return Task.FromResult(head);
            }
            if (ignored < wholeFileAnswers)
            {
                ignored++;
                return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK) { Content = new StreamContent(new Untouchable()) });
            }
            var range = request.Headers.Range!.Ranges.Single();
            var from = (int)range.From!.Value;
            var to = (int)Math.Min(range.To!.Value, file.Length - 1);
            Sent += to - from + 1;
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.PartialContent) { Content = new ByteArrayContent(file[from..(to + 1)]) });
        }
    }

    [Fact]
    public async Task One_table_comes_out_of_an_archive_by_range_without_the_rest()
    {
        RangedFile.Pause = TimeSpan.Zero;
        RangedFile.RetryUnit = TimeSpan.FromMilliseconds(10);
        var random = new Random(7);
        const string dir = "2026_12_01_performance_taiko_random_10000/";
        var stats = "CREATE TABLE `osu_user_stats_taiko` (\n  `user_id` int NOT NULL,\n  `rank_score` float NOT NULL,\n  `rank_score_index` int NOT NULL\n) ENGINE=InnoDB;\n"
            + "INSERT INTO `osu_user_stats_taiko` VALUES " + string.Join(",", Enumerable.Range(1, 4000).Select(i => $"({i},{10000.0 / i:F3},{i})")) + ";\n";
        var archive = Bzip2(Tar([
            (dir + "osu_beatmap_difficulty.sql", Filler("osu_beatmap_difficulty", random, 9_000_000)),
            (dir + "osu_scores_taiko_high.sql", Filler("osu_scores_taiko_high", random, 9_000_000)),
            (dir + "osu_user_stats_taiko.sql", stats),
            (dir + "scores.sql", Filler("scores", random, 5_000_000)),
        ]));

        var server = new RangeServer(archive, wholeFileAnswers: 2);
        using var http = new HttpClient(server);
        var fetched = await RankDump.Table(http, "https://data.ppy.sh/x.tar.bz2", dir + "osu_user_stats_taiko.sql");
        Assert.Equal(stats, fetched.Sql);
        Assert.Equal(archive.Length, fetched.ArchiveLength);
        Assert.Equal(server.Sent, fetched.Downloaded);
        Assert.True(fetched.Downloaded < archive.Length / 2, $"read {fetched.Downloaded} of {archive.Length}");
        Assert.InRange(fetched.Start, 0.3, 0.95);

        // Found again from where it was: no more than without, and the same table.
        var again = new RangeServer(archive);
        using var http2 = new HttpClient(again);
        var hinted = await RankDump.Table(http2, "https://data.ppy.sh/x.tar.bz2", dir + "osu_user_stats_taiko.sql", fetched.Start);
        Assert.Equal(stats, hinted.Sql);
        Assert.True(hinted.Downloaded <= fetched.Downloaded, $"{hinted.Downloaded} with the hint, {fetched.Downloaded} without");
    }

    private static RankTable Curve(string dump, params double[][] points) => new("osu", dump, "s", 1, "2026-12-06", points, "t", RankCurve.Exact);

    [Fact]
    public void A_curve_that_fails_the_maintenance_jobs_checks_is_not_used()
    {
        double[][] Good(int count) => [.. Enumerable.Range(0, count).Select(i => new double[] { 10 + i, count - i })];
        var previous = Curve("2026_11_05", Good(1300));
        Assert.Null(RankCurve.Problem(Curve("2026_12_01", Good(1300)), "2026_12_01", previous));
        Assert.Contains("not 2026_12_01", RankCurve.Problem(Curve("2026_11_05", Good(1300)), "2026_12_01", previous));
        Assert.Contains("points", RankCurve.Problem(Curve("2026_12_01", Good(400)), "2026_12_01", previous));
        Assert.Contains("not #1", RankCurve.Problem(Curve("2026_12_01", [.. Good(1300).Select(p => new[] { p[0], p[1] + 1 })]), "2026_12_01", previous));
        var worse = Good(1300);
        worse[500][1] = worse[499][1] + 5;
        Assert.Contains("rank gets worse", RankCurve.Problem(Curve("2026_12_01", worse), "2026_12_01", previous));
        var flat = Good(1300);
        flat[500][0] = flat[499][0];
        Assert.Contains("pp does not rise", RankCurve.Problem(Curve("2026_12_01", flat), "2026_12_01", previous));
        Assert.Contains("exact top", RankCurve.Problem(Curve("2026_12_01", Good(1300)) with { Exact = 0 }, "2026_12_01", previous));
    }

    [Fact]
    public void Data_ppy_sh_is_asked_once_a_day_at_most_and_only_when_a_curve_may_be_out_of_date()
    {
        Assert.Equal("2026_12_01", RankRefresh.LatestDump("""
            <a href="2026_11_05_performance_osu_random_10000.tar.bz2">x</a>
            <a href="2026_12_01_performance_osu_random_10000.tar.bz2">x</a>
            <a href="2026_12_01_performance_osu_top_10000.tar.bz2">x</a>
            """));
        Assert.Null(RankRefresh.LatestDump("nothing here"));

        var dec1 = RankRefresh.DumpTime("2026_12_01");
        const double day = 24 * 60 * 60 * 1000;
        Assert.Equal(Js.DateParse("2026-12-01T00:00:00Z"), dec1);
        // A curve under 25 days old: no newer dump to look for.
        Assert.False(RankRefresh.Due(dec1 + 20 * day, null, ["2026_12_01"]));
        Assert.True(RankRefresh.Due(dec1 + 26 * day, null, ["2026_12_01"]));
        // Looked today already.
        Assert.False(RankRefresh.Due(dec1 + 26 * day, dec1 + 25.5 * day, ["2026_12_01"]));
        Assert.True(RankRefresh.Due(dec1 + 27 * day, dec1 + 25.5 * day, ["2026_12_01"]));
        // Any old curve among the modes played; none played, nothing to ask.
        Assert.True(RankRefresh.Due(dec1 + 20 * day, null, ["2026_12_01", "2026_11_05"]));
        Assert.False(RankRefresh.Due(dec1 + 60 * day, null, []));
        // A mode with no curve at all may get one.
        Assert.True(RankRefresh.Due(dec1, null, [""]));
    }

    [Fact]
    public void A_curve_built_here_is_used_while_it_is_newer_than_the_apps_own_and_comes_back_after_a_restart()
    {
        using var h = new TempDb();
        var embedded = Ranks.EmbeddedTable(1)!;
        try
        {
            var newer = embedded with { Dump = "2099_01_01" };
            var older = embedded with { Dump = "2000_01_01" };
            h.Db.Run("INSERT INTO kv (key, value) VALUES ('rankTable:taiko', ?)", JsonText.Stringify(newer));
            RankRefresh.LoadStored(h.Db);
            Assert.Equal("2099_01_01", Ranks.Table(1)!.Dump);
            Assert.Equal("2099_01_01", Ranks.Estimate(5000, 1)!.Dump);
            Ranks.UseBuilt(1, older);
            Assert.Same(embedded, Ranks.Table(1));
        }
        finally
        {
            Ranks.ForgetBuilt();
        }
        Assert.Same(embedded, Ranks.Table(1));
    }

    /// <summary>A stats table of a ladder: ranks from <paramref name="best"/>, every <paramref name="step"/>th, pp falling.</summary>
    private static string Ladder(string table, int count, int best, int step) =>
        $"CREATE TABLE `{table}` (\n  `user_id` int NOT NULL,\n  `rank_score` float NOT NULL,\n  `rank_score_index` int NOT NULL\n) ENGINE=InnoDB;\n"
        + $"INSERT INTO `{table}` VALUES " + string.Join(",", Enumerable.Range(0, count).Select(i =>
        {
            var rank = best + i * step;
            return $"({i + 1},{(40000 / Math.Pow(rank, 0.4)).ToString("F3", System.Globalization.CultureInfo.InvariantCulture)},{rank})";
        })) + ";\n";

    /// <summary>data.ppy.sh in miniature: its index, and each archive served by range.</summary>
    private sealed class DataPpySh(string index, Dictionary<string, byte[]> archives) : HttpMessageHandler
    {
        public readonly List<string> Asked = [];

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            var url = request.RequestUri!.ToString();
            Asked.Add(url);
            if (url == "https://data.ppy.sh/") return new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent(index) };
            var name = url["https://data.ppy.sh/".Length..];
            if (!archives.TryGetValue(name, out var file)) return new HttpResponseMessage(HttpStatusCode.NotFound);
            using var server = new HttpMessageInvoker(new RangeServer(file));
            return await server.SendAsync(request, cancellationToken);
        }
    }

    [Fact]
    public async Task A_newer_dump_becomes_the_curve_for_each_mode_played_and_nothing_is_asked_when_switched_off()
    {
        RangedFile.Pause = TimeSpan.Zero;
        using var h = new TempDb();
        var random = new Random(3);
        // Taiko is played here; nothing else is.
        h.Db.Run("""
            INSERT INTO scores (profile_id, dedupe_key, mode, beatmap_md5, client, mods_json, mods_label, count300, count100, count50,
              count_geki, count_katu, count_miss, accuracy, max_combo, total_score, passed, grade, pp, ranked, played_at)
             VALUES (?, 'a', 1, 'm', 'lazer', '[]', 'None', 1, 0, 0, 0, 0, 0, 1, 1, 1, 1, 'X', 100, 1, 1)
            """, h.ProfileId);
        const string dump = "2099_01_01";
        byte[] Archive(string kind, string stats) => Bzip2(Tar([
            ($"{dump}_performance_taiko_{kind}_10000/osu_beatmap_difficulty.sql", Filler("osu_beatmap_difficulty", random, 1_500_000)),
            ($"{dump}_performance_taiko_{kind}_10000/osu_user_stats_taiko.sql", stats),
            ($"{dump}_performance_taiko_{kind}_10000/scores.sql", Filler("scores", random, 500_000)),
        ]));
        var site = new DataPpySh($"<a href=\"{dump}_performance_osu_random_10000.tar.bz2\">", new()
        {
            [$"{dump}_performance_taiko_random_10000.tar.bz2"] = Archive("random", Ladder("osu_user_stats_taiko", 6000, 3000, 60)),
            [$"{dump}_performance_taiko_top_10000.tar.bz2"] = Archive("top", Ladder("osu_user_stats_taiko", 10000, 1, 1)),
        });
        using var http = new HttpClient(site);
        var now = RankRefresh.DumpTime("2026_12_01") + 40.0 * 24 * 60 * 60 * 1000;

        try
        {
            var off = new RankRefresh(h.Db, () => false, http);
            Assert.Null(await off.RunIfDue(now));
            Assert.Empty(site.Asked);

            var on = new RankRefresh(h.Db, () => true, http);
            Assert.Contains("taiko", await on.RunIfDue(now));
            Assert.Equal(dump, Ranks.Table(1)!.Dump);
            Assert.Equal(1, Ranks.Table(1)!.Points[^1][1]);
            // Only what taiko needs was asked for: the index and its two archives.
            Assert.DoesNotContain(site.Asked, u => u.Contains("_osu_") || u.Contains("_catch_") || u.Contains("_mania_"));
            Assert.NotNull(h.Db.Get("SELECT value FROM kv WHERE key = 'rankTable:taiko'", r => r.GetString(0)));
            Assert.NotNull(h.Db.Get("SELECT value FROM kv WHERE key = 'rankHint:taiko'", r => r.GetString(0)));

            // Asked again the same day: nothing.
            var asked = site.Asked.Count;
            Assert.Null(await on.RunIfDue(now + 60_000));
            Assert.Equal(asked, site.Asked.Count);

            // A restart finds it again.
            Ranks.ForgetBuilt();
            RankRefresh.LoadStored(h.Db);
            Assert.Equal(dump, Ranks.Table(1)!.Dump);
        }
        finally
        {
            Ranks.ForgetBuilt();
        }
    }
}

/// <summary>Tests that change which rank curve is in use, run alone so no other test sees it change.</summary>
[CollectionDefinition("Rank curves", DisableParallelization = true)]
public sealed class RankCurvesCollection;
