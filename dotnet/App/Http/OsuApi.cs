using System.Text.Json;
using Microsoft.AspNetCore.Http;
using OsuLocalProfiles.Clients;

namespace OsuLocalProfiles.Http;

/// <summary>The app's external osu! lookups and local favorite data operations: src/http/server.ts.</summary>
internal static partial class Server
{
    /// <summary>The Favorite Beatmaps list requests are about: shared by every profile, or the current one's.</summary>
    private static FavoriteScope FavoritesOf(ServerOptions opts, long profileId) =>
        new(profileId, opts.Config["sharedFavorites"] is { ValueKind: JsonValueKind.True });

    /// <summary>
    /// Favorite Beatmaps: add or remove a set. IDs are always saved locally; missing metadata is
    /// queued for background enrichment and never fetched as part of this local write.
    /// </summary>
    private static Task PostFavorites(HttpContext context, ServerOptions opts, long profileId) => WithBody(context, async body =>
    {
        var db = opts.Db;
        var action = Str(body, "action");
        // Every favourite at once, from Settings -> Profile: confirmed, as a profile's deletion is.
        if (action == "clear")
        {
            if (!IsTrue(body, "confirm"))
            {
                await Json(context, new { error = "clearing every favorite needs confirm: true" }, 400);
                return;
            }
            var cleared = FavoritesOf(opts, profileId);
            var removed = Favorites.Clear(db, cleared);
            opts.Events.Broadcast("favorites", new { action });
            await Json(context, new { ok = true, removed, favorites = Favorites.Ids(db, cleared) });
            return;
        }
        // A userscript or another local library can transfer a bounded batch. This endpoint is
        // deliberately local-only: metadata enrichment is durable background work, never part of import.
        if (action == "import")
        {
            if (Js.Get(body, "beatmapsetIds") is not { ValueKind: JsonValueKind.Array } ids || ids.GetArrayLength() is < 1 or > 1000)
            {
                await Json(context, new { error = "import needs between 1 and 1000 beatmapset ids" }, 400);
                return;
            }
            var importedIds = new List<double>(ids.GetArrayLength());
            foreach (var item in ids.EnumerateArray())
            {
                var importId = Js.ToNumber(item);
                if (!IsInteger(importId) || importId <= 0)
                {
                    await Json(context, new { error = "every beatmapset id must be a positive integer" }, 400);
                    return;
                }
                importedIds.Add(importId);
            }

            var importProfileId = profileId;
            if (Js.Get(body, "profileId") is { ValueKind: not JsonValueKind.Null } askedProfile)
            {
                var requestedProfileId = Js.ToNumber(askedProfile);
                if (!IsInteger(requestedProfileId) || requestedProfileId <= 0 || requestedProfileId > long.MaxValue || Profiles.Get(db, (long)requestedProfileId) is null)
                {
                    await Json(context, new { error = "the requested profile does not exist" }, 400);
                    return;
                }
                importProfileId = (long)requestedProfileId;
            }
            var importScope = FavoritesOf(opts, importProfileId);
            var added = Favorites.AddMany(db, importScope, importedIds);
            opts.Events.Broadcast("favorites", new { action, added });
            var queue = Favorites.MetadataQueueCounts(db);
            await Json(context, new { ok = true, added, favorites = Favorites.Ids(db, importScope), metadataPending = queue.Pending, metadataFailed = queue.Failed });
            return;
        }
        var id = Num(body, "beatmapsetId");
        if (!IsInteger(id) || id <= 0)
        {
            await Json(context, new { error = "a beatmapset id is needed" }, 400);
            return;
        }
        if (action is not ("add" or "remove"))
        {
            await Json(context, new { error = "action must be add, remove or clear" }, 400);
            return;
        }

        var scope = FavoritesOf(opts, profileId);
        if (action == "remove") Favorites.Remove(db, scope, id);
        else
        {
            Favorites.Add(db, scope, id);
            Favorites.EnqueueMissingDetails(db, scope);
        }

        opts.Events.Broadcast("favorites", new { action, beatmapsetId = id });
        var counts = Favorites.MetadataQueueCounts(db);
        await Json(context, new { ok = true, favorites = Favorites.Ids(db, scope), metadataPending = counts.Pending, metadataFailed = counts.Failed });
    });

