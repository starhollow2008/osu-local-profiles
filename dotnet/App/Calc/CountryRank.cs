using System.Collections.Concurrent;
using System.Text.Json;
using OsuLocalProfiles.Db;

namespace OsuLocalProfiles.Calc;

/// <summary>A country's pp-to-rank curve built from osu!world's regional leaderboards (osu!standard).</summary>
internal sealed record CountryRankTable(
    string Country,
    double FetchedAt,
    int Sampled,
    double CountryCount,
    double WorldCount,
    double LowestGlobalRank,
    double[][] Points);

/// <summary>The estimated country rank for a profile's pp, and the sample it came from.</summary>
internal sealed record CountryRankEstimate(long Rank, string Country, int Sampled, double CountryCount, string Source);

/// <summary>
/// Estimates osu!standard country rankings from osu!world's API (<c>https://osuworld.octo.moe/api</c>).
/// Cached per country in <c>kv</c> (<c>countryRank:{CC}</c>) for 24 hours; refreshes run in the
/// background so <c>/api/profile</c> stays fast and offline-safe.
/// </summary>
internal static class CountryRanks
{
    private const string KvPrefix = "countryRank2:";
    private const string DailyKvPrefix = "globalRankDaily:";
    private const double FreshForMs = 24 * 60 * 60 * 1000;
    private const double EmptyFreshForMs = 7 * 24 * 60 * 60 * 1000;
    private const int PageBudget = 36;
    private const int MaxPoints = 200;

    private sealed record DailyEstimate(long Rank, double FetchedAt);

    private static readonly ConcurrentDictionary<string, CountryRankTable> Cache = new(StringComparer.Ordinal);
    private static readonly ConcurrentDictionary<string, DailyEstimate> DailyCache = new(StringComparer.Ordinal);
    private static readonly ConcurrentDictionary<string, byte> InFlight = new(StringComparer.Ordinal);
    private static readonly HttpClient Http = CreateHttp();

    private static HttpClient CreateHttp()
    {
        var client = new HttpClient { Timeout = TimeSpan.FromSeconds(15) };
        client.DefaultRequestHeaders.UserAgent.ParseAdd("osu-local-profiles");
        return client;
    }

    /// <summary>
    /// Estimate the country rank for <paramref name="pp"/> in <paramref name="country"/> (osu!standard only)
    /// using osu!world's API. Returns the cached estimate if available, and triggers a background refresh
    /// when missing or stale.
    /// </summary>
    public static CountryRankEstimate? Estimate(
        Database db,
        string? country,
        double pp,
        double mode,
        Action? onUpdated = null,
        bool allowFetch = true)
    {
        if (mode != 0 || string.IsNullOrWhiteSpace(country) || !double.IsFinite(pp) || pp <= 0) return null;
        var code = country.Trim().ToUpperInvariant();
        if (code.Length != 2) return null;

        var table = GetStored(db, code);
        var now = Js.Now();
        var stale = table is null || now - table.FetchedAt >= (table.Points.Length == 0 ? EmptyFreshForMs : FreshForMs);
        if (stale && allowFetch)
            ScheduleRefresh(db, code, onUpdated);

        if (table is null || table.Points.Length < 2)
            return null;

        long? rank = null;
        if (pp < table.Points[0][0] && table.LowestGlobalRank > 0 && Ranks.Estimate(pp, 0) is { } globalEst)
        {
            var scaled = table.Points[0][1] * (globalEst.Rank / table.LowestGlobalRank);
            rank = (long)Math.Max(1, Js.Round(scaled));
        }
        else
        {
            rank = Ranks.Interpolate(table.Points, pp);
        }

        return rank is { } r ? new CountryRankEstimate(r, code, table.Sampled, table.CountryCount, "osu!world") : null;
    }

