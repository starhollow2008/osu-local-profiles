using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace OsuLocalProfiles.Cloud;

/// <summary>Who is connected to Google Drive, and the last backup: <c>data/google.json</c>.</summary>
internal sealed record GoogleAccount(string RefreshToken, string? Email = null, string? FolderId = null, double? BackedUpAt = null,
    string? LastError = null, double? AttemptedAt = null);

/// <summary>Google Drive as Settings shows it.</summary>
internal sealed record GoogleState(bool Connected, string? Email, double? BackedUpAt, string? LastError, bool BackingUp);

/// <summary>
/// Backups to the player's own Google Drive. Signed in with Google's desktop flow (PKCE, Google
/// sending the browser back to this app's own 127.0.0.1 address), asking only for
/// <c>drive.file</c>: the files this app makes, nothing else in the Drive. Each backup is the same
/// zip as Settings' Back up, uploaded into a folder of its own; past <see cref="Keep"/> the oldest
/// of them are deleted. When a backup runs is the caller's: at a deliberate quit, at most daily
/// (<see cref="DueAtQuit"/>), and Back up now.
/// </summary>
internal sealed class GoogleDrive(HttpClient http, string dataDir, Func<(string Name, byte[] Zip)> backup)
{
    /// <summary>How many backups are kept in Drive.</summary>
    public const int Keep = 3;

    public const string FolderName = "osu! local profiles backups";

    /// <summary>A backup's name in Drive: Back up everything's, with the time, since a day can have several.</summary>
    public static string FileName(DateTime local) =>
        $"osu-local-profiles-backup-{Backup.LocalDay(local)}-{local.Hour:00}{local.Minute:00}.zip";

    /// <summary>How long after a backup another is due at quit.</summary>
    public static readonly TimeSpan Daily = TimeSpan.FromHours(24);

    private const string Scope = "https://www.googleapis.com/auth/drive.file";
    private const string Folder = "application/vnd.google-apps.folder";

    private readonly object gate = new();
    private (string State, string Verifier, string Redirect)? pending;
    private (string Token, double Until)? access;
    private Task? running;

    private string AccountFile => Path.Combine(dataDir, "google.json");

    public GoogleAccount? Account => CloudFile.Read<GoogleAccount>(AccountFile);

    public GoogleState State()
    {
        var account = Account;
        lock (gate) return new GoogleState(account is not null, account?.Email, account?.BackedUpAt, account?.LastError, running is { IsCompleted: false });
    }

    /// <summary>
    /// Where to send the browser to sign in, coming back to <paramref name="redirect"/> (this app's
    /// own callback). A one-time state ties the answer to this request.
    /// </summary>
    public string SignInUrl(string redirect)
    {
        var state = Base64Url(RandomNumberGenerator.GetBytes(24));
        var verifier = Base64Url(RandomNumberGenerator.GetBytes(48));
        var challenge = Base64Url(SHA256.HashData(Encoding.ASCII.GetBytes(verifier)));
        lock (gate) pending = (state, verifier, redirect);
        var query = new Dictionary<string, string>
        {
            ["client_id"] = CloudClients.GoogleClientId,
            ["redirect_uri"] = redirect,
            ["response_type"] = "code",
            ["scope"] = Scope,
            ["code_challenge"] = challenge,
            ["code_challenge_method"] = "S256",
            ["state"] = state,
            // A refresh token, so backups at quit need no browser; asked for again on each connect.
            ["access_type"] = "offline",
            ["prompt"] = "consent",
        };
        return "https://accounts.google.com/o/oauth2/v2/auth?" + string.Join("&", query.Select(q => $"{q.Key}={Uri.EscapeDataString(q.Value)}"));
    }