    /* ---------------------------------------------------------------- identity */

    private static readonly string[] ModeLabels = ["osu!", "osu!taiko", "osu!catch", "osu!mania"];

    /// <summary>A linked account's public details, and when they were fetched (<c>fetchedAt</c>, ms).</summary>
    private static object LinkedProfile(OsuWebUser user) => new
    {
        user.Id,
        FetchedAt = Js.Now(),
        user.IsOnline,
        user.JoinDate,
        user.LastVisit,
        user.Playstyle,
        user.PostCount,
        user.CommentsCount,
        user.Location,
        user.Interests,
        user.Occupation,
        user.Twitter,
        user.Discord,
        user.Website,
        // Counts of the osu! account itself, which nothing played here changes.
        user.FollowerCount,
        user.MappingFollowerCount,
        ReplaysWatchedByOthers = user.Statistics?.GetValueOrDefault("replays_watched_by_others"),
        Team = user.Team is { } t ? new { t.Id, t.Name, t.FlagUrl } : null,
    };

    private static string Plural(double n, string one) => $"{Js.NumberToString(n)} {one}{(n == 1 ? "" : "s")}";

    /// <summary>One request, on an explicit press, showing what was found before using it.</summary>
    private static async Task IdentityLookup(HttpContext context, ServerOptions opts, JsonElement body)
    {
        var user = await opts.Osu.LookupUser(Str(body, "query"));
        await Json(context, new { ok = true, user });
    }

    private static object IdentityAnswer(ServerOptions opts, long id, object fields)
    {
        var answer = JsonText.From(fields);
        var (hasAvatar, hasCover) = Identity.ImageState(opts.Paths.DataDir, id);
        var output = new Dictionary<string, object?>();
        foreach (var (key, value) in Js.Entries(answer)) output[key] = value;
        output["hasAvatar"] = hasAvatar;
        output["hasCover"] = hasCover;
        return output;
    }

    /// <summary>Adopt a looked-up account: remember it and copy its pictures in. The name is not changed.</summary>
    private static async Task IdentityLink(HttpContext context, ServerOptions opts, long id, JsonElement body)
    {
        var db = opts.Db;
        var fallbacks = opts.Config.SettingsFallbacks();
        var user = await opts.Osu.LookupUser(Str(body, "query"));
        var before = Settings.SettingsStore.Get(db, id, fallbacks);
        Settings.SettingsStore.Update(db, id, JsonText.From(new { linkedUserId = user.Id, linkedUsername = user.Username, linkedProfile = LinkedProfile(user), linkedPreviousNames = user.PreviousUsernames, linkedNamesKnown = true }), fallbacks);

        // Best effort: a linked account with an unreachable image is still linked.
        var failures = new List<string>();
        foreach (var (kind, source) in new[] { ("avatar", user.AvatarUrl), ("cover", user.CoverUrl) })
        {
            if (string.IsNullOrEmpty(source) || Js.Get(body, kind) is { ValueKind: JsonValueKind.False }) continue;
            try
            {
                var downloaded = await opts.Osu.DownloadImage(source);
                Identity.SaveImage(opts.Paths.DataDir, id, kind, downloaded.Bytes, downloaded.Extension);
            }
            catch (Exception e) when (e is not OutOfMemoryException)
            {
                failures.Add($"{kind}: {e.Message}");
            }
        }
        await FollowTeamIcon(opts, id, before, user.Team);
        opts.Events.Broadcast("identity", new { linked = user.Id });
        // Just linked: where this profile's plays placed, if the account is the player's own.
        if (opts.RankEvents is { } rank) _ = rank.CatchUp();
        await Json(context, IdentityAnswer(opts, id, new { ok = true, user, failures, settings = Settings.SettingsStore.Get(db, id, fallbacks) }));
    }

    /// <summary>How old a linked account's details may be before the profile page fetches them again.</summary>
    internal const double LinkedProfileMaxAgeMs = 24 * 60 * 60 * 1000;

