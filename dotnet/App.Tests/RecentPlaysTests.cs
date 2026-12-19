using OsuLocalProfiles.Calc;

namespace OsuLocalProfiles.Tests;

public sealed class RecentPlaysTests
{
    [Fact]
    public void Recent_total_matches_incomplete_visibility_and_eligibility()
    {
        using var h = new TempDb();
        h.InsertScore(h.ProfileId, "visible-a");
        h.InsertScore(h.ProfileId, "visible-b");
        h.InsertScore(h.ProfileId, "hidden-score");
        h.Db.Run("UPDATE scores SET hidden_at = ? WHERE dedupe_key = ?", Js.Now(), "hidden-score");

        AddIncomplete(h, "eligible", unsubmitted: 0, hiddenAt: null);
        AddIncomplete(h, "unsubmitted", unsubmitted: 1, hiddenAt: null);
        AddIncomplete(h, "hidden-incomplete", unsubmitted: 0, hiddenAt: Js.Now());

        var eligible = Eligibility.Vanilla;
        Assert.Equal(2d, Stats.RecentPlayTotal(h.Db, h.ProfileId, 0, eligible, "no"));
        Assert.Equal(3d, Stats.RecentPlayTotal(h.Db, h.ProfileId, 0, eligible, "collapse"));
        Assert.Equal(3d, Stats.RecentPlayTotal(h.Db, h.ProfileId, 0, eligible, "yes"));
        Assert.Equal(4d, Stats.RecentPlayTotal(h.Db, h.ProfileId, 0, eligible with { CountUnsubmitted = true }, "yes"));

        Assert.Equal(2, Stats.RecentPlays(h.Db, h.ProfileId, 0, 10, eligible, "no").Count);
        Assert.Equal(3, Stats.RecentPlays(h.Db, h.ProfileId, 0, 10, eligible, "collapse").Count);
        Assert.Equal(3, Stats.RecentPlays(h.Db, h.ProfileId, 0, 10, eligible, "yes").Count);
    }

    [Fact]
    public void Recent_collapsed_runs_can_page_past_the_old_200_attempt_source_cap()
    {
        using var h = new TempDb();
        for (var i = 0; i < 300; i++)
        {
            h.Db.Run("""
                INSERT INTO incomplete_plays
                  (profile_id, dedupe_key, mode, beatmap_md5, beatmap_name, played_at, unsubmitted)
                VALUES (?, ?, 0, 'same-beatmap', 'Same beatmap', ?, 0)
                """, h.ProfileId, $"retry-{i}", 1_700_000_000L + i);
        }

        var eligibility = Eligibility.Vanilla;
        var firstPage = Stats.RecentPlays(h.Db, h.ProfileId, 0, 25, eligibility, "collapse");
        var firstRun = Assert.IsType<IncompletePlay>(Assert.Single(firstPage));
        Assert.Equal(200, firstRun.Attempts);
        Assert.Equal(200, firstRun.Ids.Count);

        var expandedPage = Stats.RecentPlays(h.Db, h.ProfileId, 0, 50, eligibility, "collapse");
        var expandedRun = Assert.IsType<IncompletePlay>(Assert.Single(expandedPage));
        Assert.Equal(300, expandedRun.Attempts);
        Assert.Equal(300, expandedRun.Ids.Count);
        Assert.Equal(300d, Stats.RecentPlayTotal(h.Db, h.ProfileId, 0, eligibility, "collapse"));
    }

    [Fact]
    public void Recent_collapsed_runs_can_fill_the_full_supported_page_window()
    {
        using var h = new TempDb();
        for (var i = 0; i < 2_001; i++)
        {
            h.Db.Run("""
                INSERT INTO incomplete_plays
                  (profile_id, dedupe_key, mode, beatmap_md5, beatmap_name, played_at, unsubmitted)
                VALUES (?, ?, 0, 'same-beatmap', 'Same beatmap', ?, 0)
                """, h.ProfileId, $"retry-{i}", 1_700_000_000L + i);
        }

        var eligibility = Eligibility.Vanilla;
        var firstPage = Stats.RecentPlays(h.Db, h.ProfileId, 0, 25, eligibility, "collapse");
        var firstRun = Assert.IsType<IncompletePlay>(Assert.Single(firstPage));
        Assert.Equal(200, firstRun.Attempts);

        var expandedPage = Stats.RecentPlays(h.Db, h.ProfileId, 0, 251, eligibility, "collapse");
        var expandedRun = Assert.IsType<IncompletePlay>(Assert.Single(expandedPage));
        Assert.Equal(2_001, expandedRun.Attempts);
        Assert.Equal(2_001, expandedRun.Ids.Count);
        Assert.Equal(2_001d, Stats.RecentPlayTotal(h.Db, h.ProfileId, 0, eligibility, "collapse"));
    }

    private static void AddIncomplete(TempDb h, string key, int unsubmitted, object? hiddenAt)
    {
        h.Db.Run("""
            INSERT INTO incomplete_plays
              (profile_id, dedupe_key, mode, beatmap_md5, beatmap_name, played_at, unsubmitted, hidden_at)
            VALUES (?, ?, 0, ?, ?, ?, ?, ?)
            """, h.ProfileId, key, $"md5-{key}", key, Js.Now(), unsubmitted, hiddenAt);
    }
}
