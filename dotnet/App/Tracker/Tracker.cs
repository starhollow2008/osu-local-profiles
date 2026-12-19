using System.Diagnostics;
using System.Text.Json;
using OsuLocalProfiles.Calc;
using OsuLocalProfiles.Clients;
using OsuLocalProfiles.Db;
using OsuLocalProfiles.Replays;
using OsuLocalProfiles.Settings;

namespace OsuLocalProfiles.Tracker;

/// <summary>A play the filter turned away, as the page is told of it.</summary>
internal sealed record FilteredPlay(string Title, string? TitleOriginal, string Criterion, string Kind, double At, long ProfileId = 0);

/// <summary>A replay turned away as another player's, or one that could not be read.</summary>
internal sealed record RefusedPlay(string Reason, double At, string? Player = null, string? Title = null, string? TitleOriginal = null, long ProfileId = 0);

/// <summary>The beatmap index as the page shows it: whether it is working, whether to say so, and plays waiting on it.</summary>
internal sealed record IndexState(bool Active, bool Visible, string Phase, long Scanned, long Total, long Indexed, bool FirstRun, int Waiting, string? Error);

/// <summary>An import in progress: walking the folders, then importing what it found.</summary>
internal sealed record ImportState(bool Active, string Phase, long Scanned, long Files, long Done, long Total, string Origin);

/// <summary>What an import brought in, and whether Stop ended it early (#56).</summary>
internal sealed record BackfillResult(int Imported, int Unfinished, int Attempts, int Skipped, int Filtered, int OtherPlayers, long Scanned, double Since, double? Until,
    bool Stopped = false);

/// <summary>What an import takes: replays, plays lazer's log saw but osu! kept no replay of, and attempts osu! could not submit.</summary>
internal sealed record BackfillSources(bool Replays, bool Unfinished, bool Attempts)
{
    public static readonly BackfillSources ReplaysOnly = new(true, false, false);
    public static readonly BackfillSources Everything = new(true, true, true);
}

/// <summary>What Track anyway did: tracked, already there, the replay gone, or unreadable.</summary>
internal sealed record TrackAnywayResult(string Status, string? Kind = null);

/// <summary>What an import of lazer's log would bring in, as Check previews it.</summary>
internal sealed record LogBackfillPreview(int Unfinished, int Attempts, int AlreadyTracked, int Unresolved, int Filtered, int Sessions, double? Earliest, double? Latest);

