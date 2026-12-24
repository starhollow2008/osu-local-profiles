using System.Text.Json;

namespace OsuLocalProfiles;

/// <summary>Where the app and its data are: src/config.ts's <c>installDir</c>, <c>dataDir</c> and <c>appVersion</c>.</summary>
internal sealed class AppPaths(string installDir)
{
    /// <summary>The folder the app lives in: <c>data/</c>'s parent, and what an update replaces.</summary>
    public string InstallDir { get; } = installDir;

    /// <summary>The profile database, config.json and the user's images. Never touched by an update.</summary>
    public string DataDir => Path.Combine(InstallDir, "data");

    public string WebRoot => Path.Combine(InstallDir, "web");

    /// <summary>
    /// <paramref name="root"/> when given (<c>--root</c>, for development and the parity script),
    /// otherwise the nearest folder above the executable holding <c>package.json</c> and
    /// <c>web/</c>: the install in a package, the repository in a checkout.
    /// </summary>
    public static AppPaths Resolve(string? root)
    {
        if (root is not null) return new AppPaths(Path.GetFullPath(root));
        for (var dir = new DirectoryInfo(AppContext.BaseDirectory); dir is not null; dir = dir.Parent)
        {
            if (File.Exists(Path.Combine(dir.FullName, "package.json")) && Directory.Exists(Path.Combine(dir.FullName, "web")))
            {
                return new AppPaths(dir.FullName);
            }
        }
        return new AppPaths(Path.GetFullPath(AppContext.BaseDirectory));
    }

    /// <summary>
    /// The running version, from <c>package.json</c>. Unknown rather than guessed when it cannot be
    /// read: a wrong version would make the update check offer a downgrade, or hide an update.
    /// </summary>
    public string? Version()
    {
        try
        {
            using var doc = JsonDocument.Parse(File.ReadAllText(Path.Combine(InstallDir, "package.json")));
            return doc.RootElement.ValueKind == JsonValueKind.Object
                && doc.RootElement.TryGetProperty("version", out var v) && v.ValueKind == JsonValueKind.String
                ? v.GetString()
                : null;
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or JsonException)
        {
            return null;
        }
    }
}

/// <summary>
/// <c>data/config.json</c>: what the app reads to boot (src/config.ts, <c>loadConfig</c>).
/// </summary>
/// <remarks>
/// Kept as the JSON values themselves, not typed fields, because the Node app spreads the file
/// over its defaults without checking types and passes some values on as they are
/// (<c>/api/app-config</c>). A typed read would answer differently for a hand-edited file.
/// </remarks>
internal sealed class AppConfig
{
    private readonly Dictionary<string, JsonElement> values;

    private AppConfig(Dictionary<string, JsonElement> values) => this.values = values;

