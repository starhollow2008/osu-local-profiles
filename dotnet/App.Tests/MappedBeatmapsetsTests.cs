using System.Net;
using OsuLocalProfiles.Settings;

namespace OsuLocalProfiles.Tests;

/// <summary>A linked account's own beatmapsets, under Beatmaps (#64): dotnet/App/MappedBeatmapsets.cs.</summary>
public sealed class MappedBeatmapsetsTests : IDisposable
{
    private readonly TempDb h = new();

    public void Dispose() => h.Dispose();

    private static string Set(int id, string status) =>
        $$"""{"id":{{id}},"title":"Map {{id}}","artist":"Artist","creator":"Tangy","user_id":3119700,"status":"{{status}}","beatmaps":[{"id":{{id * 10}},"mode":"osu","difficulty_rating":5.5,"version":"Insane"}]}""";

    /// <summary>osu! as a mapper with two ranked sets and a graveyarded one, a page at a time.</summary>
    private static FakeOsu Mapper(List<string> asked) => new(url =>
    {
        asked.Add(url);
        if (!url.Contains("offset=0")) return FakeOsu.Answer("[]");
        if (url.Contains("/beatmapsets/ranked?")) return FakeOsu.Answer($"[{Set(2, "ranked")},{Set(1, "ranked")}]");
        if (url.Contains("/beatmapsets/graveyard?")) return FakeOsu.Answer($"[{Set(3, "graveyard")}]");
        return FakeOsu.Answer("[]");
    });

    [Fact]
    public async Task A_mappers_lists_are_kept_in_osus_order_and_only_those_with_anything_are_shown()
    {
        var asked = new List<string>();
        var osu = Mapper(asked).Client();
        Assert.Equal(3, await MappedBeatmapsets.Fetch(h.Db, osu, h.ProfileId, 3119700));
        // A list with sets is read until a page comes back empty; an empty one is one request.
        Assert.Equal(2 + 2 + (MappedBeatmapsets.Kinds.Length - 2), asked.Count);

        var view = MappedBeatmapsets.View(h.Db, h.ProfileId, _ => 6);
        Assert.Equal(["ranked", "graveyard"], view.Select(v => (string)v.GetType().GetProperty("kind")!.GetValue(v)!));
        var ranked = view[0];
        Assert.Equal(2L, ranked.GetType().GetProperty("count")!.GetValue(ranked));
        var cards = (List<Dictionary<string, object?>>)ranked.GetType().GetProperty("items")!.GetValue(ranked)!;
        Assert.Equal(["Map 2", "Map 1"], cards.Select(c => c["title"]!.ToString()));
        // A page of one, as show more asks.
        var one = MappedBeatmapsets.View(h.Db, h.ProfileId, _ => 1)[0];
        Assert.Single((List<Dictionary<string, object?>>)one.GetType().GetProperty("items")!.GetValue(one)!);
    }

    [Fact]
    public async Task Linked_profiles_ask_again_once_a_day_and_unlinking_clears_them()
    {
        var asked = new List<string>();
        var osu = Mapper(asked).Client();
        // Not linked: nothing asked.
        Assert.False(await MappedBeatmapsets.Refresh(h.Db, osu, h.ProfileId));
        Assert.Empty(asked);

        // Linked, but never imported with Mapped beatmaps ticked: still nothing asked.
        SettingsStore.Update(h.Db, h.ProfileId, JsonText.From(new { linkedUserId = 3119700, linkedUsername = "Tangy" }));
        Assert.False(await MappedBeatmapsets.Refresh(h.Db, osu, h.ProfileId));
        Assert.Empty(asked);

        // Imported once, linked to another account since: asked for the one linked now.
        await MappedBeatmapsets.Fetch(h.Db, osu, h.ProfileId, 42);
        asked.Clear();
        Assert.True(await MappedBeatmapsets.Refresh(h.Db, osu, h.ProfileId));
        Assert.All(asked, url => Assert.Contains("/users/3119700/", url));
        var first = asked.Count;
        // Fresh: not asked again.
        Assert.False(await MappedBeatmapsets.Refresh(h.Db, osu, h.ProfileId));
        Assert.Equal(first, asked.Count);
        // A day old: asked again.
        h.Db.Run("UPDATE mapped_beatmapsets_fetched SET fetched_at = ?", Js.Now() - MappedBeatmapsets.RefreshAfterMs - 1);
        Assert.True(await MappedBeatmapsets.Refresh(h.Db, osu, h.ProfileId));

        // Offline keeps what there was.
        var offline = new FakeOsu(_ => throw new HttpRequestException("offline")).Client();
        h.Db.Run("UPDATE mapped_beatmapsets_fetched SET fetched_at = 0");
        Assert.False(await MappedBeatmapsets.Refresh(h.Db, offline, h.ProfileId));
        Assert.Equal(2, MappedBeatmapsets.View(h.Db, h.ProfileId, _ => 6).Count);

        MappedBeatmapsets.Clear(h.Db, h.ProfileId);
        Assert.Empty(MappedBeatmapsets.View(h.Db, h.ProfileId, _ => 6));
    }

    [Fact]
    public async Task Only_osus_own_lists_are_asked_for()
    {
        var osu = new FakeOsu(_ => FakeOsu.Answer("[]", HttpStatusCode.OK)).Client();
        await Assert.ThrowsAsync<InvalidOperationException>(() => osu.FetchUserBeatmapsets(3119700, "../favourite"));
        Assert.Empty(await osu.FetchUserBeatmapsets(3119700, "loved"));
    }
}
