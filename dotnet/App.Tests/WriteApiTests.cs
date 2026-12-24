using System.Net;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.Extensions.DependencyInjection;
using OsuLocalProfiles.Clients;
using OsuLocalProfiles.Db;
using OsuLocalProfiles.Http;
using OsuLocalProfiles.Tracker;

namespace OsuLocalProfiles.Tests;

/// <summary>
/// The endpoints that write, over HTTP: test/reset.test.ts, test/welcome.test.ts,
/// test/request-body.test.ts and test/import-range.test.ts's server half, and the live feed.
/// </summary>
public sealed class WriteApiTests : IAsyncLifetime
{
    private readonly TempDirectory temp = new("olp-cs-writes-");
    private string install => temp.Root;
    private readonly TempDb data = new();
    private readonly List<WebApplication> apps = [];
    private ServerOptions opts = null!;
    private HttpClient client = new();

    private string DataDir => Path.Combine(install, "data");

    /// <summary>What osu! answers, by URL; offline unless a test says otherwise.</summary>
    private Func<string, HttpResponseMessage> osuAnswers = _ => throw new HttpRequestException("offline");
    private FakeOsu? osu;

    public async Task InitializeAsync()
    {
        Directory.CreateDirectory(Path.Combine(install, "web"));
        File.WriteAllText(Path.Combine(install, "package.json"), """{"version":"9.9.9"}""");
        Directory.CreateDirectory(DataDir);
        // A hand edit the page knows nothing of, which a write must keep; and the search of every
        // drive already done, so adding a folder never starts one.
        File.WriteAllText(Path.Combine(DataDir, "config.json"), """{"port": 7272, "handEdited": "yes", "searchedForInstalls": true}""");
        (opts, client) = await Start(data.Db);
    }

    private async Task<(ServerOptions, HttpClient)> Start(Database db)
    {
        var paths = new AppPaths(install);
        var config = AppConfig.Load(paths.DataDir);
        var tracker = new PlayTracker(db, new BeatmapResolver(db, []), [], Profiles.ActiveId(db), 0, null);
        var options = new ServerOptions
        {
            Db = db,
            Paths = paths,
            Config = config,
            Port = 0,
            Tracker = tracker,
            Osu = (osu ??= new FakeOsu(url => osuAnswers(url))).Client(),
            OsuApi = new OsuApi(osu.Client(), paths.DataDir),
            Folders = new OsuFolders(config, OsuFolders.SaveInto(paths.DataDir), [], new DiscoveryResult([], [], false), Path.Combine(paths.DataDir, "mcosu")),
        };
        var app = Server.Build(options);
        await app.StartAsync();
        apps.Add(app);
        var address = app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First();
        var port = new Uri(address.Replace("[::]", "localhost").Replace("0.0.0.0", "localhost")).Port;
        return (options, new HttpClient { BaseAddress = new Uri($"http://localhost:{port}") });
    }

    public async Task DisposeAsync()
    {
        client.Dispose();
        foreach (var app in apps) await app.DisposeAsync();
        data.Dispose();
        temp.Dispose();
    }

    private async Task<(HttpStatusCode Status, JsonElement Body)> Post(string path, string? raw)
    {
        var response = await client.PostAsync(path, raw is null ? null : new StringContent(raw, Encoding.UTF8, "application/json"));
        return (response.StatusCode, JsonDocument.Parse(await response.Content.ReadAsStringAsync()).RootElement.Clone());
    }

    private Task<(HttpStatusCode Status, JsonElement Body)> Post(string path, object body) => Post(path, JsonText.Stringify(body));

    private async Task<(HttpStatusCode Status, JsonElement Body)> Put(string path, byte[] bytes)
    {
        var response = await client.PutAsync(path, new ByteArrayContent(bytes));
        return (response.StatusCode, JsonDocument.Parse(await response.Content.ReadAsStringAsync()).RootElement.Clone());
    }

    private static string? Error(JsonElement body) => body.TryGetProperty("error", out var e) ? e.GetString() : null;

    [Fact]
    public async Task A_body_that_is_not_a_JSON_object_is_refused_and_never_stops_the_app()
    {
        foreach (var raw in new[] { "null", "5", "\"text\"", "true", "[1,2]", "{", "not json" })
        {
            foreach (var path in new[] { "/api/settings", "/api/app-config", "/api/scores", "/api/profiles" })
            {
                var (status, body) = await Post(path, raw);
                Assert.Equal(HttpStatusCode.BadRequest, status);
                Assert.Equal("expected a JSON body", Error(body));
            }
        }
        // An empty body is an empty object, as it always was.
        var (emptyStatus, empty) = await Post("/api/app-config", (string?)null);
        Assert.Equal(HttpStatusCode.BadRequest, emptyStatus);
        Assert.Equal("openBrowser must be true or false", Error(empty));
        Assert.Equal(HttpStatusCode.OK, (await client.GetAsync("/api/app")).StatusCode);
    }

    [Fact]
    public async Task A_path_the_app_does_not_know_is_not_found_as_in_node()
    {
        foreach (var path in new[] { "/api/no-such-thing", "/api/about-image/1/0123456789abcdef.png" })
        {
            var response = await client.GetAsync(path);
            Assert.Equal(HttpStatusCode.NotFound, response.StatusCode);
            Assert.Equal("not found", await response.Content.ReadAsStringAsync());
        }
        Assert.Equal(HttpStatusCode.NotFound, (await client.PostAsync("/api/no-such-thing", null)).StatusCode);
    }

    [Fact]
    public async Task The_pp_source_is_read_and_a_folder_that_is_not_one_changes_nothing()
    {
        // No service: the page cannot offer a source at all.
        var view = await client.GetAsync("/api/pp-source");
        Assert.Equal(HttpStatusCode.NotFound, view.StatusCode);

        var service = new PpSource(PpSourceTracker.Of(opts.Tracker!), DataDir, "Program.cs",
            () => opts.Config["ppSource"] is { } s ? s.GetString()! : "", _ => throw new InvalidOperationException("must not save"));
        var (other, otherClient) = await StartWith(service);
        using (otherClient)
        {
            var state = JsonDocument.Parse(await otherClient.GetStringAsync("/api/pp-source")).RootElement;
            Assert.Equal("", state.GetProperty("source").GetString());
            Assert.Equal(JsonValueKind.Null, state.GetProperty("now").ValueKind);
            Assert.Equal(JsonValueKind.Null, state.GetProperty("building").ValueKind);

            var notString = await otherClient.PostAsync("/api/pp-source", new StringContent("""{"source":5}"""));
            Assert.Equal(HttpStatusCode.BadRequest, notString.StatusCode);

            var refused = await otherClient.PostAsync("/api/pp-source", new StringContent(JsonText.Stringify(new { source = $"  {Path.Combine(install, "nowhere")}  " })));
            Assert.Equal(HttpStatusCode.OK, refused.StatusCode);
            var answer = JsonDocument.Parse(await refused.Content.ReadAsStringAsync()).RootElement;
            Assert.Equal("that folder does not exist", answer.GetProperty("error").GetString());
            Assert.Equal("", answer.GetProperty("source").GetString());
            // Kept for Settings, until the next try.
            var settings = JsonDocument.Parse(await otherClient.GetStringAsync("/api/state")).RootElement;
            Assert.Equal("that folder does not exist", settings.GetProperty("ppCalculator").GetProperty("source").GetProperty("error").GetString());
        }
    }

    private async Task<(ServerOptions, HttpClient)> StartWith(PpSource service)
    {
        var options = new ServerOptions
        {
            Db = opts.Db,
            Paths = opts.Paths,
            Config = opts.Config,
            Port = 0,
            Tracker = opts.Tracker,
            PpSource = service,
            Osu = opts.Osu,
        };
        var app = Server.Build(options);
        await app.StartAsync();
        apps.Add(app);
        var address = app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First();
        var port = new Uri(address.Replace("[::]", "localhost").Replace("0.0.0.0", "localhost")).Port;
        return (options, new HttpClient { BaseAddress = new Uri($"http://localhost:{port}") });
    }