    /// <summary>
    /// Refresh the cached public profile details for an account already linked to this profile: on a
    /// press, or with <c>auto</c> from the profile page, which asks osu! only when there are none or
    /// they are over a day old.
    /// </summary>
    private static async Task IdentityRefreshProfile(HttpContext context, ServerOptions opts, long id, JsonElement body)
    {
        var db = opts.Db;
        var fallbacks = opts.Config.SettingsFallbacks();
        var current = Settings.SettingsStore.Get(db, id, fallbacks);
        if (current.LinkedUserId <= 0) throw new InvalidOperationException("link an osu! account first");
        // A copy saved before the follower counts were kept counts as old, so it is fetched once.
        if (Js.Get(body, "auto") is { ValueKind: JsonValueKind.True } &&
            current.LinkedNamesKnown &&
            Js.Get(current.LinkedProfile, "fetchedAt") is { ValueKind: JsonValueKind.Number } fetched &&
            Js.Get(current.LinkedProfile, "followerCount") is not null &&
            Js.Now() - fetched.GetDouble() < LinkedProfileMaxAgeMs)
        {
            await Json(context, IdentityAnswer(opts, id, new { ok = true, fetched = false, settings = current }));
            return;
        }
        var user = await opts.Osu.LookupUser(Js.NumberToString(current.LinkedUserId));
        Settings.SettingsStore.Update(db, id, JsonText.From(new { linkedUsername = user.Username, linkedProfile = LinkedProfile(user), linkedPreviousNames = user.PreviousUsernames, linkedNamesKnown = true }), fallbacks);
        await FollowTeamIcon(opts, id, current, user.Team);
        opts.Events.Broadcast("identity", new { linked = user.Id });
        await Json(context, IdentityAnswer(opts, id, new { ok = true, fetched = true, user, settings = Settings.SettingsStore.Get(db, id, fallbacks) }));
    }

    /// <summary>
    /// The team icon kept as the linked account's: downloaded when it is new or missing, and gone with
    /// the team. One the player uploaded or removed is left alone (<see cref="Settings.ProfileSettings.TeamIcon"/>).
    /// Best effort: the team's name shows without it.
    /// </summary>
    /// <param name="before">The settings from before the account was read, whose icon the file is.</param>
    private static async Task FollowTeamIcon(ServerOptions opts, long id, Settings.ProfileSettings before, OsuWebTeam? team)
    {
        if (before.TeamIcon != "") return;
        try
        {
            if (string.IsNullOrEmpty(team?.FlagUrl))
            {
                Identity.ClearImage(opts.Paths.DataDir, id, "team");
                return;
            }
            var had = Js.IsString(Js.Get(Js.Get(before.LinkedProfile, "team"), "flagUrl"), out var url) ? url : null;
            if (had == team.FlagUrl && Identity.FindImage(opts.Paths.DataDir, id, "team") is not null) return;
            var downloaded = await opts.Osu.DownloadImage(team.FlagUrl);
            Identity.ClearImage(opts.Paths.DataDir, id, "team");
            Identity.SaveImage(opts.Paths.DataDir, id, "team", downloaded.Bytes, downloaded.Extension);
        }
        catch (Exception e) when (e is not OutOfMemoryException)
        {
            /* without it, until the next refresh */
        }
    }

    /// <summary>
    /// Show the linked account's team, or hide it. Shown again, it is osu!'s name and icon, in place of
    /// the player's own.
    /// </summary>
    private static async Task IdentityTeam(HttpContext context, ServerOptions opts, long id, JsonElement body)
    {
        var fallbacks = opts.Config.SettingsFallbacks();
        if (!IsTrue(body, "show"))
        {
            Settings.SettingsStore.Update(opts.Db, id, JsonText.From(new { teamName = "" }), fallbacks);
        }
        else
        {
            var shown = Settings.SettingsStore.Update(opts.Db, id, JsonText.From(new { teamName = (string?)null, teamIcon = "" }), fallbacks);
            var team = Js.Get(shown.LinkedProfile, "team");
            var flag = Js.IsString(Js.Get(team, "flagUrl"), out var url) ? url : null;
            // As if nothing were there yet, so the icon is osu!'s even where the player's own was.
            Identity.ClearImage(opts.Paths.DataDir, id, "team");
            await FollowTeamIcon(opts, id, shown, flag is null ? null : new OsuWebTeam(0, "", flag));
        }
        opts.Events.Broadcast("identity", new { kind = "team" });
        await Json(context, new { ok = true, settings = Settings.SettingsStore.Get(opts.Db, id, fallbacks) });
    }

