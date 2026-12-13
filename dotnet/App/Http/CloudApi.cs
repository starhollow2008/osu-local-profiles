using System.Text;
using Microsoft.AspNetCore.Http;
using OsuLocalProfiles.Cloud;

namespace OsuLocalProfiles.Http;

/// <summary>Settings -> Share & export: the profile on GitHub Pages, and backups to Google Drive.</summary>
internal static partial class Server
{
    /// <summary>GitHub's own limit on a file in a repository.</summary>
    private const long MaxPageBytes = 90L * 1024 * 1024;

    /// <summary>
    /// Where Google sends the browser back to: the address the page was opened at, so it comes back
    /// to the same page, when that is one Google accepts for a desktop app.
    /// </summary>
    internal static string LoopbackHost(HttpContext context)
    {
        var host = context.Request.Host;
        return host.Host is "localhost" or "127.0.0.1" or "[::1]" && host.Port is { } port
            ? $"{host.Host}:{port}"
            : $"127.0.0.1:{context.Connection.LocalPort}";
    }

    /// <summary>
    /// The <c>/api/cloud</c> routes. Every change is refused to any page but the app's own, so a
    /// website open in the browser can't publish, back up or disconnect. False when the request
    /// was none of these.
    /// </summary>
    private static async Task<bool> CloudRoute(HttpContext context, ServerOptions opts, string pathname, string method)
    {
        if (!pathname.StartsWith("/api/cloud", StringComparison.Ordinal)) return false;
        if (opts.GitHub is not { } github || opts.Drive is not { } drive)
        {
            await Json(context, new { error = "not available in this copy" }, 404);
            return true;
        }

        // Google sends the browser back here after its sign-in: a navigation, with no Origin.
        if (pathname == "/api/cloud/google/callback" && method == "GET")
        {
            var query = context.Request.Query;
            var problem = await drive.FinishSignIn(query["code"].FirstOrDefault(), query["state"].FirstOrDefault(), query["error"].FirstOrDefault());
            context.Response.Redirect(problem is null ? "/?drive=connected" : $"/?drive=failed&reason={Uri.EscapeDataString(problem)}");
            return true;
        }

        if (pathname == "/api/cloud" && method == "GET")
        {
            context.Response.Headers.CacheControl = "no-store";
            await Json(context, new { github = github.State(), google = drive.State(), keep = GoogleDrive.Keep, repo = GitHubPages.RepoName });
            return true;
        }

        if (method != "POST") return false;
        var origin = context.Request.Headers.Origin is { Count: > 0 } o ? o.ToString() : null;
        if (!IsOwnPage(origin, context.Connection.LocalPort))
        {
            await Json(context, new { error = "only this app's own page can do that" }, 403);
            return true;
        }

        try
        {
            switch (pathname)
            {
                case "/api/cloud/github/connect":
                    await Json(context, await github.StartSignIn());
                    return true;
                case "/api/cloud/github/disconnect":
                    github.Disconnect();
                    await Json(context, new { ok = true });
                    return true;
                case "/api/cloud/github/auto":
                    if (await ReadJsonBody(context) is not { } body) return true;
                    github.SetAutoUpdate(Js.Truthy(Js.Get(body, "on")));
                    await Json(context, new { ok = true });
                    return true;
                case "/api/cloud/github/publish":
                    if (await ReadUpload(context, MaxPageBytes, "the page is too large for GitHub") is not { } html) return true;
                    await Json(context, new { url = await github.Publish(Encoding.UTF8.GetString(html)) });
                    return true;
                case "/api/cloud/google/connect":
                    await Json(context, new { url = drive.SignInUrl($"http://{LoopbackHost(context)}/api/cloud/google/callback") });
                    return true;
                case "/api/cloud/google/disconnect":
                    await drive.Disconnect();
                    await Json(context, new { ok = true });
                    return true;
                case "/api/cloud/google/backup":
                    await drive.BackUp();
                    await Json(context, new { google = drive.State() });
                    return true;
                default:
                    return false;
            }
        }
        catch (Exception e) when (e is InvalidOperationException or HttpRequestException or TaskCanceledException)
        {
            await Json(context, new { error = e.Message }, 502);
            return true;
        }
    }
}