    /// <summary>Google's answer to the sign-in: kept when it matches the request this app made. Why not, otherwise.</summary>
    public async Task<string?> FinishSignIn(string? code, string? state, string? googleError)
    {
        (string State, string Verifier, string Redirect)? asked;
        lock (gate)
        {
            asked = pending;
            pending = null;
        }
        if (asked is null || state is null || !CryptographicOperations.FixedTimeEquals(Encoding.ASCII.GetBytes(state), Encoding.ASCII.GetBytes(asked.Value.State)))
        {
            return "This sign-in didn't come from the app. Connect again from Settings.";
        }
        if (googleError is not null || string.IsNullOrEmpty(code)) return googleError == "access_denied" ? "Sign-in was cancelled." : $"Google refused the sign-in ({googleError}).";

        var body = await Token(new()
        {
            ["code"] = code,
            ["code_verifier"] = asked.Value.Verifier,
            ["redirect_uri"] = asked.Value.Redirect,
            ["grant_type"] = "authorization_code",
        });
        if (GitHubPages.Str(body, "refresh_token") is not { Length: > 0 } refresh) return "Google didn't give the app a lasting sign-in. Connect again.";
        lock (gate) access = GitHubPages.Str(body, "access_token") is { Length: > 0 } token ? (token, Js.Now() + GitHubPages.Num(body, "expires_in", 3600) * 1000) : null;
        CloudFile.Write(AccountFile, new GoogleAccount(refresh));
        // Whose Drive, for Settings; not knowing is fine.
        try
        {
            var (status, about) = await Call(HttpMethod.Get, "https://www.googleapis.com/drive/v3/about?fields=user(emailAddress)");
            if (status == 200 && about.TryGetProperty("user", out var user) && GitHubPages.Str(user, "emailAddress") is { } email)
            {
                CloudFile.Write(AccountFile, new GoogleAccount(refresh, email));
            }
        }
        catch (Exception e) when (e is HttpRequestException or InvalidOperationException)
        {
            /* shown as connected, without the address */
        }
        return null;
    }

    /// <summary>Forget the sign-in, and tell Google to revoke it. Backups already in the Drive stay there.</summary>
    public async Task Disconnect()
    {
        var account = Account;
        CloudFile.Delete(AccountFile);
        lock (gate) access = null;
        if (account is null) return;
        try
        {
            using var request = new HttpRequestMessage(HttpMethod.Post, "https://oauth2.googleapis.com/revoke")
            {
                Content = new FormUrlEncodedContent(new Dictionary<string, string> { ["token"] = account.RefreshToken }),
            };
            using var _ = await http.SendAsync(request);
        }
        catch (HttpRequestException)
        {
            /* revoked when it is next refused, or at myaccount.google.com/permissions */
        }
    }

    /// <summary>Whether a backup is due as the app quits: connected, and none in the last day.</summary>
    public bool DueAtQuit(double now) => Account is { } account && (account.BackedUpAt is not { } at || now - at >= Daily.TotalMilliseconds);

    /// <summary>Whether the last backup started never finished: the app was stopped during it, or it failed.</summary>
    public bool Unfinished => Account is { AttemptedAt: { } tried } account && tried > (account.BackedUpAt ?? 0);

    /// <summary>Back up now, unless one is already running: the same one is awaited then.</summary>
    public Task BackUp()
    {
        lock (gate)
        {
            if (running is { IsCompleted: false }) return running;
            return running = Task.Run(Run);
        }
    }

    private async Task Run()
    {
        var account = Account ?? throw new InvalidOperationException("Not connected to Google Drive.");
        CloudFile.Write(AccountFile, account with { AttemptedAt = Js.Now() });
        try
        {
            var folder = await EnsureFolder(account.FolderId);
            var (name, zip) = backup();
            await Upload(folder, name, zip);
            await Prune(folder);
            if (Account is { } now) CloudFile.Write(AccountFile, now with { FolderId = folder, BackedUpAt = Js.Now(), LastError = null });
        }
        catch (Exception e) when (e is HttpRequestException or InvalidOperationException or TaskCanceledException)
        {
            if (Account is { } now) CloudFile.Write(AccountFile, now with { LastError = e.Message });
            throw;
        }
    }

    /// <summary>The backups' folder: the one made before while it is still there, otherwise a new one.</summary>
    private async Task<string> EnsureFolder(string? known)
    {
        if (known is not null)
        {
            var (status, folder) = await Call(HttpMethod.Get, $"https://www.googleapis.com/drive/v3/files/{Uri.EscapeDataString(known)}?fields=id,trashed");
            if (status == 200 && !(folder.TryGetProperty("trashed", out var trashed) && trashed.ValueKind == JsonValueKind.True)) return known;
        }
        var (made, created) = await Call(HttpMethod.Post, "https://www.googleapis.com/drive/v3/files?fields=id", new { name = FolderName, mimeType = Folder });
        return made == 200 && GitHubPages.Str(created, "id") is { } id ? id : throw Refused("make the backups folder", created);
    }

