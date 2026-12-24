using System.Collections.Concurrent;
using System.Text.Json;
using OsuLocalProfiles.Clients;
using OsuLocalProfiles.Db;
using OsuLocalProfiles.Settings;

namespace OsuLocalProfiles.Calc;

/// <summary>The country rank as the page shows it: the rank, or why there is none (<c>countryRank.*</c>).</summary>
/// <param name="Reason">connect, country, refused, pending, beyond, unavailable; null with a rank, or with no pp.</param>
internal sealed record CountryRankView(long? Rank, string Country, string? Reason);

/// <summary>What the online rankings say of a profile in one ruleset.</summary>
internal sealed record OnlineRankView(long? Global, CountryRankView Country);

/// <summary>
/// Where a profile's pp places on osu!'s own performance rankings, read through osu! API v2 once the
/// player connects it (<see cref="OsuApi"/>). Each list stops at 10,000 players.
/// </summary>
/// <remarks>
/// Asked in the background when the profile's pp or country changed, or the answer is a day old, and
/// kept in <c>kv</c>, one row for each profile and ruleset, so the page never waits and shows the last
/// answer offline. A list's pages are kept an hour, so the next play usually asks nothing. After a
/// failure nothing is asked for five minutes, doubling up to an hour.
/// </remarks>
internal sealed class OnlineRanks(Database db, OsuApi api, Action updated)
{
    /// <summary>osu!'s cap on every ranking, and its page length.</summary>
    internal const int ListLimit = 10_000;
    private const int PageLength = 50;
    private const double FreshMs = 24 * 60 * 60_000;
    private const double PageFreshMs = 60 * 60_000;
    private const double FirstRetryMs = 5 * 60_000;
    private const double MaxRetryMs = 60 * 60_000;
    /// <summary>How near a linked account's pp must be to the profile's for its rank to be the profile's.</summary>
    private const double SamePp = 0.5;
    private const string Key = "onlineRank:";

    /// <summary>osu!'s names for the rulesets, which are not the rank tables' (<c>catch</c>).</summary>
    private static readonly string[] Rulesets = ["osu", "taiko", "fruits", "mania"];

    internal sealed record Stored(double Pp, string Country, long LinkedUserId, long? CountryRank, long? Global, bool WithGlobal, double At);

    private sealed record Player(double Pp, long? GlobalRank);
    private sealed record Page(List<Player> Players, int Total, double At);

    /// <summary>A place in a list: its rank, and the players either side of it.</summary>
    private sealed record Place(long Rank, Player? Above, Player? Below);

    private readonly ConcurrentDictionary<string, Page> pages = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, Task> asking = new(StringComparer.Ordinal);
    private readonly object failureGate = new();
    private double retryAt;
    private double retryMs = FirstRetryMs;
    private int generation = api.Generation;

    /// <summary>What is known now, asking osu! in the background when that is missing or old.</summary>
    /// <param name="withGlobal">Whether the global rank comes from osu! too (Settings, Global ranking source).</param>
    public OnlineRankView View(long profileId, int mode, double pp, string country, long linkedUserId, bool withGlobal)
    {
        var code = CountryCodes.IsKnown(country) ? country.ToUpperInvariant() : "";
        if (!api.Connected) return new OnlineRankView(null, new CountryRankView(null, code, "connect"));
        if (mode is < 0 or > 3 || !double.IsFinite(pp) || pp <= 0) return new OnlineRankView(null, new CountryRankView(null, code, null));

        var key = $"{Key}{profileId}:{mode}";
        var stored = Read(key);
        var samePp = stored is not null && Math.Abs(stored.Pp - pp) < 0.005;
        var current = samePp && stored!.Country == code
            && stored.LinkedUserId == linkedUserId && (stored.WithGlobal || !withGlobal) && Js.Now() - stored.At < FreshMs;
        var waiting = false;
        if (!current && (code != "" || withGlobal) && !api.Refused && MayAsk())
        {
            waiting = true;
            Ask(key, mode, pp, code, linkedUserId, withGlobal);
        }

        var known = stored?.Country == code ? stored : null;
        var reason = known?.CountryRank is not null ? null
            : code == "" ? "country"
            : api.Refused ? "refused"
            : waiting ? "pending"
            : known is not null ? "beyond"
            : "unavailable";
        // With no answer on its way for a new pp, the app's own estimate is nearer than the last answer.
        return new OnlineRankView(withGlobal && (samePp || waiting) ? stored?.Global : null, new CountryRankView(known?.CountryRank, code, reason));
    }

    /// <summary>Every question asked so far answered, for a test.</summary>
    internal Task Settled() => Task.WhenAll(asking.Values);

    private bool MayAsk()
    {
        lock (failureGate)
        {
            // Connected again: a wait earned by the old ID and secret is over.
            if (generation != api.Generation)
            {
                generation = api.Generation;
                (retryAt, retryMs) = (0, FirstRetryMs);
            }
            return Js.Now() >= retryAt;
        }
    }

