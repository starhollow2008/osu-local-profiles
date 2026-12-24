using System.Net;
using System.Net.Sockets;
using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.Extensions.DependencyInjection;
using OsuLocalProfiles.Http;
using OsuLocalProfiles.Settings;

namespace OsuLocalProfiles.Tests;

/// <summary>The server's own rules (test/instance.test.ts and the server's static file tests).</summary>
public sealed class ServerTests : IAsyncLifetime
{
    private readonly TempDirectory temp = new("olp-cs-server-");
    private string install => temp.Root;
    private TempDb? data;
    private WebApplication? app;
    private HttpClient client = new();
    private int port;

    public async Task InitializeAsync()
    {
        Directory.CreateDirectory(Path.Combine(install, "web"));
        File.WriteAllText(Path.Combine(install, "web", "index.html"), "<p>index</p>");
        File.WriteAllText(Path.Combine(install, "web", "score.html"), "<p>score</p>");
        File.WriteAllText(Path.Combine(install, "web", "app.js"), "export const x = 1;");
        File.WriteAllText(Path.Combine(install, "package.json"), """{"version":"9.9.9"}""");
        // A sibling whose name starts like web/'s, which a prefix check would let through.
        Directory.CreateDirectory(Path.Combine(install, "web-secret"));
        File.WriteAllText(Path.Combine(install, "web-secret", "x.txt"), "secret");

        data = new TempDb();
        var paths = new AppPaths(install);
        app = Server.Build(new ServerOptions { Db = data.Db, Paths = paths, Config = AppConfig.Load(paths.DataDir), Port = 0 });
        await app.StartAsync();
        var address = app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First();
        port = new Uri(address).Port;
        client = new HttpClient { BaseAddress = new Uri($"http://localhost:{port}") };
    }

    public async Task DisposeAsync()
    {
        client.Dispose();
        if (app is not null) await app.DisposeAsync();
        data?.Dispose();
        temp.Dispose();
    }

    private async Task<JsonElement> GetJson(string path)
    {
        var response = await client.GetAsync(path);
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Equal("application/json; charset=utf-8", response.Content.Headers.ContentType!.ToString());
        Assert.Equal("no-store", response.Headers.CacheControl!.ToString());
        return JsonDocument.Parse(await response.Content.ReadAsStringAsync()).RootElement.Clone();
    }

    [Fact]
    public async Task Answers_on_both_loopbacks_and_on_no_other_address()
    {
        using var direct = new HttpClient();
        Assert.Equal(HttpStatusCode.OK, (await direct.GetAsync($"http://127.0.0.1:{port}/api/app")).StatusCode);
        if (Socket.OSSupportsIPv6) Assert.Equal(HttpStatusCode.OK, (await direct.GetAsync($"http://[::1]:{port}/api/app")).StatusCode);

        // The machine's own network address, where nothing should be listening.
        var other = Dns.GetHostAddresses(Dns.GetHostName()).FirstOrDefault(a => a.AddressFamily == AddressFamily.InterNetwork && !IPAddress.IsLoopback(a));
        if (other is null) return;
        using var socket = new Socket(AddressFamily.InterNetwork, SocketType.Stream, ProtocolType.Tcp);
        using var wait = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        await Assert.ThrowsAnyAsync<Exception>(async () => await socket.ConnectAsync(new IPEndPoint(other, port), wait.Token));
    }

    [Fact]
    public async Task Api_app_names_the_app_so_a_stranger_on_the_port_is_never_taken_for_it()
    {
        var body = await GetJson("/api/app");
        Assert.Equal("osu-local-profiles", body.GetProperty("app").GetString());
        Assert.Equal("9.9.9", body.GetProperty("version").GetString());
        Assert.Equal(Environment.ProcessId, body.GetProperty("pid").GetInt32());
    }

    [Fact]
    public async Task Settings_are_the_current_profiles_with_every_key()
    {
        var settings = (await GetJson("/api/settings")).GetProperty("settings");
        Assert.Equal(SettingsStore_Keys(), settings.EnumerateObject().Select(p => p.Name));
    }

