using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Globalization;
using OsuLocalProfiles.Calc;
using OsuLocalProfiles.Db;

namespace OsuLocalProfiles.Settings;

/// <summary>
/// Per-profile settings, edited from the page: src/settings.ts. Stored one row per key in
/// <c>profile_settings</c>, as JSON, so an older database simply falls back to the default for
/// anything it has never stored. What each one means is written beside it in the TypeScript.
/// </summary>
/// <remarks>Properties are in the order of <c>DEFS</c>, which is the order the JSON is written in.</remarks>
internal sealed class ProfileSettings
{
    public string Country { get; set; } = "";
    public string Tagline { get; set; } = "";
    /// <summary>The team's name as edited here, empty for no team, or null to follow the linked account.</summary>
    public string? TeamName { get; set; }
    /// <summary>Whose the team icon is: empty for the linked account's, <c>uploaded</c>, or <c>removed</c>.</summary>
    public string TeamIcon { get; set; } = "";
    /// <summary>Locally editable public links shown beneath this profile's level bar.</summary>
    public Dictionary<string, string> ProfileLinks { get; set; } = new(StringComparer.Ordinal);
    /// <summary>Devices used to play, as selected in the local profile editor.</summary>
    public List<string>? ProfileDevices { get; set; }
    /// <summary>Preferred osu! ruleset, independent of the currently viewed ruleset.</summary>
    public int? ProfileDefaultMode { get; set; }
    /// <summary>
    /// The page's colour, as osu-web's <c>profile_hue</c>: a hue from 1 to 360 that the whole
    /// palette is built from, or null for osu!'s pink (333).
    /// </summary>
    public int? ProfileHue { get; set; }
    public bool IncludeUnrankedMods { get; set; } = true;
    public string UnrankedModPp { get; set; } = "as-played";
    public string AboutMe { get; set; } = "";
    public string ShowIncompleteInRecent { get; set; } = "collapse";
    public bool CountUnsubmittedAttempts { get; set; } = true;
    public bool ImportPlaysWhileClosed { get; set; }
    public bool ShowCountingNote { get; set; } = true;
    public int ShowMoreRows { get; set; } = 25;
    public bool ShowMoreAll { get; set; }
    public bool ShowFavoritesHint { get; set; } = true;
    public bool ShowStableNote { get; set; } = true;
    /// <summary>The medals section's note on plays from before maximum combos were recorded, until closed.</summary>
    public bool ShowFcUnknownNote { get; set; } = true;
    public string Scoring { get; set; } = "lazer";
    /// <summary>Whether the pp calculator starts with Classic on, for a player of osu!stable. Off by default.</summary>
    public bool PpCalcClassic { get; set; }
    public TrackingFilter TrackingFilter { get; set; } = TrackingFilter.Default();
    /// <summary>How the Scores view was last set up (roadmap 5.86).</summary>
    public ScoreListView ScoreList { get; set; } = ScoreListView.Default();
    public List<string> SectionOrder { get; set; } = [];
    public List<string> HiddenSections { get; set; } = [];
    public long LinkedUserId { get; set; }
    public string LinkedUsername { get; set; } = "";
    /// <summary>The public profile details used by the profile-links row, captured when the account is linked.</summary>
    public JsonElement? LinkedProfile { get; set; }
    public bool LinkedNamesKnown { get; set; }
    public List<string> LinkedPreviousNames { get; set; } = [];
    /// <summary>Previous usernames as edited here, or null to follow the linked account.</summary>
    public List<string>? PreviousUsernames { get; set; }
    public List<string> AccountNames { get; set; } = [];
    public List<string> OwnNames { get; set; } = [];
    /// <summary>Every status there is, by default, so no play is left out of pp for its beatmap until asked.</summary>
    public List<string> IncludeUnrankedMaps { get; set; } = [.. Status.UnrankedMapStatuses.Select(s => s.Name)];
}

