using System.Collections.Concurrent;
using System.Text.Json;
using OsuLocalProfiles.Clients;
using OsuLocalProfiles.Db;
using OsuLocalProfiles.Settings;

namespace OsuLocalProfiles.Calc;

/// <summary>Rank estimates sampled from osu!'s public API v2 performance rankings.</summary>
internal static class OsuApiV2Ranks
{
    private sealed record Estimate(long Rank, double FetchedAt, string Source = "osu! API v2");
    private sealed record Fetched(long Rank, string Source);
    private static readonly ConcurrentDictionary<string, Estimate> Cache = new(StringComparer.Ordinal);
    private static readonly ConcurrentDictionary<string, byte> Flights = new(StringComparer.Ordinal);
    private static readonly ConcurrentDictionary<string, (double FetchedAt, JsonElement Page)> RankingPages = new(StringComparer.Ordinal);
    private static readonly ConcurrentDictionary<string, Lazy<Task<JsonElement?>>> RankingPageFlights = new(StringComparer.Ordinal);
    private static readonly ConcurrentDictionary<string, (string Token, double ExpiresAt)> Tokens = new(StringComparer.Ordinal);
    private static readonly SemaphoreSlim TokenGate = new(1, 1);

    public static RankEstimate? Global(Database db, long profileId, double pp, double mode, string? country, string? id, string? secret, Action? updated = null, bool allowFetch = true) =>
        GlobalWithKnownCountry(db, profileId, pp, mode, country, id, secret, updated, allowFetch);

    private static RankEstimate? GlobalWithKnownCountry(Database db, long profileId, double pp, double mode, string? country, string? id, string? secret, Action? updated, bool allowFetch)
    {
        var code = country?.Trim().ToUpperInvariant() ?? "";
        // Without a recognized country, osu! API v2 cannot extend the global top-10k list.
        // The bundled local curve covers the full range without an unnecessary osu.ppy.sh request.
        if (!CountryCodes.IsKnown(code)) return Ranks.Estimate(pp, mode);
        return Get(db, profileId, pp, mode, code, id, secret, updated, allowFetch, globalRankFromCountry: true);
    }

    public static CountryRankEstimate? Country(Database db, long profileId, string? country, double pp, double mode, long linkedUserId = 0, string? id = null, string? secret = null, Action? updated = null, bool allowFetch = true)
    {
        if (string.IsNullOrWhiteSpace(country) || country.Trim().Length != 2 || mode != 0) return null;
        var code = country.Trim().ToUpperInvariant();
        if (!CountryCodes.IsKnown(code)) return null;
        var directKey = $"osuApiV2LinkedCountryRank:{profileId}:{linkedUserId}:{code}:{Math.Round(pp, 2, MidpointRounding.AwayFromZero).ToString("F2", System.Globalization.CultureInfo.InvariantCulture)}";
        if (linkedUserId > 0)
        {
            var direct = Cache.GetOrAdd(directKey, _ => Read(db, directKey) ?? new Estimate(0, 0));
            if (direct.Rank > 0 && Js.Now() - direct.FetchedAt < 86400000)
                return new CountryRankEstimate(direct.Rank, code, 0, 0, direct.Source);
            if (allowFetch && !string.IsNullOrWhiteSpace(id) && !string.IsNullOrWhiteSpace(secret) && Flights.TryAdd(directKey, 0))
                _ = Task.Run(async () => { try { var exact = await FetchLinkedCountryRank(linkedUserId, code, pp, id.Trim(), secret); if (exact is { } rank) { var entry = new Estimate(rank, Js.Now(), "osu! API v2 account"); Cache[directKey] = entry; if (db.Writable) db.Serialized(() => db.Run("INSERT INTO kv(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", directKey, JsonText.Stringify(entry))); updated?.Invoke(); } } catch (Exception e) when (e is not OutOfMemoryException) { Console.WriteLine($"  osu! API v2 country rank: {e.Message}"); } finally { Flights.TryRemove(directKey, out _); } });
        }
        var estimate = Get(db, profileId, pp, mode, code, id, secret, updated, allowFetch);
        return estimate is null ? null : new CountryRankEstimate(estimate.Rank, country.Trim().ToUpperInvariant(), 0, 0, estimate.Dump);
    }

    private static async Task<long?> FetchLinkedCountryRank(long userId, string country, double pp, string id, string secret)
    {
        var token = await AccessToken(id, secret);
        using var doc = JsonDocument.Parse(await OsuWeb.Shared.ApiV2($"https://osu.ppy.sh/api/v2/users/{userId}/osu", token));
        var root = doc.RootElement;
        var accountCountry = root.TryGetProperty("country_code", out var c) && c.ValueKind == JsonValueKind.String ? c.GetString() : null;
        if (!string.Equals(accountCountry, country, StringComparison.OrdinalIgnoreCase)) return null;
        if (!root.TryGetProperty("statistics", out var stats) || !stats.TryGetProperty("pp", out var accountPp) || accountPp.ValueKind != JsonValueKind.Number || Math.Abs(accountPp.GetDouble() - pp) > 0.01) return null;
        return stats.TryGetProperty("country_rank", out var rank) && rank.ValueKind == JsonValueKind.Number ? rank.GetInt64() : null;
    }

