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

/// <summary>
/// An osu! (standard) play that passed, with the slider breaks counted while it was played. Its
/// replay is tracked as any other; these are its numbers as the replay records them, to find it by.
/// </summary>
internal sealed record StablePass(string Md5, int Mods, string Player, long Score, int MaxCombo, int Great, int Ok, int Meh, int Miss, int SliderBreaks);

/// <summary>What a frame told: a beatmap's ranked status, attempts that ended without a pass, and passes.</summary>
internal sealed record StableEvents(IReadOnlyList<(string Md5, int RankedStatus)> Statuses, IReadOnlyList<StableAttempt> Unfinished, IReadOnlyList<StablePass>? Passes = null)
{
    public static readonly StableEvents None = new([], []);

    public IReadOnlyList<StablePass> Passed => Passes ?? [];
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
/// <item>An osu! (standard) play that reached the results, with its slider breaks: the combo falling
/// without a new miss, as tosu counts them, but only once the combo climbs again before any miss.
/// A slider missed outright drops the combo at its head and is judged a miss at its end, which tosu's
/// rule counts twice. Two in one look (a tenth of a second) count once.</item>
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
        public int SliderBreaks { get; set; }

        /// <summary>A fall in combo with no miss, not yet a slider break: the misses then, and the combo it fell to.</summary>
        public (int Miss, int Combo)? Falling { get; set; }

        /// <summary>One frame's combo and misses: a fall settles as a slider break when the combo climbs before any miss.</summary>
        public void Follow(StablePlay play)
        {
            if (Falling is { } fall)
            {
                if (play.Miss > fall.Miss) Falling = null;
                else if (play.Combo > fall.Combo)
                {
                    SliderBreaks++;
                    Falling = null;
                }
            }
            if (play.Combo < Last.Combo && play.Miss == Last.Miss) Falling = (play.Miss, play.Combo);
        }

        /// <summary>A fall still open when the play ends, with no miss after it, was a slider break.</summary>
        public int SliderBreaksAtEnd => SliderBreaks + (Falling is { } fall && Last.Miss == fall.Miss ? 1 : 0);
    }

    private Attempt? current;
    private (string Md5, int Status)? lastStatus;

    /// <summary>What this frame, read at <paramref name="now"/>, adds.</summary>
    public StableEvents Observe(StableFrame frame, double now)
    {
        var statuses = new List<(string, int)>();
        var unfinished = new List<StableAttempt>();
        var passes = new List<StablePass>();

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
            if (current is null) current = new Attempt(md5, play, frame.Retries, now);
            else current.Follow(play);
            current.Last = play;
            if (play.Judged > 0 && play.Health <= 0 && (play.Mods & NoFail) == 0) current.Failed = true;
        }
        else if (current is not null)
        {
            var atResults = frame.Screen is StableScreen.Results or StableScreen.MultiResults;
            var passed = atResults && !current.Failed;
            if (passed && current.Last is { Mode: 0 } last)
            {
                passes.Add(new StablePass(current.Md5, last.Mods, last.Player, last.Score, last.MaxCombo,
                    last.Great, last.Ok, last.Meh, last.Miss, current.SliderBreaksAtEnd));
            }
            End(unfinished, now, passed);
        }

        return statuses.Count == 0 && unfinished.Count == 0 && passes.Count == 0
            ? StableEvents.None
            : new StableEvents(statuses, unfinished, passes);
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