internal static partial class SettingsStore
{
    /// <summary>
    /// The most rows one list may be asked for: the ceiling on <c>showMoreRows</c>, and what "All
    /// at once" asks for (MAX_PAGE_ROWS).
    /// </summary>
    public const int MaxPageRows = 10_000;

    /* -------------------------------------------------------------- cleaning */

    /// <summary>
    /// One line, one length. Control characters become spaces rather than being dropped, so pasted
    /// multi-line text keeps its word boundaries.
    /// </summary>
    internal static string CleanText(JsonElement? raw, int maxLength)
    {
        if (!Js.IsString(raw, out var text)) return "";
        var sb = new StringBuilder(text.Length);
        foreach (var c in text) sb.Append(c < 32 || c == 127 ? ' ' : c);
        return Js.Slice(Js.Trim(sb.ToString()), maxLength);
    }

    [GeneratedRegex(@"\n{3,}")]
    private static partial Regex BlankLines();

    /// <summary>Like <see cref="CleanText"/>, for paragraphs: newlines kept, CRLF made LF, blank runs collapsed.</summary>
    internal static string CleanMultiline(JsonElement? raw, int maxLength)
    {
        if (!Js.IsString(raw, out var text)) return "";
        var sb = new StringBuilder(text.Length);
        foreach (var c in text)
        {
            if (c == '\n') sb.Append(c);
            else if (c == '\r') continue;
            else sb.Append(c < 32 || c == 127 ? ' ' : c);
        }
        return Js.Slice(Js.Trim(BlankLines().Replace(sb.ToString(), "\n\n")), maxLength);
    }

    /// <summary>osu! usernames, each once whatever its case, at most 64 looked at.</summary>
    private static List<string> NameList(IEnumerable<JsonElement> items)
    {
        var seen = new HashSet<string>();
        var output = new List<string>();
        foreach (var value in items.Take(64))
        {
            var name = CleanText(value, 32);
            if (name.Length == 0 || !seen.Add(Js.ToLower(name))) continue;
            output.Add(name);
        }
        return output;
    }

    private static List<string> NameList(JsonElement? raw) =>
        Js.IsArray(raw) ? NameList(raw!.Value.EnumerateArray()) : [];

    [GeneratedRegex(@"^[a-z_]{1,32}\z")]
    private static partial Regex SectionId();

    /// <summary>Section ids, each once. Only shape is checked; the page reconciles against its own list.</summary>
    private static List<string> SectionIds(JsonElement? raw)
    {
        if (!Js.IsArray(raw)) return [];
        var seen = new HashSet<string>();
        var output = new List<string>();
        foreach (var value in raw!.Value.EnumerateArray())
        {
            if (value.ValueKind != JsonValueKind.String) continue;
            var id = value.GetString()!;
            if (SectionId().IsMatch(id) && seen.Add(id)) output.Add(id);
        }
        return output;
    }

    [GeneratedRegex(@"^[A-Z]{2}\z")]
    private static partial Regex CountryCode();

    /* ------------------------------------------------------------ definitions */

    /// <summary>A setting: how to clean any value into it, and how to read it back out.</summary>
    private sealed record Def(string Key, Action<ProfileSettings, JsonElement?> Coerce, Func<ProfileSettings, object?> Read);