    /// <summary>A resumable upload: any size, where a simple one stops at 5 MB.</summary>
    private async Task Upload(string folder, string name, byte[] zip)
    {
        using var start = new HttpRequestMessage(HttpMethod.Post, "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id")
        {
            Content = new StringContent(JsonSerializer.Serialize(new { name, parents = new[] { folder }, mimeType = "application/zip" }), Encoding.UTF8, "application/json"),
        };
        start.Headers.Authorization = new AuthenticationHeaderValue("Bearer", await AccessToken());
        start.Headers.Add("X-Upload-Content-Type", "application/zip");
        start.Headers.Add("X-Upload-Content-Length", zip.Length.ToString(System.Globalization.CultureInfo.InvariantCulture));
        using var started = await http.SendAsync(start);
        if (!started.IsSuccessStatusCode || started.Headers.Location is not { } session) throw Refused("start the upload", await GitHubPages.ReadJson(started));

        using var put = new HttpRequestMessage(HttpMethod.Put, session) { Content = new ByteArrayContent(zip) };
        put.Content.Headers.ContentType = new MediaTypeHeaderValue("application/zip");
        using var sent = await http.SendAsync(put);
        if (!sent.IsSuccessStatusCode) throw Refused("take the backup", await GitHubPages.ReadJson(sent));
    }

    /// <summary>Keep the newest <see cref="Keep"/> backups in the folder; only files this app made are even visible to it.</summary>
    private async Task Prune(string folder)
    {
        var q = Uri.EscapeDataString($"'{folder}' in parents and trashed = false");
        var (status, list) = await Call(HttpMethod.Get, $"https://www.googleapis.com/drive/v3/files?q={q}&orderBy=createdTime desc&fields=files(id,name,createdTime)&pageSize=100");
        if (status != 200 || !list.TryGetProperty("files", out var files)) return;
        foreach (var file in files.EnumerateArray().Skip(Keep))
        {
            if (GitHubPages.Str(file, "id") is { } id) await Call(HttpMethod.Delete, $"https://www.googleapis.com/drive/v3/files/{Uri.EscapeDataString(id)}");
        }
    }

    private static InvalidOperationException Refused(string what, JsonElement answer)
    {
        var message = answer.ValueKind == JsonValueKind.Object && answer.TryGetProperty("error", out var error)
            ? error.ValueKind == JsonValueKind.Object ? GitHubPages.Str(error, "message") : error.GetString()
            : null;
        return new($"Google Drive wouldn't {what}{(message is { Length: > 0 } ? $": {message}" : "")}.");
    }

    /// <summary>A current access token, from the kept refresh token when the last one has run out.</summary>
    private async Task<string> AccessToken()
    {
        lock (gate)
        {
            if (access is { } a && a.Until - 60_000 > Js.Now()) return a.Token;
        }
        var account = Account ?? throw new InvalidOperationException("Not connected to Google Drive.");
        var body = await Token(new() { ["refresh_token"] = account.RefreshToken, ["grant_type"] = "refresh_token" });
        if (GitHubPages.Str(body, "access_token") is not { Length: > 0 } token)
        {
            throw new InvalidOperationException(GitHubPages.Str(body, "error") == "invalid_grant"
                ? "Google Drive's sign-in was revoked or ran out. Connect again."
                : "Google wouldn't renew the sign-in.");
        }
        lock (gate) access = (token, Js.Now() + GitHubPages.Num(body, "expires_in", 3600) * 1000);
        return token;
    }

    private async Task<JsonElement> Token(Dictionary<string, string> fields)
    {
        fields["client_id"] = CloudClients.GoogleClientId;
        fields["client_secret"] = CloudClients.GoogleClientSecret;
        using var request = new HttpRequestMessage(HttpMethod.Post, "https://oauth2.googleapis.com/token") { Content = new FormUrlEncodedContent(fields) };
        using var response = await http.SendAsync(request);
        return await GitHubPages.ReadJson(response);
    }

    private async Task<(int Status, JsonElement Body)> Call(HttpMethod method, string url, object? body = null)
    {
        using var request = new HttpRequestMessage(method, url);
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", await AccessToken());
        if (body is not null) request.Content = new StringContent(JsonSerializer.Serialize(body), Encoding.UTF8, "application/json");
        using var response = await http.SendAsync(request);
        return ((int)response.StatusCode, await GitHubPages.ReadJson(response));
    }

    private static string Base64Url(byte[] bytes) => Convert.ToBase64String(bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_');
}