    private static async Task<string> AccessToken(string id, string secret)
    {
        var tokenKey = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(System.Text.Encoding.UTF8.GetBytes(id + "\n" + secret)));
        if (Tokens.TryGetValue(tokenKey, out var cached) && cached.ExpiresAt > Js.Now() + 60000) return cached.Token;
        await TokenGate.WaitAsync();
        try
        {
            if (Tokens.TryGetValue(tokenKey, out cached) && cached.ExpiresAt > Js.Now() + 60000) return cached.Token;
        using var tokenDoc = JsonDocument.Parse(await OsuWeb.Shared.ApiV2("https://osu.ppy.sh/oauth/token", json: JsonText.Stringify(new { client_id = id, client_secret = secret, grant_type = "client_credentials", scope = "public" })));
            var token = tokenDoc.RootElement.GetProperty("access_token").GetString()!;
            var lifetime = tokenDoc.RootElement.TryGetProperty("expires_in", out var expires) && expires.TryGetDouble(out var seconds) ? seconds * 1000 : 23 * 60 * 60 * 1000.0;
            Tokens[tokenKey] = (token, Js.Now() + lifetime);
            return token;
        }
        finally { TokenGate.Release(); }
    }

    private static RankEstimate? Get(Database db, long profileId, double pp, double mode, string country, string? id, string? secret, Action? updated, bool allowFetch, bool globalRankFromCountry = false)
    {
        if (mode is < 0 or > 3 || mode != Math.Truncate(mode) || !double.IsFinite(pp) || pp <= 0) return null;
        // Distinct profiles can differ by less than one displayed PP. Whole-number keys made
        // them reuse the same global estimate and could leave one profile showing the other's rank.
        var ppKey = Math.Round(pp, 2, MidpointRounding.AwayFromZero).ToString("F2", System.Globalization.CultureInfo.InvariantCulture);
        var key = $"osuApiV2Rank:{profileId}:{(int)mode}:{(globalRankFromCountry ? "global:" : "country:")}{country}:{ppKey}";
        var stored = Cache.GetOrAdd(key, _ => Read(db, key) ?? new Estimate(0, 0));
        // Replace values persisted by the old capped-page behavior, where the final API row was
        // mistaken for every player below rank 10,000.
        if (country.Length == 0 && stored.Source == "osu! API v2" && stored.Rank is >= 9900 and <= 10000
            && Ranks.Estimate(pp, mode) is { Rank: > 10000 } localEstimate)
        {
            stored = new Estimate(localEstimate.Rank, stored.FetchedAt, localEstimate.Dump);
            Cache[key] = stored;
            if (db.Writable) db.Serialized(() => db.Run("INSERT INTO kv(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", key, JsonText.Stringify(stored)));
        }
        if (stored.Rank == 0 || Js.Now() - stored.FetchedAt > 86400000)
            if (allowFetch && !string.IsNullOrWhiteSpace(id) && !string.IsNullOrWhiteSpace(secret) && Flights.TryAdd(key, 0))
                _ = Task.Run(async () => { try { var fetched = await Fetch(pp, (int)mode, country, id.Trim(), secret, globalRankFromCountry); if (fetched.Rank > 0) { var e = new Estimate(fetched.Rank, Js.Now(), fetched.Source); Cache[key] = e; if (db.Writable) db.Serialized(() => db.Run("INSERT INTO kv(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", key, JsonText.Stringify(e))); updated?.Invoke(); } } catch (Exception e) when (e is not OutOfMemoryException) { Console.WriteLine($"  osu! API v2 rank estimate: {e.Message}"); } finally { Flights.TryRemove(key, out _); } });
        return stored.Rank > 0 ? new RankEstimate(stored.Rank, stored.Source) : null;
    }

    private static Estimate? Read(Database db, string key)
    {
        var raw = db.Get("SELECT value FROM kv WHERE key=?", r => r.GetString(0), key);
        try { return raw is null ? null : JsonSerializer.Deserialize<Estimate>(raw, JsonText.Options); } catch (JsonException) { return null; }
    }

    private static async Task<Fetched> Fetch(double pp, int mode, string country, string id, string secret, bool globalRankFromCountry)
    {
        const int pageSize = 50;
        var firstPage = await RankingPage(mode, country, 1, id, secret);
        if (firstPage is null) return new Fetched(0, "osu! API v2");
        var total = firstPage.Value.TryGetProperty("total", out var totalJson) && totalJson.TryGetInt32(out var count) ? count : 10000;
        var pages = Math.Clamp((int)Math.Ceiling(total / (double)pageSize), 1, 200);
        var low = 1;
        var high = pages;
        (double pp, long rank)? better = null;
        (double pp, long rank)? worse = null;
        while (low <= high)
        {
            var page = low == 1 && high == pages ? 1 : (low + high) / 2;
            var json = page == 1 ? firstPage : await RankingPage(mode, country, page, id, secret);
            if (json is null || !json.Value.TryGetProperty("ranking", out var rows) || rows.ValueKind != JsonValueKind.Array || rows.GetArrayLength() == 0) break;
            var entries = rows.EnumerateArray().ToArray();
            var firstPp = entries[0].GetProperty("pp").GetDouble();
            var lastPp = entries[^1].GetProperty("pp").GetDouble();
            if (pp > firstPp)
            {
                if (page == 1)
                {
                    var firstRank = country.Length > 0 && !globalRankFromCountry ? 1 : entries[0].GetProperty("global_rank").GetInt64();
                    return new Fetched(firstRank, "osu! API v2");
                }
                var first = entries[0];
                worse = (firstPp, country.Length > 0 && !globalRankFromCountry ? (page - 1) * pageSize + 1L : first.GetProperty("global_rank").GetInt64());
                high = page - 1;
                continue;
            }
            if (pp < lastPp)
            {
                var last = entries[^1];
                better = (lastPp, country.Length > 0 && !globalRankFromCountry ? (page - 1) * pageSize + entries.Length : last.GetProperty("global_rank").GetInt64());
                low = page + 1;
                continue;
            }
            (double pp, long rank) lower = (0, 0), upper = (0, 0);
            for (var i = 0; i < entries.Length; i++)
            {
                var row = entries[i];
                var rowPp = row.GetProperty("pp").GetDouble();
                var place = (page - 1) * pageSize + i + 1L;
                var rank = country.Length > 0 && !globalRankFromCountry ? place : row.GetProperty("global_rank").GetInt64();
                if (rowPp >= pp) lower = (rowPp, rank);
                else { upper = (rowPp, rank); break; }
            }
            if (upper.rank > 0) return new Fetched(lower.rank > 0 ? (long)Math.Max(1, lower.rank + (upper.rank - lower.rank) * ((lower.pp - pp) / Math.Max(0.001, lower.pp - upper.pp))) : upper.rank, "osu! API v2");
            if (lower.rank > 0) return new Fetched(lower.rank, "osu! API v2");
            return new Fetched(entries[0].GetProperty("global_rank").GetInt64(), "osu! API v2");
        }
        if (better is { } highPp && worse is { } lowPp)
            return new Fetched((long)Math.Max(1, highPp.rank + (lowPp.rank - highPp.rank) * ((highPp.pp - pp) / Math.Max(0.001, highPp.pp - lowPp.pp))), "osu! API v2");
        // The API exposes at most 10,000 ranks. A global estimate can still use the full local
        // curve when the country-filtered API sample does not cover this PP; country rank cannot.
        if ((country.Length == 0 || globalRankFromCountry) && Ranks.Estimate(pp, mode) is { } local)
            return new Fetched(local.Rank, local.Dump);
        if (country.Length > 0 && !globalRankFromCountry)
            return new Fetched(0, "osu! API v2");
        return new Fetched(0, "osu! API v2");
    }

    private static async Task<JsonElement?> RankingPage(int mode, string country, int page, string id, string secret)
    {
        var key = $"{mode}:{country}:{page}";
        if (RankingPages.TryGetValue(key, out var cached) && Js.Now() - cached.FetchedAt < 3600000) return cached.Page;
        var task = RankingPageFlights.GetOrAdd(key, _ => new Lazy<Task<JsonElement?>>(() => DownloadRankingPage(mode, country, page, id, secret))).Value;
        try
        {
            var result = await task;
            if (result is { } value) RankingPages[key] = (Js.Now(), value);
            return result;
        }
        finally { RankingPageFlights.TryRemove(key, out _); }
    }

    private static async Task<JsonElement?> DownloadRankingPage(int mode, string country, int page, string id, string secret)
    {
        var token = await AccessToken(id, secret);
        var url = $"https://osu.ppy.sh/api/v2/rankings/{Ranks.ModeFiles[mode]}/performance?limit=50&cursor%5Bpage%5D={page}" + (country.Length > 0 ? "&country=" + Uri.EscapeDataString(country) : "");
        using var doc = JsonDocument.Parse(await OsuWeb.Shared.ApiV2(url, token));
        return doc.RootElement.Clone();
    }
}