    private static IEnumerable<string> SettingsStore_Keys() => Settings.SettingsStore.Keys;

    [Fact]
    public async Task Multi_profile_score_list_and_leaderboard_validate_profiles_and_include_owners()
    {
        var second = data!.Db.GetOrCreateProfile("Second");
        data.InsertScore(data.ProfileId, "first-map");
        data.InsertScore(second, "second-map");
        var firstScore = Convert.ToInt64(data.Db.Scalar("SELECT id FROM scores WHERE profile_id = ?", data.ProfileId));
        var secondScore = Convert.ToInt64(data.Db.Scalar("SELECT id FROM scores WHERE profile_id = ?", second));
        data.Db.Run("UPDATE scores SET pp = 250 WHERE id = ?", secondScore);
        data.Db.Run("UPDATE scores SET mods_json = ?, grade = ?, client = ? WHERE id = ?",
            """[{"acronym":"DT"}]""", "S", "lazer", firstScore);
        data.Db.Run("UPDATE scores SET mods_json = ?, grade = ?, client = ? WHERE id = ?",
            """[{"acronym":"HD"}]""", "A", "stable", secondScore);

        var multi = await GetJson($"/api/score-list/multi?profiles={data.ProfileId},{second}");
        Assert.Equal(2, multi.GetProperty("profiles").GetArrayLength());
        Assert.Equal("First", multi.GetProperty("profiles")[0].GetProperty("name").GetString());
        Assert.Equal(2, multi.GetProperty("total").GetInt32());
        // One list, sorted by pp across both profiles, each row with its owner.
        Assert.Equal(new[] { secondScore, firstScore }, multi.GetProperty("rows").EnumerateArray().Select(r => r.GetProperty("id").GetInt64()));
        Assert.Equal(new[] { second, data.ProfileId }, multi.GetProperty("owners").EnumerateArray().Select(o => o.GetInt64()));
        // Paged by the server: the second row alone, and no filter choices after the first page.
        var page = await GetJson($"/api/score-list/multi?profiles={data.ProfileId},{second}&offset=1&limit=1");
        Assert.Equal(firstScore, page.GetProperty("rows")[0].GetProperty("id").GetInt64());
        Assert.Equal(JsonValueKind.Null, page.GetProperty("choices").ValueKind);
        var choices = multi.GetProperty("choices");
        Assert.Equal(new[] { "DT", "HD", "CL" }, choices.GetProperty("mods").EnumerateArray().Select(x => x.GetString()));
        Assert.Equal(new[] { "S", "A" }, choices.GetProperty("grades").EnumerateArray().Select(x => x.GetString()));
        Assert.Equal(new[] { "lazer", "stable" }, choices.GetProperty("clients").EnumerateArray().Select(x => x.GetString()));

        var leaderboard = await GetJson($"/api/leaderboard?profiles={data.ProfileId},{second}");
        var rows = leaderboard.GetProperty("rows");
        Assert.Equal(2, rows.GetArrayLength());
        Assert.Equal(second, rows[0].GetProperty("profile").GetProperty("id").GetInt64());
        Assert.True(rows[0].GetProperty("stats").GetProperty("totalPp").GetDouble() >= 250);
        Assert.True(rows[0].GetProperty("stats").TryGetProperty("rankedScore", out _));
        Assert.True(rows[0].GetProperty("stats").TryGetProperty("playcount", out _));
        Assert.True(rows[0].TryGetProperty("rank", out _));
        // Each profile's estimated global rank, or null where there is no curve to read it from.
        Assert.True(rows[0].TryGetProperty("globalRank", out _));
        Assert.False(rows[0].TryGetProperty("score", out _));
        Assert.True(rows[0].GetProperty("stats").GetProperty("totalPp").GetDouble()
            > rows[1].GetProperty("stats").GetProperty("totalPp").GetDouble());
        Assert.Equal(data.ProfileId, rows[1].GetProperty("profile").GetProperty("id").GetInt64());

        var invalid = await client.GetAsync("/api/leaderboard?profiles=999999");
        Assert.Equal(HttpStatusCode.BadRequest, invalid.StatusCode);
        var missing = await client.GetAsync("/api/leaderboard");
        Assert.Equal(HttpStatusCode.BadRequest, missing.StatusCode);

        // Export with several profiles: one file, a Profile column first, each profile's rows.
        var export = await client.GetStringAsync($"/api/score-list/export?format=json&profiles={data.ProfileId},{second}");
        using var exported = JsonDocument.Parse(export);
        var scores = exported.RootElement.GetProperty("scores");
        Assert.Equal(new[] { "First", "Second" }, scores.EnumerateArray().Select(s => s.EnumerateObject().First().Value.GetString()));
        Assert.Equal("First, Second", exported.RootElement.GetProperty("profile").GetString());
        var badExport = await client.GetAsync("/api/score-list/export?format=csv&profiles=999999");
        Assert.Equal(HttpStatusCode.BadRequest, badExport.StatusCode);
    }

