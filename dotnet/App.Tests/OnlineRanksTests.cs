using System.Globalization;
using System.Net;
using System.Text.RegularExpressions;
using OsuLocalProfiles.Calc;
using OsuLocalProfiles.Clients;
using OsuLocalProfiles.Settings;

namespace OsuLocalProfiles.Tests;

/// <summary>osu! API v2 and the ranks read from it, against made-up lists: nothing here asks osu!.</summary>
public sealed class OnlineRanksTests : IDisposable
{
    private readonly TempDb data = new();
    private readonly TempDirectory temp = new("olp-cs-api-");
    private readonly FakeOsu osu;
    private readonly OsuApi api;
    private readonly OnlineRanks ranks;
    private int updates;

    /// <summary>How many players a country has. Its player at rank r has 10,000 - r/2 pp, and global rank 3r.</summary>
    private int players = 40_000;
    private HttpStatusCode? failure;
    private double accountPp = 1_000;

    public OnlineRanksTests()
    {
        osu = new FakeOsu(Answer);
        api = new OsuApi(osu.Client(), temp.Root);
        ranks = new OnlineRanks(data.Db, api, () => Interlocked.Increment(ref updates));
    }

    public void Dispose()
    {
        data.Dispose();
        temp.Dispose();
    }

    private HttpResponseMessage Answer(string url)
    {
        if (failure is { } status) return FakeOsu.Answer("{}", status);
        if (url.EndsWith("/oauth/token", StringComparison.Ordinal)) return FakeOsu.Answer("""{"access_token":"t","expires_in":86400}""");
        if (url.Contains("/users/", StringComparison.Ordinal))
        {
            return FakeOsu.Answer($$$"""{"id":42,"country_code":"BR","statistics":{"pp":{{{accountPp.ToString(CultureInfo.InvariantCulture)}}},"country_rank":17999}}""");
        }
        var page = int.Parse(Regex.Match(url, "page%5D=([0-9]+)").Groups[1].Value, CultureInfo.InvariantCulture);
        var step = url.Contains("&country=", StringComparison.Ordinal) ? 3 : 1;
        var listed = Math.Min(players, OnlineRanks.ListLimit);
        var rows = Enumerable.Range((page - 1) * 50 + 1, 50).Where(r => r <= listed)
            .Select(r => $$"""{"pp":{{(10_000 - r / 2.0).ToString(CultureInfo.InvariantCulture)}},"global_rank":{{r * step}}}""");
        return FakeOsu.Answer($$"""{"ranking":[{{string.Join(",", rows)}}],"total":{{listed}}}""");
    }

    private async Task<OnlineRankView> Ask(double pp, string country = "BR", long linked = 0, bool withGlobal = false, int mode = 0)
    {
        ranks.View(data.ProfileId, mode, pp, country, linked, withGlobal);
        await ranks.Settled();
        return ranks.View(data.ProfileId, mode, pp, country, linked, withGlobal);
    }

    [Theory]
    [InlineData(20_000, 1)]
    [InlineData(9_999.4, 2)]
    [InlineData(9_975, 50)]
    [InlineData(9_974.9, 51)]
    [InlineData(7_500.2, 5_000)]
    [InlineData(5_000, 10_000)]
    public async Task A_country_rank_is_the_place_the_pp_would_take(double pp, long rank)
    {
        await api.Connect("123", "secret");
        Assert.Equal(new CountryRankView(rank, "BR", null), (await Ask(pp)).Country);
        // A search, never a walk through 200 pages.
        Assert.InRange(osu.Asked.Count, 2, 10);
    }

    [Fact]
    public async Task Without_a_connection_a_country_or_any_pp_osu_is_asked_nothing()
    {
        Assert.Equal("connect", (await Ask(9_000)).Country.Reason);
        await api.Connect("123", "secret");
        var asked = osu.Asked.Count;
        Assert.Equal("country", (await Ask(9_000, country: "")).Country.Reason);
        Assert.Null((await Ask(0)).Country.Reason);
        Assert.Equal(asked, osu.Asked.Count);
    }

    [Fact]
    public async Task An_answer_is_kept_until_the_pp_changes_and_a_near_pp_reads_the_same_page()
    {
        await api.Connect("123", "secret");
        Assert.Equal("pending", ranks.View(data.ProfileId, 0, 9_000, "BR", 0, false).Country.Reason);
        await ranks.Settled();
        // The page is told once the question is over, so just after it.
        Assert.True(SpinWait.SpinUntil(() => Volatile.Read(ref updates) == 1, 5_000));
        var asked = osu.Asked.Count;
        Assert.Equal(2_000, (await Ask(9_000)).Country.Rank);
        Assert.Equal(1_999, (await Ask(9_000.5)).Country.Rank);
        Assert.Equal(asked, osu.Asked.Count);
        // A new instance, as after a restart, reads it from the database.
        var restarted = new OnlineRanks(data.Db, api, () => { });
        Assert.Equal(1_999, restarted.View(data.ProfileId, 0, 9_000.5, "BR", 0, false).Country.Rank);
        Assert.Equal(asked, osu.Asked.Count);
        // One row for the profile and ruleset, however often its pp changes.
        Assert.Equal(1L, data.Db.Scalar("SELECT COUNT(*) FROM kv WHERE key LIKE 'onlineRank:%'"));
    }