    [Fact]
    public async Task App_config_takes_each_option_only_with_a_value_of_its_type_and_keeps_hand_edits()
    {
        var (status, body) = await Post("/api/app-config", new { openBrowser = false });
        Assert.Equal(HttpStatusCode.OK, status);
        Assert.False(body.GetProperty("config").GetProperty("openBrowser").GetBoolean());

        Assert.Equal("openBrowser must be true or false", Error((await Post("/api/app-config", new { openBrowser = "no" })).Body));
        Assert.Equal("openBrowser must be true or false", Error((await Post("/api/app-config", new { port = 80 })).Body));
        Assert.Equal("font must be nunito, system, torus or custom", Error((await Post("/api/app-config", new { font = "comic sans" })).Body));
        Assert.Equal("font must be nunito, system, torus or custom", Error((await Post("/api/app-config", new { font = true })).Body));
        Assert.Equal("torus", (await Post("/api/app-config", new { font = "torus" })).Body.GetProperty("config").GetProperty("font").GetString());
        // The one-time Torus check (#55): unchecked until the page says it has looked.
        Assert.False((await client.GetFromJson("/api/app-config")).GetProperty("config").GetProperty("fontTorusChecked").GetBoolean());
        Assert.Equal("fontTorusChecked must be true or false", Error((await Post("/api/app-config", new { fontTorusChecked = "yes" })).Body));
        Assert.True((await Post("/api/app-config", new { fontTorusChecked = true })).Body.GetProperty("config").GetProperty("fontTorusChecked").GetBoolean());
        Assert.Equal("xx is not a language this app has", Error((await Post("/api/app-config", new { language = "xx" })).Body));
        Assert.Equal("[object Object] is not a language this app has", Error((await Post("/api/app-config", """{"language":{}}""")).Body));

        Assert.Equal("system", (await Post("/api/app-config", new { font = "system", language = "de" })).Body.GetProperty("config").GetProperty("font").GetString());
        // Auto-update needs the check it acts on.
        File.WriteAllText(Path.Combine(DataDir, "config.json"), """{"port": 7272, "handEdited": "yes", "checkForUpdates": false}""");
        await Post("/api/app-config", new { autoUpdate = true });

        using var saved = JsonDocument.Parse(File.ReadAllText(Path.Combine(DataDir, "config.json")));
        var root = saved.RootElement;
        Assert.Equal("yes", root.GetProperty("handEdited").GetString());
        Assert.True(root.GetProperty("autoUpdate").GetBoolean());
        Assert.True(root.GetProperty("checkForUpdates").GetBoolean());
        // Each write goes into the file as it is now, so the earlier ones went with the file replaced
        // above, while the running app keeps what it was told.
        Assert.True(root.GetProperty("openBrowser").GetBoolean());
        Assert.Equal("nunito", root.GetProperty("font").GetString());
        Assert.Equal("system", (await client.GetFromJson("/api/app-config")).GetProperty("config").GetProperty("font").GetString());
    }

    [Fact]
    public async Task The_rank_tiers_and_lower_grades_options_start_on_and_on_hover_and_take_only_their_values()
    {
        // Issue #31: on hover by default. The tier colour (issue #30), and Ranked Play with Daily Challenge,
        // are off by default in the first view, and Country Ranking on; Show more details shows them all.
        var config = (await client.GetFromJson("/api/app-config")).GetProperty("config");
        Assert.False(config.GetProperty("rankTiers").GetBoolean());
        Assert.True(config.GetProperty("showCountryRank").GetBoolean());
        Assert.False(config.GetProperty("showOnlineStats").GetBoolean());
        var shown = (await Post("/api/app-config", new { showCountryRank = false, showOnlineStats = true })).Body.GetProperty("config");
        Assert.False(shown.GetProperty("showCountryRank").GetBoolean());
        Assert.True(shown.GetProperty("showOnlineStats").GetBoolean());
        Assert.Equal("showOnlineStats must be true or false", Error((await Post("/api/app-config", new { showOnlineStats = "yes" })).Body));
        Assert.True((await Post("/api/app-config", new { rankTiers = true })).Body.GetProperty("config").GetProperty("rankTiers").GetBoolean());
        Assert.Equal("hover", config.GetProperty("lowerGrades").GetString());

        var changed = (await Post("/api/app-config", new { rankTiers = false, lowerGrades = "always" })).Body.GetProperty("config");
        Assert.False(changed.GetProperty("rankTiers").GetBoolean());
        Assert.Equal("always", changed.GetProperty("lowerGrades").GetString());
        Assert.Equal("off", (await Post("/api/app-config", new { lowerGrades = "off" })).Body.GetProperty("config").GetProperty("lowerGrades").GetString());

        Assert.Equal("lowerGrades must be off, hover or always", Error((await Post("/api/app-config", new { lowerGrades = "sometimes" })).Body));
        Assert.Equal("lowerGrades must be off, hover or always", Error((await Post("/api/app-config", new { lowerGrades = true })).Body));
        Assert.Equal("rankTiers must be true or false", Error((await Post("/api/app-config", new { rankTiers = "yes" })).Body));

        // The section links kept at the top (#57): off unless turned on.
        Assert.False(config.GetProperty("stickySectionTabs").GetBoolean());
        Assert.True((await Post("/api/app-config", new { stickySectionTabs = true })).Body.GetProperty("config").GetProperty("stickySectionTabs").GetBoolean());
        Assert.Equal("stickySectionTabs must be true or false", Error((await Post("/api/app-config", new { stickySectionTabs = "on" })).Body));

        // A hand edit that is neither reads as the default.
        File.WriteAllText(Path.Combine(DataDir, "config.json"), """{"port": 7272, "lowerGrades": "loud", "rankTiers": 3}""");
        var edited = AppConfig.Load(DataDir).PageView();
        Assert.Equal("hover", edited["lowerGrades"]);
        Assert.Equal(false, edited["rankTiers"]);
    }

    [Fact]
    public async Task Pp_decimals_start_at_whole_numbers_and_take_only_0_to_3()
    {
        // Issue #42: as osu! shows pp, until asked for more.
        Assert.Equal(0, (await client.GetFromJson("/api/app-config")).GetProperty("config").GetProperty("ppDecimals").GetInt32());

        Assert.Equal(2, (await Post("/api/app-config", new { ppDecimals = 2 })).Body.GetProperty("config").GetProperty("ppDecimals").GetInt32());
        Assert.Equal(3, (await Post("/api/app-config", new { ppDecimals = 3 })).Body.GetProperty("config").GetProperty("ppDecimals").GetInt32());

        const string refused = "ppDecimals must be a whole number from 0 to 3";
        Assert.Equal(refused, Error((await Post("/api/app-config", new { ppDecimals = 4 })).Body));
        Assert.Equal(refused, Error((await Post("/api/app-config", new { ppDecimals = -1 })).Body));
        Assert.Equal(refused, Error((await Post("/api/app-config", new { ppDecimals = 1.5 })).Body));
        Assert.Equal(refused, Error((await Post("/api/app-config", new { ppDecimals = "2" })).Body));

        // A hand edit that is not one reads as the default.
        File.WriteAllText(Path.Combine(DataDir, "config.json"), """{"port": 7272, "ppDecimals": 7}""");
        Assert.Equal(0, AppConfig.Load(DataDir).PageView()["ppDecimals"]);
    }

    [Fact]
    public async Task Saves_that_arrive_together_each_land_and_none_undoes_another()
    {
        // A Settings slider saves at every step: on Windows two writes at once failed with "being
        // used by another process", and one read before the other's write lost the other's key.
        var saves = Enumerable.Range(0, 40).Select(i => i % 2 == 0
            ? Post("/api/app-config", new { scoreBackgroundDim = i })
            : Post("/api/app-config", new { scoreBackgroundBlur = i % 21 }));
        var answers = await Task.WhenAll(saves);
        Assert.All(answers, a => Assert.Equal(HttpStatusCode.OK, a.Status));

        // Each key ends as one of its own saves left it, and a third key saved between them survives.
        await Post("/api/app-config", new { scoreThumbnails = true });
        await Task.WhenAll(Post("/api/app-config", new { scoreBackgroundDim = 5 }), Post("/api/app-config", new { ppDecimals = 2 }));
        var config = AppConfig.Load(DataDir).PageView();
        Assert.Equal((5, 2, true), (config["scoreBackgroundDim"], config["ppDecimals"], config["scoreThumbnails"]));
    }

    [Fact]
    public void A_config_file_another_program_holds_is_never_written_over_with_the_defaults()
    {
        // Read as the defaults and written back, it would lose the port, the osu! folders and the rest.
        var file = Path.Combine(DataDir, "config.json");
        File.WriteAllText(file, """{"port": 7391, "installRoots": ["D:\\osu"], "font": "system"}""");
        using (new FileStream(file, FileMode.Open, FileAccess.ReadWrite, FileShare.None))
        {
            Assert.ThrowsAny<IOException>(() => AppConfig.Update(DataDir, c => c["ppDecimals"] = JsonText.From(2)));
            // Reading for display still falls back, as it always has.
            Assert.Equal(AppConfig.DefaultPort, AppConfig.Load(DataDir).Port);
        }
        var kept = AppConfig.Load(DataDir);
        Assert.Equal((7391, "system"), (kept.Port, kept["font"]!.Value.GetString()));
        // And the change that could not be made was not made.
        Assert.Equal(0, kept.PageView()["ppDecimals"]);
    }

