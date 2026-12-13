using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;

namespace OsuLocalProfiles.Cloud;

/// <summary>Who is signed in to GitHub, and where their page went: <c>data/github.json</c>.</summary>
internal sealed record GitHubAccount(string Token, string Login, string? Repo = null, bool AutoUpdate = false,
    double? PublishedAt = null, string? PageUrl = null);

/// <summary>A sign-in waiting for its code to be entered on github.com.</summary>
internal sealed record GitHubSignIn(string UserCode, string VerificationUri, double ExpiresAt);

/// <summary>GitHub Pages as Settings shows it.</summary>
internal sealed record GitHubState(bool Connected, string? Login, string? Repo, string? PageUrl, bool AutoUpdate,
    double? PublishedAt, GitHubSignIn? SignIn, string? Error, bool Publishing);

/// <summary>
/// The profile page on the player's own GitHub Pages: signed in with GitHub's device flow (a code
/// entered on github.com, no password through the app), then a repository of theirs,
/// <see cref="RepoName"/>, holding the page's share copy as <c>index.html</c> with Pages turned on.
/// Only ever on request (or after a new score, with auto-update on). A repository of that name the
/// app didn't make is never written to.
/// </summary>
internal sealed class GitHubPages(HttpClient http, string dataDir)
{
    public const string RepoName = "osu-profile";

    /// <summary>The branch the page is published from.</summary>
    public const string Branch = "gh-pages";

    /// <summary>In the repository's description, so a repository of the same name the app didn't make is left alone.</summary>
    public const string Marker = "published by osu! local profiles";

    private const string Api = "https://api.github.com";

    /// <summary>A field with nothing in it isn't sent: GitHub reads <c>"sha": null</c> as a sha.</summary>
    private static readonly JsonSerializerOptions LeaveOutNulls = new() { DefaultIgnoreCondition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull };

    private readonly object gate = new();
    private GitHubSignIn? signIn;
    private string? error;
    private CancellationTokenSource? polling;
    private readonly SemaphoreSlim publishGate = new(1, 1);
    private bool publishing;

    private string AccountFile => Path.Combine(dataDir, "github.json");

    public GitHubAccount? Account => CloudFile.Read<GitHubAccount>(AccountFile);

    public GitHubState State()
    {
        var account = Account;
        lock (gate)
        {
            return new GitHubState(account is not null, account?.Login, account?.Repo, account?.PageUrl, account?.AutoUpdate ?? false,
                account?.PublishedAt, signIn, error, publishing);
        }
    }

    /// <summary>
    /// Ask GitHub for a code for the person to enter at github.com/login/device; the sign-in finishes
    /// in the background once they have, and <see cref="State"/> says so.
    /// </summary>
    public async Task<GitHubSignIn> StartSignIn()
    {
        polling?.Cancel();
        var body = await Form("https://github.com/login/device/code", new() { ["client_id"] = CloudClients.GitHubClientId, ["scope"] = "public_repo" });
        var deviceCode = Str(body, "device_code") ?? throw new InvalidOperationException(Str(body, "error_description") ?? "GitHub didn't start a sign-in");
        var started = new GitHubSignIn(Str(body, "user_code") ?? "", Str(body, "verification_uri") ?? "https://github.com/login/device",
            Js.Now() + Num(body, "expires_in", 900) * 1000);
        lock (gate)
        {
            signIn = started;
            error = null;
        }
        var cts = polling = new CancellationTokenSource();
        _ = Task.Run(() => Poll(deviceCode, Num(body, "interval", 5), started.ExpiresAt, cts.Token));
        return started;
    }