    private static Dictionary<string, JsonElement> Defaults() => new()
    {
        ["profileName"] = JsonText.From("Local Profile"),
        ["port"] = JsonText.From(DefaultPort),
        ["openBrowser"] = JsonText.From(true),
        ["installRoots"] = JsonText.From(Array.Empty<string>()),
        ["discoveredRoots"] = JsonText.From(Array.Empty<string>()),
        ["searchedForInstalls"] = JsonText.From(false),
        ["language"] = JsonText.From(""),
        ["originalMetadata"] = JsonText.From(false),
        ["font"] = JsonText.From("nunito"),
        // Whether the page has looked for an installed Torus yet (#55). Every font list used to begin with
        // Torus, so where it is installed the page switches to it once, as it always showed, and leaves
        // the choice alone after that. Missing from an older config.json, so read as false there too.
        ["fontTorusChecked"] = JsonText.From(false),
        ["starRating"] = JsonText.From(false),
        // A score row's star rating as osu!'s badge and its beatmap's background (issue #38), and its judgements (issue #37).
        ["starRatingBadge"] = JsonText.From(false),
        ["judgements"] = JsonText.From(false),
        ["scoreBackgrounds"] = JsonText.From(false),
        // Mods only other clients have, shown where mods are picked even with none of them found, and the note saying so.
        ["otherClientMods"] = JsonText.From(false),
        ["otherClientModsNote"] = JsonText.From(true),
        // osu-web's tier colour on the global rank (issue #30), and where the B, C and D counts show (issue #31).
        // The tier colour, and Ranked Play with Daily Challenge, are off by default in the view osu! shows
        // first, and Country Ranking on; Show more details always shows them all.
        ["rankTiers"] = JsonText.From(false),
        ["showCountryRank"] = JsonText.From(true),
        // Where the global rank comes from: osu!'s data dumps, or osu! API v2 once it is connected.
        ["globalRankSource"] = JsonText.From("dumps"),
        ["showOnlineStats"] = JsonText.From(false),
        ["lowerGrades"] = JsonText.From("hover"),
        // The profile's section links kept at the top of the window as it scrolls (#57).
        ["stickySectionTabs"] = JsonText.From(false),
        // Tangy's tweaks (web/js/tweaks.js): osu!'s look, or Tangy's, and the tweaks changed by hand in it.
        ["tweaks"] = JsonText.From(new { look = "osu", changed = Array.Empty<string>() }),
        // me!'s own typeface: osu-web sets it in Inter whatever the page is in.
        ["aboutFont"] = JsonText.From("inter"),
        // Where Options -> Profiles opens; the compact card is the default.
        ["profileBehavior"] = JsonText.From("card"),
        ["ppCalcBehavior"] = JsonText.From("card"),
        ["backfillBehavior"] = JsonText.From("card"),
        ["filterBehavior"] = JsonText.From("card"),
        // How many decimals pp is shown with (issue #42): whole numbers, as osu! shows it, up to MaxPpDecimals.
        ["ppDecimals"] = JsonText.From(0),
        // A score row's beatmap background (issue #45): how dark, in percent, and how blurred, in pixels.
        ["scoreBackgroundDim"] = JsonText.From(DefaultScoreBackgroundDim),
        ["scoreBackgroundBlur"] = JsonText.From(0),
        // The beatmap's square cover between a score row's grade and its title (issue #46).
        ["scoreThumbnails"] = JsonText.From(false),
        ["country"] = JsonText.From(""),
        ["tagline"] = JsonText.From(""),
        ["checkForUpdates"] = JsonText.From(true),
        ["autoUpdate"] = JsonText.From(false),
        // Rank curves built from data.ppy.sh's newer dumps (Calc/RankRefresh.cs). Off, nothing is asked of it.
        ["updateRankEstimates"] = JsonText.From(true),
        // osu!stable read while it runs, as overlay tools do (Tracker/StableWatcher.cs). Off, nothing reads it.
        ["readStableMemory"] = JsonText.From(true),
        ["sharedFavorites"] = JsonText.From(true),
        ["ppSource"] = JsonText.From(""),
    };

    /// <summary>
    /// Keys older versions wrote that mean nothing now, dropped on load: <c>shareOnNetwork</c>
    /// opened the page to the network (never again), <c>backfill</c> was never honoured.
    /// </summary>
    private static readonly string[] RetiredKeys = ["shareOnNetwork", "backfill"];

    /// <summary>
    /// One reader or writer of config.json at a time in this process. Windows refuses to open a file
    /// another thread is writing ("being used by another process"), and two changes read and written
    /// back at once would lose one of them: a Settings slider saves at every step.
    /// </summary>
    private static readonly object FileGate = new();

    /// <summary>
    /// config.json read, changed and written back as one step, so no other change lands in between.
    /// A file that is there but cannot be read (held by another program) throws rather than being
    /// read as the defaults: written back, those would wipe every other setting in it.
    /// </summary>
    public static AppConfig Update(string dataDir, Action<AppConfig> change)
    {
        lock (FileGate)
        {
            var current = Read(dataDir, strict: true);
            change(current);
            current.Save(dataDir);
            return current;
        }
    }

    /// <summary>config.json over the defaults; the defaults alone when it is missing, unreadable or not JSON.</summary>
    public static AppConfig Load(string dataDir) => Read(dataDir, strict: false);