/// <summary>
/// Watches osu! and writes what it plays: src/tracker/index.ts. Every write goes through one queue,
/// so two plays can never be ingested at once, and imports, recalculations and live plays take turns.
/// </summary>
internal sealed class PlayTracker(Database db, BeatmapResolver resolver, IReadOnlyList<OsuInstall> installs, long profileId,
    double trackingSince, OfficialCalculator? official, double? liveSince = null)
{
    /// <summary>Marks the one-off repair of stable mods read from part of their bitmask as done.</summary>
    private const string RedecodedKey = "legacyModsRedecoded";

    /// <summary>An index this quick is not worth a progress bar.</summary>
    private const double QuietIndexMs = 1500;

    private readonly object gate = new();
    private readonly NekiPlays neki = new(installs);
    // osu!stable's slider breaks, counted live, waiting for their replays (Tracker/SliderBreaks.cs).
    private readonly Dictionary<long, SliderBreakLog> sliderBreaks = [];
    private Task queue = Task.CompletedTask;
    private ReplayWatcher? watcher;
    private LogWatcher? logWatcher;
    private List<McosuWatcher> mcosuWatchers = [];
    private List<NekiWatcher> nekiWatchers = [];
    private SongsWatcher? songsWatcher;
    private StableWatcher? stableWatcher;
    private bool enabled;
    private double liveFrom;
    private long profile = profileId;
    private HashSet<long> trackingProfiles = Profiles.TrackingIds(db, profileId).ToHashSet();
    private double since = trackingSince;
    private OfficialCalculator? calculator = official;
    private int added, filtered, refused;
    private IndexState index = new(false, false, "indexing", 0, 0, 0, false, 0, null);
    private ImportState importing = new(false, "scanning", 0, 0, 0, 0, "import");
    private int importsPending;
    private long importEmittedAt = long.MinValue;
    private Task<RecomputeResult>? recalculation;

    public event Action<IngestedScore>? Score;
    public event Action<IngestedIncomplete>? IncompletePlay;
    public event Action<string>? Skip;
    public event Action<FilteredPlay>? Filtered;
    public event Action<RefusedPlay>? Refused;
    public event Action<Exception>? Error;
    public event Action<IndexState>? Indexing;
    public event Action<BackfillResult>? CaughtUp;
    public event Action<ImportState>? Importing;
    public event Action<int, int>? Recalculating;
    public event Action<RecomputeResult>? Recalculated;

    public BeatmapResolver Beatmaps => resolver;

    /// <summary>
    /// Whether to read osu!stable while it runs (<c>readStableMemory</c>): asked on every look, so
    /// turning it off in Settings takes effect at once. On when nothing says otherwise.
    /// </summary>
    public Func<bool> StableMemoryEnabled { get; set; } = () => true;

    /// <summary>Where reading osu!stable stands (<see cref="StableReading"/>), or null with no osu!stable to read.</summary>
    public string? StableReadingState => stableWatcher?.State;

    /// <summary>Stop for imports of past plays, and for recalculating every score (#56).</summary>
    public Stopper ImportStop { get; } = new();
    public Stopper RecalculationStop { get; } = new();
    public bool IsTracking => enabled;

    /// <summary>Plays from before this are not live tracking's: the later of the tracking start and the launch.</summary>
    public double LiveCutoff => Math.Max(since, liveFrom);

    public int ScoresAdded => added;
    public int PlaysFiltered => filtered;
    public int PlaysRefused => refused;
    public long ProfileId => profile;
    public IReadOnlyCollection<long> TrackingProfileIds => trackingProfiles.ToArray();

    private TrackingFilter CurrentFilter(long? profileId = null) => SettingsStore.Get(db, profileId ?? profile).TrackingFilter;

    /// <summary>A new score as the page hears of it: with what it did to the total pp in its ruleset (#62).</summary>
    private IngestedScore Announced(IngestedScore score, long profileId)
    {
        var rules = Eligibility.Of(SettingsStore.Get(db, profileId), resolver.KnowsStatus);
        return score with
        {
            ProfileId = profileId,
            ProfilePpChange = PpChange.Total(db, profileId, score.Mode, rules) - PpChange.Total(db, profileId, score.Mode, rules, without: [score.Id]),
        };
    }

    public bool FilterNarrowing => TrackingFilter.Narrows(CurrentFilter());

    public PlayerIdentity PlayerIdentity => Players.Resolve(db, profile, installs);

    public IndexState IndexState
    {
        get
        {
            lock (gate) return index;
        }
    }

    public ImportState ImportState
    {
        get
        {
            lock (gate) return importing;
        }
    }

    public string? CalculatorVersion => calculator?.Version;
    public OfficialCalculator? Calculator => calculator;
    public long StaleScores => Recompute.CountStale(db, profile);
    public bool IsRecalculating => recalculation is not null;

    private void ReportImport(bool now = false)
    {
        ImportState state;
        lock (gate)
        {
            var at = Stopwatch.GetTimestamp();
            if (!now && Stopwatch.GetElapsedTime(importEmittedAt, at).TotalMilliseconds < 250) return;
            importEmittedAt = at;
            state = importing;
        }
        Importing?.Invoke(state);
    }

    /// <summary>
    /// Build the beatmap index, reporting as it goes. Started at once, beside the queue: plays that
    /// arrive meanwhile wait behind it, since resolving them needs it.
    /// </summary>
    public Task IndexBeatmaps(IReadOnlyList<IndexRoot> roots)
    {
        var started = Stopwatch.GetTimestamp();
        var lastEmit = long.MinValue;
        lock (gate) index = index with { Active = true, Visible = false, Error = null };
        void Report(bool final = false)
        {
            IndexState state;
            lock (gate)
            {
                index = index with { Visible = index.Active && (index.FirstRun || Stopwatch.GetElapsedTime(started).TotalMilliseconds > QuietIndexMs) };
                var now = Stopwatch.GetTimestamp();
                if (!final && lastEmit != long.MinValue && Stopwatch.GetElapsedTime(lastEmit, now).TotalMilliseconds < 250) return;
                lastEmit = now;
                state = index;
            }
            Indexing?.Invoke(state);
        }

        var run = Task.Run(() =>
        {
            try
            {
                Clients.Beatmaps.IndexFiles(db, roots, p =>
                {
                    lock (gate) index = index with { Phase = p.Phase, Scanned = p.Scanned, Total = p.Total, Indexed = p.Indexed, FirstRun = p.FirstRun };
                    Report();
                });
            }
            catch (Exception e) when (e is not OutOfMemoryException)
            {
                lock (gate) index = index with { Error = e.Message };
                Error?.Invoke(e);
            }
            finally
            {
                lock (gate) index = index with { Active = false, Waiting = 0 };
                Report(true);
            }
        });
        lock (gate) queue = queue.ContinueWith(_ => run, TaskScheduler.Default).Unwrap().ContinueWith(_ => { }, TaskScheduler.Default);
        return run;
    }

    /// <summary>A play arrived while the index is still being built: it waits, and the page says so.</summary>
    private void Arrived()
    {
        IndexState state;
        lock (gate)
        {
            if (!index.Active) return;
            index = index with { Waiting = index.Waiting + 1 };
            state = index;
        }
        Indexing?.Invoke(state);
    }

    public void SetTrackingSince(double at)
    {
        since = at;
        added = filtered = refused = 0;
    }

    public Task SwitchProfile(long id, double trackingSince) => Enqueue(() =>
    {
        profile = id;
        since = trackingSince;
        added = filtered = refused = 0;
        return Task.FromResult(0);
    });

    public Task SetTrackingProfiles(IEnumerable<long> ids) => Enqueue(() =>
    {
        trackingProfiles = ids.ToHashSet();
        return Task.FromResult(0);
    });

    private long[] LiveProfiles() => trackingProfiles.ToArray();

    private double LiveCutoffFor(long profileId) =>
        Math.Max(Profiles.Get(db, profileId)?.TrackingSince ?? 0, liveFrom);

    private SliderBreakLog SliderBreaksFor(long profileId)
    {
        if (!sliderBreaks.TryGetValue(profileId, out var log)) sliderBreaks[profileId] = log = new SliderBreakLog();
        return log;
    }

    /// <summary>
    /// Start watching: replays (lazer's store and stable's Data/r), lazer's logs, McOsu's scores files,
    /// and stable's Songs folders, so a map downloaded mid-session resolves at once.
    /// </summary>
    public void Start()
    {
        if (watcher is not null) return;
        liveFrom = liveSince ?? Js.Now();
        watcher = new ReplayWatcher(
            Distinct(installs.Where(i => i.Kind != "mcosu").SelectMany(i => i.ReplayDirs())),
            HandleReplay,
            file => Clients.Beatmaps.IndexOneFile(db, file),
            e => Error?.Invoke(e));
        watcher.Start();

        var logDirs = installs.Select(LazerLog.LogDirOf).Where(d => d is not null).Select(d => d!).ToList();
        if (logDirs.Count > 0)
        {
            logWatcher = new LogWatcher(logDirs, HandleLoggedPlays, HandleUnsubmittedAttempts, e => Error?.Invoke(e));
            logWatcher.Start();
        }

        foreach (var install in installs.Where(i => i.Kind == "mcosu"))
        {
            var w = new McosuWatcher(install.Root, install.ReplayDir, HandleReplay, e => Error?.Invoke(e));
            mcosuWatchers.Add(w);
            _ = w.Start();
        }

        // neki's passes arrive as replays; its fails and quits only here. Its own replay folder is
        // made by its update to 1.2.0, which may come while this runs: it lists a play before
        // writing the replay, so that is when to look for the folder.
        foreach (var install in installs.Where(i => i.Kind == "neki"))
        {
            var w = new NekiWatcher(install, neki, HandleNekiPlays, e => Error?.Invoke(e), () => watcher?.WatchNewFolders());
            nekiWatchers.Add(w);
            w.Start();
        }

        // osu!stable's ranked status and the attempts it keeps no replay of, read from the game itself.
        if (installs.Any(i => i.Kind == "stable"))
        {
            stableWatcher = new StableWatcher(() => StableMemoryEnabled(), HandleStableStatuses, HandleStableUnfinished, HandleStablePasses);
            stableWatcher.Start();
        }

        var songs = installs.Where(i => i.Kind != "lazer").SelectMany(i => i.BeatmapRoots).ToList();
        songs = [.. songs.Where((p, n) => songs.FindIndex(o => SamePath(o, p)) == n)];
        if (songs.Count > 0)
        {
            var w = new SongsWatcher(db, songs, e => Error?.Invoke(e));
            w.Start();
            songsWatcher = w;
            resolver.OnMiss = w.Flush;
        }
        enabled = true;
    }

    /// <summary><c>path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()</c>.</summary>
    internal static bool SamePath(string a, string b) => Js.ToLower(NodePath.Resolve(a)) == Js.ToLower(NodePath.Resolve(b));

    /// <summary>Each folder once: neki writes into the stable folder it plays from, which stable's install names too.</summary>
    internal static List<string> Distinct(IEnumerable<string> paths)
    {
        var all = paths.ToList();
        return [.. all.Where((p, n) => all.FindIndex(o => SamePath(o, p)) == n)];
    }

    public void Stop()
    {
        watcher?.Stop();
        watcher = null;
        logWatcher?.Stop();
        logWatcher = null;
        foreach (var w in mcosuWatchers) w.Stop();
        mcosuWatchers = [];
        foreach (var w in nekiWatchers) w.Stop();
        nekiWatchers = [];
        songsWatcher?.Stop();
        songsWatcher = null;
        stableWatcher?.Stop();
        stableWatcher = null;
        resolver.OnMiss = null;
        enabled = false;
    }

    public void SetTracking(bool on)
    {
        if (on) Start();
        else Stop();
    }

    private TrackingFilter ImportFilter(bool applyFilter, long? profileId = null) => applyFilter ? CurrentFilter(profileId) : TrackingFilter.Default();

    /// <summary>The profiles an import fills: the one in view, then every other ticked Track.</summary>
    private long[] ImportTargets() => [profile, .. trackingProfiles.Where(id => id != profile)];

    /// <summary>What an import would bring in, without importing: Check.</summary>
    public Task<(BackfillScan Replays, LogBackfillPreview Log)> PreviewBackfill(double from, bool applyFilter = true, double? until = null,
        IReadOnlyCollection<string>? chosen = null) => Enqueue(async () =>
    {
        var filter = ImportFilter(applyFilter);
        await BuildMcosuReplays(from, chosen);
        var replays = Backfill.ScanForReplays(db, profile, ReplayDirs(chosen), from, until, (resolver, filter), Players.Resolve(db, profile, installs), neki: neki);
        return (replays, PreviewLogs(from, until, filter, chosen));
    });

    private LogBackfillPreview PreviewLogs(double from, double? until, TrackingFilter filter, IReadOnlyCollection<string>? chosen)
    {
        var scan = Incomplete.ScanLogs(db, profile, LogDirs(chosen), from, until);
        var ctx = ImportContext(from, filter);
        int unfinished = 0, attempts = 0, alreadyTracked = scan.AlreadyTracked, unresolved = 0, filteredCount = 0;
        double? earliest = null, latest = null;
        void Tally(IncompleteResult checkedPlay, bool attempt, double at)
        {
            if (checkedPlay.Status == "ready")
            {
                if (attempt) attempts++;
                else unfinished++;
                earliest = earliest is null ? at : Math.Min(earliest.Value, at);
                latest = latest is null ? at : Math.Max(latest.Value, at);
            }
            else if (checkedPlay.Status == "filtered") filteredCount++;
            else if (checkedPlay.Reason == "unresolved") unresolved++;
            else if (checkedPlay.Reason == "duplicate") alreadyTracked++;
        }
        foreach (var play in scan.Unfinished) Tally(Incomplete.CheckPlay(play, ctx), false, play.CountedAt);
        foreach (var attempt in scan.Attempts) Tally(Incomplete.CheckAttempt(attempt, ctx), true, attempt.EndedAt);
        foreach (var play in NekiUnfinished(until, chosen)) Tally(Incomplete.CheckNekiPlay(play, ctx), true, play.PlayedAt);
        return new LogBackfillPreview(unfinished, attempts, alreadyTracked, unresolved, filteredCount, scan.Sessions, earliest, latest);
    }

    private IncompleteContext ImportContext(double from, TrackingFilter filter, string? declines = null, long? profileId = null) =>
        new(db, resolver, profileId ?? profile, from, filter, declines);

    /// <summary>
    /// Import past plays: the replays in osu!'s folders, and what lazer's logs saw but kept no replay
    /// of, from <paramref name="from"/>, as the profile's filter and owner decide.
    /// </summary>
    public Task<BackfillResult> RunBackfill(double from, BackfillSources? sources = null, bool applyFilter = true, string origin = "import",
        double? until = null, IReadOnlyCollection<string>? chosen = null)
    {
        sources ??= BackfillSources.ReplaysOnly;
        var stop = ImportStop.Begin();
        var first = false;
        lock (gate)
        {
            importsPending++;
            if (!importing.Active)
            {
                importing = new ImportState(true, "scanning", 0, 0, 0, 0, origin);
                first = true;
            }
        }
        if (first) ReportImport(true);

        var run = Enqueue(async () =>
        {
            int imported = 0, unfinished = 0, attempts = 0, skipped = 0, filteredCount = 0, otherPlayers = 0;
            long scanned = 0;
            BackfillResult Result() => new(imported, unfinished, attempts, skipped, filteredCount, otherPlayers, scanned, from, until, stop.IsCancellationRequested);
            // Stopped while it waited its turn behind another.
            if (stop.IsCancellationRequested) return Result();
            lock (gate) importing = new ImportState(true, "scanning", 0, 0, 0, 0, origin);
            ReportImport(true);
            // Every profile ticked Track gets what it would have had live: the one in view first, whose
            // counts are the ones the import reports.
            if (sources.Replays) await BuildMcosuReplays(from, chosen);
            foreach (var target in ImportTargets())
            {
                var mine = target == profile;
                var filter = ImportFilter(applyFilter, target);
                var owner = Players.Resolve(db, target, installs);

                if (sources.Replays)
                {
                    BackfillScan scan;
                    try
                    {
                        scan = Backfill.ScanForReplays(db, target, ReplayDirs(chosen), from, until, owner: owner,
                            onOtherPlayer: RecordOtherPlayer(origin, target),
                            onScanned: (n, files) =>
                            {
                                // Stop while it looks through the folders: nothing has been written yet.
                                stop.ThrowIfCancellationRequested();
                                lock (gate) importing = importing with { Scanned = n, Files = files };
                                ReportImport();
                            });
                    }
                    catch (OperationCanceledException)
                    {
                        return Result();
                    }
                    if (mine)
                    {
                        scanned = scan.Scanned;
                        otherPlayers = scan.OtherPlayers.Sum(p => p.Count);
                    }
                    // One bar for every profile: each adds its own plays to the total.
                    lock (gate) importing = importing with { Phase = "importing", Total = (mine ? 0 : importing.Total) + scan.Candidates.Count(c => !c.Duplicate) };
                    ReportImport(true);
                    foreach (var candidate in scan.Candidates)
                    {
                        if (stop.IsCancellationRequested) return Result();
                        if (candidate.Duplicate)
                        {
                            if (mine) skipped++;
                            continue;
                        }
                        lock (gate) importing = importing with { Done = importing.Done + 1 };
                        ReportImport();
                        var result = await Ingest.ReplayFile(candidate.File,
                            new IngestContext(db, resolver, target, from, calculator, filter, owner, origin, Neki: neki));
                        if (!mine) continue;
                        if (result.Status == "added")
                        {
                            imported++;
                            Interlocked.Increment(ref added);
                        }
                        else if (result.Status == "incomplete")
                        {
                            attempts++;
                        }
                        else if (result.Status == "filtered")
                        {
                            filteredCount++;
                            Interlocked.Increment(ref filtered);
                        }
                        else skipped++;
                    }
                }

                if ((sources.Unfinished || sources.Attempts) && !stop.IsCancellationRequested)
                {
                    var scan = Incomplete.ScanLogs(db, target, LogDirs(chosen), from, until);
                    var ctx = ImportContext(from, filter, origin, target);
                    bool Tally(string status)
                    {
                        if (!mine) return false;
                        if (status == "filtered")
                        {
                            filteredCount++;
                            Interlocked.Increment(ref filtered);
                        }
                        else if (status == "skipped") skipped++;
                        return status == "added";
                    }
                    if (sources.Unfinished)
                    {
                        foreach (var play in scan.Unfinished)
                        {
                            if (stop.IsCancellationRequested) return Result();
                            if (Tally(Incomplete.IngestPlay(play, ctx).Status)) unfinished++;
                        }
                    }
                    if (sources.Attempts)
                    {
                        foreach (var attempt in scan.Attempts)
                        {
                            if (stop.IsCancellationRequested) return Result();
                            if (Tally(Incomplete.IngestAttempt(attempt, ctx).Status)) attempts++;
                        }
                        foreach (var play in NekiUnfinished(until, chosen))
                        {
                            if (stop.IsCancellationRequested) return Result();
                            if (Tally(Incomplete.IngestNekiPlay(play, ctx).Status)) attempts++;
                        }
                    }
                }
            }
            return Result();
        });
        void Finish()
        {
            ImportStop.End();
            lock (gate)
            {
                importsPending--;
                if (importsPending > 0) return;
                importing = importing with { Active = false };
            }
            ReportImport(true);
        }
        run.ContinueWith(_ => Finish(), TaskScheduler.Default);
        return run;
    }

    /// <summary>One replay file, dropped into Import past plays: into every ticked profile, said as the one in view took it.</summary>
    public Task<IngestOutcome> ImportReplayFile(string file, bool applyFilter = true) => Enqueue(async () =>
    {
        var shared = new SharedReplay();
        IngestOutcome? mine = null;
        foreach (var target in ImportTargets())
        {
            var result = await Ingest.ReplayFile(file, new IngestContext(db, resolver, target, 0, calculator, ImportFilter(applyFilter, target),
                Players.Resolve(db, target, installs), "import", Neki: neki, Shared: shared));
            mine ??= result;
        }
        if (mine!.Status == "added") Interlocked.Increment(ref added);
        else if (mine.Status == "filtered") Interlocked.Increment(ref filtered);
        return mine;
    });

    /// <summary>A replay this app built for a score from its osu! link or entered by hand: nothing to filter or refuse.</summary>
    public Task<IngestOutcome> ImportBuiltReplay(string file, long? forProfile = null) => Enqueue(async () =>
    {
        var target = forProfile ?? profile;
        var result = await Ingest.ReplayFile(file, new IngestContext(db, resolver, target, 0, calculator, TrackingFilter.Default(), PlayerIdentity.Unknown));
        if (result.Status == "added" && target == profile)
        {
            Interlocked.Increment(ref added);
            Score?.Invoke(Announced(result.Score!, target));
        }
        return result;
    });

    /// <summary>The replays on this machine for scores held as osu!'s figures, each taking its score's place.</summary>
    public Task<int> AttachLocalReplays(long forProfile, IReadOnlyCollection<long>? only = null) => Enqueue(async () =>
    {
        var attached = 0;
        foreach (var match in Backfill.FindLocalReplays(db, forProfile, ReplayDirs(null), only))
        {
            var result = await Ingest.Score(match.Score, match.File,
                new IngestContext(db, resolver, forProfile, 0, calculator, TrackingFilter.Default(), PlayerIdentity.Unknown, Neki: neki));
            if (result.Status == "added") attached++;
        }
        return attached;
    });

    /// <summary>
    /// A replay priced as played, without storing anything: as a stored one would be, or with
    /// <paramref name="pricing"/> in place of that (the pp calculator's mods).
    /// </summary>
    public Task<PpResult?> PriceReplay(string file, PriceOptions? pricing = null) => Enqueue(async () =>
    {
        if (calculator is null) return null;
        var score = Osr.Parse(File.ReadAllBytes(file));
        var beatmap = resolver.Resolve(score.BeatmapMD5);
        return await Pricing.PriceAsPlayed(file, beatmap, calculator, pricing ?? Mods.ScorePricing(score, beatmap.OsuPath));
    });

    /// <summary>A perfect play's judgements on a beatmap, from the calculator in use; null when it cannot say.</summary>
    public Task<Calc.PerfectPlay?> PerfectJudgements(string osuPath, int mode, IReadOnlyList<JsonElement> mods) =>
        Enqueue(async () => calculator is null ? null : await calculator.Judgements(osuPath, mode, mods));

    /// <summary>A beatmap as song select describes it for a ruleset and mods, from the calculator in use; null when it cannot say.</summary>
    public Task<Calc.DifficultyInfo?> BeatmapDifficulty(string osuPath, int mode, IReadOnlyList<JsonElement> mods) =>
        Enqueue(async () => calculator is null ? null : await calculator.Difficulty(osuPath, mode, mods));

    /// <summary>
    /// A beatmap's star rating without mods in a ruleset: its own for a list of beatmaps to pick
    /// from, the score's for a converted play's card. Kept for as long as the same calculator is in
    /// use, since a list asks for the same ones again.
    /// </summary>
    public Task<double?> BeatmapStars(string osuPath, string md5, int mode) => Enqueue(async () =>
    {
        if (calculator is null) return null;
        if (!ReferenceEquals(starsFrom, calculator))
        {
            starsCache.Clear();
            starsFrom = calculator;
        }
        var key = $"{md5}:{mode}";
        if (starsCache.TryGetValue(key, out var known)) return known;
        var stars = (await calculator.Difficulty(osuPath, mode, []))?.Stars;
        starsCache[key] = stars;
        return stars;
    });

    /// <summary>Star ratings already worked out by <see cref="BeatmapStars"/>, and by which calculator. Only touched on the queue.</summary>
    private readonly Dictionary<string, double?> starsCache = new(StringComparer.Ordinal);
    private Calc.OfficialCalculator? starsFrom;

    /// <summary>Whether osu! ranks these mods, from the calculator in use; null when it cannot say.</summary>
    public Task<bool?> ModsRanked(int mode, JsonElement mods) =>
        Enqueue(async () => calculator is null ? null : (await calculator.Ranked(mode, mods, null))?.Ranked);

    /// <summary>
    /// Import what was played while the app was closed, when the profile asked for it and there is a
    /// gap: everything, through the same import as Import past plays.
    /// </summary>
    public async Task<BackfillResult?> RunCatchUp(double? gap)
    {
        if (gap is not { } from) return null;
        if (!SettingsStore.Get(db, profile).ImportPlaysWhileClosed) return null;
        var result = await RunBackfill(from, BackfillSources.Everything, true, "catch-up");
        CaughtUp?.Invoke(result);
        return result;
    }

    private Action<string, ReplayScore, string> RecordOtherPlayer(string origin, long profileId) => (file, score, player) =>
    {
        var (title, titleOriginal) = Ingest.Describe(resolver.Resolve(score.BeatmapMD5), score.BeatmapMD5);
        Declined.Record(db, profileId, new Decline("score", Ingest.DedupeKey(score), "another-player", null, player, origin,
            title, titleOriginal, score.Mode, score.PlayedAtMs, file, null));
    };

    /// <summary>Track a play the app turned away, one at a time: past the filter and the owner check.</summary>
    public Task<TrackAnywayResult> TrackAnyway(long id) => Enqueue(async () =>
    {
        var target = profile;
        var row = db.FirstRow("SELECT kind, replay_path, recording FROM declined_plays WHERE profile_id = ? AND id = ?", target, id)
            ?? throw new InvalidOperationException("that play is not in the list any more");

        if (row.Str("kind") == "incomplete")
        {
            if (row.Str("recording") is not { } json || System.Text.Json.JsonSerializer.Deserialize<Recording>(json, JsonText.Options) is not { } recording)
            {
                throw new InvalidOperationException("nothing was recorded to track that play from");
            }
            var played = Incomplete.IngestRecording(recording, new IncompleteContext(db, resolver, target, 0, TrackingFilter.Default()));
            Declined.ForgetById(db, target, id);
            if (played.Status != "added") return new TrackAnywayResult("already");
            IncompletePlay?.Invoke(played.Play! with { ProfileId = target });
            return new TrackAnywayResult("tracked", "incomplete");
        }

        if (row.Str("replay_path") is not { } replayPath || !(File.Exists(replayPath) || Directory.Exists(replayPath))) return new TrackAnywayResult("missing");
        var result = await Ingest.ReplayFile(replayPath, new IngestContext(db, resolver, target, 0, calculator, TrackingFilter.Default(), PlayerIdentity.Unknown, Neki: neki));
        if (result is { Status: "skipped", Reason: "unparseable" }) return new TrackAnywayResult("unparseable");
        Declined.ForgetById(db, target, id);
        if (result.Status != "added") return new TrackAnywayResult("already");
        Interlocked.Increment(ref added);
        Score?.Invoke(Announced(result.Score!, target));
        return new TrackAnywayResult("tracked", "score");
    });

    /// <summary>Plays turned away under a name since confirmed as the player's own, tracked now.</summary>
    public Task<int> RetrackOwnNames() => Enqueue(async () =>
    {
        var target = profile;
        var identity = Players.Resolve(db, target, installs);
        var tracked = 0;
        foreach (var row in Declined.OtherPlayerDeclines(db, target))
        {
            if (row.Player is null || !identity.Names.Contains(Js.ToLower(Js.Trim(row.Player)))) continue;
            if (row.ReplayPath is null || !(File.Exists(row.ReplayPath) || Directory.Exists(row.ReplayPath))) continue;
            var result = await Ingest.ReplayFile(row.ReplayPath, new IngestContext(db, resolver, target, 0, calculator, CurrentFilter(), identity, row.Source, Neki: neki));
            if (result.Status == "added")
            {
                tracked++;
                Interlocked.Increment(ref added);
                Score?.Invoke(Announced(result.Score!, target));
            }
            else if (result.Status == "skipped" && result.Reason is not ("another-player" or "unparseable"))
            {
                Declined.ForgetById(db, target, row.Id);
            }
        }
        return tracked;
    });

    public Task<RecomputeResult> RecomputeAll(bool onlyMissing, Action<int, int>? onProgress = null) => Enqueue(async () =>
    {
        var current = calculator ?? throw new InvalidOperationException("the pp calculator is not available");
        return await Recompute.Scores(db, resolver, profile, current, onlyMissing, null, onProgress);
    });

    public Task<RecomputeResult?> RecomputeScore(long id, long forProfile) => Enqueue(async () =>
        calculator is null ? null : await Recompute.Scores(db, resolver, forProfile, calculator, ids: [id]));

    /// <summary>
    /// Reprice every score from its replay, or only those another osu! release priced, in batches that
    /// take their turn in the queue, so live plays are not held up behind thousands.
    /// </summary>
    public Task<RecomputeResult> Recalculate(bool outdatedOnly, CancellationToken stop = default)
    {
        var current = calculator;
        if (current is null) return Task.FromException<RecomputeResult>(new InvalidOperationException("the pp calculator is not available"));
        lock (gate)
        {
            if (recalculation is not null) return Task.FromException<RecomputeResult>(new InvalidOperationException("scores are already being recalculated"));
            var batches = outdatedOnly
                ? current.Version is null ? [] : Recompute.Batches(db, current.Version, current.OtherModesVersion)
                : Recompute.Batches(db, null);
            var total = batches.Sum(b => b.Ids.Count);
            async Task<RecomputeResult> Run()
            {
                await Task.Yield();
                try
                {
                    var sum = RecomputeResult.None;
                    var done = 0;
                    Recalculating?.Invoke(done, total);
                    foreach (var batch in batches)
                    {
                        if (stop.IsCancellationRequested)
                        {
                            sum = sum with { Stopped = true };
                            break;
                        }
                        var step = await Enqueue(() => Recompute.Scores(db, resolver, batch.ProfileId, current, ids: batch.Ids, stop: stop));
                        sum += step;
                        done += batch.Ids.Count;
                        Recalculating?.Invoke(done, total);
                    }
                    Recalculated?.Invoke(sum);
                    return sum;
                }
                finally
                {
                    // Over before the task is, so whoever awaited it can start the next one: a
                    // continuation clearing it later refused a switch made straight after another.
                    // The gate is held until this task is recorded below, so it is never cleared first.
                    lock (gate) recalculation = null;
                }
            }
            var task = Run();
            recalculation = task;
            return task;
        }
    }

    /// <summary>A new osu! release: reprice what an older one priced, once per release.</summary>
    public async Task<(string Release, RecomputeResult Result)?> RecalculateAfterUpdate()
    {
        if (calculator?.RecalculationKey is not { } release || Recompute.RecalculatedFor(db) == release) return null;
        if (Recompute.Batches(db, calculator.Version, calculator.OtherModesVersion).Count == 0)
        {
            Recompute.MarkRecalculatedFor(db, release);
            return null;
        }
        var result = await Recalculate(true);
        Recompute.MarkRecalculatedFor(db, release);
        return (release, result);
    }

    /// <summary>
    /// Scores stored before this version could read them fully: priced while their beatmap was not
    /// found, or (once) stable plays whose mods were read from part of their bitmask.
    /// </summary>
    public async Task<RecomputeResult?> RepairScores()
    {
        var relabelled = await Enqueue(() =>
        {
            FollowNekiReplays();
            return Task.FromResult(RelabelNekiPlays());
        });
        if (calculator is not { } current) return null;
        var redecode = !db.Exists("SELECT 1 AS hit FROM kv WHERE key = ?", RedecodedKey);
        var rows = Recompute.FoundBeatmapIds(db).Concat(redecode ? Recompute.MisdecodedIds(db) : []).Concat(relabelled)
            .OrderBy(r => r.ProfileId).ToList();
        var sum = RecomputeResult.None;
        foreach (var batch in Recompute.ToBatches(rows))
        {
            sum += await Enqueue(() => Recompute.Scores(db, resolver, batch.ProfileId, current, ids: batch.Ids));
        }
        if (redecode) db.Run("INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)", RedecodedKey, Js.NumberToString(Js.Now()));
        return sum;
    }

    /// <summary>
    /// neki 1.2.0 moves the replays it wrote into osu!stable's folder to its own, under the same
    /// names. A play tracked or declined where it was is pointed at where it is, or it could not be
    /// priced again or downloaded. Returns how many were.
    /// </summary>
    internal int FollowNekiReplays()
    {
        var followed = 0;
        foreach (var install in installs.Where(i => i.Kind == "neki" && i.OwnReplayDir is not null))
        {
            HashSet<string> moved;
            try
            {
                if (!Directory.Exists(install.OwnReplayDir)) continue;
                moved = new(Directory.EnumerateFiles(install.OwnReplayDir!).Select(f => Js.ToLower(NodePath.Basename(f))), StringComparer.Ordinal);
            }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException)
            {
                continue;
            }
            if (moved.Count == 0) continue;
            foreach (var table in new[] { "scores", "declined_plays" })
            {
                foreach (var row in db.All($"SELECT id, replay_path FROM {table} WHERE replay_path IS NOT NULL", r => (Id: r.Long("id"), Path: r.Text("replay_path"))))
                {
                    var name = NodePath.Basename(row.Path);
                    if (!moved.Contains(Js.ToLower(name)) || !SamePath(NodePath.Dirname(row.Path), install.ReplayDir) || File.Exists(row.Path)) continue;
                    db.Run($"UPDATE {table} SET replay_path = ? WHERE id = ?", NodePath.Join(install.OwnReplayDir!, name), row.Id);
                    followed++;
                }
            }
        }
        return followed;
    }

    /// <summary>Marks the plays neki wrote before it was a client as filed under it.</summary>
    private const string NekiRelabelledKey = "nekiPlaysRelabelled";

    /// <summary>
    /// Plays neki wrote that were tracked as stable's or lazer's before neki was a client (roadmap
    /// 5.83), filed under neki once neki is found. Those in lazer's format come back to be priced
    /// again, as the stable plays they are.
    /// </summary>
    internal List<(long Id, long ProfileId)> RelabelNekiPlays()
    {
        var dirs = installs.Where(i => i.Kind == "neki").SelectMany(i => i.ReplayDirs()).ToList();
        if (dirs.Count == 0 || db.Exists("SELECT 1 AS hit FROM kv WHERE key = ?", NekiRelabelledKey)) return [];
        var rows = db.All("""
            SELECT id, profile_id, replay_path FROM scores
             WHERE client IN ('stable', 'lazer') AND replay_path IS NOT NULL AND imported_at IS NULL AND origin IS NULL
            """, r => (Id: r.Long("id"), ProfileId: r.Long("profile_id"), Path: r.Text("replay_path")));
        var reprice = new List<(long Id, long ProfileId)>();
        foreach (var row in rows)
        {
            // neki writes only into the stable folder it plays from and its own: nothing else is read.
            if (!dirs.Any(d => SamePath(NodePath.Dirname(row.Path), d))) continue;
            ReplayScore score;
            try
            {
                score = Osr.Parse(File.ReadAllBytes(row.Path));
            }
            catch (Exception e) when (e is not OutOfMemoryException)
            {
                continue;
            }
            if (!neki.Claims(score, row.Path)) continue;
            // neki's user_id was stored as the player's before; it is not an osu! account.
            db.Run("UPDATE scores SET client = 'neki', player_id = CASE WHEN client = 'lazer' THEN NULL ELSE player_id END WHERE id = ?", row.Id);
            if (score.Client == "neki") reprice.Add((row.Id, row.ProfileId));
        }
        db.Run("INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)", NekiRelabelledKey, Js.NumberToString(Js.Now()));
        return reprice;
    }

    public Task<StatusRefresh?> RefreshStatuses() => Enqueue(() => Task.FromResult(Clients.Beatmaps.RefreshStatuses(db, resolver)));

    /// <summary>Switch to another osu! calculator, then reprice every score with it.</summary>
    public async Task<RecomputeResult> SwitchCalculator(OfficialCalculator next, Action? onSwapped = null)
    {
        if (recalculation is not null) throw new InvalidOperationException("scores are already being recalculated");
        await Enqueue(() =>
        {
            var old = calculator;
            calculator = next;
            if (!ReferenceEquals(old, next)) old?.Dispose();
            return Task.FromResult(0);
        });
        onSwapped?.Invoke();
        var result = await Recalculate(false);
        if (next.RecalculationKey is { } version) Recompute.MarkRecalculatedFor(db, version);
        return result;
    }

    private async Task BuildMcosuReplays(double from, IReadOnlyCollection<string>? chosen)
    {
        foreach (var install in Chosen(chosen).Where(i => i.Kind == "mcosu"))
        {
            try
            {
                await McosuWatcher.BuildReplays(install.Root, install.ReplayDir, from);
            }
            catch (Exception e) when (e is not OutOfMemoryException)
            {
                Error?.Invoke(e);
            }
        }
    }

    private IEnumerable<OsuInstall> Chosen(IReadOnlyCollection<string>? chosen) =>
        chosen is null ? installs : installs.Where(i => chosen.Contains(i.Root));

    private List<string> LogDirs(IReadOnlyCollection<string>? chosen) =>
        [.. Chosen(chosen).Select(LazerLog.LogDirOf).Where(d => d is not null).Select(d => d!)];

    private List<string> ReplayDirs(IReadOnlyCollection<string>? chosen) => Distinct(Chosen(chosen).SelectMany(i => i.ReplayDirs()));

    /// <summary>One task after everything already queued, whether or not those failed.</summary>
    private Task<T> Enqueue<T>(Func<Task<T>> task)
    {
        lock (gate)
        {
            var run = queue.ContinueWith(_ => task(), TaskScheduler.Default).Unwrap();
            queue = run.ContinueWith(_ => { }, TaskScheduler.Default);
            return run;
        }
    }

    /// <summary>Queued work whose failure is reported rather than returned.</summary>
    private void Queue(Func<Task> work)
    {
        lock (gate)
        {
            queue = queue.ContinueWith(_ => work(), TaskScheduler.Default).Unwrap().ContinueWith(t =>
            {
                if (t.Exception?.GetBaseException() is { } e) Error?.Invoke(e);
            }, TaskScheduler.Default);
        }
    }

    private void HandleLoggedPlays(List<LoggedPlay> plays)
    {
        Arrived();
        Queue(() =>
        {
            foreach (var target in LiveProfiles())
            {
                foreach (var play in plays)
                {
                    var result = Incomplete.IngestPlay(play, new IncompleteContext(db, resolver, target, LiveCutoffFor(target), CurrentFilter(target), "live"));
                    if (result.Status == "added") IncompletePlay?.Invoke(result.Play! with { ProfileId = target });
                    else if (result.Status == "filtered") ReportFiltered(result.Title!, result.TitleOriginal, result.Criterion!, "incomplete", target);
                    else if (result.Reason != "passed") Skip?.Invoke(result.Reason!);
                }
            }
            return Task.CompletedTask;
        });
    }

    /// <summary>
    /// neki's fails and quits up to <paramref name="until"/>, oldest first: as many as its
    /// <c>neki.recent.json</c> still lists. How early they start is the import's own <c>since</c>.
    /// </summary>
    private List<NekiRecentPlay> NekiUnfinished(double? until, IReadOnlyCollection<string>? chosen) =>
        [.. Chosen(chosen).Where(i => i.Kind == "neki").SelectMany(neki.Recent)
            .Where(p => !p.Passed && (until is not { } u || p.PlayedAt <= u))
            .OrderBy(p => p.PlayedAt)];

    private void HandleNekiPlays(List<NekiRecentPlay> plays)
    {
        Arrived();
        Queue(() =>
        {
            foreach (var target in LiveProfiles())
            {
                foreach (var play in plays)
                {
                    var result = Incomplete.IngestNekiPlay(play, new IncompleteContext(db, resolver, target, LiveCutoffFor(target), CurrentFilter(target), "live"));
                    if (result.Status == "added") IncompletePlay?.Invoke(result.Play! with { ProfileId = target });
                    else if (result.Status == "filtered") ReportFiltered(result.Title!, result.TitleOriginal, result.Criterion!, "incomplete", target);
                    else Skip?.Invoke(result.Reason!);
                }
            }
            return Task.CompletedTask;
        });
    }

    private void HandleUnsubmittedAttempts(List<UnsubmittedAttempt> attempts)
    {
        Arrived();
        Queue(() =>
        {
            foreach (var target in LiveProfiles())
            {
                foreach (var attempt in attempts)
                {
                    var result = Incomplete.IngestAttempt(attempt, new IncompleteContext(db, resolver, target, LiveCutoffFor(target), CurrentFilter(target), "live"));
                    if (result.Status == "added") IncompletePlay?.Invoke(result.Play! with { ProfileId = target });
                    else if (result.Status == "filtered") ReportFiltered(result.Title!, result.TitleOriginal, result.Criterion!, "incomplete", target);
                    else Skip?.Invoke(result.Reason!);
                }
            }
            return Task.CompletedTask;
        });
    }

    /// <summary>Ranked statuses osu!stable showed: on the beatmaps, and the scores set on them.</summary>
    private void HandleStableStatuses(IReadOnlyList<(string Md5, int RankedStatus)> statuses)
    {
        Queue(() =>
        {
            foreach (var (md5, status) in statuses) Clients.Beatmaps.ApplyStableStatus(db, resolver, md5, status);
            return Task.CompletedTask;
        });
    }

    /// <summary>
    /// osu!stable's passes, with the slider breaks counted while they were played: written to the score
    /// if its replay is tracked already, or kept for it (<see cref="SliderBreakLog"/>).
    /// </summary>
    private void HandleStablePasses(IReadOnlyList<Clients.Stable.StablePass> passes)
    {
        Queue(() =>
        {
            foreach (var target in LiveProfiles())
                foreach (var pass in passes) SliderBreaksFor(target).Record(db, target, pass, Js.Now());
            return Task.CompletedTask;
        });
    }

    /// <summary>
    /// osu!stable's fails, quits and retries. A play under a name that isn't one of the profile's is
    /// someone else's (spectating), and is left out; an unknown identity fails towards yours.
    /// </summary>
    private void HandleStableUnfinished(IReadOnlyList<Clients.Stable.StableAttempt> attempts)
    {
        Arrived();
        Queue(() =>
        {
            foreach (var target in LiveProfiles())
            {
                var identity = Players.Resolve(db, target, installs);
                foreach (var attempt in attempts)
                {
                    // Nobody signed in ("Guest") says nothing about who played, which counts as yours.
                    if (attempt.KnownPlayer is { } player && identity.Names.Count > 0 && !identity.Names.Contains(Js.ToLower(player)))
                    {
                        Skip?.Invoke("another-player");
                        continue;
                    }
                    var result = Incomplete.IngestStablePlay(attempt, new IncompleteContext(db, resolver, target, LiveCutoffFor(target), CurrentFilter(target), "live"));
                    if (result.Status == "added") IncompletePlay?.Invoke(result.Play! with { ProfileId = target });
                    else if (result.Status == "filtered") ReportFiltered(result.Title!, result.TitleOriginal, result.Criterion!, "incomplete", target);
                    else Skip?.Invoke(result.Reason!);
                }
            }
            return Task.CompletedTask;
        });
    }

    private void ReportFiltered(string title, string? titleOriginal, string criterion, string kind, long profileId)
    {
        Interlocked.Increment(ref filtered);
        Filtered?.Invoke(new FilteredPlay(title, titleOriginal, criterion, kind, Js.Now(), profileId));
    }

    private void HandleReplay(string file)
    {
        Arrived();
        double arrivedAt = Js.Now();
        Queue(async () =>
        {
            // Read and priced once, whichever profile gets to it first; each still judges it as its own.
            var shared = new SharedReplay();
            foreach (var target in LiveProfiles())
            {
                var result = await Ingest.ReplayFile(file, new IngestContext(db, resolver, target, LiveCutoffFor(target), calculator, CurrentFilter(target),
                    Players.Resolve(db, target, installs), "live", arrivedAt, neki, SliderBreaksFor(target), shared));
                if (result.Status == "added")
                {
                    Interlocked.Increment(ref added);
                    Score?.Invoke(Announced(result.Score!, target));
                }
                else if (result.Status == "incomplete")
                {
                    IncompletePlay?.Invoke(result.Incomplete! with { ProfileId = target });
                }
                else if (result.Status == "filtered")
                {
                    ReportFiltered(result.Title!, result.TitleOriginal, result.Criterion!, result.Reason == "incomplete" ? "incomplete" : "score", target);
                }
                else if (result.Reason == "another-player")
                {
                    Interlocked.Increment(ref refused);
                    Refused?.Invoke(new RefusedPlay("another-player", Js.Now(), result.Player, result.Title, result.TitleOriginal, target));
                }
                else if (result.Reason == "unparseable")
                {
                    Interlocked.Increment(ref refused);
                    Refused?.Invoke(new RefusedPlay("unparseable", Js.Now(), ProfileId: target));
                }
                else
                {
                    Skip?.Invoke(result.Reason!);
                }
            }
        });
    }
}