    /// <summary>Ask, as often as GitHub allows, whether the code has been entered.</summary>
    private async Task Poll(string deviceCode, double interval, double until, CancellationToken stop)
    {
        try
        {
            while (Js.Now() < until)
            {
                await Task.Delay(TimeSpan.FromSeconds(interval), stop);
                var body = await Form("https://github.com/login/oauth/access_token", new()
                {
                    ["client_id"] = CloudClients.GitHubClientId,
                    ["device_code"] = deviceCode,
                    ["grant_type"] = "urn:ietf:params:oauth:grant-type:device_code",
                });
                if (Str(body, "access_token") is { Length: > 0 } token)
                {
                    var login = await Login(token);
                    // Another account starts afresh; the same one keeps where its page is.
                    var kept = Account is { } before && before.Login == login ? before with { Token = token } : new GitHubAccount(token, login);
                    CloudFile.Write(AccountFile, kept);
                    lock (gate) signIn = null;
                    return;
                }
                switch (Str(body, "error"))
                {
                    case "authorization_pending":
                        continue;
                    case "slow_down":
                        interval = Num(body, "interval", interval + 5);
                        continue;
                    case "access_denied":
                        EndSignIn("Sign-in was cancelled on GitHub.");
                        return;
                    case "expired_token":
                        EndSignIn("The code expired before it was entered. Connect again.");
                        return;
                    default:
                        EndSignIn(Str(body, "error_description") ?? "GitHub refused the sign-in.");
                        return;
                }
            }
            EndSignIn("The code expired before it was entered. Connect again.");
        }
        catch (OperationCanceledException)
        {
            /* a new sign-in, or Disconnect */
        }
        catch (HttpRequestException e)
        {
            EndSignIn($"Couldn't reach GitHub: {e.Message}");
        }
    }

    /// <summary>What went wrong with the last sign-in or publish, for Settings; null clears it.</summary>
    public void Fail(string? message)
    {
        lock (gate) error = message;
    }

    private void EndSignIn(string message)
    {
        lock (gate)
        {
            signIn = null;
            error = message;
        }
    }

    /// <summary>Forget the sign-in. GitHub keeps the grant until revoked at github.com/settings/applications.</summary>
    public void Disconnect()
    {
        polling?.Cancel();
        CloudFile.Delete(AccountFile);
        lock (gate)
        {
            signIn = null;
            error = null;
        }
    }

    public void SetAutoUpdate(bool on)
    {
        if (Account is { } account) CloudFile.Write(AccountFile, account with { AutoUpdate = on });
    }

    /// <summary>
    /// Publish the page: the repository made the first time, <c>index.html</c> written, Pages turned
    /// on. The page's address, which GitHub can take a minute to serve after the first publish.
    /// </summary>
    public async Task<string> Publish(string html)
    {
        await publishGate.WaitAsync();
        lock (gate) publishing = true;
        try
        {
            var url = await PublishNow(html);
            Fail(null);
            return url;
        }
        catch (Exception e) when (e is HttpRequestException or InvalidOperationException or TaskCanceledException)
        {
            Fail(e is HttpRequestException or TaskCanceledException ? $"Couldn't reach GitHub: {e.Message}" : e.Message);
            throw;
        }
        finally
        {
            lock (gate) publishing = false;
            publishGate.Release();
        }
    }

