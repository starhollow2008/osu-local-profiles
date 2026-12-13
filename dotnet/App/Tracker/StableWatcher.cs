using System.Diagnostics;
using OsuLocalProfiles.Clients.Stable;

namespace OsuLocalProfiles.Tracker;

/// <summary>Where reading osu!stable stands, as Settings -> Tracking says it.</summary>
internal static class StableReading
{
    /// <summary>Turned off in Settings.</summary>
    public const string Off = "off";
    /// <summary>On, and osu!stable isn't running.</summary>
    public const string Waiting = "waiting";
    /// <summary>Reading osu!stable now.</summary>
    public const string Reading = "reading";
    /// <summary>osu!stable is running, but this version of it isn't one the reader recognises.</summary>
    public const string Unrecognised = "unrecognised";
    /// <summary>Not on this system: the reader is Windows only for now.</summary>
    public const string Unsupported = "unsupported";
}

/// <summary>
/// Reads osu!stable while it runs, as overlay tools do (<see cref="StableReader"/>): each beatmap's
/// ranked status as it is selected or played, the attempts stable keeps no replay of, and the
/// slider breaks of a play that passed. A few times a second, ten while a play is on, on its own
/// thread; what it finds goes to the tracker's one queue.
/// </summary>
internal sealed class StableWatcher(
    Func<bool> enabled,
    Action<IReadOnlyList<(string Md5, int RankedStatus)>> onStatuses,
    Action<IReadOnlyList<StableAttempt>> onUnfinished,
    Action<IReadOnlyList<StablePass>>? onPassed = null)
{
    private static readonly TimeSpan Frame = TimeSpan.FromMilliseconds(250);

    /// <summary>During a play: a slider break is the combo falling between two looks, so they come often.</summary>
    private static readonly TimeSpan Playing = TimeSpan.FromMilliseconds(100);
    private static readonly TimeSpan LookAgain = TimeSpan.FromSeconds(3);

    /// <summary>A process looked at this often without the patterns turning up is a version the reader doesn't know.</summary>
    private const int Tries = 20;

    private readonly CancellationTokenSource stop = new();
    private readonly StableSession session = new();
    private readonly Dictionary<int, int> failedAttaches = [];
    private Task? loop;

    public string State { get; private set; } = OperatingSystem.IsWindows() ? StableReading.Waiting : StableReading.Unsupported;

    public void Start()
    {
        if (!OperatingSystem.IsWindows() || loop is not null) return;
        loop = Task.Run(Run);
    }

    public void Stop()
    {
        stop.Cancel();
    }

    private async Task Run()
    {
        IProcessMemory? memory = null;
        StableReader? reader = null;
        void Detach()
        {
            if (reader is not null) Dispatch(StableEvents.None, session.Close(Js.Now()));
            reader = null;
            memory?.Dispose();
            memory = null;
        }

        try
        {
            while (!stop.IsCancellationRequested)
            {
                if (!enabled())
                {
                    Detach();
                    State = StableReading.Off;
                    await Task.Delay(LookAgain, stop.Token);
                    continue;
                }
                if (reader is null)
                {
                    (memory, reader) = Find();
                    if (reader is null)
                    {
                        await Task.Delay(LookAgain, stop.Token);
                        continue;
                    }
                    State = StableReading.Reading;
                }
                if (!reader.Alive)
                {
                    Detach();
                    State = StableReading.Waiting;
                    continue;
                }
                var frame = reader.Frame();
                var events = session.Observe(frame, Js.Now());
                Dispatch(events, []);
                await Task.Delay(frame.Screen == StableScreen.Play ? Playing : Frame, stop.Token);
            }
        }
        catch (OperationCanceledException)
        {
            /* stopped */
        }
        finally
        {
            reader = null;
            memory?.Dispose();
        }
    }

    private void Dispatch(StableEvents events, IReadOnlyList<StableAttempt> closed)
    {
        if (events.Statuses.Count > 0) onStatuses(events.Statuses);
        var unfinished = events.Unfinished.Concat(closed).ToList();
        if (unfinished.Count > 0) onUnfinished(unfinished);
        if (events.Passed.Count > 0) onPassed?.Invoke(events.Passed);
    }

    /// <summary>
    /// osu!stable, opened and recognised, or nothing yet. It is <c>osu!.exe</c>, as lazer is, so
    /// only a 32-bit one is stable. Its patterns turn up once it has started; one that never shows
    /// them is a version the reader doesn't know, given up on until it is started again.
    /// </summary>
    private (IProcessMemory?, StableReader?) Find()
    {
        if (!OperatingSystem.IsWindows()) return (null, null);
        var running = Process.GetProcessesByName("osu!");
        try
        {
            var seen = running.Select(p => p.Id).ToHashSet();
            foreach (var gone in failedAttaches.Keys.Where(id => !seen.Contains(id)).ToList()) failedAttaches.Remove(gone);
            var waiting = StableReading.Waiting;
            foreach (var process in running)
            {
                if (failedAttaches.GetValueOrDefault(process.Id) >= Tries)
                {
                    waiting = StableReading.Unrecognised;
                    continue;
                }
                var memory = WindowsProcessMemory.Open(process.Id);
                if (memory is null) continue;
                if (!memory.Is32Bit)
                {
                    memory.Dispose();
                    continue;
                }
                var reader = StableReader.Attach(memory);
                if (reader is not null)
                {
                    failedAttaches.Remove(process.Id);
                    return (memory, reader);
                }
                memory.Dispose();
                failedAttaches[process.Id] = failedAttaches.GetValueOrDefault(process.Id) + 1;
                if (failedAttaches[process.Id] >= Tries) waiting = StableReading.Unrecognised;
            }
            State = waiting;
            return (null, null);
        }
        finally
        {
            foreach (var p in running) p.Dispose();
        }
    }
}