    /// <summary>
    /// osu! API v2's connection (<see cref="OsuApi"/>). GET says whether there is one, POST connects or
    /// disconnects it, from the app's own page only. The secret is never in an answer.
    /// </summary>
    private static async Task OsuApiRoute(HttpContext context, ServerOptions opts)
    {
        if (opts.OsuApi is not { } api)
        {
            await Json(context, new { error = "not available in this copy" }, 404);
            return;
        }
        if (context.Request.Method != "POST")
        {
            context.Response.Headers.CacheControl = "no-store";
            await Json(context, api.State());
            return;
        }
        if (!FromOwnPage(context))
        {
            await Json(context, new { error = "only this app's own page can do that" }, 403);
            return;
        }
        await WithBody(context, async body =>
        {
            if (Str(body, "action") == "disconnect") api.Disconnect();
            else await api.Connect(Str(body, "clientId"), Str(body, "clientSecret"));
            opts.Events.Broadcast("online-rank", new { });
            await Json(context, api.State());
        }, errorStatus: 400);
    }

    /// <summary>
    /// Copy what was chosen from an osu! account, and link the profile to it. Each part is best effort,
    /// and the answer says what worked: one lookup, one download per image, one request per hundred
    /// favourites, and per ruleset the best performances, pins and standing.
    /// </summary>
    private static async Task IdentityImport(HttpContext context, ServerOptions opts, long id, JsonElement body)
    {
        // One at a time: a second, from another tab, would write the same scores alongside the first.
        if (!opts.OsuImport.TryStart())
        {
            await Json(context, new { error = "an import from osu! is already running" }, 409);
            return;
        }
        try
        {
            await ImportFromAccount(context, opts, id, body);
        }
        finally
        {
            opts.OsuImport.Finish();
        }
    }