    private async Task<string> PublishNow(string html)
    {
        var account = Account ?? throw new InvalidOperationException("Not connected to GitHub.");
        var repo = account.Repo ?? RepoName;
        var owner = account.Login;
        var pageUrl = $"https://{owner.ToLowerInvariant()}.github.io/{repo}/";

        var (status, existing) = await Call(account, HttpMethod.Get, $"/repos/{owner}/{repo}");
        if (status == 404)
        {
            var (made, created) = await Call(account, HttpMethod.Post, "/user/repos", new
            {
                name = repo,
                description = $"My osu! profile, {Marker}",
                homepage = pageUrl,
                auto_init = true,
                has_issues = false,
                has_projects = false,
                has_wiki = false,
            });
            if (made != 201) throw Refused("create the repository", created);
        }
        else if (status == 200)
        {
            if (account.Repo is null && !(Str(existing, "description") ?? "").Contains(Marker, StringComparison.Ordinal))
            {
                throw new InvalidOperationException($"You already have a repository called {repo} that this app didn't make, so it was left alone.");
            }
        }
        else
        {
            throw Refused("read the repository", existing);
        }

        const string branch = Branch;
        var content = Convert.ToBase64String(Encoding.UTF8.GetBytes(html));
        var hasPages = status == 200 && HasPages(existing);
        var (hasBranch, _) = await Call(account, HttpMethod.Get, $"/repos/{owner}/{repo}/git/ref/heads/{branch}");
        if (hasBranch == 404)
        {
            await FirstCommit(account, owner, repo, content);
            hasPages = await PagesTurnedOn(account, owner, repo);
        }
        else
        {
            await Replace(account, owner, repo, content);
        }

        /*
         * A gh-pages branch turns Pages on by itself, within seconds. Only when it hasn't is Pages asked
         * for: asked while it is turning on, GitHub runs two builds at once and emails the one that
         * fails. The Pages API wants the repo scope, private repositories and all, which the app
         * doesn't ask for, so a refusal leaves it to the branch.
         */
        var url = pageUrl;
        if (!hasPages)
        {
            var (turnedOn, pages) = await Call(account, HttpMethod.Post, $"/repos/{owner}/{repo}/pages", new { source = new { branch, path = "/" } });
            if (turnedOn == 201 && Str(pages, "html_url") is { Length: > 0 } served) url = served;
        }
        if (Account is { } now) CloudFile.Write(AccountFile, now with { Repo = repo, PublishedAt = Js.Now(), PageUrl = url });
        return url;
    }

    /*
     * The first publish makes the page's branch in one commit, the page and a .nojekyll that has
     * GitHub serve it as it is: one push, so one Pages build. Made from the default branch and then
     * written to, the two pushes start two builds at once, and GitHub emails the one that fails.
     */
    private async Task FirstCommit(GitHubAccount account, string owner, string repo, string content)
    {
        // A repository made a moment ago can answer 409 for a moment.
        var (blobMade, blob) = (0, default(JsonElement));
        for (var attempt = 0; attempt < 4; attempt++)
        {
            if (attempt > 0) await Task.Delay(TimeSpan.FromSeconds(2));
            (blobMade, blob) = await Call(account, HttpMethod.Post, $"/repos/{owner}/{repo}/git/blobs", new { content, encoding = "base64" });
            if (blobMade != 409) break;
        }
        if (blobMade != 201 || Str(blob, "sha") is not { } page) throw Refused("take the page", blob);
        var (treeMade, tree) = await Call(account, HttpMethod.Post, $"/repos/{owner}/{repo}/git/trees", new
        {
            tree = new object[]
            {
                new { path = "index.html", mode = "100644", type = "blob", sha = page },
                new { path = ".nojekyll", mode = "100644", type = "blob", content = "" },
            },
        });
        if (treeMade != 201 || Str(tree, "sha") is not { } files) throw Refused("take the page", tree);
        var (commitMade, commit) = await Call(account, HttpMethod.Post, $"/repos/{owner}/{repo}/git/commits", new
        {
            message = "Publish my osu! profile",
            tree = files,
            parents = Array.Empty<string>(),
        });
        if (commitMade != 201 || Str(commit, "sha") is not { } sha) throw Refused("take the page", commit);
        var (refMade, made) = await Call(account, HttpMethod.Post, $"/repos/{owner}/{repo}/git/refs", new { @ref = $"refs/heads/{Branch}", sha });
        if (refMade != 201) throw Refused("make the page's branch", made);
    }

    /// <summary>How long a new gh-pages branch is given to turn Pages on, between looks.</summary>
    internal TimeSpan PagesWait { get; init; } = TimeSpan.FromSeconds(2);