    [Fact]
    public async Task Past_the_list_only_a_linked_account_at_the_same_pp_has_a_rank()
    {
        await api.Connect("123", "secret");
        Assert.Equal("beyond", (await Ask(1_000)).Country.Reason);
        Assert.Equal(17_999, (await Ask(1_000, linked: 42)).Country.Rank);
        accountPp = 1_200;
        Assert.Equal("beyond", (await Ask(1_001, linked: 42)).Country.Reason);
        // A list short enough to be whole has a last place.
        players = 80;
        Assert.Equal(81, (await Ask(1_000, country: "IS")).Country.Rank);
    }

    [Fact]
    public async Task The_global_rank_comes_between_the_neighbours_in_the_country_or_not_at_all()
    {
        await api.Connect("123", "secret");
        var pp = Enumerable.Range(1, 20_000).Select(n => (double)n).First(p => Ranks.Estimate(p, 0)!.Rank <= 200_000);
        Assert.True(Ranks.Estimate(pp, 0)!.Rank > 15_000);
        // In the country's list: between its neighbours' global ranks.
        if (pp > 5_000) Assert.InRange((await Ask(pp, withGlobal: true)).Global!.Value, OnlineRanks.ListLimit + 1, 30_000);
        else Assert.Null((await Ask(pp, withGlobal: true)).Global);
        // Not asked for, not given.
        Assert.Null((await Ask(pp)).Global);
        // Above everyone in the country says nothing of the world (the fork answered the country's first's own rank).
        Assert.Equal(1, (await Ask(20_000, withGlobal: true)).Global);
        // No country: the world's list alone.
        Assert.Equal(1, (await Ask(20_001, country: "", withGlobal: true)).Global);
    }

    [Fact]
    public async Task Every_ruleset_is_asked_for_by_osus_own_name()
    {
        await api.Connect("123", "secret");
        foreach (var mode in new[] { 0, 1, 2, 3 }) await Ask(9_000, mode: mode);
        foreach (var name in new[] { "osu", "taiko", "fruits", "mania" }) Assert.Contains(osu.Asked, url => url.Contains($"/rankings/{name}/performance", StringComparison.Ordinal));
    }

    [Fact]
    public async Task A_failure_waits_before_osu_is_asked_again_and_keeps_the_last_answer()
    {
        await api.Connect("123", "secret");
        await Ask(9_000);
        failure = HttpStatusCode.InternalServerError;
        var asked = osu.Asked.Count;
        // Far enough that its page has not been read.
        Assert.Equal(2_000, (await Ask(6_000)).Country.Rank);
        Assert.Equal(asked + 1, osu.Asked.Count);
        await Ask(6_100);
        Assert.Equal(asked + 1, osu.Asked.Count);
        // Connecting again ends the wait.
        failure = null;
        await api.Connect("123", "secret");
        Assert.Equal(8_000, (await Ask(6_000)).Country.Rank);
    }

    [Fact]
    public async Task The_secret_is_checked_first_kept_out_of_the_answers_and_gone_when_disconnected()
    {
        var file = Path.Combine(temp.Root, "osu-api.json");
        failure = HttpStatusCode.Unauthorized;
        var refused = await Assert.ThrowsAsync<InvalidOperationException>(() => api.Connect("123", "wrong"));
        Assert.Equal("osu! refused that client ID and secret", refused.Message);
        await Assert.ThrowsAsync<InvalidOperationException>(() => api.Connect("12x", "secret"));
        Assert.False(File.Exists(file));

        failure = null;
        await api.Connect(" 123 ", "hunter-secret");
        Assert.True(File.Exists(file));
        Assert.DoesNotContain("hunter-secret", JsonText.Stringify(api.State()));
        Assert.False(Backup.IsProfileFile("osu-api.json"));

        // Revoked on osu!'s side: said so, and not asked about again.
        failure = HttpStatusCode.Unauthorized;
        Assert.Equal("refused", (await Ask(9_000)).Country.Reason);

        api.Disconnect();
        Assert.False(File.Exists(file));
        Assert.Equal("connect", (await Ask(9_000)).Country.Reason);
    }

    [Fact]
    public void Every_flag_the_page_has_is_a_country_and_no_other_code_is()
    {
        var root = AppContext.BaseDirectory;
        while (!Directory.Exists(Path.Combine(root, "web", "flags"))) root = Path.GetDirectoryName(root)!;
        var flags = Directory.EnumerateFiles(Path.Combine(root, "web", "flags"), "*.svg").Select(f => Path.GetFileNameWithoutExtension(f)!).ToList();
        Assert.Contains("it", flags);
        Assert.All(flags, code => Assert.True(CountryCodes.IsKnown(code), code));
        var known = from a in "abcdefghijklmnopqrstuvwxyz" from b in "abcdefghijklmnopqrstuvwxyz" let code = $"{a}{b}" where CountryCodes.IsKnown(code) select code;
        Assert.Empty(known.Except(flags));
    }
}
