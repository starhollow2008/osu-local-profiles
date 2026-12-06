using System.Globalization;
using System.Text.RegularExpressions;
using OsuLocalProfiles.Db;

namespace OsuLocalProfiles.Calc;

/// <summary>
/// The rank curves kept current by the app itself (docs/rank-self-update.md): when data.ppy.sh
/// has a newer dump, each mode played here gets a curve built from it, from a few MB of the dump
/// (<see cref="RankDump"/>, <see cref="RankCurve"/>), stored in the database and used from then on
/// (<see cref="Ranks.UseBuilt"/>). Behind <c>updateRankEstimates</c>, on by default; off, nothing is
/// asked of data.ppy.sh at all.
/// </summary>
internal sealed partial class RankRefresh(Database db, Func<bool> enabled, HttpClient http)
{
    private const string TableKey = "rankTable:";
    private const string HintKey = "rankHint:";
    private const string CheckedKey = "rankCheckedAt";

    /// <summary>At most one check a day.</summary>
    public const double CheckEveryMs = 24 * 60 * 60 * 1000;

    /// <summary>Dumps come about monthly: a curve younger than this has no newer one to look for.</summary>
    public const double FreshForMs = 25.0 * 24 * 60 * 60 * 1000;

    /// <summary>Each mode's stats table, under the name its dump gives it (<c>STATS_TABLE</c>).</summary>
    private static readonly string[] StatsTables = ["osu_user_stats", "osu_user_stats_taiko", "osu_user_stats_fruits", "osu_user_stats_mania"];

    private int running;

    [GeneratedRegex(@"(\d{4}_\d{2}_\d{2})_performance_osu_random_10000\.tar\.bz2")]
    private static partial Regex DumpName();

    /// <summary>The curves built on earlier runs, used again from the start.</summary>
    public static void LoadStored(Database db)
    {
        foreach (var (key, value) in db.All("SELECT key, value FROM kv WHERE key LIKE 'rankTable:%'", r => (r.GetString(0), r.GetString(1))))
        {
            var mode = Array.IndexOf(Ranks.ModeFiles, key[TableKey.Length..]);
            if (mode < 0) continue;
            using var json = new MemoryStream(System.Text.Encoding.UTF8.GetBytes(value));
            if (Ranks.Parse(json) is { } table) Ranks.UseBuilt(mode, table);
        }
    }

    /// <summary>The newest dump data.ppy.sh's index lists (<c>latestDump</c>), or null.</summary>
    public static string? LatestDump(string index) =>
        DumpName().Matches(index).Select(m => m.Groups[1].Value).Order(StringComparer.Ordinal).LastOrDefault();

    /// <summary>A dump's date, <c>2026_12_01</c>, in ms; NaN when it is not one.</summary>
    public static double DumpTime(string dump) =>
        DateTime.TryParseExact(dump, "yyyy_MM_dd", CultureInfo.InvariantCulture, DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal, out var at)
            ? new DateTimeOffset(at, TimeSpan.Zero).ToUnixTimeMilliseconds()
            : double.NaN;

    /// <summary>
    /// Whether to ask data.ppy.sh now: a day since the last time, and a curve in use for a mode played
    /// here old enough that a newer dump may be out.
    /// </summary>
    public static bool Due(double now, double? checkedAt, IEnumerable<string> dumpsInUse) =>
        (checkedAt is not { } last || now - last >= CheckEveryMs) && dumpsInUse.Any(d => !(now - DumpTime(d) < FreshForMs));

    /// <summary>The modes any profile has a score in.</summary>
    private List<int> PlayedModes() =>
        db.All("SELECT DISTINCT mode FROM scores", r => r.GetInt32(0)).Where(m => m is >= 0 and <= 3).Order().ToList();