    [Fact]
    public async Task A_score_rows_background_dim_and_blur_take_whole_numbers_and_thumbnails_are_a_switch()
    {
        // Issues #45 and #46: about as dark as rows were before, not blurred, and no thumbnails.
        var config = (await client.GetFromJson("/api/app-config")).GetProperty("config");
        Assert.Equal((60, 0, false), (config.GetProperty("scoreBackgroundDim").GetInt32(), config.GetProperty("scoreBackgroundBlur").GetInt32(),
            config.GetProperty("scoreThumbnails").GetBoolean()));

        var saved = (await Post("/api/app-config", new { scoreBackgroundDim = 0, scoreBackgroundBlur = 20, scoreThumbnails = true })).Body.GetProperty("config");
        Assert.Equal((0, 20, true), (saved.GetProperty("scoreBackgroundDim").GetInt32(), saved.GetProperty("scoreBackgroundBlur").GetInt32(),
            saved.GetProperty("scoreThumbnails").GetBoolean()));
        Assert.Equal(100, (await Post("/api/app-config", new { scoreBackgroundDim = 100 })).Body.GetProperty("config").GetProperty("scoreBackgroundDim").GetInt32());

        const string dim = "scoreBackgroundDim must be a whole number from 0 to 100";
        Assert.Equal(dim, Error((await Post("/api/app-config", new { scoreBackgroundDim = 101 })).Body));
        Assert.Equal(dim, Error((await Post("/api/app-config", new { scoreBackgroundDim = 50.5 })).Body));
        const string blur = "scoreBackgroundBlur must be a whole number from 0 to 20";
        Assert.Equal(blur, Error((await Post("/api/app-config", new { scoreBackgroundBlur = -1 })).Body));
        Assert.Equal(blur, Error((await Post("/api/app-config", new { scoreBackgroundBlur = "5" })).Body));
        Assert.Equal("scoreThumbnails must be true or false", Error((await Post("/api/app-config", new { scoreThumbnails = 1 })).Body));

        // A hand edit that is not one reads as the default.
        File.WriteAllText(Path.Combine(DataDir, "config.json"), """{"port": 7272, "scoreBackgroundDim": 300, "scoreBackgroundBlur": 99}""");
        var view = AppConfig.Load(DataDir).PageView();
        Assert.Equal((60, 0), (view["scoreBackgroundDim"], view["scoreBackgroundBlur"]));
    }

    [Fact]
    public async Task How_score_rows_look_starts_off_and_takes_only_a_switch()
    {
        // Issues #37 and #38: the judgements, the background and the star badge, off by default.
        var config = (await client.GetFromJson("/api/app-config")).GetProperty("config");
        Assert.False(config.GetProperty("judgements").GetBoolean());
        Assert.False(config.GetProperty("scoreBackgrounds").GetBoolean());
        Assert.False(config.GetProperty("starRatingBadge").GetBoolean());

        var changed = (await Post("/api/app-config", new { judgements = true, scoreBackgrounds = true, starRatingBadge = true })).Body.GetProperty("config");
        Assert.True(changed.GetProperty("starRatingBadge").GetBoolean());
        Assert.True(changed.GetProperty("judgements").GetBoolean());
        Assert.True(changed.GetProperty("scoreBackgrounds").GetBoolean());
        Assert.Equal("judgements must be true or false", Error((await Post("/api/app-config", new { judgements = "yes" })).Body));

        // A hand edit that is not a switch reads as off.
        File.WriteAllText(Path.Combine(DataDir, "config.json"), """{"port": 7272, "judgements": 1, "scoreBackgrounds": "on"}""");
        var edited = AppConfig.Load(DataDir).PageView();
        Assert.Equal(false, edited["judgements"]);
        Assert.Equal(false, edited["scoreBackgrounds"]);
    }

    [Fact]
    public async Task Other_clients_mods_start_hidden_with_a_note_that_can_be_dismissed()
    {
        var config = (await client.GetFromJson("/api/app-config")).GetProperty("config");
        Assert.False(config.GetProperty("otherClientMods").GetBoolean());
        Assert.True(config.GetProperty("otherClientModsNote").GetBoolean());

        var changed = (await Post("/api/app-config", new { otherClientMods = true, otherClientModsNote = false })).Body.GetProperty("config");
        Assert.True(changed.GetProperty("otherClientMods").GetBoolean());
        Assert.False(changed.GetProperty("otherClientModsNote").GetBoolean());
        Assert.Equal("otherClientMods must be true or false", Error((await Post("/api/app-config", new { otherClientMods = "yes" })).Body));

        // Which clients were found, for the page: none in a test, which looks at no folders.
        Assert.Equal(0, (await client.GetFromJson("/api/state")).GetProperty("clientsWithOwnMods").GetArrayLength());
    }

    [Fact]
    public void A_rank_curve_counts_its_players_by_its_last_place()
    {
        var osu = Calc.Ranks.Table(0)!;
        Assert.Equal(osu.Points[0][1], osu.Players);
        Assert.True(osu.Players > 100_000);
        Assert.Equal(0, new Calc.RankTable("osu", "d", "s", 1, "g", []).Players);
    }

    [Fact]
    public async Task Sharing_favourites_switched_off_copies_the_shared_list_to_every_profile()
    {
        data.Db.Run("INSERT INTO shared_favorite_beatmapsets (beatmapset_id, favorited_at) VALUES (1830679, 5)");
        Favorites.SyncSharing(data.Db, true);
        await Post("/api/app-config", new { sharedFavorites = false });
        Assert.Equal(1L, data.Db.Scalar("SELECT COUNT(*) FROM favorite_beatmapsets WHERE profile_id = ? AND beatmapset_id = 1830679", data.ProfileId));
        Assert.Null(Favorites.SyncSharing(data.Db, false));
    }

    [Fact]
    public async Task Reset_refuses_without_confirmation_and_erases_the_profile_with_it()
    {
        data.InsertScore(data.ProfileId, "a");
        data.InsertScore(data.ProfileId, "b");
        foreach (var raw in new[] { "{}", """{"confirm":false}""", """{"confirm":"yes"}""", "", "null", "nonsense" })
        {
            var (status, body) = await Post("/api/profile/reset", raw);
            Assert.Equal(HttpStatusCode.BadRequest, status);
            Assert.Equal("reset requires an explicit confirmation", Error(body));
        }
        Assert.Equal(2L, data.Db.Scalar("SELECT COUNT(*) FROM scores"));

        var started = Js.Now();
        var (ok, reset) = await Post("/api/profile/reset", new { confirm = true });
        Assert.Equal(HttpStatusCode.OK, ok);
        Assert.Equal(2, reset.GetProperty("deleted").GetDouble());
        Assert.Equal(0L, data.Db.Scalar("SELECT COUNT(*) FROM scores"));
        var since = Convert.ToDouble(data.Db.Scalar("SELECT tracking_since FROM profiles WHERE id = ?", data.ProfileId));
        Assert.True(since >= started);
        Assert.Equal(since, reset.GetProperty("trackingSince").GetDouble());
        // On an empty profile it is harmless.
        Assert.Equal(0, (await Post("/api/profile/reset", new { confirm = true })).Body.GetProperty("deleted").GetDouble());
    }

    private void Decline(string key) => Declined.Record(data.Db, data.ProfileId, new Decline(
        "score", key, "another-player", null, "mrekk", "live", "Reji - Shoujo wa Yoru to Azayaka ni [Vivid Collab]", null, 0, Js.Now(),
        Path.Combine(install, "nowhere", $"{key}.osr"), null));

