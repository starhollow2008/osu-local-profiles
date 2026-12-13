using OsuLocalProfiles.Clients.Stable;
using OsuLocalProfiles.Db;
using OsuLocalProfiles.Replays;

namespace OsuLocalProfiles.Tracker;

/// <summary>
/// osu!stable's slider breaks, counted while a play was read from memory (<see cref="StableSession"/>)
/// and joined to its score by the numbers its replay records. The pass and the replay arrive in
/// either order: a pass whose score is already tracked is written to it at once, and one that comes
/// first waits here for its replay (<see cref="Take"/>, from <see cref="Ingest"/>). Only osu!
/// (standard) plays from osu!stable itself, the one client read. Nothing else has slider breaks:
/// lazer records missed slider ticks, which its score already shows.
/// </summary>
internal sealed class SliderBreakLog
{
    /// <summary>How long a pass waits for its replay.</summary>
    public static readonly TimeSpan Wait = TimeSpan.FromHours(1);

    private const int Most = 100;

    private readonly object gate = new();
    private readonly List<(string Key, int Breaks, double At)> waiting = [];

    /// <summary>A play's numbers as both a pass and its replay give them.</summary>
    public static string Key(string md5, long score, long maxCombo, long great, long ok, long meh, long miss) =>
        $"{md5.ToLowerInvariant()}|{score}|{maxCombo}|{great}|{ok}|{meh}|{miss}";

    public static string Key(StablePass p) => Key(p.Md5, p.Score, p.MaxCombo, p.Great, p.Ok, p.Meh, p.Miss);

    /// <summary>A replay's key, or null for one that can't have live slider breaks.</summary>
    public static string? Key(ReplayScore s) =>
        s.Client == "stable" && s.Mode == 0 && !string.IsNullOrEmpty(s.BeatmapMD5)
            ? Key(s.BeatmapMD5, s.TotalScore, s.MaxCombo, s.Count300, s.Count100, s.Count50, s.CountMiss)
            : null;

    /// <summary>
    /// A pass just read: written to its score if that is already tracked for <paramref name="profileId"/>,
    /// otherwise kept for its replay. Whether it was written.
    /// </summary>
    public bool Record(Database db, long profileId, StablePass pass, double now)
    {
        var written = db.Serialized(() => db.Run("""
            UPDATE scores SET slider_breaks = ?
             WHERE profile_id = ? AND client = 'stable' AND mode = 0 AND slider_breaks IS NULL
               AND lower(beatmap_md5) = ? AND total_score = ? AND max_combo = ?
               AND count300 = ? AND count100 = ? AND count50 = ? AND count_miss = ?
            """, pass.SliderBreaks, profileId, pass.Md5.ToLowerInvariant(), pass.Score, pass.MaxCombo,
            pass.Great, pass.Ok, pass.Meh, pass.Miss)) > 0;
        if (written) return true;
        lock (gate)
        {
            waiting.RemoveAll(w => now - w.At > Wait.TotalMilliseconds);
            waiting.Add((Key(pass), pass.SliderBreaks, now));
            if (waiting.Count > Most) waiting.RemoveAt(0);
        }
        return false;
    }

    /// <summary>The slider breaks waiting for this replay, taken so no other score gets them.</summary>
    public int? Take(ReplayScore score)
    {
        if (Key(score) is not { } key) return null;
        lock (gate)
        {
            var at = waiting.FindLastIndex(w => w.Key == key);
            if (at < 0) return null;
            var breaks = waiting[at].Breaks;
            waiting.RemoveAt(at);
            return breaks;
        }
    }
}