    private static readonly Def[] Defs =
    [
        // Cleaned to more than two characters on purpose, so "USA" is rejected rather than
        // truncated to "US": a wrong country is worse than no country.
        new("country", (s, raw) =>
        {
            var entered = Js.ToUpper(CleanText(raw, 16));
            // UK is commonly entered, but GB is the ISO flag and osu! country code.
            var code = entered == "UK" ? "GB" : entered;
            s.Country = CountryCode().IsMatch(code) && CountryCodes.IsKnown(code) ? code : "";
        }, s => s.Country),
        new("tagline", (s, raw) => s.Tagline = CleanText(raw, 120), s => s.Tagline),
        new("teamName", (s, raw) => s.TeamName = raw is null or { ValueKind: JsonValueKind.Null } ? null : CleanText(raw, 64), s => s.TeamName),
        new("teamIcon", (s, raw) => s.TeamIcon = Js.IsString(raw, out var icon) && icon is "uploaded" or "removed" ? icon : "", s => s.TeamIcon),
        new("profileLinks", (s, raw) =>
        {
            var links = new Dictionary<string, string>(StringComparer.Ordinal);
            if (raw is { ValueKind: JsonValueKind.Object } obj)
            {
                // Only the fields edited are kept: a key left out follows the linked osu! account (or,
                // for joinDate, the day the profile was made), and an empty one hides the field.
                foreach (var key in new[] { "playstyle", "joinDate", "location", "interests", "occupation", "twitter", "discord", "website", "lastVisit", "posts", "comments", "followers", "mappingFollowers", "replaysWatched" })
                {
                    var value = Js.Get(obj, key);
                    if (value is null) continue;
                    // What osu! counts can only be hidden, never written.
                    if (key is "lastVisit" or "posts" or "comments" or "followers" or "mappingFollowers" or "replaysWatched")
                    {
                        if (Js.IsString(value, out var shown) && shown == "") links[key] = "";
                        continue;
                    }
                    if (key == "joinDate")
                    {
                        if (Js.IsString(value, out var date))
                        {
                            // An empty value explicitly hides an imported join date.
                            if (date == "" || DateOnly.TryParseExact(date, "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out _))
                                links[key] = date;
                        }
                        continue;
                    }
                    // An empty string stays: clearing a field osu! fills hides it, rather than
                    // letting osu!'s value come back.
                    links[key] = CleanText(value, key == "interests" ? 240 : 120);
                }
            }
            s.ProfileLinks = links;
        }, s => s.ProfileLinks),
        new("profileDevices", (s, raw) =>
        {
            var allowed = new HashSet<string>(["mouse", "keyboard", "tablet", "touch"], StringComparer.Ordinal);
            s.ProfileDevices = Js.IsArray(raw)
                ? [.. raw!.Value.EnumerateArray()
                    .Where(v => v.ValueKind == JsonValueKind.String)
                    .Select(v => v.GetString()!)
                    .Where(allowed.Contains)
                    .Distinct(StringComparer.Ordinal)]
                : null;
        }, s => s.ProfileDevices),
        new("profileDefaultMode", (s, raw) =>
        {
            var mode = raw is { ValueKind: JsonValueKind.Number } n ? Js.NumberOf(n) : double.NaN;
            s.ProfileDefaultMode = double.IsFinite(mode) && mode == Math.Floor(mode) && mode is >= 0 and <= 3 ? (int)mode : null;
        }, s => s.ProfileDefaultMode),
        // osu-web's slider runs 1-360 in whole degrees. Anything else, null included, is the default.
        new("profileHue", (s, raw) =>
        {
            var hue = raw is { ValueKind: JsonValueKind.Number } number ? Js.Round(Js.NumberOf(number)) : double.NaN;
            s.ProfileHue = hue is >= 1 and <= 360 ? (int)hue : null;
        }, s => s.ProfileHue),
        new("includeUnrankedMods", (s, raw) => s.IncludeUnrankedMods = Js.IsTrue(raw), s => s.IncludeUnrankedMods),
        new("unrankedModPp", (s, raw) =>
            s.UnrankedModPp = Js.IsString(raw, out var v) && v == "without-the-mod" ? "without-the-mod" : "as-played",
            s => s.UnrankedModPp),
        // osu!'s own me! pages run long, and an imported one should arrive whole.
        new("aboutMe", (s, raw) => s.AboutMe = CleanMultiline(raw, 60000), s => s.AboutMe),
        new("showIncompleteInRecent", (s, raw) =>
            s.ShowIncompleteInRecent = Js.IsString(raw, out var v) && v is "yes" or "no" ? v : "collapse",
            s => s.ShowIncompleteInRecent),
        new("countUnsubmittedAttempts", (s, raw) => s.CountUnsubmittedAttempts = Js.NotFalse(raw), s => s.CountUnsubmittedAttempts),
        new("importPlaysWhileClosed", (s, raw) => s.ImportPlaysWhileClosed = Js.IsTrue(raw), s => s.ImportPlaysWhileClosed),
        new("showCountingNote", (s, raw) => s.ShowCountingNote = Js.NotFalse(raw), s => s.ShowCountingNote),
        // A whole number of rows; anything else (empty, zero, text) is the default again.
        new("showMoreRows", (s, raw) =>
        {
            var n = raw is { ValueKind: JsonValueKind.Number } number
                ? Js.NumberOf(number)
                : Js.StringToNumber(Js.Trim(raw is null || raw.Value.ValueKind == JsonValueKind.Null ? "" : Js.ToJsString(raw.Value)));
            s.ShowMoreRows = double.IsFinite(n) && n >= 1 ? (int)Math.Min(Math.Floor(n), MaxPageRows) : 25;
        }, s => s.ShowMoreRows),
        new("showMoreAll", (s, raw) => s.ShowMoreAll = Js.IsTrue(raw), s => s.ShowMoreAll),
        new("showFavoritesHint", (s, raw) => s.ShowFavoritesHint = Js.NotFalse(raw), s => s.ShowFavoritesHint),
        new("showStableNote", (s, raw) => s.ShowStableNote = Js.NotFalse(raw), s => s.ShowStableNote),
        new("showFcUnknownNote", (s, raw) => s.ShowFcUnknownNote = Js.NotFalse(raw), s => s.ShowFcUnknownNote),
        new("scoring", (s, raw) => s.Scoring = Js.IsString(raw, out var v) && v == "classic" ? "classic" : "lazer", s => s.Scoring),
        new("ppCalcClassic", (s, raw) => s.PpCalcClassic = Js.IsTrue(raw), s => s.PpCalcClassic),
        new("trackingFilter", (s, raw) => s.TrackingFilter = TrackingFilter.Coerce(raw), s => s.TrackingFilter),
        new("scoreList", (s, raw) => s.ScoreList = ScoreListView.Coerce(raw), s => s.ScoreList),
        new("sectionOrder", (s, raw) => s.SectionOrder = SectionIds(raw), s => s.SectionOrder),
        new("hiddenSections", (s, raw) => s.HiddenSections = SectionIds(raw), s => s.HiddenSections),
        new("linkedUserId", (s, raw) =>
        {
            var id = Math.Floor(Js.ToNumber(raw));
            // Saturated past long's range, where JavaScript would keep an imprecise double.
            s.LinkedUserId = double.IsFinite(id) && id > 0 ? (id >= long.MaxValue ? long.MaxValue : (long)id) : 0;
        }, s => s.LinkedUserId),
        new("linkedUsername", (s, raw) => s.LinkedUsername = CleanText(raw, 32), s => s.LinkedUsername),
        new("linkedProfile", (s, raw) => s.LinkedProfile = raw is { ValueKind: JsonValueKind.Object } obj ? obj.Clone() : null, s => s.LinkedProfile),
        new("linkedNamesKnown", (s, raw) => s.LinkedNamesKnown = raw is { ValueKind: JsonValueKind.True }, s => s.LinkedNamesKnown),
        new("linkedPreviousNames", (s, raw) => s.LinkedPreviousNames = NameList(raw), s => s.LinkedPreviousNames),
        new("previousUsernames", (s, raw) => s.PreviousUsernames = raw is null or { ValueKind: JsonValueKind.Null }
            ? null
            : Js.IsString(raw, out var text)
                ? NameList(text.Split(',').Select(JsonText.From))
                : NameList(raw), s => s.PreviousUsernames),
        new("accountNames", (s, raw) => s.AccountNames = NameList(raw), s => s.AccountNames),
        // A list from the page, or the box's text as typed.
        new("ownNames", (s, raw) => s.OwnNames = Js.IsString(raw, out var text)
            ? NameList(text.Split(',').Select(JsonText.From))
            : NameList(raw), s => s.OwnNames),
        // Filtered against the known set and de-duplicated, so a list written by a different
        // version cannot widen what counts.
        new("includeUnrankedMaps", (s, raw) =>
        {
            if (!Js.IsArray(raw))
            {
                s.IncludeUnrankedMaps = [];
                return;
            }
            var seen = new HashSet<string>();
            s.IncludeUnrankedMaps = [.. raw!.Value.EnumerateArray()
                .Where(e => e.ValueKind == JsonValueKind.String)
                .Select(e => e.GetString()!)
                .Where(name => Status.UnrankedMapStatus(name) is not null && seen.Add(name))];
        }, s => s.IncludeUnrankedMaps),
    ];

    private static readonly Dictionary<string, Def> ByKey = Defs.ToDictionary(d => d.Key);

    public static IEnumerable<string> Keys => Defs.Select(d => d.Key);

    /// <summary>
    /// The rows that are who a profile is rather than a setting, which Reset settings keeps: its
    /// country, tagline, profile links and preferences, colour and me!, and the osu! account and
    /// names it is linked to.
    /// </summary>
    public static readonly string[] IdentityKeys =
        ["country", "tagline", "teamName", "teamIcon", "profileLinks", "profileDevices", "profileDefaultMode", "profileHue", "aboutMe", "linkedUserId", "linkedUsername", "linkedProfile", "linkedNamesKnown", "linkedPreviousNames", "previousUsernames", "accountNames", "ownNames"];

    public static ProfileSettings Defaults() => new();

    /// <summary>
    /// Every setting for a profile, defaults filling in whatever has never been stored.
    /// <paramref name="fallbacks"/> stand in for keys with no stored row: config.json's country
    /// and tagline, for a profile that has never edited them. A stored value always wins,
    /// including an empty one, so "clear my country" sticks.
    /// </summary>
    public static ProfileSettings Get(Database db, long profileId, IReadOnlyDictionary<string, JsonElement>? fallbacks = null)
    {
        var settings = Defaults();
        if (fallbacks is not null)
        {
            foreach (var def in Defs)
            {
                if (fallbacks.TryGetValue(def.Key, out var fallback)) def.Coerce(settings, fallback);
            }
        }

        var rows = db.All("SELECT key, value FROM profile_settings WHERE profile_id = ?",
            r => (Key: r.GetString(0), Value: r.GetString(1)), profileId);
        foreach (var (key, value) in rows)
        {
            if (!ByKey.TryGetValue(key, out var def)) continue; // written by a different version
            // A corrupt row falls back to the default rather than breaking the page.
            if (!JsonText.TryParse(value, out var parsed)) continue;
            def.Coerce(settings, parsed);
        }
        return settings;
    }

    /// <summary>
    /// Apply a partial update and return the whole set. Unknown keys are ignored, so a page left
    /// open across an upgrade cannot fail its save on a key that has since gone.
    /// </summary>
    public static ProfileSettings Update(Database db, long profileId, JsonElement patch,
        IReadOnlyDictionary<string, JsonElement>? fallbacks = null)
    {
        db.Transaction(() =>
        {
            foreach (var def in Defs)
            {
                var value = Js.Get(patch, def.Key);
                if (value is null) continue;
                var cleaned = new ProfileSettings();
                def.Coerce(cleaned, value);
                db.Run("""
                    INSERT INTO profile_settings (profile_id, key, value) VALUES (?, ?, ?)
                      ON CONFLICT(profile_id, key) DO UPDATE SET value = excluded.value
                    """, profileId, def.Key, JsonText.Stringify(def.Read(cleaned)));
            }
        });
        return Get(db, profileId, fallbacks);
    }
}