    private static async Task ImportFromAccount(HttpContext context, ServerOptions opts, long id, JsonElement body)
    {
        var db = opts.Db;
        var fallbacks = opts.Config.SettingsFallbacks();
        var progress = opts.OsuImport;
        var stop = progress.Token;
        var user = await opts.Osu.LookupUser(Str(body, "query"));
        progress.Named(user.Username);
        bool Want(string key, bool fallback) => Js.Get(body, key) is { ValueKind: JsonValueKind.True or JsonValueKind.False } v ? v.ValueKind == JsonValueKind.True : fallback;
        var done = new List<string>();
        var failures = new List<string>();

        var patch = new Dictionary<string, object?>
        {
            ["linkedUserId"] = user.Id,
            ["linkedUsername"] = user.Username,
            ["linkedProfile"] = LinkedProfile(user),
            // A stable replay carries no user id, so a play set before a rename would look like a stranger's.
            ["linkedPreviousNames"] = user.PreviousUsernames,
            // The list has now actually been asked for, which is what makes it safe to act on.
            ["linkedNamesKnown"] = true,
        };
        if (Want("country", true))
        {
            if (!string.IsNullOrEmpty(user.CountryCode))
            {
                patch["country"] = user.CountryCode;
                done.Add("flag");
            }
            else
            {
                failures.Add("flag: that account shows no country");
            }
        }
        if (Want("aboutMe", true))
        {
            // An empty me! on osu! leaves this one alone rather than wiping it.
            if (user.PageRaw is not null)
            {
                patch["aboutMe"] = user.PageRaw;
                done.Add("me!");
            }
            else
            {
                failures.Add("me!: that account's me! is empty");
            }
        }
        if (Want("profileHue", true))
        {
            // An account on osu!'s own colour leaves this one's alone, as an empty me! does.
            if (user.ProfileHue is { } hue)
            {
                patch["profileHue"] = hue;
                done.Add("colour");
            }
            else
            {
                failures.Add("colour: that account uses osu!'s default");
            }
        }
        if (Want("profileLinks", true))
        {
            // The account's own fields, saved above as linkedProfile: this profile's edits to them go.
            patch["profileLinks"] = new Dictionary<string, string>();
            patch["previousUsernames"] = null;
            done.Add("profile links");
        }
        var before = Settings.SettingsStore.Get(db, id, fallbacks);
        Settings.SettingsStore.Update(db, id, JsonText.From(patch), fallbacks);
        await FollowTeamIcon(opts, id, before, user.Team);

        foreach (var (kind, source, label) in new[] { ("avatar", user.AvatarUrl, "avatar"), ("cover", user.CoverUrl, "banner") })
        {
            if (!Want(kind, true) || stop.IsCancellationRequested) continue;
            if (string.IsNullOrEmpty(source))
            {
                failures.Add($"{label}: that account has none");
                continue;
            }
            try
            {
                var downloaded = await opts.Osu.DownloadImage(source);
                Identity.SaveImage(opts.Paths.DataDir, id, kind, downloaded.Bytes, downloaded.Extension);
                done.Add(label);
            }
            catch (Exception e) when (e is not OutOfMemoryException)
            {
                failures.Add($"{label}: {e.Message}");
            }
        }

        int favouritesFound = 0, favouritesAdded = 0;
        if (Want("favorites", false) && !stop.IsCancellationRequested)
        {
            try
            {
                // Read a hundred a second at most, so a big list says how far it has got.
                progress.Step("favourites");
                var sets = await opts.Osu.FetchFavouriteBeatmapsets(user.Id, read => progress.Step("favourites", read));
                favouritesFound = sets.Count;
                favouritesAdded = Favorites.Import(db, FavoritesOf(opts, id), sets);
                done.Add($"{favouritesFound} favourite beatmap{(favouritesFound == 1 ? "" : "s")}");
            }
            catch (Exception e) when (e is not OutOfMemoryException)
            {
                failures.Add($"favourite beatmaps: {e.Message}");
            }
        }

        // The account's own beatmapsets (#64), only when ticked: from then on they are asked for daily.
        if (Want("mappedBeatmaps", false) && !stop.IsCancellationRequested)
        {
            progress.Step("beatmapsets");
            try
            {
                var mapped = await MappedBeatmapsets.Fetch(db, opts.Osu, id, user.Id, stop);
                if (mapped > 0) done.Add($"{mapped} of their own beatmapset{(mapped == 1 ? "" : "s")}");
            }
            catch (OperationCanceledException)
            {
                // Stopped: what was there stays.
            }
            catch (Exception e) when (e is not OutOfMemoryException)
            {
                failures.Add($"their own beatmaps: {e.Message}");
            }
        }

        // The medals this app awards, as osu! awarded them, in place of what an earlier import copied.
        var wantMedals = Want("medals", false) && !stop.IsCancellationRequested;
        if (wantMedals)
        {
            var kept = Tracker.OnlineImport.SaveImportedMedals(db, id, user.Medals.Where(m => Calc.Medals.IsAppMedal(m.Slug)));
            done.Add(Plural(kept, "medal"));
        }

        // Best performances, pinned scores and first places, every ruleset, in one pass.
        var scores = new List<Tracker.ModeImportResult>();
        var firstPlaces = new List<FirstPlacesImport>();
        var wantBest = Want("bestPerformances", false);
        var wantPinned = Want("pinnedScores", false);
        var wantFirsts = Want("firstPlaces", false);
        if (wantBest || wantPinned || wantFirsts)
        {
            foreach (var mode in new[] { 0, 1, 2, 3 })
            {
                if (stop.IsCancellationRequested) break;
                progress.Step("scores", mode, 4, mode);
                try
                {
                    var best = wantBest ? await opts.Osu.FetchBestPerformances(user.Id, mode) : [];
                    var pinned = wantPinned ? await opts.Osu.FetchPinnedScores(user.Id, mode) : [];
                    if (best.Count > 0 || pinned.Count > 0)
                    {
                        // Only worth a request once there is something to correct the bonus of.
                        var standing = wantBest && best.Count > 0 ? await opts.Osu.FetchStanding(user.Id, mode) : null;
                        scores.Add(Tracker.OnlineImport.ImportMode(db, opts.Tracker!.Beatmaps, id, mode, best, pinned, standing));
                    }
                }
                catch (Exception e) when (e is not OutOfMemoryException)
                {
                    failures.Add($"{ModeLabels[mode]} scores: {e.Message}");
                }
                if (!wantFirsts) continue;
                try
                {
                    // osu!'s count first: one request, and the list only when there is one to read.
                    if (await opts.Osu.FetchFirstPlaceCount(user.Id, mode) is not { } count) continue;
                    var firsts = count > 0 ? await opts.Osu.FetchFirstPlaces(user.Id, mode) : [];
                    // Kept current from now on only in a ruleset with anything in it, so a launch asks no more than it needs.
                    if (count > 0 || db.Exists("SELECT 1 AS hit FROM scores WHERE profile_id = ? AND mode = ? LIMIT 1", id, mode))
                    {
                        firstPlaces.Add(FirstPlaces.Import(db, opts.Tracker!.Beatmaps, id, mode, firsts, count));
                    }
                }
                catch (Exception e) when (e is not OutOfMemoryException)
                {
                    failures.Add($"{ModeLabels[mode]} first places: {e.Message}");
                }
            }
            var added = scores.Sum(r => r.Added) + firstPlaces.Sum(f => f.Added);
            var pins = scores.Sum(r => r.Pinned);
            if ((wantBest || wantFirsts) && added > 0) done.Add(Plural(added, "score"));
            if (wantPinned && pins > 0) done.Add($"{pins} pinned");
            if (wantFirsts) done.Add(Plural(firstPlaces.Sum(f => f.Held), "first place"));
            if ((scores.Count > 0 || firstPlaces.Any(f => f.Added + f.Updated > 0)) && !stop.IsCancellationRequested)
            {
                // The replays osu! wrote for these plays, where this computer still has them, first.
                // Both of these take a while with nothing new from osu!, so each is a step of its own.
                progress.Step("replays");
                var attached = await opts.Tracker!.AttachLocalReplays(id);
                if (attached > 0) done.Add($"{Plural(attached, "replay")} from this computer");
                // Then each priced here, built from what osu! handed over; a missing beatmap is downloaded now.
                progress.Step("pricing");
                var conversion = await ScoreEntry.ConvertImported(EntryDeps.Of(opts.Tracker, db, opts.Paths.DataDir, id, opts.Osu), id, download: true,
                    onScore: (doneCount, total) => progress.Step("pricing", doneCount, total), stop: stop);
                if (conversion.Converted > 0) done.Add($"{conversion.Converted} priced here");
            }
        }

        // First, so every open page takes osu!'s medals as its starting point.
        if (wantMedals) opts.Events.Broadcast("medals", new { action = "import" });
        opts.Events.Broadcast("identity", new { linked = user.Id });
        if (opts.RankEvents is { } rank) _ = rank.CatchUp();
        opts.Events.Broadcast("settings", Settings.SettingsStore.Get(db, id, fallbacks));
        if (favouritesAdded > 0) opts.Events.Broadcast("favorites", new { action = "import" });
        opts.Events.Broadcast("beatmapsets", new { });
        if (scores.Count > 0 || firstPlaces.Count > 0) opts.Events.Broadcast("scores", new { action = "import" });
        await Json(context, IdentityAnswer(opts, id, new
        {
            ok = true,
            user,
            done,
            failures,
            favorites = new { found = favouritesFound, added = favouritesAdded },
            scores,
            firstPlaces,
            // Stop pressed (#56): what is in done was copied, and the rest was not tried.
            stopped = stop.IsCancellationRequested,
            settings = Settings.SettingsStore.Get(db, id, fallbacks),
        }));
    }