    [Fact]
    public async Task App_config_and_declined_plays_answer()
    {
        var config = (await GetJson("/api/app-config")).GetProperty("config");
        Assert.True(config.GetProperty("openBrowser").GetBoolean());
        Assert.Equal("nunito", config.GetProperty("font").GetString());
        Assert.Equal(0, (await GetJson("/api/declined")).GetProperty("plays").GetArrayLength());
    }

    [Fact]
    public async Task Recent_total_tracks_the_incomplete_display_setting_and_refreshes_its_cache()
    {
        data!.InsertScore(data.ProfileId, "visible-score");
        data.Db.Run("""
            INSERT INTO incomplete_plays
              (profile_id, dedupe_key, mode, beatmap_md5, beatmap_name, played_at, unsubmitted)
            VALUES (?, 'incomplete', 0, 'md5-incomplete', 'Incomplete map', ?, 0)
            """, data.ProfileId, Js.Now());

        using var collapse = JsonDocument.Parse("""{"showIncompleteInRecent":"collapse"}""");
        SettingsStore.Update(data.Db, data.ProfileId, collapse.RootElement);
        var collapsed = await GetJson("/api/profile?mode=0&recent=5");
        Assert.Equal(2d, collapsed.GetProperty("totals").GetProperty("recent").GetDouble());
        Assert.Equal(2, collapsed.GetProperty("recent").GetArrayLength());

        using var no = JsonDocument.Parse("""{"showIncompleteInRecent":"no"}""");
        SettingsStore.Update(data.Db, data.ProfileId, no.RootElement);
        var hidden = await GetJson("/api/profile?mode=0&recent=5");
        Assert.Equal(1d, hidden.GetProperty("totals").GetProperty("recent").GetDouble());
        Assert.Equal(1, hidden.GetProperty("recent").GetArrayLength());

        using var yes = JsonDocument.Parse("""{"showIncompleteInRecent":"yes"}""");
        SettingsStore.Update(data.Db, data.ProfileId, yes.RootElement);
        var visible = await GetJson("/api/profile?mode=0&recent=5");
        Assert.Equal(2d, visible.GetProperty("totals").GetProperty("recent").GetDouble());
        Assert.Equal(2, visible.GetProperty("recent").GetArrayLength());
    }

    [Fact]
    public async Task The_page_and_its_files_are_served_and_revalidated()
    {
        var index = await client.GetAsync("/");
        Assert.Equal("<p>index</p>", await index.Content.ReadAsStringAsync());
        Assert.Equal("text/html; charset=utf-8", index.Content.Headers.ContentType!.ToString());
        Assert.Equal("no-cache", index.Headers.CacheControl!.ToString());
        // web/sw.js removes itself when a page comes without it.
        Assert.True(index.Headers.Contains("X-Osu-Local-Profiles"));

        Assert.Equal("<p>score</p>", await client.GetStringAsync("/scores/123"));
        Assert.Equal("<p>score</p>", await client.GetStringAsync("/scores/123/"));
        Assert.Equal("text/javascript; charset=utf-8", (await client.GetAsync("/app.js")).Content.Headers.ContentType!.ToString());
        Assert.Equal(HttpStatusCode.NotFound, (await client.GetAsync("/missing.js")).StatusCode);
        // JavaScript's \d is ASCII: an Arabic-Indic digit is not a score id.
        Assert.Equal(HttpStatusCode.NotFound, (await client.GetAsync("/scores/%D9%A1")).StatusCode);
    }

