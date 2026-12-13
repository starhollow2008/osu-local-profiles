namespace OsuLocalProfiles.Cloud;

/// <summary>
/// GitHub Pages' auto-update: with it on, the page is published again once new scores have
/// stopped arriving for <see cref="Quiet"/>, so a session of plays is one publish. The copy is
/// built the way Save as a web page builds it (<c>build</c>), and a failure is shown in Settings
/// until the next publish works.
/// </summary>
internal sealed class PagesAutoUpdate : IDisposable
{
    public static readonly TimeSpan Quiet = TimeSpan.FromMinutes(1);

    private readonly GitHubPages pages;
    private readonly Func<Task<string>> build;
    private readonly Timer timer;

    public PagesAutoUpdate(GitHubPages pages, Func<Task<string>> build)
    {
        this.pages = pages;
        this.build = build;
        timer = new Timer(_ => _ = Run(), null, Timeout.Infinite, Timeout.Infinite);
    }

    /// <summary>A new score was set: publish once plays stop arriving, if auto-update is on.</summary>
    public void ScoreSet()
    {
        if (pages.Account is { AutoUpdate: true }) timer.Change(Quiet, Timeout.InfiniteTimeSpan);
    }

    private async Task Run()
    {
        if (pages.Account is not { AutoUpdate: true }) return;
        try
        {
            await pages.Publish(await build());
        }
        catch (Exception e) when (e is not OutOfMemoryException)
        {
            // Publish records its own; a copy that couldn't be built is said here.
            pages.Fail(e.Message);
        }
    }

    public void Dispose() => timer.Dispose();
}
