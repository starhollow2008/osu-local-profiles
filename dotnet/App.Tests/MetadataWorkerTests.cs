using System.Net;
using OsuLocalProfiles.Clients;
using OsuLocalProfiles.Http;

namespace OsuLocalProfiles.Tests;

/// <summary>FavoriteMetadataWorker: the queue of favourites still missing osu!'s details.</summary>
public sealed class MetadataWorkerTests : IDisposable
{
    private readonly TempDb h = new();

    public void Dispose() => h.Dispose();

    /// <summary>osu!, answering "no such beatmapset" to each request once it is let go, and counting them.</summary>
    private sealed class HeldOsu(TaskCompletionSource started, Task release) : HttpMessageHandler
    {
        public int Requests;

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            Interlocked.Increment(ref Requests);
            started.TrySetResult();
            await release;
            return new HttpResponseMessage(HttpStatusCode.NotFound);
        }
    }

    [Fact]
    public async Task Stopping_lets_the_request_in_flight_finish_and_asks_osu_nothing_more()
    {
        Favorites.AddMany(h.Db, new FavoriteScope(h.ProfileId, false), [100, 200]);
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var osu = new HeldOsu(started, release.Task);
        using var stop = new CancellationTokenSource();
        var worker = new FavoriteMetadataWorker(h.Db, new OsuWeb(osu, new RequestGate(0)), new LiveFeed()).Run(stop.Token);

        await started.Task.WaitAsync(TimeSpan.FromSeconds(10));
        stop.Cancel();
        // Still waiting on osu!: the app awaits this before it closes the database.
        Assert.False(worker.IsCompleted);
        release.SetResult();
        await worker.WaitAsync(TimeSpan.FromSeconds(10));

        Assert.Equal(1, osu.Requests);
        // The set osu! has no page for is given up on; the other waits for the next start.
        Assert.Equal((1, 1), Favorites.MetadataQueueCounts(h.Db));
    }
}