    [Fact]
    public async Task Nothing_outside_web_is_served()
    {
        foreach (var path in new[] { "/..%5Cpackage.json", "/..%5Cweb-secret%5Cx.txt", "/%2E%2E/package.json" })
        {
            var response = await client.GetAsync(path);
            Assert.NotEqual(HttpStatusCode.OK, response.StatusCode);
            Assert.DoesNotContain("version", await response.Content.ReadAsStringAsync());
            Assert.DoesNotContain("secret", await response.Content.ReadAsStringAsync());
        }
    }

    [Fact]
    public async Task A_me_image_is_served_from_data_by_its_address_and_nothing_else_is()
    {
        var folder = Path.Combine(install, "data", "about-images", "1");
        Directory.CreateDirectory(folder);
        File.WriteAllBytes(Path.Combine(folder, "0123456789abcdef.png"), [1, 2, 3]);
        File.WriteAllText(Path.Combine(install, "data", "secret.txt"), "secret");

        var found = await client.GetAsync("/api/about-image/1/0123456789abcdef.png");
        Assert.Equal(HttpStatusCode.OK, found.StatusCode);
        Assert.Equal("image/png", found.Content.Headers.ContentType!.ToString());
        Assert.Equal("max-age=31536000, immutable", found.Headers.CacheControl!.ToString());
        Assert.Equal([1, 2, 3], await found.Content.ReadAsByteArrayAsync());

        // Gone, or not an address the page gives: a 404, as the Node app's static files answer.
        foreach (var path in new[] { "/api/about-image/1/fedcba9876543210.png", "/api/about-image/1/0123456789ABCDEF.png" })
        {
            var missing = await client.GetAsync(path);
            Assert.True(missing.StatusCode is HttpStatusCode.NotFound or HttpStatusCode.NotImplemented, path);
            Assert.DoesNotContain("secret", await missing.Content.ReadAsStringAsync());
        }
        Assert.Equal(HttpStatusCode.NotFound, (await client.GetAsync("/api/about-image/1/fedcba9876543210.png")).StatusCode);
    }

    [Fact]
    public void The_page_is_recognised_under_each_name_for_this_machine_on_this_port_only()
    {
        Assert.True(Server.IsOwnPage(null, 7272));
        Assert.True(Server.IsOwnPage("http://localhost:7272", 7272));
        Assert.True(Server.IsOwnPage("http://127.0.0.1:7272", 7272));
        Assert.True(Server.IsOwnPage("http://[::1]:7272", 7272));
        Assert.False(Server.IsOwnPage("http://localhost:8080", 7272));
        Assert.False(Server.IsOwnPage("https://localhost:7272", 7272));
        Assert.False(Server.IsOwnPage("http://example.com:7272", 7272));
        Assert.False(Server.IsOwnPage("null", 7272));
        Assert.False(Server.IsOwnPage("garbage", 7272));
    }

    [Fact]
    public void Only_this_machine_is_answered()
    {
        Assert.True(Server.IsLocal(IPAddress.Loopback));
        Assert.True(Server.IsLocal(IPAddress.IPv6Loopback));
        Assert.True(Server.IsLocal(IPAddress.Parse("::ffff:127.0.0.1")));
        Assert.True(Server.IsLocal(IPAddress.Parse("127.4.5.6")));
        Assert.False(Server.IsLocal(IPAddress.Parse("192.168.1.20")));
        Assert.False(Server.IsLocal(IPAddress.Parse("::ffff:192.168.1.20")));
        Assert.False(Server.IsLocal(IPAddress.Parse("fe80::1")));
        Assert.False(Server.IsLocal(null));
    }
}