    private void Ask(string key, int mode, double pp, string country, long linkedUserId, bool withGlobal)
    {
        var turn = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        if (!asking.TryAdd(key, turn.Task)) return;
        _ = Task.Run(async () =>
        {
            var answered = false;
            try
            {
                var asked = api.Generation;
                var found = await Find(mode, pp, country, linkedUserId, withGlobal);
                lock (failureGate) (retryAt, retryMs) = (0, FirstRetryMs);
                // Disconnected while it was being asked: not kept.
                if (asked == api.Generation && db.Writable)
                {
                    db.Serialized(() => db.Run("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                        key, JsonText.Stringify(found)));
                    answered = true;
                }
            }
            catch (Exception e) when (e is not OutOfMemoryException)
            {
                lock (failureGate)
                {
                    retryAt = Js.Now() + retryMs;
                    retryMs = Math.Min(MaxRetryMs, retryMs * 2);
                }
                Console.WriteLine($"  osu! API ranking: {e.Message}");
                // The page says why there is no rank.
                answered = true;
            }
            finally
            {
                asking.TryRemove(key, out _);
                turn.TrySetResult();
            }
            if (answered) updated();
        });
    }

    private Stored? Read(string key)
    {
        var raw = db.Get("SELECT value FROM kv WHERE key = ?", r => r.GetString(0), key);
        if (raw is null) return null;
        try
        {
            return JsonSerializer.Deserialize<Stored>(raw, JsonText.Options);
        }
        catch (JsonException)
        {
            return null;
        }
    }

    internal async Task<Stored> Find(int mode, double pp, string country, long linkedUserId, bool withGlobal)
    {
        var place = country == "" ? null : await Locate(mode, country, pp, null);
        long? global = null;
        if (withGlobal)
        {
            // Where the app's own estimate says to look: the global list only when pp may be on it.
            var estimate = Ranks.Estimate(pp, mode)?.Rank;
            if (estimate is null or <= ListLimit * 3 / 2)
            {
                global = (await Locate(mode, "", pp, estimate is { } r ? (int)((r - 1) / PageLength) + 1 : null))?.Rank;
            }
            // Past it, between the global ranks of the players beside this pp in the country's list.
            if (global is null && place is { Above: { GlobalRank: { } above } better, Below: { GlobalRank: { } below } worse })
            {
                var share = better.Pp > worse.Pp ? (better.Pp - pp) / (better.Pp - worse.Pp) : 0;
                global = Math.Max(ListLimit + 1, (long)Math.Round(above + (below - above) * share));
            }
        }
        var countryRank = place?.Rank;
        // Past the country's list, a linked account at the same pp has the rank osu! gives it.
        if (countryRank is null && country != "" && linkedUserId > 0) countryRank = await AccountRank(linkedUserId, mode, country, pp);
        return new Stored(pp, country, linkedUserId, countryRank, global, withGlobal, Js.Now());
    }

    private async Task<long?> AccountRank(long userId, int mode, string country, double pp)
    {
        var user = await api.Get($"/api/v2/users/{userId}/{Rulesets[mode]}?key=id");
        if (!Js.IsString(Js.Get(user, "country_code"), out var code) || !code.Equals(country, StringComparison.OrdinalIgnoreCase)) return null;
        if (Js.Get(user, "statistics") is not { ValueKind: JsonValueKind.Object } statistics) return null;
        if (Js.Get(statistics, "pp") is not { ValueKind: JsonValueKind.Number } theirs || Math.Abs(Js.NumberOf(theirs) - pp) > SamePp) return null;
        return Js.Get(statistics, "country_rank") is { ValueKind: JsonValueKind.Number } rank ? (long)Js.NumberOf(rank) : null;
    }

    /// <summary>
    /// The place <paramref name="pp"/> would take in a list, or null when that is past where osu! cuts
    /// it off. A binary search over its pages, starting at <paramref name="guess"/>.
    /// </summary>
    private async Task<Place?> Locate(int mode, string country, double pp, int? guess)
    {
        int low = 1, high = ListLimit / PageLength, total = ListLimit;
        long after = 0;
        Player? above = null, below = null;
        while (low <= high)
        {
            var number = Math.Clamp(guess ?? (low + high) / 2, low, high);
            guess = null;
            var page = await ReadPage(mode, country, number);
            total = page.Total;
            high = Math.Min(high, Math.Max(1, (total + PageLength - 1) / PageLength));
            if (page.Players.Count == 0)
            {
                high = number - 1;
                continue;
            }
            var before = (long)(number - 1) * PageLength;
            // The first player this pp matches or beats, whose place it would take.
            var index = page.Players.FindIndex(p => p.Pp <= pp);
            if (index < 0)
            {
                above = page.Players[^1];
                after = before + page.Players.Count;
                low = number + 1;
                continue;
            }
            below = page.Players[index];
            if (index > 0) return new Place(before + index + 1, page.Players[index - 1], below);
            high = number - 1;
            if (number == 1) return new Place(1, null, below);
        }
        // Between two pages, or below everyone in a list short enough to be whole.
        return below is not null || total < ListLimit ? new Place(after + 1, above, below) : null;
    }

    private async Task<Page> ReadPage(int mode, string country, int number)
    {
        var key = $"{mode}:{country}:{number}";
        if (pages.TryGetValue(key, out var kept) && Js.Now() - kept.At < PageFreshMs) return kept;
        var answer = await api.Get($"/api/v2/rankings/{Rulesets[mode]}/performance?cursor%5Bpage%5D={number}{(country == "" ? "" : $"&country={country}")}");
        if (Js.Get(answer, "ranking") is not { ValueKind: JsonValueKind.Array } rows) throw new InvalidOperationException("osu! sent no ranking");
        var players = new List<Player>();
        foreach (var row in rows.EnumerateArray())
        {
            if (Js.Get(row, "pp") is not { ValueKind: JsonValueKind.Number } rowPp) continue;
            players.Add(new Player(Js.NumberOf(rowPp), Js.Get(row, "global_rank") is { ValueKind: JsonValueKind.Number } rank ? (long)Js.NumberOf(rank) : null));
        }
        var page = new Page(players, Js.Get(answer, "total") is { ValueKind: JsonValueKind.Number } count ? (int)Js.NumberOf(count) : ListLimit, Js.Now());
        pages[key] = page;
        return page;
    }
}