    /// <summary>
    /// "It's me": a play refused as another player's that is the owner's own, under a name osu!
    /// changed. Asked of osu! on the press; on a yes, every name of the account is kept and each play
    /// refused under one is judged again.
    /// </summary>
    private static async Task ItsMe(HttpContext context, ServerOptions opts, Tracker.PlayTracker tracker, JsonElement body)
    {
        var db = opts.Db;
        var profileId = Profiles.ActiveId(db);
        var id = Num(body, "id");
        if ((IsInteger(id) ? Tracker.Declined.DeclinedPlayer(db, profileId, RowId(id)) : null) is not { } player)
        {
            await Json(context, new { error = "that play is not in the list any more" }, 400);
            return;
        }
        try
        {
            var account = await Players.ConfirmSameAccount(player, tracker.PlayerIdentity,
                async query =>
                {
                    var user = await opts.Osu.LookupUser(query);
                    return new OsuAccount(user.Id, user.Username, user.PreviousUsernames);
                },
                e => e is NoSuchUser);
            if (account is null)
            {
                var owner = tracker.PlayerIdentity.DisplayName;
                await Json(context, new
                {
                    error = owner == ""
                        ? $"osu! cannot say whether {player} is you. If this play is yours, use Track anyway."
                        : $"osu! does not list {player} as a name of {owner}, the account signed in here. If this play is yours, use Track anyway.",
                }, 400);
                return;
            }
            var fallbacks = opts.Config.SettingsFallbacks();
            // The newest first, so the list's cap never costs the account just confirmed.
            Settings.SettingsStore.Update(db, profileId, JsonText.From(new
            {
                accountNames = new[] { account.Username }.Concat(account.PreviousUsernames).Concat(Settings.SettingsStore.Get(db, profileId, fallbacks).AccountNames).ToList(),
            }), fallbacks);
            var tracked = await tracker.RetrackOwnNames();
            await Json(context, new { ok = true, account = account.Username, tracked, declinedPlays = Tracker.Declined.Count(db, profileId) });
        }
        catch (Exception e) when (e is not OutOfMemoryException)
        {
            await Json(context, new { error = e.Message }, 400);
        }
    }