    /// <summary>Estimate global rank from osu!daily's API, cached per (mode, roundedPp) for 24 hours.</summary>
    public static RankEstimate? EstimateGlobalOsuDaily(
        Database db,
        double pp,
        double mode,
        string? apiKey,
        Action? onUpdated = null,
        bool allowFetch = true)
    {
        if (mode is not (0 or 1 or 2 or 3) || !double.IsFinite(pp) || pp <= 0 || string.IsNullOrWhiteSpace(apiKey))
            return null;
        var m = (int)mode;
        var roundedPp = Math.Round(pp);
        var cacheKey = $"{m}:{roundedPp}";
        var stored = GetStoredDaily(db, cacheKey);
        var now = Js.Now();
        if ((stored is null || now - stored.FetchedAt >= FreshForMs) && allowFetch)
            ScheduleDailyRefresh(db, cacheKey, roundedPp, m, apiKey.Trim(), onUpdated);

        return stored is { Rank: > 0 } ? new RankEstimate(stored.Rank, "osu!daily") : null;
    }

    private static DailyEstimate? GetStoredDaily(Database db, string cacheKey)
    {
        if (DailyCache.TryGetValue(cacheKey, out var mem)) return mem;
        var raw = db.Get("SELECT value FROM kv WHERE key = ?", r => r.GetString(0), DailyKvPrefix + cacheKey);
        if (raw is null) return null;
        try
        {
            var parsed = JsonSerializer.Deserialize<DailyEstimate>(raw, JsonText.Options);
            if (parsed is not null) DailyCache[cacheKey] = parsed;
            return parsed;
        }
        catch (JsonException)
        {
            return null;
        }
    }