    [Fact]
    public async Task Plays_not_tracked_are_tracked_anyway_or_deleted_for_good_and_a_reset_forgets_them()
    {
        Decline("a");
        Decline("b");
        var listed = (await client.GetFromJson("/api/declined")).GetProperty("plays");
        Assert.Equal(2, listed.GetArrayLength());

        Assert.Equal("unknown action \"nonsense\"", Error((await Post("/api/declined", new { action = "nonsense" })).Body));
        Assert.Equal("a play id is needed", Error((await Post("/api/declined", new { action = "track", id = "x" })).Body));
        // The replay is not on this machine, so there is nothing to track it from, and it stays.
        var (_, missing) = await Post("/api/declined", new { action = "track", id = listed[0].GetProperty("id").GetInt64() });
        Assert.Equal("""{"status":"missing"}""", missing.GetProperty("result").GetRawText());
        Assert.Equal(2, missing.GetProperty("declinedPlays").GetDouble());

        await Post("/api/profile/reset", new { confirm = true });
        Assert.Empty(Declined.List(data.Db, data.ProfileId));

        Decline("c");
        Decline("d");
        Decline("e");
        var newest = Declined.List(data.Db, data.ProfileId)[0].Id;
        var (_, one) = await Post("/api/declined", new { action = "delete", id = newest });
        Assert.Equal(1, one.GetProperty("deleted").GetInt32());
        Assert.Equal(2, one.GetProperty("declinedPlays").GetDouble());
        Assert.Equal(HttpStatusCode.BadRequest, (await Post("/api/declined", new { action = "delete", id = newest })).Status);
        var (_, all) = await Post("/api/declined", new { action = "delete-all" });
        Assert.Equal(2, all.GetProperty("deleted").GetInt32());
        Assert.Equal(0, all.GetProperty("declinedPlays").GetDouble());
    }

    [Fact]
    public async Task Scores_are_pinned_removed_listed_and_deleted_for_good_over_the_api()
    {
        data.InsertScore(data.ProfileId, "a");
        var id = Convert.ToInt64(data.Db.Scalar("SELECT id FROM scores"));
        Assert.Equal(0, (await Post("/api/scores", new { action = "pin", id })).Body.GetProperty("hiddenScores").GetDouble());
        Assert.Equal(1, (await Post("/api/scores", new { action = "hide", id })).Body.GetProperty("hiddenScores").GetDouble());
        var hidden = (await Post("/api/scores", new { action = "list-hidden" })).Body.GetProperty("hidden");
        Assert.Equal(id, hidden[0].GetProperty("id").GetInt64());
        Assert.Equal("no score 999 on this profile", Error((await Post("/api/scores", new { action = "pin", id = 999 })).Body));
        Assert.Equal("no score NaN on this profile", Error((await Post("/api/scores", new { action = "pin" })).Body));

        var (_, deleted) = await Post("/api/scores", new { action = "delete", ids = new[] { id } });
        Assert.Equal(1, deleted.GetProperty("deleted").GetInt32());
        Assert.Equal(0, deleted.GetProperty("hiddenScores").GetDouble());
        Assert.True(data.Db.Exists("SELECT 1 FROM deleted_scores WHERE dedupe_key = 'a'"));
    }

    [Fact]
    public async Task Profiles_are_created_switched_renamed_and_deleted_as_the_Node_app_answers()
    {
        var (_, created) = await Post("/api/profiles", new { action = "create", name = "  Left hand  " });
        var profile = created.GetProperty("profile");
        Assert.Equal("Left hand", profile.GetProperty("name").GetString());
        // The profile as it was made, before the switch to it.
        Assert.False(profile.GetProperty("active").GetBoolean());
        var id = profile.GetProperty("id").GetInt64();
        Assert.Equal(id, Profiles.ActiveId(data.Db));
        Assert.Equal(id, opts.Tracker!.ProfileId);

        Assert.Equal("a profile called \"Left hand\" already exists", Error((await Post("/api/profiles", new { action = "create", name = "Left hand" })).Body));
        Assert.Equal("a profile needs a name", Error((await Post("/api/profiles", new { action = "create" })).Body));
        Assert.Equal("no profile with id NaN", Error((await Post("/api/profiles", new { action = "switch", id = "x" })).Body));
        Assert.Equal("no profile with id 1.5", Error((await Post("/api/profiles", new { action = "switch", id = 1.5 })).Body));
        Assert.Equal("unknown action \"\"", Error((await Post("/api/profiles", new { })).Body));

        var (_, switched) = await Post("/api/profiles", new { action = "switch", id = data.ProfileId });
        Assert.True(switched.GetProperty("profile").GetProperty("active").GetBoolean());
        Assert.Equal(data.ProfileId, opts.Tracker!.ProfileId);

        Assert.Equal("Right hand", (await Post("/api/profiles", new { action = "rename", id, name = "Right hand" })).Body.GetProperty("profile").GetProperty("name").GetString());
        Assert.Equal("123", (await Post("/api/profiles", new { action = "rename", id, name = 123 })).Body.GetProperty("profile").GetProperty("name").GetString());

        var (_, moved) = await Post("/api/profiles", new { action = "move", id, by = -1 });
        Assert.Equal(id, moved.GetProperty("profiles")[0].GetProperty("id").GetInt64());
        Assert.Equal("a profile moves one place up or down", Error((await Post("/api/profiles", new { action = "move", id, by = 3 })).Body));
        Assert.Equal("no profile with id NaN", Error((await Post("/api/profiles", new { action = "move", by = 1 })).Body));

        Assert.Equal("deleting a profile requires an explicit confirmation", Error((await Post("/api/profiles", new { action = "delete", id })).Body));
        var (_, deleted) = await Post("/api/profiles", new { action = "delete", id, confirm = true });
        Assert.Equal(data.ProfileId, deleted.GetProperty("nextActive").GetInt64());
        Assert.Equal(1, deleted.GetProperty("profiles").GetArrayLength());
    }

    [Fact]
    public async Task Tracking_can_target_several_profiles_and_switch_still_selects_one()
    {
        var (_, created) = await Post("/api/profiles", new { action = "create", name = "Second" });
        var secondId = created.GetProperty("profile").GetProperty("id").GetInt64();
        var (_, selected) = await Post("/api/profiles", new { action = "tracking", ids = new[] { data.ProfileId, secondId } });

        Assert.Equal(new[] { data.ProfileId, secondId }, opts.Tracker!.TrackingProfileIds.Order().ToArray());
        Assert.Equal(2, selected.GetProperty("profiles").EnumerateArray().Count(p => p.GetProperty("tracking").GetBoolean()));
        Assert.Contains("at least one", Error((await Post("/api/profiles", new { action = "tracking", ids = Array.Empty<long>() })).Body));

        await Post("/api/profiles", new { action = "switch", id = data.ProfileId });
        Assert.Equal(new[] { data.ProfileId }, opts.Tracker.TrackingProfileIds);
    }

    [Fact]
    public async Task Favorite_writes_are_local_and_enqueue_missing_metadata()
    {
        Assert.Equal("a beatmapset id is needed", Error((await Post("/api/favorites", new { action = "add", beatmapsetId = 1.5 })).Body));
        Assert.Equal("action must be add, remove or clear", Error((await Post("/api/favorites", new { action = "toggle", beatmapsetId = 1 })).Body));

        // Adding a favorite never contacts osu!: it is a local write and queues enrichment.
        var (_, offline) = await Post("/api/favorites", new { action = "add", beatmapsetId = 8495 });
        Assert.Equal("[8495]", offline.GetProperty("favorites").GetRawText());
        Assert.Equal(1, offline.GetProperty("metadataPending").GetInt32());
        Assert.Empty(osu!.Asked);

        // A later favorite adds its own job without making another request in the API handler.
        osuAnswers = url => FakeOsu.Answer(FakeOsu.BeatmapsetPage(
            $$"""{"id":{{url.Split('/')[^1]}},"title":"t","artist":"a","status":"ranked","video":false,"beatmaps":[]}"""));
        var (_, online) = await Post("/api/favorites", new { action = "add", beatmapsetId = 100 });
        Assert.Equal(2, online.GetProperty("metadataPending").GetInt32());
        Assert.Empty(osu.Asked);

        // The persistent queue can be claimed and completed independently of the local write.
        var first = Favorites.ClaimMetadata(data.Db)!.Value;
        Assert.Equal(8495, first);
        Favorites.SaveDetails(data.Db, OsuWeb.ExtractBeatmapset(FakeOsu.BeatmapsetPage(
            """{"id":8495,"title":"t","artist":"a","status":"ranked","video":false,"beatmaps":[]}"""))!);
        Favorites.CompleteMetadata(data.Db, first);
        Assert.Equal(1, Favorites.MetadataQueueCounts(data.Db).Pending);

        var (_, removed) = await Post("/api/favorites", new { action = "remove", beatmapsetId = 100 });
        Assert.Equal("[8495]", removed.GetProperty("favorites").GetRawText());

        // Every favourite at once, only when confirmed.
        Assert.Equal("clearing every favorite needs confirm: true", Error((await Post("/api/favorites", new { action = "clear" })).Body));
        var (_, cleared) = await Post("/api/favorites", new { action = "clear", confirm = true });
        Assert.Equal(1, cleared.GetProperty("removed").GetInt32());
        Assert.Equal("[]", cleared.GetProperty("favorites").GetRawText());
    }