    /* ------------------------------------------------------------- score entry */

    private static EntryDeps EntryFor(ServerOptions opts, Tracker.PlayTracker tracker, long profileId) =>
        EntryDeps.Of(tracker, opts.Db, opts.Paths.DataDir, profileId, opts.Osu);

    private static object EntryAnswer(Tracker.IngestOutcome? outcome) =>
        outcome is { Status: "added", Score: { } score } ? new { status = "added", score } : new { status = "already" };

    /// <summary>A score's link, checked: whose it is and whether it is here already, before anything is written.</summary>
    private static Task ScoreLinkCheck(HttpContext context, ServerOptions opts, Tracker.PlayTracker tracker, long profileId) => WithBody(context, async body =>
    {
        var preview = await ScoreEntry.CheckLink(EntryFor(opts, tracker, profileId), Str(body, "link"));
        await Json(context, preview);
    }, errorStatus: 400);

    /// <summary>
    /// A score imported from its link. The replay osu! wrote for it, if this computer still has it,
    /// takes the built one's place and is priced from it, so the pp announced is read back.
    /// </summary>
    private static Task ScoreLink(HttpContext context, ServerOptions opts, Tracker.PlayTracker tracker, long profileId) => WithBody(context, async body =>
    {
        var outcome = await ScoreEntry.ImportLink(EntryFor(opts, tracker, profileId), Str(body, "link"));
        if (outcome?.Score is not { } score)
        {
            await Json(context, EntryAnswer(outcome));
            return;
        }
        var attached = await tracker.AttachLocalReplays(profileId, [score.Id]);
        if (attached == 0)
        {
            await Json(context, new { status = "added", score, replay = false });
            return;
        }
        var pp = opts.Db.FirstRow("SELECT pp FROM scores WHERE id = ?", score.Id)?["pp"];
        opts.Events.Broadcast("scores", new { action = "import" });
        await Json(context, new { status = "added", score = score with { Pp = pp is null ? null : Convert.ToDouble(pp) }, replay = true });
    }, errorStatus: 400);

    private static Task BeatmapFind(HttpContext context, ServerOptions opts, Tracker.PlayTracker tracker, long profileId) => WithBody(context, async body =>
    {
        var found = await ScoreEntry.Find(EntryFor(opts, tracker, profileId), Js.IsString(Js.Get(body, "md5"), out var md5) ? md5 : null, Str(body, "link"));
        await Json(context, found);
    }, errorStatus: 400);

    /// <summary>A score typed in by hand, written under whoever this profile is, as it knows itself.</summary>
    private static Task ManualScore(HttpContext context, ServerOptions opts, Tracker.PlayTracker tracker, long profileId) => WithBody(context, async body =>
    {
        var player = tracker.PlayerIdentity.DisplayName is { Length: > 0 } shown ? shown : Profiles.Get(opts.Db, profileId)?.Name ?? "";
        await Json(context, EntryAnswer(await ScoreEntry.Enter(EntryFor(opts, tracker, profileId), body, player)));
    }, errorStatus: 400);