    private static void ScheduleDailyRefresh(Database db, string cacheKey, double pp, int mode, string apiKey, Action? onUpdated)
    {
        var flightKey = "daily:" + cacheKey;
        if (!InFlight.TryAdd(flightKey, 0)) return;
        _ = Task.Run(async () =>
        {
            try
            {
                var url = $"https://osudaily.net/api/pp.php?k={Uri.EscapeDataString(apiKey)}&t=pp&v={pp.ToString(System.Globalization.CultureInfo.InvariantCulture)}&m={mode}";
                var json = await GetJsonAsync(url);
                if (json is { ValueKind: JsonValueKind.Object } obj &&
                    Js.Get(obj, "rank") is { ValueKind: JsonValueKind.Number } rankEl)
                {
                    var rank = (long)Math.Max(1, Js.Round(Js.NumberOf(rankEl)));
                    var entry = new DailyEstimate(rank, Js.Now());
                    DailyCache[cacheKey] = entry;
                    if (db.Writable)
                    {
                        var text = JsonText.Stringify(entry);
                        db.Serialized(() => db.Run(
                            "INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                            DailyKvPrefix + cacheKey, text));
                    }
                    onUpdated?.Invoke();
                }
            }
            catch
            {
                // Offline or osu!daily unreachable: keep cached value and retry later.
            }
            finally
            {
                InFlight.TryRemove(flightKey, out _);
            }
        });
    }

    private static CountryRankTable? GetStored(Database db, string code)
    {
        if (Cache.TryGetValue(code, out var mem)) return mem;
        var raw = db.Get("SELECT value FROM kv WHERE key = ?", r => r.GetString(0), KvPrefix + code);
        if (raw is null) return null;
        try
        {
            var parsed = JsonSerializer.Deserialize<CountryRankTable>(raw, JsonText.Options);
            if (parsed is not null) Cache[code] = parsed;
            return parsed;
        }
        catch (JsonException)
        {
            return null;
        }
    }

    private static void ScheduleRefresh(Database db, string code, Action? onUpdated)
    {
        if (!InFlight.TryAdd(code, 0)) return;
        _ = Task.Run(async () =>
        {
            try
            {
                var table = await FetchCountryTableAsync(code);
                if (table is not null)
                {
                    Cache[code] = table;
                    if (db.Writable)
                    {
                        var json = JsonText.Stringify(table);
                        db.Serialized(() => db.Run(
                            "INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                            KvPrefix + code, json));
                    }
                    onUpdated?.Invoke();
                }
            }
            catch
            {
                // Offline or osu!world unreachable: keep whatever was cached and try again on the next load.
            }
            finally
            {
                InFlight.TryRemove(code, out _);
            }
        });
    }

    internal static async Task<CountryRankTable?> FetchCountryTableAsync(string code)
    {
        var countriesJson = await GetJsonAsync("https://osuworld.octo.moe/api/countries");
        if (countriesJson is not { ValueKind: JsonValueKind.Array } countries) return null;

        double countryCount = 0;
        double worldCount = 0;
        foreach (var item in countries.EnumerateArray())
        {
            var id = Js.Get(item, "id") is { ValueKind: JsonValueKind.String } s ? s.GetString() : null;
            var count = Js.Get(item, "count") is { ValueKind: JsonValueKind.Number } n ? Js.NumberOf(n) : 0;
            if (double.IsFinite(count) && count > 0) worldCount += count;
            if (string.Equals(id, code, StringComparison.OrdinalIgnoreCase)) countryCount = count;
        }

        if (countryCount <= 0)
        {
            return new CountryRankTable(code, Js.Now(), 0, 0, worldCount, 0, []);
        }

        var regionsJson = await GetJsonAsync($"https://osuworld.octo.moe/api/{code}/regions");
        if (regionsJson is not { ValueKind: JsonValueKind.Array } regionsArr) return null;

        var regions = new List<(string Id, double Users)>();
        foreach (var r in regionsArr.EnumerateArray())
        {
            var id = Js.Get(r, "id") is { ValueKind: JsonValueKind.String } s ? s.GetString() : null;
            var users = Js.Get(r, "users") is { ValueKind: JsonValueKind.Number } n ? Js.NumberOf(n) : 0;
            if (!string.IsNullOrEmpty(id) && users > 0) regions.Add((id, users));
        }
        if (regions.Count == 0)
        {
            return new CountryRankTable(code, Js.Now(), 0, countryCount, worldCount, 0, []);
        }

        // Allocate the page budget proportionally to each region's user count, keeping the largest regions first.
        regions.Sort((a, b) => b.Users.CompareTo(a.Users));
        var totalUsers = regions.Sum(r => r.Users);
        var sampledById = new Dictionary<long, (double Pp, double GlobalRank, double Weight)>();
        var gapEntries = new List<(double Pp, double GlobalRank, double Weight)>();

        var allocations = new List<(string Id, int Budget)>();
        var remaining = PageBudget;
        foreach (var (id, users) in regions)
        {
            if (remaining <= 0) break;
            var share = Math.Max(1, (int)Math.Round(PageBudget * (users / totalUsers)));
            var alloc = Math.Min(remaining, share);
            allocations.Add((id, alloc));
            remaining -= alloc;
        }

        foreach (var (regionId, budget) in allocations)
        {
            var first = await GetJsonAsync($"https://osuworld.octo.moe/api/{code}/{Uri.EscapeDataString(regionId)}/top/osu?page=1");
            if (first is not { ValueKind: JsonValueKind.Object } firstObj) continue;

            var totalPages = Js.Get(firstObj, "pages") is { ValueKind: JsonValueKind.Number } p ? (int)Math.Max(1, Js.NumberOf(p)) : 1;
            var pagesToFetch = PickPages(totalPages, budget);

            var pagePlayers = new List<(int Page, List<(long Id, double Pp, double GlobalRank)> Rows)>
            {
                (1, ParsePage(firstObj))
            };
            foreach (var page in pagesToFetch)
            {
                if (page == 1) continue;
                var pageJson = await GetJsonAsync($"https://osuworld.octo.moe/api/{code}/{Uri.EscapeDataString(regionId)}/top/osu?page={page}");
                if (pageJson is { ValueKind: JsonValueKind.Object } pageObj)
                    pagePlayers.Add((page, ParsePage(pageObj)));
            }

            // Page 1 players are exact (weight 1 each). Any unfetched pages between p_i and p_{i+1}
            // represent (p_{i+1} - p_i - 1) * 10 players with pp between the two pages.
            for (var i = 0; i < pagePlayers.Count; i++)
            {
                var (page, rows) = pagePlayers[i];
                foreach (var (id, pp, rank) in rows)
                {
                    if (!sampledById.ContainsKey(id))
                        sampledById[id] = (pp, rank, 1);
                }

                if (i + 1 < pagePlayers.Count)
                {
                    var (nextPage, nextRows) = pagePlayers[i + 1];
                    var skippedPages = nextPage - page - 1;
                    if (skippedPages > 0 && rows.Count > 0 && nextRows.Count > 0)
                    {
                        var midPp = (rows[^1].Pp + nextRows[0].Pp) / 2.0;
                        var midRank = rows[^1].GlobalRank > 0 && nextRows[0].GlobalRank > 0
                            ? (rows[^1].GlobalRank + nextRows[0].GlobalRank) / 2.0
                            : 0;
                        gapEntries.Add((midPp, midRank, skippedPages * 10.0));
                    }
                }
            }
        }

        if (sampledById.Count < 2) return null;

        var sorted = sampledById.Values.Concat(gapEntries).OrderByDescending(u => u.Pp).ToList();
        var curveDesc = new List<(double Pp, double Rank)>(sorted.Count);
        double cum = 0;
        foreach (var u in sorted)
        {
            cum += u.Weight;
            curveDesc.Add((u.Pp, Math.Max(1, Js.Round(cum))));
        }

        // Convert to ascending pp order for Ranks.Interpolate and thin to MaxPoints.
        curveDesc.Reverse();
        var points = Thin(curveDesc, MaxPoints);
        var lowestGlobal = sorted[^1].GlobalRank;
        return new CountryRankTable(code, Js.Now(), sorted.Count, countryCount, worldCount, lowestGlobal, points);
    }

    private static List<int> PickPages(int totalPages, int budget)
    {
        if (totalPages <= budget) return [.. Enumerable.Range(1, totalPages)];
        if (budget <= 1) return [1];
        var pages = new SortedSet<int> { 1, totalPages };
        for (var i = 1; i < budget - 1; i++)
        {
            var page = 1 + (int)Math.Round((double)i * (totalPages - 1) / (budget - 1));
            pages.Add(Math.Clamp(page, 1, totalPages));
        }
        return [.. pages];
    }

    private static List<(long Id, double Pp, double GlobalRank)> ParsePage(JsonElement obj)
    {
        var list = new List<(long Id, double Pp, double GlobalRank)>();
        if (Js.Get(obj, "top") is not { ValueKind: JsonValueKind.Array } top) return list;
        foreach (var u in top.EnumerateArray())
        {
            var id = Js.Get(u, "id") is { ValueKind: JsonValueKind.Number } idEl ? (long)Js.NumberOf(idEl) : 0;
            var pp = Js.Get(u, "pp") is { ValueKind: JsonValueKind.Number } ppEl ? Js.NumberOf(ppEl) : 0;
            var rank = Js.Get(u, "rank") is { ValueKind: JsonValueKind.Number } rkEl ? Js.NumberOf(rkEl) : 0;
            if (id <= 0 || !double.IsFinite(pp) || pp <= 0) continue;
            list.Add((id, pp, double.IsFinite(rank) && rank > 0 ? rank : 0));
        }
        return list;
    }

    private static double[][] Thin(List<(double Pp, double Rank)> asc, int maxPoints)
    {
        if (asc.Count <= maxPoints) return [.. asc.Select(p => new[] { p.Pp, p.Rank })];
        var outList = new List<double[]>(maxPoints);
        for (var i = 0; i < maxPoints; i++)
        {
            var idx = (int)Math.Round((double)i * (asc.Count - 1) / (maxPoints - 1));
            var (pp, rank) = asc[idx];
            if (outList.Count > 0 && outList[^1][0] == pp) continue;
            outList.Add([pp, rank]);
        }
        return [.. outList];
    }

    private static async Task<JsonElement?> GetJsonAsync(string url)
    {
        using var response = await Http.GetAsync(url);
        if (!response.IsSuccessStatusCode) return null;
        await using var stream = await response.Content.ReadAsStreamAsync();
        using var doc = await JsonDocument.ParseAsync(stream);
        return doc.RootElement.Clone();
    }
}