    [Fact]
    public async Task Favorite_import_accepts_a_bounded_batch_without_contacting_external_services()
    {
        await Post("/api/app-config", new { sharedFavorites = false });
        var targetProfileId = Profiles.Create(data.Db, "Import target").Id;
        var (status, imported) = await Post("/api/favorites", new { action = "import", profileId = targetProfileId, beatmapsetIds = new[] { 701, 702, 701 } });
        Assert.Equal(HttpStatusCode.OK, status);
        Assert.Equal(2, imported.GetProperty("added").GetInt32());
        Assert.Equal("[701,702]", imported.GetProperty("favorites").GetRawText());
        Assert.Equal(2, imported.GetProperty("metadataPending").GetInt32());
        Assert.Empty(osu!.Asked);
        var (_, idsOnly) = await Post("/api/favorites", new { action = "import", profileId = targetProfileId, beatmapsetIds = new[] { 704 }, fetchDetails = false });
        Assert.Equal("[701,702,704]", idsOnly.GetProperty("favorites").GetRawText());
        Assert.Equal(3, idsOnly.GetProperty("metadataPending").GetInt32());
        Assert.Empty(osu.Asked);

        Assert.Equal("import needs between 1 and 1000 beatmapset ids", Error((await Post("/api/favorites", new { action = "import", beatmapsetIds = Array.Empty<int>() })).Body));
        Assert.Equal("every beatmapset id must be a positive integer", Error((await Post("/api/favorites", new { action = "import", beatmapsetIds = new[] { 703, -1 } })).Body));
        Assert.Equal("the requested profile does not exist", Error((await Post("/api/favorites", new { action = "import", profileId = 999999, beatmapsetIds = new[] { 705 } })).Body));
        Assert.Equal(new long[] { 701, 702, 704 }, Favorites.Ids(data.Db, new FavoriteScope(targetProfileId, false)).Select(id => Convert.ToInt64(id)));
        using var activeProfile = JsonDocument.Parse(await client.GetStringAsync("/api/profile?mode=0"));
        Assert.Equal("[]", activeProfile.RootElement.GetProperty("favoriteIds").GetRawText());
    }

    [Fact]
    public async Task A_backup_is_downloaded_and_staged_back_only_from_the_apps_own_page()
    {
        data.InsertScore(data.ProfileId, "a");
        // The app's own database lives in data/ beside the pictures; this test's is elsewhere.
        var response = await client.GetAsync("/api/backup");
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Equal("application/zip", response.Content.Headers.ContentType!.ToString());
        Assert.Equal($"attachment; filename=\"{Backup.FileName(DateTime.Now)}\"", response.Content.Headers.ContentDisposition!.ToString());
        var zip = await response.Content.ReadAsByteArrayAsync();
        Assert.Contains("profiles.db", Zip.ReadEntries(zip).Select(e => e.Name));

        var foreign = new HttpRequestMessage(HttpMethod.Put, "/api/restore") { Content = new ByteArrayContent(zip) };
        foreign.Headers.TryAddWithoutValidation("origin", "https://example.com");
        Assert.Equal(HttpStatusCode.Forbidden, (await client.SendAsync(foreign)).StatusCode);

        var (status, staged) = await Put("/api/restore", zip);
        Assert.Equal(HttpStatusCode.OK, status);
        Assert.Equal(1, staged.GetProperty("profiles")[0].GetProperty("plays").GetInt32());
        // Nothing would start the app again here, so the page is told to ask for a restart.
        var (_, applied) = await Post("/api/restore/apply", new { });
        Assert.False(applied.GetProperty("restarting").GetBoolean());
        Assert.True(Backup.HasStagedRestore(DataDir));
        Assert.Equal(HttpStatusCode.OK, (await client.DeleteAsync("/api/restore")).StatusCode);
        Assert.Equal("no backup has been uploaded to restore", Error((await Post("/api/restore/apply", new { })).Body));
    }

    [Fact]
    public async Task A_reset_is_asked_for_only_from_the_apps_own_page_and_only_when_confirmed()
    {
        var foreign = new HttpRequestMessage(HttpMethod.Post, "/api/reset")
        {
            Content = new StringContent("""{"parts": ["app"], "confirm": true}"""),
        };
        foreign.Headers.TryAddWithoutValidation("origin", "https://example.com");
        Assert.Equal(HttpStatusCode.Forbidden, (await client.SendAsync(foreign)).StatusCode);

        Assert.Equal("reset requires an explicit confirmation", Error((await Post("/api/reset", new { parts = new[] { "app" } })).Body));
        Assert.Equal("parts must name one or more of settings, profiles, index, app",
            Error((await Post("/api/reset", new { parts = new[] { "everything" }, confirm = true })).Body));
        Assert.Equal("parts must name one or more of settings, profiles, index, app",
            Error((await Post("/api/reset", new { parts = Array.Empty<string>(), confirm = true })).Body));
        Assert.Empty(AppReset.Pending(DataDir));

        var (status, staged) = await Post("/api/reset", new { parts = new[] { "settings", "index" }, confirm = true });
        Assert.Equal(HttpStatusCode.OK, status);
        // Nothing would start the app again here, so the page is told to ask for a restart.
        Assert.False(staged.GetProperty("restarting").GetBoolean());
        Assert.Equal(new[] { "index", "settings" }, AppReset.Pending(DataDir).Order().ToArray());
    }

    [Fact]
    public async Task The_welcome_ends_for_good_however_it_is_left()
    {
        ProfileData.OfferWelcome(data.Db);
        Assert.True((await client.GetFromJson("/api/state")).GetProperty("welcome").GetBoolean());
        Assert.Equal(HttpStatusCode.OK, (await Post("/api/welcome", (string?)null)).Status);
        Assert.False((await client.GetFromJson("/api/state")).GetProperty("welcome").GetBoolean());
        Assert.Equal(HttpStatusCode.OK, (await Post("/api/welcome", (string?)null)).Status);
    }

    [Fact]
    public async Task The_star_rating_note_is_for_installs_from_before_and_ends_for_good()
    {
        // Never seeded: nothing to say.
        Assert.False((await client.GetFromJson("/api/state")).GetProperty("starRatingNotice").GetBoolean());
        // A new install never saw star ratings; later starts change nothing.
        ProfileData.SeedStarRatingNotice(data.Db, firstRun: true);
        ProfileData.SeedStarRatingNotice(data.Db, firstRun: false);
        Assert.False(ProfileData.StarRatingNoticePending(data.Db));

        data.Db.Run("DELETE FROM kv WHERE key = ?", "starRatingNotice");
        ProfileData.SeedStarRatingNotice(data.Db, firstRun: false);
        ProfileData.SeedStarRatingNotice(data.Db, firstRun: false);
        Assert.True((await client.GetFromJson("/api/state")).GetProperty("starRatingNotice").GetBoolean());
        Assert.Equal(HttpStatusCode.OK, (await Post("/api/star-rating-notice", (string?)null)).Status);
        Assert.False((await client.GetFromJson("/api/state")).GetProperty("starRatingNotice").GetBoolean());
        ProfileData.SeedStarRatingNotice(data.Db, firstRun: false);
        Assert.False(ProfileData.StarRatingNoticePending(data.Db));
    }

    [Fact]
    public async Task Star_ratings_are_an_install_option_off_by_default()
    {
        Assert.False((await client.GetFromJson("/api/app-config")).GetProperty("config").GetProperty("starRating").GetBoolean());
        Assert.True((await Post("/api/app-config", new { starRating = true })).Body.GetProperty("config").GetProperty("starRating").GetBoolean());
        Assert.Equal("starRating must be true or false", Error((await Post("/api/app-config", new { starRating = "yes" })).Body));
        using var saved = JsonDocument.Parse(File.ReadAllText(Path.Combine(DataDir, "config.json")));
        Assert.True(saved.RootElement.GetProperty("starRating").GetBoolean());
    }

    /// <summary>The smallest bytes that sniff as a PNG.</summary>
    private static byte[] Png() => [0x89, (byte)'P', (byte)'N', (byte)'G', 13, 10, 26, 10, 0, 0, 0, 13, 1, 2, 3];