    private static AppConfig Read(string dataDir, bool strict)
    {
        var merged = Defaults();
        try
        {
            string text;
            lock (FileGate) text = File.ReadAllText(Path.Combine(dataDir, "config.json"));
            using var doc = JsonDocument.Parse(text);
            if (doc.RootElement.ValueKind == JsonValueKind.Object)
            {
                foreach (var property in doc.RootElement.EnumerateObject()) merged[property.Name] = property.Value.Clone();
            }
        }
        catch (Exception e) when (e is FileNotFoundException or DirectoryNotFoundException or JsonException)
        {
            /* first run, or not JSON: the defaults */
        }
        catch (Exception e) when (!strict && e is IOException or UnauthorizedAccessException)
        {
            /* unreadable for now: the defaults, to read by, never to write back */
        }
        foreach (var key in RetiredKeys) merged.Remove(key);
        return new AppConfig(merged);
    }

    /// <summary>
    /// What Reset settings keeps of config.json: what is not a setting on the page. The port and the
    /// first profile's name are only ever edited by hand, where osu! was found is the search's memory
    /// rather than a choice, and the country and tagline are profiles' own (<see cref="SettingsFallbacks"/>).
    /// </summary>
    private static readonly string[] KeptByReset = ["port", "profileName", "discoveredRoots", "searchedForInstalls", "country", "tagline"];

    /// <summary>Every setting in config.json back to its default: Reset settings (<see cref="AppReset"/>).</summary>
    public static void ResetToDefaults(string dataDir)
    {
        lock (FileGate)
        {
            var current = Load(dataDir);
            var reset = new AppConfig(Defaults());
            foreach (var key in KeptByReset)
            {
                if (current[key] is { } value) reset[key] = value;
            }
            reset.Save(dataDir);
        }
    }

    /// <summary>A value as stored, or null when the key is not there at all.</summary>
    public JsonElement? this[string key]
    {
        get => values.TryGetValue(key, out var value) ? value : null;
        set
        {
            if (value is { } v) values[key] = v;
            else values.Remove(key);
        }
    }

    /// <summary>
    /// Written back as <c>JSON.stringify(config, null, 2)</c> and a newline: every key, defaults
    /// included, in the order they were first set.
    /// </summary>
    public void Save(string dataDir)
    {
        Directory.CreateDirectory(dataDir);
        using var output = new MemoryStream();
        using (var writer = new Utf8JsonWriter(output, new JsonWriterOptions
        {
            Indented = true,
            IndentSize = 2,
            NewLine = "\n",
            Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
        }))
        {
            JsonSerializer.Serialize(writer, values, JsonText.Options);
        }
        lock (FileGate) File.WriteAllText(Path.Combine(dataDir, "config.json"), System.Text.Encoding.UTF8.GetString(output.ToArray()) + "\n");
    }

    /// <summary>A config list of text, as the Node app reads one: an array's strings.</summary>
    public List<string> Strings(string key) =>
        this[key] is { ValueKind: JsonValueKind.Array } list
            ? [.. list.EnumerateArray().Where(e => e.ValueKind == JsonValueKind.String).Select(e => e.GetString()!)]
            : [];

    /// <summary>
    /// Remember where osu! was found, so the next start goes there first, and that the search ran:
    /// <c>rememberDiscovery</c>. Written only when something changed.
    /// </summary>
    public void RememberDiscovery(Clients.DiscoveryResult discovery, string dataDir)
    {
        var discovered = discovery.Candidates.Where(c => c.Source != "configured").Select(c => c.Root).ToList();
        // `config.searchedForInstalls || discovery.searched`: the stored value itself when it is truthy.
        var current = this["searchedForInstalls"];
        var searched = Js.Truthy(current) ? current!.Value : JsonText.From(discovery.Searched);
        var searchedSame = Js.Truthy(current) || (!discovery.Searched && current is { ValueKind: JsonValueKind.False });
        var remembered = this["discoveredRoots"];
        var same = searchedSame && remembered is { ValueKind: JsonValueKind.Array } list && list.GetArrayLength() == discovered.Count
            && list.EnumerateArray().Select((e, i) => e.ValueKind == JsonValueKind.String && e.GetString() == discovered[i]).All(x => x);
        if (same) return;
        this["discoveredRoots"] = JsonText.From(discovered);
        this["searchedForInstalls"] = searched;
        Save(dataDir);
    }