    /// <summary>Check, and build what is out of date. Returns a line for the log, or null when nothing was due.</summary>
    public async Task<string?> RunIfDue(double now)
    {
        if (!enabled() || !db.Writable) return null;
        if (Interlocked.Exchange(ref running, 1) == 1) return null;
        try
        {
            var played = PlayedModes();
            var checkedAt = db.Get("SELECT value FROM kv WHERE key = ?", r => r.GetString(0), CheckedKey) is { } stamp ? Js.StringToNumber(stamp) : (double?)null;
            if (!Due(now, checkedAt, played.Select(m => Ranks.Table(m)?.Dump ?? ""))) return null;
            SetKv(CheckedKey, Js.NumberToString(now));

            var latest = LatestDump(await http.GetStringAsync("https://data.ppy.sh/")) ?? throw new InvalidOperationException("data.ppy.sh lists no performance dumps");
            var lines = new List<string>();
            foreach (var mode in played)
            {
                if (Ranks.Table(mode) is { } current && string.CompareOrdinal(current.Dump, latest) >= 0) continue;
                if (!enabled()) break;
                lines.Add(await Build(mode, latest));
            }
            return lines.Count == 0 ? null : $"rank curves from data.ppy.sh's {latest} dump: {string.Join(", ", lines)}";
        }
        finally
        {
            Interlocked.Exchange(ref running, 0);
        }
    }

    /// <summary>One mode's curve from a dump, checked, stored and put to use. Returns what it cost.</summary>
    private async Task<string> Build(int mode, string dump)
    {
        var name = Ranks.ModeFiles[mode];
        var hints = Hints(mode);
        string Url(string kind) => $"https://data.ppy.sh/{dump}_performance_{name}_{kind}_10000.tar.bz2";
        string Entry(string kind) => $"{dump}_performance_{name}_{kind}_10000/{StatsTables[mode]}.sql";

        var random = await RankDump.Table(http, Url("random"), Entry("random"), hints.Random);
        var top = await RankDump.Table(http, Url("top"), Entry("top"), hints.Top);
        var table = RankCurve.Table(name, dump, Url("random"), random.Sql, Url("top"), top.Sql,
            DateTime.UtcNow.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture));
        if (RankCurve.Problem(table, dump, Ranks.Table(mode)) is { } problem) throw new InvalidOperationException($"{name}: {problem}");

        db.Serialized(() => db.Transaction(() =>
        {
            SetKv(TableKey + name, JsonText.Stringify(table));
            SetKv(HintKey + name, JsonText.Stringify(new { random = random.Start, top = top.Start }));
        }));
        Ranks.UseBuilt(mode, table);
        return $"{name} ({(random.Downloaded + top.Downloaded) / 1048576.0:F1} MB)";
    }

    /// <summary>Where each table started last time, the first place to look this time.</summary>
    private (double? Random, double? Top) Hints(int mode)
    {
        var json = db.Get("SELECT value FROM kv WHERE key = ?", r => r.GetString(0), HintKey + Ranks.ModeFiles[mode]);
        if (json is null || !JsonText.TryParse(json, out var hint)) return (null, null);
        static double? Fraction(System.Text.Json.JsonElement? e) => e is { ValueKind: System.Text.Json.JsonValueKind.Number } n && n.GetDouble() is > 0 and < 1 and var f ? f : null;
        return (Fraction(Js.Get(hint, "random")), Fraction(Js.Get(hint, "top")));
    }

    private void SetKv(string key, string value) => db.Serialized(() =>
        db.Run("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, value));

    /// <summary>
    /// Look a few minutes after the start, so the app is up first, then every hour; a check is made
    /// only when <see cref="Due"/>. A failure is logged and tried again the next day.
    /// </summary>
    public IDisposable KeepChecking()
    {
        void Look()
        {
            _ = Task.Run(async () =>
            {
                try
                {
                    if (await RunIfDue(Js.Now()) is { } line) Console.WriteLine($"  {line}");
                }
                catch (Exception e) when (e is not OutOfMemoryException)
                {
                    Console.WriteLine($"  rank curves: could not update them ({e.Message}); trying again tomorrow");
                }
            });
        }
        return new Timer(_ => Look(), null, TimeSpan.FromMinutes(3), TimeSpan.FromHours(1));
    }
}