    [Fact]
    public async Task Pictures_are_sniffed_capped_saved_and_cleared()
    {
        var (status, saved) = await Put("/api/image/avatar", Png());
        Assert.Equal(HttpStatusCode.OK, status);
        Assert.True(saved.GetProperty("hasAvatar").GetBoolean());
        Assert.False(saved.GetProperty("hasCover").GetBoolean());
        Assert.Equal(Png(), File.ReadAllBytes(Path.Combine(DataDir, $"profile-{data.ProfileId}-avatar.png")));

        Assert.Equal("that file is not a PNG, JPEG, WebP or GIF", Error((await Put("/api/image/cover", Encoding.ASCII.GetBytes("not an image at all"))).Body));
        var (tooLarge, large) = await Put("/api/image/cover", new byte[8 * 1024 * 1024 + 1]);
        Assert.Equal(HttpStatusCode.RequestEntityTooLarge, tooLarge);
        Assert.Equal("that image is too large (8MB max)", Error(large));

        Assert.Equal("kind must be \"avatar\", \"cover\" or \"team\"", Error((await Post("/api/identity", new { action = "clear-image", kind = "banner" })).Body));
        var (_, cleared) = await Post("/api/identity", new { action = "clear-image", kind = "avatar" });
        Assert.False(cleared.GetProperty("hasAvatar").GetBoolean());
        Assert.Equal("unknown action \"nope\"", Error((await Post("/api/identity", new { action = "nope" })).Body));

        var (_, about) = await Put("/api/about-image", Png());
        var url = about.GetProperty("url").GetString()!;
        Assert.Matches($"^/api/about-image/{data.ProfileId}/[0-9a-f]{{16}}\\.png$", url);
        Assert.Equal(Png(), await client.GetByteArrayAsync(url));
    }

    [Fact]
    public async Task Custom_css_is_kept_served_after_the_page_and_gone_when_emptied()
    {
        // None yet: an empty stylesheet, not a missing one.
        var none = await client.GetAsync("/custom.css");
        Assert.Equal(HttpStatusCode.OK, none.StatusCode);
        Assert.Equal("text/css", none.Content.Headers.ContentType?.MediaType);
        Assert.Equal("", await none.Content.ReadAsStringAsync());

        const string css = ":root { --radius-large: 0; } /* ü */";
        Assert.Equal(HttpStatusCode.OK, (await Put("/api/custom-css", Encoding.UTF8.GetBytes(css))).Status);
        Assert.Equal(css, await client.GetStringAsync("/custom.css"));
        Assert.Equal(css, (await client.GetFromJson("/api/custom-css")).GetProperty("css").GetString());
        Assert.Equal(css, File.ReadAllText(Path.Combine(DataDir, "custom.css")));

        Assert.Equal("a stylesheet must be UTF-8 text", Error((await Put("/api/custom-css", [0xff, 0xfe, 0x00])).Body));
        Assert.Equal(HttpStatusCode.RequestEntityTooLarge, (await Put("/api/custom-css", new byte[CustomCss.MaxBytes + 1])).Status);
        Assert.Equal(css, await client.GetStringAsync("/custom.css"));

        await Put("/api/custom-css", Encoding.UTF8.GetBytes(" \t "));
        Assert.False(File.Exists(Path.Combine(DataDir, "custom.css")));
        Assert.Equal("", await client.GetStringAsync("/custom.css"));
    }

    [Fact]
    public async Task Stop_names_its_job_and_says_when_there_was_none()
    {
        Assert.Equal("what must be import, recalculation or osu-import", Error((await Post("/api/stop", new { what = "everything" })).Body));
        foreach (var what in new[] { "import", "recalculation", "osu-import" })
        {
            var (status, body) = await Post("/api/stop", new { what });
            Assert.Equal(HttpStatusCode.OK, status);
            Assert.False(body.GetProperty("stopped").GetBoolean());
        }

        // An import under way is stopped, and the state says no recalculation can be.
        opts.Tracker!.ImportStop.Begin();
        Assert.True((await Post("/api/stop", new { what = "import" })).Body.GetProperty("stopped").GetBoolean());
        opts.Tracker.ImportStop.End();
        Assert.False((await client.GetFromJson("/api/state")).GetProperty("ppCalculator").GetProperty("recalculationStoppable").GetBoolean());
    }

    /// <summary>The smallest bytes that sniff as a font of each type.</summary>
    private static byte[] Font(string tag) => [.. Encoding.Latin1.GetBytes(tag), 0, 1, 2, 3, 4, 5, 6, 7, (byte)tag.Length];

    /// <summary>A TrueType file's first bytes: version 1.0, which is not text.</summary>
    private static byte[] TrueType() => [0, 1, 0, 0, 0, 1, 2, 3, 4, 5, 6, 7, 4];

    [Fact]
    public async Task A_custom_font_is_sniffed_kept_alone_chosen_and_served()
    {
        Assert.Equal("choose a font file first", Error((await Post("/api/app-config", new { font = "custom" })).Body));
        Assert.Equal("that file is not a TTF, OTF, WOFF or WOFF2 font", Error((await Put("/api/custom-font", Png())).Body));
        Assert.Equal("that file is not a TTF, OTF, WOFF or WOFF2 font", Error((await Put("/api/custom-font", Font("ttcf"))).Body));
        var (tooLarge, _) = await Put("/api/custom-font", new byte[CustomFont.MaxBytes + 1]);
        Assert.Equal(HttpStatusCode.RequestEntityTooLarge, tooLarge);
        Assert.False(Directory.Exists(Path.Combine(DataDir, CustomFont.Dir)) && Directory.EnumerateFiles(Path.Combine(DataDir, CustomFont.Dir)).Any());

        var (status, first) = await Put("/api/custom-font?name=" + Uri.EscapeDataString(@"C:\Fonts\My Font.ttf"), TrueType());
        Assert.Equal(HttpStatusCode.OK, status);
        var config = first.GetProperty("config");
        Assert.Equal("custom", config.GetProperty("font").GetString());
        Assert.Equal("My Font.ttf", config.GetProperty("customFontName").GetString());
        var url = config.GetProperty("customFont").GetString()!;
        Assert.Matches(@"^/api/custom-font/[0-9a-f]{16}\.ttf$", url);
        Assert.Equal(TrueType(), await client.GetByteArrayAsync(url));

        // A second file replaces the first, which is no longer served.
        var (_, second) = await Put("/api/custom-font", Font("wOF2"));
        var next = second.GetProperty("config").GetProperty("customFont").GetString()!;
        Assert.EndsWith(".woff2", next);
        Assert.Single(Directory.EnumerateFiles(Path.Combine(DataDir, CustomFont.Dir)));
        Assert.Equal(HttpStatusCode.NotFound, (await client.GetAsync(url)).StatusCode);

        // Switching away keeps the file, and switching back needs no upload.
        Assert.Equal("nunito", (await Post("/api/app-config", new { font = "nunito" })).Body.GetProperty("config").GetProperty("font").GetString());
        var back = (await Post("/api/app-config", new { font = "custom" })).Body.GetProperty("config");
        Assert.Equal("custom", back.GetProperty("font").GetString());
        Assert.Equal(next, back.GetProperty("customFont").GetString());
    }

    [Fact]
    public async Task An_import_takes_a_range_and_All_and_refuses_one_that_ends_before_it_starts()
    {
        var since = Js.Now() - 86_400_000;
        var (all, allBody) = await Post("/api/backfill/preview", new { since = 0 });
        Assert.Equal(HttpStatusCode.OK, all);
        Assert.Equal(0, allBody.GetProperty("importable").GetInt32());
        Assert.Equal(JsonValueKind.Null, allBody.GetProperty("until").ValueKind);
        // An end still to come is the same range as one ending now.
        Assert.Equal(JsonValueKind.Null, (await Post("/api/backfill/preview", new { since, until = Js.Now() + 3_600_000 })).Body.GetProperty("until").ValueKind);

        Assert.Equal("\"until\" must be after \"since\"", Error((await Post("/api/backfill/preview", new { since, until = since })).Body));
        Assert.Equal("\"until\" must be a millisecond timestamp", Error((await Post("/api/backfill/preview", new { since, until = "soon" })).Body));
        Assert.Equal("\"since\" must be a millisecond timestamp", Error((await Post("/api/backfill/preview", new { since = -1 })).Body));
        Assert.Equal("\"since\" must be a millisecond timestamp", Error((await Post("/api/backfill/preview", new { })).Body));
        Assert.Equal("\"since\" is in the future", Error((await Post("/api/backfill/preview", new { since = Js.Now() + 3_600_000 })).Body));
        Assert.Equal("expected a JSON body with a \"since\" timestamp", Error((await Post("/api/backfill/preview", "null")).Body));
        Assert.Equal("importing requires an explicit confirmation", Error((await Post("/api/backfill", new { since })).Body));
        Assert.Equal("choose at least one osu! install to look in", Error((await Post("/api/backfill", new { since, confirm = true, installs = new[] { "C:/osu!" } })).Body));

        var (_, imported) = await Post("/api/backfill", new { since, confirm = true });
        Assert.Equal(0, imported.GetProperty("imported").GetInt32());
        Assert.Equal(since, imported.GetProperty("since").GetDouble());
    }