    public string ProfileName => this["profileName"] is { } name ? Js.ToJsString(name) : "Local Profile";

    public const int DefaultPort = 7272;

    /// <summary>The port, as <c>server.listen</c> would take it.</summary>
    public int Port
    {
        get
        {
            var port = Js.ToNumber(this["port"]);
            return double.IsFinite(port) && port is >= 0 and <= 65535 && port == Math.Floor(port) ? (int)port : DefaultPort;
        }
    }

    /// <summary>The most decimals pp can be shown with: as many as osu!'s own API gives.</summary>
    public const int MaxPpDecimals = 3;

    /// <summary>A number of pp decimals, or null when <paramref name="value"/> is not a whole number from 0 to <see cref="MaxPpDecimals"/>.</summary>
    public static int? PpDecimals(JsonElement? value) => WholeNumber(value, MaxPpDecimals);

    /// <summary>How dark a score row's background starts, in percent: about as dark as rows were before it could be set.</summary>
    public const int DefaultScoreBackgroundDim = 60;

    /// <summary>The most a score row's background can be blurred, in pixels.</summary>
    public const int MaxScoreBackgroundBlur = 20;

    /// <summary>A background dim from 0 to 100 percent, or null when <paramref name="value"/> is not one.</summary>
    public static int? ScoreBackgroundDim(JsonElement? value) => WholeNumber(value, 100);

    /// <summary>A background blur from 0 to <see cref="MaxScoreBackgroundBlur"/> pixels, or null when <paramref name="value"/> is not one.</summary>
    public static int? ScoreBackgroundBlur(JsonElement? value) => WholeNumber(value, MaxScoreBackgroundBlur);

    /// <summary>Where the global rank comes from, <c>dumps</c> or <c>osu-api</c>, or null for anything else.</summary>
    public static string? GlobalRankSource(JsonElement? value) => Js.IsString(value, out var source) && source is "dumps" or "osu-api" ? source : null;

    /// <summary>me!'s typeface: Inter, the page's own (<c>page</c>), or one of its choices; null for anything else.</summary>
    public static string? AboutFont(JsonElement? value) =>
        Js.IsString(value, out var font) && font is "inter" or "page" or "nunito" or "torus" or "custom" ? font : null;

    /// <summary>
    /// A saved look, <c>osu</c> or <c>tangy</c>, and the ids changed in it; null for anything else. The
    /// ids are the page's (web/js/tweaks.js), which leaves out one it does not have.
    /// </summary>
    public static TweaksView? Tweaks(JsonElement? value)
    {
        if (!Js.IsString(Js.Get(value, "look"), out var look) || look is not ("osu" or "tangy")) return null;
        if (Js.Get(value, "changed") is not { ValueKind: JsonValueKind.Array } changed || changed.GetArrayLength() > 100) return null;
        var ids = new List<string>();
        foreach (var item in changed.EnumerateArray())
        {
            if (!Js.IsString(item, out var id) || id.Length is 0 or > 40 || !id.All(char.IsAsciiLetter)) return null;
            ids.Add(id);
        }
        return new TweaksView(look, ids);
    }

    private static int? WholeNumber(JsonElement? value, int max) =>
        value is { ValueKind: JsonValueKind.Number } number && number.TryGetInt32(out var n) && n >= 0 && n <= max ? n : null;

