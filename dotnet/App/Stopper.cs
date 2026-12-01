namespace OsuLocalProfiles;

/// <summary>
/// The Stop button of a long job (#56): an import of past plays, a recalculation of every score, or
/// an import from an osu! account. The job asks <see cref="Begin"/> for a token as it starts and
/// looks at it between one play or score and the next, so what is done is kept and nothing is left
/// half-written; <see cref="End"/> lets it go once the job is over. Stop does nothing between jobs.
/// </summary>
internal sealed class Stopper
{
    private readonly object gate = new();
    private CancellationTokenSource? source;
    private int users;

    /// <summary>
    /// The token of the job under way, or a new one when none is. Jobs that queue behind one another
    /// (two imports) share it, so Stop stops them all; one started after a Stop gets a token of its own,
    /// even while the stopped one is still finishing its last play.
    /// </summary>
    public CancellationToken Begin()
    {
        lock (gate)
        {
            if (source is null || source.IsCancellationRequested) source = new CancellationTokenSource();
            users++;
            return source.Token;
        }
    }

    /// <summary>One job over; the last lets the token go, so the next starts afresh.</summary>
    public void End()
    {
        lock (gate)
        {
            if (users > 0) users--;
            if (users > 0 || source is null) return;
            source.Dispose();
            source = null;
        }
    }

    /// <summary>Whether a job that can be stopped is under way, for the page's Stop button.</summary>
    public bool Running
    {
        get
        {
            lock (gate) return users > 0 && source is { IsCancellationRequested: false };
        }
    }

    /// <summary>Stop the job under way. False when nothing is running.</summary>
    public bool Stop()
    {
        lock (gate)
        {
            if (source is null || users == 0) return false;
            source.Cancel();
            return true;
        }
    }
}
