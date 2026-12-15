using OsuLocalProfiles.Clients;
using OsuLocalProfiles.Db;
using OsuLocalProfiles.Http;

namespace OsuLocalProfiles;

/// <summary>Drains the durable favorite metadata queue through the app-wide outbound request gate.</summary>
internal sealed class FavoriteMetadataWorker(Database db, OsuWeb osu, LiveFeed events)
{
    public async Task Run(CancellationToken stop)
    {
        try
        {
            while (!stop.IsCancellationRequested)
            {
                var id = Favorites.ClaimMetadata(db);
                if (id is null)
                {
                    await Task.Delay(TimeSpan.FromSeconds(2), stop);
                    continue;
                }

                var completed = false;
                try
                {
                    if (!Favorites.IsFavoritedAnywhere(db, id.Value))
                    {
                        Favorites.CompleteMetadata(db, id.Value);
                        continue;
                    }
                    if (Favorites.NeedsMetadata(db, id.Value))
                    {
                        var details = await osu.FetchBeatmapset(id.Value);
                        Favorites.SaveDetails(db, details);
                    }
                    Favorites.CompleteMetadata(db, id.Value);
                    completed = true;
                }
                catch (OperationCanceledException) when (stop.IsCancellationRequested)
                {
                    // Leave the claimed row in place; startup resets processing jobs to pending.
                    return;
                }
                catch (Exception e) when (e is not OutOfMemoryException)
                {
                    var permanent = e.Message == "osu! has no beatmapset with that id";
                    Favorites.RetryMetadata(db, id.Value, e.Message, permanent);
                }

                var counts = Favorites.MetadataQueueCounts(db);
                events.Broadcast("favorite-metadata", new { beatmapsetId = id.Value, completed, pending = counts.Pending, failed = counts.Failed });
            }
        }
        catch (OperationCanceledException) when (stop.IsCancellationRequested)
        {
            // Normal shutdown.
        }
    }
}