    [Fact]
    public async Task Tracking_is_switched_by_the_body_and_toggled_by_one_that_cannot_be_read()
    {
        Assert.False(opts.Tracker!.IsTracking);
        Assert.True((await Post("/api/tracking", "nonsense")).Body.GetProperty("tracking").GetBoolean());
        Assert.False((await Post("/api/tracking", "{}")).Body.GetProperty("tracking").GetBoolean());
        Assert.True((await Post("/api/tracking", new { enabled = 1 })).Body.GetProperty("tracking").GetBoolean());
        Assert.False((await Post("/api/tracking", "null")).Body.GetProperty("tracking").GetBoolean());
        opts.Tracker.Stop();
    }

    [Fact]
    public async Task The_installs_endpoint_refuses_a_folder_that_is_not_an_osu_install_with_the_reason()
    {
        var folder = Directory.CreateDirectory(Path.Combine(install, "games")).FullName;
        Assert.Equal("give a folder to add", Error((await Post("/api/installs", new { add = "  " })).Body));
        Assert.Equal("expected add, track, remove or rescan", Error((await Post("/api/installs", new { })).Body));
        Assert.Equal($"There is no folder at {Path.Combine(folder, "missing")}.", Error((await Post("/api/installs", new { add = Path.Combine(folder, "missing") })).Body));
        Assert.Contains("does not look like an osu! install", Error((await Post("/api/installs", new { add = $"\"{folder}\"" })).Body));

        // The folder above the install: say which one to pick.
        var stable = Directory.CreateDirectory(Path.Combine(folder, "osu!")).FullName;
        File.WriteAllText(Path.Combine(stable, "osu!.exe"), "");
        Assert.Equal($"{folder} is not an osu! folder itself, but it contains one: {stable}", Error((await Post("/api/installs", new { add = folder })).Body));

        var (_, added) = await Post("/api/installs", new { add = stable });
        var candidate = Assert.Single(added.GetProperty("candidates").EnumerateArray(), c => c.GetProperty("root").GetString() == stable);
        Assert.True(candidate.GetProperty("configured").GetBoolean());
        Assert.False(candidate.GetProperty("active").GetBoolean());
        Assert.True(added.GetProperty("needsRestart").GetBoolean());
        using (var saved = JsonDocument.Parse(File.ReadAllText(Path.Combine(DataDir, "config.json"))))
        {
            Assert.Equal(stable, saved.RootElement.GetProperty("installRoots")[0].GetString());
            Assert.Equal("yes", saved.RootElement.GetProperty("handEdited").GetString());
        }

        var (_, removed) = await Post("/api/installs", new { remove = stable });
        Assert.DoesNotContain(removed.GetProperty("candidates").EnumerateArray(), c => c.GetProperty("root").GetString() == stable);
    }

    [Fact]
    public async Task The_live_feed_sends_what_the_page_is_told_with_the_Node_apps_framing()
    {
        using var stream = await client.GetStreamAsync("/api/events");
        using var reader = new StreamReader(stream);
        Assert.Equal("retry: 2000", await reader.ReadLineAsync());
        Assert.Equal("", await reader.ReadLineAsync());
        while (opts.Events.Listeners == 0) await Task.Delay(10);

        await Post("/api/settings", new { tagline = "hello" });
        Assert.Equal("event: settings", await reader.ReadLineAsync());
        var line = await reader.ReadLineAsync();
        Assert.StartsWith("data: {", line);
        Assert.Equal("hello", JsonDocument.Parse(line!["data: ".Length..]).RootElement.GetProperty("tagline").GetString());
        Assert.Equal("", await reader.ReadLineAsync());

        // An unreadable replay names nothing; another player's names who and which map.
        Assert.Equal("""{"reason":"unparseable","at":5}""", JsonText.Stringify(LiveFeed.RefusedPayload(new RefusedPlay("unparseable", 5))));
        Assert.Equal("""{"reason":"another-player","player":"mrekk","title":"t","titleOriginal":null,"at":5}""",
            JsonText.Stringify(LiveFeed.RefusedPayload(new RefusedPlay("another-player", 5, "mrekk", "t"))));
    }