    /// <summary>What the page may read and change of the install: <c>appConfig.get()</c> in src/main.ts.</summary>
    public Dictionary<string, object?> PageView() => new()
    {
        ["openBrowser"] = this["openBrowser"],
        ["sharedFavorites"] = this["sharedFavorites"],
        ["language"] = this["language"],
        ["originalMetadata"] = this["originalMetadata"],
        // A hand-edited value that is none of them is Nunito, the default, and so is Custom with no file.
        ["font"] = Js.IsString(this["font"], out var font) && (font is "system" or "torus" || (font == "custom" && CustomFont.Url(this["customFont"]) is not null)) ? font : "nunito",
        // The font file chosen for Custom, and the name it had where it was chosen (CustomFont).
        ["customFont"] = CustomFont.Url(this["customFont"]),
        ["customFontName"] = CustomFont.Url(this["customFont"]) is not null && Js.IsString(this["customFontName"], out var fontName) ? fontName : null,
        ["customFontVariable"] = CustomFont.Url(this["customFont"]) is not null && this["customFontVariable"] is { ValueKind: JsonValueKind.True },
        ["fontTorusChecked"] = this["fontTorusChecked"] is { ValueKind: JsonValueKind.True },
        ["starRating"] = this["starRating"] is { ValueKind: JsonValueKind.True },
        ["starRatingBadge"] = this["starRatingBadge"] is { ValueKind: JsonValueKind.True },
        ["judgements"] = this["judgements"] is { ValueKind: JsonValueKind.True },
        ["scoreBackgrounds"] = this["scoreBackgrounds"] is { ValueKind: JsonValueKind.True },
        ["otherClientMods"] = this["otherClientMods"] is { ValueKind: JsonValueKind.True },
        ["otherClientModsNote"] = this["otherClientModsNote"] is not { ValueKind: JsonValueKind.False },
        // Off unless turned on; a hand-edited value that is not a switch is the default.
        ["rankTiers"] = this["rankTiers"] is { ValueKind: JsonValueKind.True },
        ["showCountryRank"] = this["showCountryRank"] is not { ValueKind: JsonValueKind.False },
        ["globalRankSource"] = GlobalRankSource(this["globalRankSource"]) ?? "dumps",
        ["showOnlineStats"] = this["showOnlineStats"] is { ValueKind: JsonValueKind.True },
        ["stickySectionTabs"] = this["stickySectionTabs"] is { ValueKind: JsonValueKind.True },
        ["tweaks"] = Tweaks(this["tweaks"]) ?? new TweaksView("osu", []),
        ["aboutFont"] = AboutFont(this["aboutFont"]) ?? "inter",
        ["profileBehavior"] = Js.IsString(this["profileBehavior"], out var profileBehavior) && profileBehavior == "settings" ? "settings" : "card",
        ["ppCalcBehavior"] = Js.IsString(this["ppCalcBehavior"], out var ppCalcBehavior) && ppCalcBehavior == "settings" ? "settings" : "card",
        ["backfillBehavior"] = Js.IsString(this["backfillBehavior"], out var backfillBehavior) && backfillBehavior == "settings" ? "settings" : "card",
        ["filterBehavior"] = Js.IsString(this["filterBehavior"], out var filterBehavior) && filterBehavior == "settings" ? "settings" : "card",
        ["lowerGrades"] = Js.IsString(this["lowerGrades"], out var lower) && lower is "off" or "always" ? lower : "hover",
        // A hand-edited value that is not a whole number from 0 to MaxPpDecimals is the default.
        ["ppDecimals"] = PpDecimals(this["ppDecimals"]) ?? 0,
        // The same for the background's dim and blur, and the thumbnails are off unless turned on.
        ["scoreBackgroundDim"] = ScoreBackgroundDim(this["scoreBackgroundDim"]) ?? DefaultScoreBackgroundDim,
        ["scoreBackgroundBlur"] = ScoreBackgroundBlur(this["scoreBackgroundBlur"]) ?? 0,
        ["scoreThumbnails"] = this["scoreThumbnails"] is { ValueKind: JsonValueKind.True },
        ["autoUpdate"] = this["autoUpdate"] is { ValueKind: JsonValueKind.True },
        ["updateRankEstimates"] = this["updateRankEstimates"] is not { ValueKind: JsonValueKind.False },
        ["readStableMemory"] = this["readStableMemory"] is not { ValueKind: JsonValueKind.False },
    };

    /// <summary>
    /// config.json's country and tagline: the fallback for a profile that has never edited them,
    /// not the value (<c>configFallbacks</c> in src/http/server.ts).
    /// </summary>
    public Dictionary<string, JsonElement> SettingsFallbacks()
    {
        var fallbacks = new Dictionary<string, JsonElement>();
        foreach (var key in new[] { "country", "tagline" })
        {
            if (this[key] is { } value) fallbacks[key] = value;
        }
        return fallbacks;
    }
}

/// <summary>Tangy's tweaks as config.json and the page have them.</summary>
internal sealed record TweaksView(string Look, List<string> Changed);
