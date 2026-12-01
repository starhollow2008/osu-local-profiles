using OsuLocalProfiles.Calc;

namespace OsuLocalProfiles.Tests;

/// <summary>What a score did, or a play would do, to the profile's total pp (#62, #58): dotnet/App/Calc/PpChange.cs.</summary>
public sealed class PpChangeTests : IDisposable
{
    private readonly TempDb h = new();
    private int n;

    public void Dispose() => h.Dispose();

    private long Add(double pp, string md5, int mapStatus = 1, int mode = 0)
    {
        n++;
        h.Db.Run("""
            INSERT INTO scores
              (profile_id, dedupe_key, mode, beatmap_md5, client, mods_json, mods_label,
               count300, count100, count50, count_geki, count_katu, count_miss,
               accuracy, max_combo, total_score, passed, grade, stars, pp,
               map_status, mods_ranked, mods_countable, ranked, played_at)
             VALUES (?,?,?,?,'lazer','[]','None',100,0,0,0,0,0,0.99,100,500000,1,'S',5.0,?,?,1,1,?,?)
            """, h.ProfileId, $"key-{n}", mode, md5, pp, mapStatus, mapStatus is 1 or 2 ? 1 : 0, Js.Now() + n * 1000);
        return Convert.ToInt64(h.Db.Scalar("SELECT last_insert_rowid() AS id"));
    }

    private double Total(int mode = 0) => PpChange.Total(h.Db, h.ProfileId, mode, Eligibility.Vanilla);

    [Fact]
    public void The_total_is_the_profiles_own()
    {
        Add(300, "a");
        Add(250, "b");
        Add(280, "b");
        Add(90, "c", mapStatus: 4);
        Assert.Equal(Stats.Compute(h.Db, h.ProfileId, 0, Eligibility.Vanilla).TotalPp, Total(), 9);
    }

    [Fact]
    public void A_score_moves_the_total_by_what_it_adds_over_the_rest()
    {
        Add(300, "a");
        var second = Add(200, "b");
        // Second on its map: a better score there already counts, so it adds nothing.
        var worse = Add(150, "b");
        var change = PpChange.OfScores(h.Db, h.ProfileId, Eligibility.Vanilla, [second]);
        Assert.Equal(Total() - PpChange.Total(h.Db, h.ProfileId, 0, Eligibility.Vanilla, without: [second]), change[0], 9);
        Assert.True(change[0] > 0);
        Assert.Equal(0, PpChange.OfScores(h.Db, h.ProfileId, Eligibility.Vanilla, [worse])[0], 9);
        Assert.Empty(PpChange.OfScores(h.Db, h.ProfileId, Eligibility.Vanilla, []));
    }

    [Fact]
    public void A_play_counts_as_a_stored_one_would()
    {
        Add(300, "a");
        var now = Total();
        Assert.True(PpChange.Counts(h.Db, Eligibility.Vanilla, new("new", 100, Status.Ranked, true)));
        Assert.True(PpChange.Total(h.Db, h.ProfileId, 0, Eligibility.Vanilla, with: new("new", 100, Status.Ranked, true)) > now);

        // Loved, unranked mods, or no beatmap status: as stored, none counts.
        foreach (var play in new PpChange.Play[] { new("new", 100, 4, true), new("new", 100, Status.Ranked, false), new("new", 100, Status.Unresolved, true) })
        {
            Assert.False(PpChange.Counts(h.Db, Eligibility.Vanilla, play));
            Assert.Equal(now, PpChange.Total(h.Db, h.ProfileId, 0, Eligibility.Vanilla, with: play), 9);
        }

        // Worse than what the map already has: nothing changes.
        Assert.Equal(now, PpChange.Total(h.Db, h.ProfileId, 0, Eligibility.Vanilla, with: new("a", 250, Status.Ranked, true)), 9);
    }

    [Fact]
    public void Several_scores_are_pinned_removed_and_put_back_at_once_leaving_those_already_so()
    {
        var (a, b, c) = (Add(300, "a"), Add(200, "b"), Add(100, "c"));
        Scores.ApplyAction(h.Db, h.ProfileId, b, "pin");
        Scores.ApplyToAll(h.Db, h.ProfileId, [c, a, b], "pin");
        Assert.Equal([b, c, a], Stats.PinnedPlays(h.Db, h.ProfileId, 0, Eligibility.Vanilla).Select(p => Convert.ToInt64(p.Id)));

        Scores.ApplyToAll(h.Db, h.ProfileId, [a, c], "hide");
        Assert.Equal(2L, h.Db.Scalar("SELECT COUNT(*) FROM scores WHERE hidden_at IS NOT NULL"));
        Scores.ApplyToAll(h.Db, h.ProfileId, [a, b, c], "restore");
        Assert.Equal(0L, h.Db.Scalar("SELECT COUNT(*) FROM scores WHERE hidden_at IS NOT NULL"));

        // One that is not this profile's stops the lot.
        Assert.Throws<InvalidOperationException>(() => Scores.ApplyToAll(h.Db, h.ProfileId, [a, 9999], "hide"));
        Assert.Equal(0L, h.Db.Scalar("SELECT COUNT(*) FROM scores WHERE hidden_at IS NOT NULL"));
    }
}