    [Fact]
    public async Task A_linked_profile_keeps_the_accounts_own_counts_and_none_of_its_play_figures()
    {
        const string user = """{"id":42,"username":"player","follower_count":114,"mapping_follower_count":2,"statistics":{"pp":7380.08,"play_count":108451,"global_rank":32720,"replays_watched_by_others":239}}""";
        osuAnswers = _ => FakeOsu.Answer($"<div data-initial-data=\"{WebUtility.HtmlEncode($$"""{"user":{{user}}}""")}\"></div>");
        // A copy saved a minute ago, before the counts were kept: it is fetched once all the same.
        OsuLocalProfiles.Settings.SettingsStore.Update(data.Db, data.ProfileId, JsonText.From(new
        {
            linkedUserId = 42,
            linkedUsername = "player",
            linkedProfile = new { id = 42, fetchedAt = Js.Now() - 60_000 },
        }));
        var (status, body) = await Post("/api/identity", new { action = "refresh-profile", auto = true });
        Assert.Equal(HttpStatusCode.OK, status);
        Assert.True(body.GetProperty("fetched").GetBoolean());
        var linked = body.GetProperty("settings").GetProperty("linkedProfile");
        Assert.Equal(114, linked.GetProperty("followerCount").GetDouble());
        Assert.Equal(2, linked.GetProperty("mappingFollowerCount").GetDouble());
        Assert.Equal(239, linked.GetProperty("replaysWatchedByOthers").GetDouble());
        // osu!'s pp, rank and play count are never kept: the profile's own are worked out from its plays.
        Assert.False(linked.TryGetProperty("statistics", out _));

        // Now that the copy has them, the next page load within the day asks osu! nothing.
        var asked = osu!.Asked.Count;
        var (_, again) = await Post("/api/identity", new { action = "refresh-profile", auto = true });
        Assert.False(again.GetProperty("fetched").GetBoolean());
        Assert.Equal(asked, osu.Asked.Count);
    }

    /// <summary>osu!'s page for an account in this team (none when null), and any picture as a PNG.</summary>
    private static Func<string, HttpResponseMessage> Account(string? team) => url =>
        url.EndsWith(".png", StringComparison.Ordinal)
            ? new HttpResponseMessage(HttpStatusCode.OK) { Content = new ByteArrayContent(Png()) { Headers = { ContentType = new("image/png") } } }
            : FakeOsu.Answer($"<div data-initial-data=\"{WebUtility.HtmlEncode($$$"""{"user":{"id":42,"username":"player","team":{{{(team is null ? "null" : $$"""{"id":7,"name":"{{team}}","flag_url":"https://assets.ppy.sh/{{team}}.png"}""")}}}}}""")}\"></div>");

    private string TeamIcon => Path.Combine(DataDir, $"profile-{data.ProfileId}-team.png");

    private OsuLocalProfiles.Settings.ProfileSettings Saved => OsuLocalProfiles.Settings.SettingsStore.Get(data.Db, data.ProfileId);

    [Fact]
    public async Task A_linked_team_follows_osu_until_it_is_edited_hidden_or_unlinked()
    {
        osuAnswers = Account("Reds");
        Assert.Equal(HttpStatusCode.OK, (await Post("/api/identity", new { action = "link", query = "player" })).Status);
        Assert.Null(Saved.TeamName);
        Assert.True(File.Exists(TeamIcon));

        // Hidden, and shown again as osu! has it.
        await Post("/api/identity", new { action = "team", show = false });
        Assert.Equal("", Saved.TeamName);
        await Post("/api/identity", new { action = "team", show = true });
        Assert.Null(Saved.TeamName);

        // The player's own icon is left alone by a refresh, and so is a removed one.
        byte[] own = [.. Png(), 9];
        await Put("/api/image/team", own);
        osuAnswers = Account("Blues");
        await Post("/api/identity", new { action = "refresh-profile" });
        Assert.Equal(own, File.ReadAllBytes(TeamIcon));
        await Post("/api/identity", new { action = "clear-image", kind = "team" });
        await Post("/api/identity", new { action = "refresh-profile" });
        Assert.False(File.Exists(TeamIcon));
        await Post("/api/identity", new { action = "team", show = true });
        Assert.Equal(Png(), File.ReadAllBytes(TeamIcon));

        // Left on osu!, gone here.
        osuAnswers = Account(null);
        await Post("/api/identity", new { action = "refresh-profile" });
        Assert.False(File.Exists(TeamIcon));

        // Unlinked, nothing of the account's team stays.
        osuAnswers = Account("Reds");
        await Post("/api/identity", new { action = "refresh-profile" });
        Assert.True(File.Exists(TeamIcon));
        await Post("/api/identity", new { action = "unlink" });
        Assert.False(File.Exists(TeamIcon));
    }

    [Fact]
    public async Task What_an_import_copied_can_be_taken_out_again_and_nothing_else_goes_with_it()
    {
        var id = data.ProfileId;
        foreach (var key in new[] { "played", "waiting", "linked" }) data.InsertScore(id, key);
        data.Db.Run("UPDATE scores SET imported_at = 1, pinned_at = 1 WHERE dedupe_key = 'waiting'");
        data.Db.Run("UPDATE scores SET origin = 'link' WHERE dedupe_key = 'linked'");
        data.Db.Run("INSERT INTO imported_standing (profile_id, mode, bonus_pp, imported_at) VALUES (?, 0, 400, 1)", id);
        data.Db.Run("INSERT INTO imported_medals (profile_id, slug, achieved_at, imported_at) VALUES (?, 'a', 1, 1)", id);
        data.Db.Run("INSERT INTO first_places (profile_id, mode, beatmap_id, since) VALUES (?, 0, 5, 1)", id);
        data.Db.Run("INSERT INTO first_place_counts (profile_id, mode, count, read_at) VALUES (?, 0, 1, 1)", id);
        data.Db.Run("INSERT INTO mapped_beatmapsets (profile_id, kind, position, beatmapset_id) VALUES (?, 'ranked', 0, 9)", id);

        var counts = (await Post("/api/identity", new { action = "suggestions" })).Body.GetProperty("imported");
        Assert.Equal("""{"scores":2,"medals":1,"firstPlaces":1,"mappedBeatmaps":1}""", counts.GetRawText());

        JsonElement left = default;
        foreach (var what in new[] { "scores", "medals", "firstPlaces", "mappedBeatmaps" })
        {
            var (status, body) = await Post("/api/identity", new { action = "remove-imported", what });
            Assert.Equal(HttpStatusCode.OK, status);
            left = body.GetProperty("imported");
        }
        Assert.Equal("""{"scores":0,"medals":0,"firstPlaces":0,"mappedBeatmaps":0}""", left.GetRawText());
        // Hidden, never deleted: they are in Removed scores.
        Assert.Equal(3L, data.Db.Scalar("SELECT COUNT(*) FROM scores"));
        Assert.Equal("played", data.Db.Scalar("SELECT dedupe_key FROM scores WHERE hidden_at IS NULL"));
        Assert.Equal(0L, data.Db.Scalar("SELECT COUNT(*) FROM scores WHERE pinned_at IS NOT NULL"));
        Assert.Equal(0L, data.Db.Scalar("SELECT COUNT(*) FROM imported_standing"));
        Assert.Equal(0L, data.Db.Scalar("SELECT COUNT(*) FROM first_place_counts"));
        Assert.Equal(HttpStatusCode.BadRequest, (await Post("/api/identity", new { action = "remove-imported", what = "everything" })).Status);
    }

    [Fact]
    public async Task The_osu_api_is_connected_only_from_the_apps_own_page_and_its_secret_never_comes_back()
    {
        osuAnswers = _ => FakeOsu.Answer("""{"access_token":"t","expires_in":86400}""");
        using var foreign = new HttpRequestMessage(HttpMethod.Post, "/api/osu-api") { Content = new StringContent("""{"clientId":"1","clientSecret":"s3cret"}""", Encoding.UTF8, "application/json") };
        foreign.Headers.Add("Origin", "https://example.com");
        Assert.Equal(HttpStatusCode.Forbidden, (await client.SendAsync(foreign)).StatusCode);
        Assert.False((await client.GetFromJson("/api/osu-api")).GetProperty("connected").GetBoolean());

        using var own = new HttpRequestMessage(HttpMethod.Post, "/api/osu-api") { Content = new StringContent("""{"clientId":"1","clientSecret":"s3cret"}""", Encoding.UTF8, "application/json") };
        own.Headers.Add("Origin", client.BaseAddress!.GetLeftPart(UriPartial.Authority));
        Assert.DoesNotContain("s3cret", await (await client.SendAsync(own)).Content.ReadAsStringAsync());
        var state = await client.GetFromJson("/api/osu-api");
        Assert.True(state.GetProperty("connected").GetBoolean());
        Assert.DoesNotContain("s3cret", state.GetRawText());
        Assert.DoesNotContain("s3cret", (await client.GetFromJson("/api/state")).GetRawText());
        Assert.DoesNotContain("s3cret", (await client.GetFromJson("/api/app-config")).GetRawText());
    }

    [Fact]
    public async Task The_look_and_ranking_options_take_only_their_own_values()
    {
        var config = (await client.GetFromJson("/api/app-config")).GetProperty("config");
        Assert.Equal("""{"look":"osu","changed":[]}""", config.GetProperty("tweaks").GetRawText());
        Assert.Equal("inter", config.GetProperty("aboutFont").GetString());
        Assert.Equal("dumps", config.GetProperty("globalRankSource").GetString());
        var saved = (await Post("/api/app-config", new { tweaks = new { look = "tangy", changed = new[] { "tallStats" } }, aboutFont = "page", globalRankSource = "osu-api" })).Body.GetProperty("config");
        Assert.Equal("""{"look":"tangy","changed":["tallStats"]}""", saved.GetProperty("tweaks").GetRawText());
        foreach (var bad in new[] { """{"tweaks":true}""", """{"tweaks":{"look":"mine","changed":[]}}""", """{"tweaks":{"look":"osu"}}""", """{"tweaks":{"look":"osu","changed":["a b"]}}""" })
        {
            Assert.Equal(HttpStatusCode.BadRequest, (await Post("/api/app-config", bad)).Status);
        }
        Assert.Equal("page", saved.GetProperty("aboutFont").GetString());
        Assert.Equal("osu-api", saved.GetProperty("globalRankSource").GetString());
        Assert.NotNull(Error((await Post("/api/app-config", new { aboutFont = "comic" })).Body));
        Assert.NotNull(Error((await Post("/api/app-config", new { globalRankSource = "osudaily" })).Body));
    }

    [Fact]
    public async Task An_upload_that_is_not_a_replay_is_refused_and_nothing_is_kept()
    {
        var (status, body) = await client.PostAsync("/api/replays", new ByteArrayContent(Encoding.ASCII.GetBytes("definitely not a replay")))
            .ContinueWith(async t => (t.Result.StatusCode, JsonDocument.Parse(await t.Result.Content.ReadAsStringAsync()).RootElement.Clone())).Unwrap();
        Assert.Equal(HttpStatusCode.BadRequest, status);
        Assert.Equal("that file is not an osu! replay", Error(body));
        Assert.False(Directory.Exists(Path.Combine(DataDir, "replays")) && Directory.EnumerateFiles(Path.Combine(DataDir, "replays")).Any());
    }

    [Fact]
    public async Task An_import_from_osu_runs_one_at_a_time_and_is_over_however_it_ends()
    {
        // Ended by osu! being out of reach: no longer running, as the page's state says.
        var (failed, _) = await Post("/api/identity", new { action = "import", query = "someone" });
        Assert.NotEqual(HttpStatusCode.OK, failed);
        Assert.False(opts.OsuImport.State.Active);
        Assert.False((await client.GetFromJson("/api/state")).GetProperty("osuImport").GetProperty("active").GetBoolean());

        // One already running, from another tab: a second is refused, and the first carries on.
        Assert.True(opts.OsuImport.TryStart());
        Assert.False(opts.OsuImport.TryStart());
        var (refused, body) = await Post("/api/identity", new { action = "import", query = "someone" });
        Assert.Equal(HttpStatusCode.Conflict, refused);
        Assert.Equal("an import from osu! is already running", Error(body));
        Assert.True(opts.OsuImport.State.Active);
        opts.OsuImport.Step("pricing", 3, 10);
        var state = (await client.GetFromJson("/api/state")).GetProperty("osuImport");
        Assert.Equal(("pricing", 3, 10), (state.GetProperty("step").GetString(), state.GetProperty("done").GetInt32(), state.GetProperty("total").GetInt32()));
        opts.OsuImport.Finish();
        // A step after the end changes nothing.
        opts.OsuImport.Step("scores", 1, 4, 1);
        Assert.Equal(("pricing", false), (opts.OsuImport.State.Step, opts.OsuImport.State.Active));
    }
}

internal static class HttpClientJson
{
    public static async Task<JsonElement> GetFromJson(this HttpClient client, string path) =>
        JsonDocument.Parse(await client.GetStringAsync(path)).RootElement.Clone();
}