    /// <summary>Options -> pp calculator: one play priced, nothing stored.</summary>
    private static Task PpCalculate(HttpContext context, ServerOptions opts, Tracker.PlayTracker tracker, long profileId) => WithBody(context, async body =>
    {
        var play = await PpCalculation.Calculate(EntryFor(opts, tracker, profileId), body);
        // What it would do to the profile's total in its ruleset (#58), counted as a stored score is.
        var md5 = Str(body, "md5");
        var mode = Js.ToNumber(Js.Get(body, "mode"));
        var rules = Calc.Eligibility.Of(Settings.SettingsStore.Get(opts.Db, profileId), opts.StatusKnown);
        var hypothetical = new Calc.PpChange.Play(md5, play.Pp, tracker.Beatmaps.Resolve(md5).Status ?? (object)Calc.Status.Unresolved, play.Ranked);
        var profile = new PlayPpChange(
            Calc.PpChange.Total(opts.Db, profileId, mode, rules),
            Calc.PpChange.Total(opts.Db, profileId, mode, rules, with: hypothetical),
            Calc.PpChange.Counts(opts.Db, rules, hypothetical));
        await Json(context, play with { Profile = profile });
    }, errorStatus: 400);

    /// <summary>The pp calculator's beatmap, as song select describes it for the ruleset and mods.</summary>
    private static Task PpCalculatorDescribe(HttpContext context, ServerOptions opts, Tracker.PlayTracker tracker, long profileId) => WithBody(context, async body =>
    {
        await Json(context, new { beatmap = await PpCalculation.Describe(EntryFor(opts, tracker, profileId), body) });
    }, errorStatus: 400);

    /// <summary>Star ratings for a list of beatmaps to pick from, without mods.</summary>
    private static Task BeatmapStars(HttpContext context, ServerOptions opts, Tracker.PlayTracker tracker, long profileId) => WithBody(context, async body =>
    {
        await Json(context, new { stars = await PpCalculation.Stars(EntryFor(opts, tracker, profileId), body) });
    }, errorStatus: 400);

    /// <summary>A .osu file for the pp calculator, as a raw upload.</summary>
    private static async Task PpCalculatorBeatmap(HttpContext context, ServerOptions opts, Tracker.PlayTracker tracker, long profileId)
    {
        if (await ReadUpload(context, PpCalculation.MaxBeatmapBytes, "that file is too large to be a beatmap") is not { } bytes) return;
        try
        {
            await Json(context, PpCalculation.Upload(EntryFor(opts, tracker, profileId), bytes));
        }
        catch (Exception e) when (e is not OutOfMemoryException)
        {
            await Json(context, new { error = e.Message }, 400);
        }
    }

    /// <summary>
    /// Recalculate every score of every profile: the imported best performances first, each built
    /// into a replay priced here (a beatmap not installed is downloaded), then the same run a new
    /// calculator starts by itself. Its progress and result reach the page through the tracker's events.
    /// </summary>
    private static async Task RecomputeEveryProfile(HttpContext context, ServerOptions opts, Tracker.PlayTracker tracker)
    {
        // Settings' Stop (#56) ends the pricing of imported scores and the recalculation both.
        var stop = tracker.RecalculationStop.Begin();
        try
        {
            var converted = 0;
            foreach (var profile in Profiles.List(opts.Db))
            {
                converted += (await ScoreEntry.ConvertImported(EntryFor(opts, tracker, profile.Id), profile.Id, download: true,
                    onDownload: (done, total) => opts.Events.Broadcast("osu-progress", new { step = "beatmaps", done, total }), stop: stop)).Converted;
            }
            var result = await tracker.Recalculate(false, stop);
            Console.WriteLine($"\n  recalculated {result.Updated} score(s) in every profile from their replays"
                + (result.Skipped > 0 ? $" ({result.Skipped} skipped)" : "")
                + (converted > 0 ? $", and priced {converted} imported from osu! here" : "") + "\n");
            await Json(context, new { ok = true, result.Considered, result.Updated, result.Skipped, result.GainedPp, result.Stopped });
        }
        catch (Exception e) when (e is not OutOfMemoryException)
        {
            await Json(context, new { error = e.Message }, 409);
        }
        finally
        {
            tracker.RecalculationStop.End();
        }
    }
}