    private static bool HasPages(JsonElement repository) =>
        repository.ValueKind == JsonValueKind.Object && repository.TryGetProperty("has_pages", out var on) && on.ValueKind == JsonValueKind.True;

    /// <summary>Whether the new branch has turned Pages on, looked at a few times over some seconds.</summary>
    private async Task<bool> PagesTurnedOn(GitHubAccount account, string owner, string repo)
    {
        for (var look = 0; look < 6; look++)
        {
            await Task.Delay(PagesWait);
            var (found, repository) = await Call(account, HttpMethod.Get, $"/repos/{owner}/{repo}");
            if (found == 200 && HasPages(repository)) return true;
        }
        return false;
    }

    /// <summary>The page replaced, by its sha. A repository made a moment ago can answer 409 once.</summary>
    private async Task Replace(GitHubAccount account, string owner, string repo, string content)
    {
        for (var attempt = 0; ; attempt++)
        {
            var (found, current) = await Call(account, HttpMethod.Get, $"/repos/{owner}/{repo}/contents/index.html?ref={Branch}");
            var sha = found == 200 ? Str(current, "sha") : null;
            var (written, answer) = await Call(account, HttpMethod.Put, $"/repos/{owner}/{repo}/contents/index.html", new
            {
                message = "Update my osu! profile",
                content,
                branch = Branch,
                sha,
            });
            if (written is 200 or 201) return;
            if (written == 409 && attempt < 3)
            {
                await Task.Delay(TimeSpan.FromSeconds(2));
                continue;
            }
            throw Refused("write the page", answer);
        }
    }

    private static InvalidOperationException Refused(string what, JsonElement answer) =>
        new($"GitHub wouldn't {what}{(Str(answer, "message") is { Length: > 0 } m ? $": {m}" : "")}.");

    private async Task<string> Login(string token)
    {
        var (status, user) = await Call(new GitHubAccount(token, ""), HttpMethod.Get, "/user");
        return status == 200 && Str(user, "login") is { Length: > 0 } login ? login : throw new InvalidOperationException("GitHub didn't say who signed in.");
    }

    /// <summary>One request to GitHub's API as the signed-in person: its status and its JSON.</summary>
    private async Task<(int Status, JsonElement Body)> Call(GitHubAccount account, HttpMethod method, string path, object? body = null)
    {
        using var request = new HttpRequestMessage(method, Api + path);
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", account.Token);
        request.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/vnd.github+json"));
        request.Headers.UserAgent.ParseAdd(CloudClients.UserAgent);
        request.Headers.Add("X-GitHub-Api-Version", "2022-11-28");
        if (body is not null) request.Content = new StringContent(JsonSerializer.Serialize(body, LeaveOutNulls), Encoding.UTF8, "application/json");
        using var response = await http.SendAsync(request);
        return ((int)response.StatusCode, await ReadJson(response));
    }

    /// <summary>A form posted to github.com's sign-in endpoints, answered as JSON.</summary>
    private async Task<JsonElement> Form(string url, Dictionary<string, string> fields)
    {
        using var request = new HttpRequestMessage(HttpMethod.Post, url) { Content = new FormUrlEncodedContent(fields) };
        request.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));
        request.Headers.UserAgent.ParseAdd(CloudClients.UserAgent);
        using var response = await http.SendAsync(request);
        return await ReadJson(response);
    }

    internal static async Task<JsonElement> ReadJson(HttpResponseMessage response)
    {
        var text = await response.Content.ReadAsStringAsync();
        try
        {
            return text.Length == 0 ? default : JsonDocument.Parse(text).RootElement.Clone();
        }
        catch (JsonException)
        {
            return default;
        }
    }

    internal static string? Str(JsonElement e, string name) =>
        e.ValueKind == JsonValueKind.Object && e.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;

    internal static double Num(JsonElement e, string name, double fallback) =>
        e.ValueKind == JsonValueKind.Object && e.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.Number ? v.GetDouble() : fallback;
}
