using System.Text.Json;
using OsuLocalProfiles.Cloud;

namespace OsuLocalProfiles.Clients;

/// <summary>The player's own osu! OAuth application: <c>data/osu-api.json</c>.</summary>
internal sealed record OsuApiAccount(string ClientId, string ClientSecret);

/// <summary>osu! API v2 answered something other than success.</summary>
internal sealed class OsuApiAnswer(int status) : InvalidOperationException($"osu.ppy.sh answered {status}")
{
    public int Status { get; } = status;

    /// <summary>The ID or secret is wrong, rather than osu! being unwell. An ID that is not a number is a 400.</summary>
    public bool Refused => Status is 400 or 401 or 403;
}

/// <summary>
/// osu! API v2, only once the player connects it with an OAuth application of their own (Settings,
/// Tracking). The secret stays in <c>data/osu-api.json</c>, as the other sign-ins do: never in a backup
/// (<see cref="Backup.IsProfileFile"/>) and never sent to the page. Every request goes through
/// <see cref="OsuWeb"/>'s one gate.
/// </summary>
internal sealed class OsuApi(OsuWeb osu, string dataDir)
{
    private const string Site = "https://osu.ppy.sh";
    /// <summary>A token is replaced this long before it ends.</summary>
    private const double TokenMarginMs = 60_000;

    private readonly SemaphoreSlim tokenGate = new(1, 1);
    private (string ClientId, string Token, double EndsAt)? token;
    private volatile bool refused;

    private string AccountFile => Path.Combine(dataDir, "osu-api.json");

    private OsuApiAccount? Account => CloudFile.Read<OsuApiAccount>(AccountFile) is { ClientId.Length: > 0, ClientSecret.Length: > 0 } a ? a : null;

    /// <summary>What was connected or disconnected since, so an answer to an older question is not kept.</summary>
    public int Generation { get; private set; }

    public bool Connected => Account is not null;

    /// <summary>osu! refused the ID or secret: nothing more is asked until they are entered again.</summary>
    public bool Refused => refused;

    /// <summary>What the page may know: never the secret.</summary>
    public object State() => new { connected = Connected, clientId = Account?.ClientId ?? "", refused };

    /// <summary>Check the ID and secret with osu!, and keep them only when it accepts them.</summary>
    public async Task Connect(string clientId, string clientSecret)
    {
        var account = new OsuApiAccount(Js.Trim(clientId), Js.Trim(clientSecret));
        if (account.ClientId.Length is 0 or > 32 || !account.ClientId.All(char.IsAsciiDigit)) throw new InvalidOperationException("the client ID is a number");
        if (account.ClientSecret.Length is 0 or > 256) throw new InvalidOperationException("enter the client secret");
        (string, string, double) fresh;
        try
        {
            fresh = await AskForToken(account);
        }
        catch (OsuApiAnswer e) when (e.Refused)
        {
            throw new InvalidOperationException("osu! refused that client ID and secret", e);
        }
        CloudFile.Write(AccountFile, account);
        token = fresh;
        refused = false;
        Generation++;
    }

    public void Disconnect()
    {
        CloudFile.Delete(AccountFile);
        token = null;
        refused = false;
        Generation++;
    }

    /// <summary>One GET, its answer as JSON.</summary>
    public async Task<JsonElement> Get(string path)
    {
        var account = Account ?? throw new InvalidOperationException("the osu! API is not connected");
        try
        {
            using var answer = JsonDocument.Parse(await osu.ApiV2(Site + path, await Token(account)));
            return answer.RootElement.Clone();
        }
        catch (OsuApiAnswer e) when (e.Refused)
        {
            // Read again: an answer for an account replaced meanwhile says nothing of the new one.
            if (account == Account) refused = true;
            token = null;
            throw;
        }
    }

    private async Task<string> Token(OsuApiAccount account)
    {
        await tokenGate.WaitAsync();
        try
        {
            if (token is { } kept && kept.ClientId == account.ClientId && kept.EndsAt - TokenMarginMs > Js.Now()) return kept.Token;
            var fresh = await AskForToken(account);
            token = fresh;
            return fresh.Token;
        }
        finally
        {
            tokenGate.Release();
        }
    }

    private async Task<(string ClientId, string Token, double EndsAt)> AskForToken(OsuApiAccount account)
    {
        using var answer = JsonDocument.Parse(await osu.ApiV2($"{Site}/oauth/token", json: JsonText.Stringify(new
        {
            client_id = account.ClientId,
            client_secret = account.ClientSecret,
            grant_type = "client_credentials",
            scope = "public",
        })));
        if (!Js.IsString(Js.Get(answer.RootElement, "access_token"), out var access)) throw new InvalidOperationException("osu! sent no token");
        var seconds = Js.Get(answer.RootElement, "expires_in") is { ValueKind: JsonValueKind.Number } ends ? Js.NumberOf(ends) : 3600;
        return (account.ClientId, access, Js.Now() + seconds * 1000);
    }
}
