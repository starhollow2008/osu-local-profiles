namespace OsuLocalProfiles.Clients.Stable;

/// <summary>
/// An attempt osu!stable kept no replay of: quit, retried, or failed. A pass reaches the app as its
/// replay, so it is never one of these.
/// </summary>
internal sealed record StableAttempt(string Md5, int Mode, int Mods, string Player, double StartedAt, double EndedAt, int Judged, bool Failed)
{
    /// <summary>Who played, or null where osu! doesn't say: nobody signed in plays as "Guest".</summary>
    public string? KnownPlayer => string.IsNullOrWhiteSpace(Player) || Player.Trim().Equals("Guest", StringComparison.OrdinalIgnoreCase) ? null : Player.Trim();
}

/// <summary>What a frame told: a beatmap's ranked status, and attempts that ended without a pass.</summary>
internal sealed record StableEvents(IReadOnlyList<(string Md5, int RankedStatus)> Statuses, IReadOnlyList<StableAttempt> Unfinished)
{
    public static readonly StableEvents None = new([], []);
}

/// <summary>
/// osu!stable's frames turned into what the app records, with no reading of its own, so it is
/// tested with made-up frames.
/// <list type="bullet">
/// <item>A beatmap's ranked status, each time it is seen to change.</item>
/// <item>An attempt that ended anywhere but a results screen: quit, or retried (the retry count
/// moving, or the judgements starting again), or failed in solo play, which ends at the fail screen.</item>
/// <item>A multiplayer fail plays on to the results, and stable writes it no replay, so an attempt whose
/// health ran out without No Fail counts as unfinished wherever it ended.</item>
/// </list>
/// Watched replays are never attempts, nor is one with nothing judged yet.
/// </summary>
internal sealed class StableSession
{
    private const int NoFail = 1 << 0;

    private sealed class Attempt(string md5, StablePlay play, int retries, double startedAt)
    {
        public string Md5 { get; } = md5;
        public int Retries { get; } = retries;
        public double StartedAt { get; } = startedAt;
        public StablePlay Last { get; set; } = play;
        public bool Failed { get; set; }
    }

    private Attempt? current;
    private (string Md5, int Status)? lastStatus;

    /// <summary>What this frame, read at <paramref name="now"/>, adds.</summary>
    public StableEvents Observe(StableFrame frame, double now)
    {
        var statuses = new List<(string, int)>();
        var unfinished = new List<StableAttempt>();

        if (frame.Beatmap is { } beatmap && StableReader.WebStatus(beatmap.RankedStatus) is not null
            && lastStatus != (beatmap.Md5, beatmap.RankedStatus))
        {
            lastStatus = (beatmap.Md5, beatmap.RankedStatus);
            statuses.Add((beatmap.Md5, beatmap.RankedStatus));
        }

        var playing = frame.Screen == StableScreen.Play && !frame.WatchingReplay && frame.Play is not null && frame.Beatmap is not null;
        if (playing)
        {
            var play = frame.Play!;
            var md5 = frame.Beatmap!.Md5;
            var again = current is not null
                && (current.Retries != frame.Retries || current.Md5 != md5 || play.Judged < current.Last.Judged);
            if (again)
            {
                End(unfinished, now, passed: false);
            }
            current ??= new Attempt(md5, play, frame.Retries, now);
            current.Last = play;
            if (play.Judged > 0 && play.Health <= 0 && (play.Mods & NoFail) == 0) current.Failed = true;
        }
        else if (current is not null)
        {
            var atResults = frame.Screen is StableScreen.Results or StableScreen.MultiResults;
            End(unfinished, now, passed: atResults && !current.Failed);
        }

        return statuses.Count == 0 && unfinished.Count == 0 ? StableEvents.None : new StableEvents(statuses, unfinished);
    }

    /// <summary>osu! closed, or reading stopped: an attempt in progress ends unfinished.</summary>
    public IReadOnlyList<StableAttempt> Close(double now)
    {
        var unfinished = new List<StableAttempt>();
        End(unfinished, now, passed: false);
        lastStatus = null;
        return unfinished;
    }

    private void End(List<StableAttempt> into, double now, bool passed)
    {
        if (current is { } a && !passed && a.Last.Judged > 0)
        {
            into.Add(new StableAttempt(a.Md5, a.Last.Mode, a.Last.Mods, a.Last.Player, a.StartedAt, now, a.Last.Judged, a.Failed));
        }
        current = null;
    }
}
