using System.Runtime.InteropServices;
using OsuLocalProfiles;
using OsuLocalProfiles.Calc;
using OsuLocalProfiles.Db;
using OsuLocalProfiles.Http;

/*
 * The C# port of osu! local profiles (docs/csharp-port.md). Not shipped: until the switch-over the
 * Node app is the product. It opens data/ as the Node app does, writing to it, so it never runs on
 * the same folder as a Node app that is running.
 *
 *   osu-local-profiles-app [--root <install dir>] [--check-only]
 */

// Checks run by scripts/ against the Node app's own answers; never part of running the app.
if (args.Length > 0 && args[0] == "--dev") return OsuLocalProfiles.DevCommands.Run(args[1..]);

// UTF-8 wherever it goes, as Node writes: the tray launcher keeps it as data/logs/app.log, and a
// beatmap title in Japanese must not reach it in the console's code page.
Console.OutputEncoding = new System.Text.UTF8Encoding(false);

string? root = null;
// Verify the install and exit, rather than starting to track: does it find osu!, and does it find
// the pp calculator? What a package proves itself with before it ships (scripts/package.mjs).
var checkOnly = false;
for (var i = 0; i < args.Length; i++)
{
    switch (args[i])
    {
        case "--root" when i + 1 < args.Length:
            root = args[++i];
            break;
        case "--check-only":
            checkOnly = true;
            break;
        default:
            Console.Error.WriteLine($"unknown argument: {args[i]}");
            Console.Error.WriteLine("usage: osu-local-profiles-app [--root <install dir>] [--check-only]");
            return 2;
    }
}

string? Env(string name) => Environment.GetEnvironmentVariable(name);
var fromTray = Instance.LaunchedFromTray(Env);
var withComputer = Instance.StartedWithComputer(Env);

Console.WriteLine("\n  osu! local profiles");
Console.WriteLine("  -------------------");

var paths = AppPaths.Resolve(root);
var config = AppConfig.Load(paths.DataDir);
var url = $"http://localhost:{config.Port}";

/*
 * Already running: ask its open Local Profiles page to reload. Only open a browser URL if no page
 * is listening. --check-only never serves, so it has nothing to collide with.
 */
var running = checkOnly ? default : await Instance.FindRunningInstance(config.Port);
if (running.Running)
{
    var runningUrl = $"http://localhost:{running.Port}";
    Console.WriteLine($"\n  Already running{(running.Version is null ? "" : $" ({running.Version})")} -> {runningUrl}");
    if (withComputer) return 0;
    if (await Instance.ReopenPage(running.Port))
        Console.WriteLine("  Asked the open Local Profiles page to reload.\n");
    else if (!withComputer)
    {
        Console.WriteLine("  No page is open; opening Local Profiles.\n");
        Browser.Open(runningUrl);
    }
    return 0;
}

/*
 * A reset asked for from Settings -> System, applied here: after the check that no other copy is
 * running on data/, and before config.json is read for good or the database is opened.
 */
var reset = checkOnly ? new HashSet<string>() : AppReset.ApplyToFiles(paths.DataDir);
if (reset.Count > 0)
{
    config = AppConfig.Load(paths.DataDir);
    url = $"http://localhost:{config.Port}";
    if (reset.Contains(AppReset.Settings) || reset.Contains(AppReset.App))
    {
        try
        {
            await StartWithComputer.Set(false, StartWithComputer.Where.Of(paths.InstallDir));
        }
        catch (Exception e) when (e is not OutOfMemoryException)
        {
            /* a copy that cannot start with the computer has nothing to turn off */
        }
    }
    Console.WriteLine($"\n  Reset: {string.Join(", ", AppReset.Parts.Where(reset.Contains))}");
}

/*
 * The update check and the update itself, reading config.json's switches on every use so a
 * change applies at once.
 */
var updater = new OsuLocalProfiles.Update.Updater(paths.InstallDir, paths.DataDir, paths.Version,
    () => config["autoUpdate"] is { ValueKind: System.Text.Json.JsonValueKind.True },
    () => config["checkForUpdates"] is not { ValueKind: System.Text.Json.JsonValueKind.False });

/*
 * A newer build downloaded ahead of time, by Auto-update or "When I quit", that the last run did
 * not get to install at its quit: install it now, before anything is tracked, and come back as
 * the new version.
 */
if (!checkOnly && updater.InstallAtStart() is { } pending)
{
    Console.WriteLine($"\n  Installing update {pending.Version}...");
    Console.WriteLine("  It was downloaded earlier; the app starts again once it is in place.\n");
    return pending.ExitCode;
}

var dbFile = Path.Combine(paths.DataDir, "profiles.db");

/*
 * Find osu!: what the profile pointed at, then where it was found before, then everywhere it is
 * normally installed, and only once ever a search of the whole machine. Remembered in
 * config.json.
 */
var discovery = await OsuLocalProfiles.Clients.Discover.Run(
    config.Strings("installRoots"), config.Strings("discoveredRoots"), NodePath.Join(paths.DataDir, "mcosu"),
    noSearch: Js.Truthy(config["searchedForInstalls"]),
    onProgress: (dirs, _, _) => Console.Write($"\r  searching for osu!... {dirs} folders"));
var installs = discovery.Installs;
config.Save(paths.DataDir);
config.RememberDiscovery(discovery, paths.DataDir);
if (installs.Count == 0)
{
    Console.WriteLine("\n  No osu! installation found.");
    Console.WriteLine("  The page opens anyway: use Options -> Settings -> Tracking -> osu! folders to point at it.");
    /*
     * "osu! is not where I looked" and "the pp calculator will not load" are separate faults, so
     * --check-only reports both from one run, which also lets CI, where there is never an osu!
     * install, check the calculator on each platform. A normal run carries on with nothing to
     * watch, so the page is there to say where osu! is.
     */
    if (checkOnly)
    {
        ReportPpCalculator();
        ReportRankCurves();
        return 1;
    }
}
foreach (var install in installs)
{
    var kind = install.Development ? "lazer (development)" : install.Kind;
    Console.WriteLine($"  found {kind,-6} {install.Root}{(install.OnlineDb is null ? "" : "  (+ online.db)")}");
}
var extra = discovery.Candidates.Count - installs.Count;
if (extra > 0) Console.WriteLine($"  ({extra} other osu! folder(s) found -- Options -> Settings -> Tracking -> osu! folders to switch)");

/*
 * A backup restored from the page is swapped in here, before anything opens the database it
 * replaces. What it replaced is moved aside, never deleted.
 */
var restored = Backup.ApplyPendingRestore(paths.DataDir, DateTime.Now);
if (restored.Applied) Console.WriteLine($"\n  Restored a backup. What was here before is in {restored.Aside}\n");
else if (restored.Error is not null) Console.WriteLine($"\n  The backup could not be restored, and nothing was changed: {restored.Error}\n");

// Decided before the database is created: only a brand-new install is welcomed, never one upgraded
// from a version that had no welcome.
var firstRun = !File.Exists(dbFile);
using var db = Database.Open(dbFile);
AppReset.ApplyToDatabase(db, reset, config.ProfileName);
OsuLocalProfiles.Update.Notes.SeedSeenVersion(db, paths.Version(), paths.DataDir);
// Rank curves this install built from newer dumps than the ones it carries (docs/rank-self-update.md).
OsuLocalProfiles.Calc.RankRefresh.LoadStored(db);
// A restored database remembers the app last running when the backup was made: without this,
// importPlaysWhileClosed would read everything since as a gap the app was closed for.
if (restored.Applied) OsuLocalProfiles.Tracker.CatchUp.MarkRunning(db);
// config.json's profileName only names the very first profile; after that they are the page's.
Profiles.SeedFirst(db, config.ProfileName);
if (firstRun) ProfileData.OfferWelcome(db);
ProfileData.SeedStarRatingNotice(db, firstRun);
// Before any request is answered: the favourite lists must agree with the setting as it stands.
Favorites.SyncSharing(db, config["sharedFavorites"] is not { ValueKind: System.Text.Json.JsonValueKind.False });
var active = Profiles.Get(db, Profiles.ActiveId(db))!;
// The gap the app was closed for, read before this run stamps itself.
var gapSince = OsuLocalProfiles.Tracker.CatchUp.Since(OsuLocalProfiles.Tracker.CatchUp.LastRunAt(db), active.TrackingSince);

// --check-only stops here, before the beatmap index, which is slow and beside the question.
if (checkOnly)
{
    var ok = ReportPpCalculator() & ReportRankCurves();
    Console.WriteLine($"  data: {paths.DataDir}");
    return ok ? 0 : 1;
}

/*
 * osu!'s calculators, in-process. There is no fallback calculator on purpose: a second
 * implementation would disagree by a few percent and leave one profile holding scores computed two
 * different ways. The same goes for one built from the player's osu! source (roadmap 5.70): when it
 * will not start, nothing prices in its place.
 */
var ppSource = Js.IsString(config["ppSource"], out var source) ? source : "";
var (calculator, calculatorProblem) = await PpSource.StartupCalculator(ppSource, paths.DataDir);
if (calculator is not null && OsuLocalProfiles.Calc.RosuHelper.Rework(ppSource) is not null)
{
    Console.WriteLine($"\n  pp: osu!standard by {calculator.Version}, the rest by osu!'s official calculator ({calculator.OtherModesVersion})");
}
else if (calculator is not null && ppSource.Length > 0)
{
    Console.WriteLine($"\n  pp: osu!'s calculator from your osu! source at {ppSource} ({calculator.Version})");
}
else if (calculator is not null)
{
    Console.WriteLine($"\n  pp: osu!'s official calculator ({calculator.Version})");
}
else if (ppSource.Length > 0)
{
    Console.WriteLine($"\n  WARNING: {calculatorProblem}.");
    Console.WriteLine("  Scores will still be tracked, but with no pp or star rating.");
    Console.WriteLine("  Build it again from Settings -> pp calculator, or switch back to the release there.");
}
else
{
    Console.WriteLine($"\n  pp: NOT AVAILABLE -- scores would be tracked with no pp or star rating ({calculatorProblem})");
}

/*
 * Reachable four ways, and two can arrive together, so only the first one counts. `deliberate`
 * is Quit from the page or the tray, or Ctrl+C: not the launcher dying or the system stopping the
 * app. Only a deliberate stop installs an update waiting for the quit.
 */
var stopped = new TaskCompletionSource<(int Code, bool Deliberate)>(TaskCreationOptions.RunContinuationsAsynchronously);
void Shutdown(int code, bool deliberate) => stopped.TrySetResult((code, deliberate));
// Set when an update was handed to its swapper, which the launcher then waits for by its pid.
var handedOff = false;
// Set when the stop is the tray's Quit, which the launcher follows with a kill 15 seconds later.
var launcherQuit = false;

// GitHub Pages and Google Drive, each only once the player connects it (dotnet/App/Cloud/).
using var cloudHttp = new HttpClient { Timeout = TimeSpan.FromMinutes(10) };
var github = new OsuLocalProfiles.Cloud.GitHubPages(cloudHttp, paths.DataDir);
var drive = new OsuLocalProfiles.Cloud.GoogleDrive(cloudHttp, paths.DataDir, () =>
{
    var at = DateTimeOffset.Now;
    return (OsuLocalProfiles.Cloud.GoogleDrive.FileName(at.LocalDateTime), Backup.Create(db, paths.DataDir, at));
});

var resolver = new OsuLocalProfiles.Clients.BeatmapResolver(db, installs);
var tracker = new OsuLocalProfiles.Tracker.PlayTracker(db, resolver, installs, active.Id, active.TrackingSince, calculator);
// Settings -> Tracking: whether osu!stable is read while it runs, asked each time it looks.
tracker.StableMemoryEnabled = () => config["readStableMemory"] is not { ValueKind: System.Text.Json.JsonValueKind.False };
Startup.Announce(db, tracker);

/*
 * Settings -> pp calculator: the player's osu! source, or the release. Written through the same
 * re-read-then-save as the page's other switches, so a hand edit made while the app runs survives.
 */
var ppSources = new PpSource(PpSourceTracker.Of(tracker), paths.DataDir,
    NodePath.Join(paths.InstallDir, "tools", "PpCalculator", "Program.cs"),
    () => Js.IsString(config["ppSource"], out var current) ? current : "",
    chosen => AppConfig.Update(paths.DataDir, current => current["ppSource"] = config["ppSource"] = JsonText.From(chosen)),
    // Said on the page too, not only in the console: pp has stopped, and Settings is the fix.
    startupProblem: ppSource.Length > 0 ? calculatorProblem : null);

var appEvents = new LiveFeed();
var app = Server.Build(new ServerOptions
{
    Db = db,
    Paths = paths,
    Config = config,
    Port = config.Port,
    OnQuit = () => Shutdown(0, true),
    /*
     * Only when what started the app starts it again on this exit code: the tray launcher, or
     * start.sh, start.bat and npm start's loops. With no update in progress there is no swap to
     * wait for. Restart, a restored backup and a reset are applied that way. Never a copy of its
     * own, which nothing could stop.
     */
    OnRestart = Instance.LauncherRestarts(Env) ? () => Shutdown(RestartExitCode, false) : null,
    Folders = new OsuLocalProfiles.Clients.OsuFolders(config, OsuLocalProfiles.Clients.OsuFolders.SaveInto(paths.DataDir), installs,
        discovery, NodePath.Join(paths.DataDir, "mcosu")),
    FromTray = fromTray,
    Calculator = calculator,
    PpSource = ppSources,
    StatusKnown = resolver.KnowsStatus,
    Installs = installs,
    Machine = OsuLocalProfiles.Clients.DetectEnvironment.Current(),
    Tracker = tracker,
    Events = appEvents,
    Updater = updater,
    GitHub = github,
    Drive = drive,
    OnUpdateExit = code =>
    {
        handedOff = true;
        Shutdown(code, false);
    },
});

Console.CancelKeyPress += (_, e) =>
{
    e.Cancel = true;
    Shutdown(0, true);
};
using var sigterm = PosixSignalRegistration.Create(PosixSignal.SIGTERM, context =>
{
    context.Cancel = true;
    Shutdown(0, false);
});
if (fromTray)
{
    // The launcher's other message is whether the connection is metered, which Auto-update heeds.
    _ = Instance.StopWhenLauncherCloses(Console.OpenStandardInput(), deliberate =>
    {
        launcherQuit = deliberate;
        Shutdown(0, deliberate);
    }, message =>
    {
        if (message.ValueKind == System.Text.Json.JsonValueKind.Object && message.TryGetProperty("metered", out var metered))
        {
            updater.SetMetered(metered.ValueKind switch
            {
                System.Text.Json.JsonValueKind.True => true,
                System.Text.Json.JsonValueKind.False => false,
                _ => null,
            });
        }
    });
}

// The index first, then what needs it, in the order the Node app runs them.
var roots = installs
    .SelectMany(i => i.BeatmapRoots.Select(p => new OsuLocalProfiles.Clients.IndexRoot(p, i.Kind != "lazer")))
    .ToList();
roots = [.. roots.Where((r, n) => roots.FindIndex(o => OsuLocalProfiles.Tracker.PlayTracker.SamePath(o.Path, r.Path)) == n)];
_ = Startup.AfterIndex(db, tracker, roots, gapSince, paths.DataDir);
tracker.Start();

await app.StartAsync();
// Metadata enrichment starts only after the local API is serving. Batch imports have already
// committed their IDs and can return without waiting for any external service.
Favorites.EnqueueAllMissingDetails(db, config["sharedFavorites"] is not { ValueKind: System.Text.Json.JsonValueKind.False });
var metadataWorkerTask = new FavoriteMetadataWorker(db, OsuLocalProfiles.Clients.OsuWeb.Shared, appEvents)
    .Run(app.Lifetime.ApplicationStopping);
Console.WriteLine($"\n  osu! local profiles {paths.Version() ?? "(unknown version)"}, C# port");
Console.WriteLine($"  data: {paths.DataDir}");
Console.WriteLine($"  {url}");
await Startup.Banner(db, tracker, active, fromTray);
// When the app last ran, so the next launch knows the gap it was closed for. Stamped as it runs
// too, so a crash loses at most the heartbeat's worth.
OsuLocalProfiles.Tracker.CatchUp.MarkRunning(db);
using var heartbeat = new Timer(_ => OsuLocalProfiles.Tracker.CatchUp.MarkRunning(db), null,
    TimeSpan.FromMilliseconds(OsuLocalProfiles.Tracker.CatchUp.HeartbeatMs), TimeSpan.FromMilliseconds(OsuLocalProfiles.Tracker.CatchUp.HeartbeatMs));
if (Js.Truthy(config["openBrowser"]) && !withComputer)
{
    // A tab left open while the server was stopped reconnects its EventSource when this server
    // comes back. Give that reconnect time to arrive and reload the existing tab before opening
    // another one. With no old page, this still opens the browser as it always did.
    if (await Instance.ReopenPage(config.Port, TimeSpan.FromSeconds(2.5)))
        Console.WriteLine("  Reconnected the open Local Profiles page.\n");
    else
        Browser.Open(url);
}

// What the last update left behind: a rollback copy, the unpacked release it ran from.
var leftovers = updater.PruneLeftovers();
if (leftovers.Removed.Count > 0)
{
    Console.WriteLine($"  Cleaned up after the last update: {string.Join(", ", leftovers.Removed)} ({leftovers.Bytes / 1024 / 1024:F0}MB)\n");
}
// Once a day, and an hour after a failed check; nothing while checkForUpdates is off.
using var updateChecks = updater.KeepChecking();
// Newer rank curves from data.ppy.sh, at most once a day and only when one may be out; nothing
// while updateRankEstimates is off.
using var rankHttp = new HttpClient { Timeout = TimeSpan.FromMinutes(2) };
rankHttp.DefaultRequestHeaders.UserAgent.ParseAdd("osu-local-profiles");
using var rankChecks = new OsuLocalProfiles.Calc.RankRefresh(db,
    () => config["updateRankEstimates"] is not { ValueKind: System.Text.Json.JsonValueKind.False }, rankHttp).KeepChecking();
// GitHub Pages' auto-update: the page built as Save as a web page builds it, in a browser no one sees.
using var pagesAuto = new OsuLocalProfiles.Cloud.PagesAutoUpdate(github,
    () => Screenshot.Queued(() => Screenshot.ShareCopy($"http://127.0.0.1:{config.Port}/?export=1")));
tracker.Score += _ => pagesAuto.ScoreSet();
// A Drive backup the last quit couldn't finish, done a minute in.
if (drive.Unfinished)
{
    _ = Task.Delay(TimeSpan.FromMinutes(1)).ContinueWith(_ => drive.BackUp(), TaskScheduler.Default).Unwrap()
        .ContinueWith(t => _ = t.Exception, TaskContinuationOptions.OnlyOnFaulted);
}

var (exitCode, deliberate) = await stopped.Task;
Console.WriteLine("\n  stopping...");
if (deliberate && exitCode == 0 && updater.InstallAtQuit() is { } installing)
{
    Console.WriteLine($"  installing update {installing}; it is there the next time the app starts");
}
heartbeat.Dispose();
tracker.Stop();
// Google Drive, at a deliberate quit and at most daily. The tray's Quit is followed by a kill, so a
// backup that can't finish before it is left for the next start.
if (deliberate && exitCode == 0 && drive.DueAtQuit(Js.Now()))
{
    Console.WriteLine("  backing up to Google Drive...");
    try
    {
        await drive.BackUp().WaitAsync(launcherQuit ? TimeSpan.FromSeconds(12) : TimeSpan.FromMinutes(2));
        Console.WriteLine("  backed up");
    }
    catch (TimeoutException)
    {
        Console.WriteLine("  the backup didn't finish in time; it is tried again at the next start");
    }
    catch (Exception e) when (e is InvalidOperationException or HttpRequestException or TaskCanceledException)
    {
        Console.WriteLine($"  backup failed: {e.Message}");
    }
}
OsuLocalProfiles.Tracker.CatchUp.MarkRunning(db);
await app.StopAsync();
// FetchBeatmapset doesn't take the stopping token, so let an in-flight request finish before the
// worker can touch the shared database again. The claimed job is recoverable on the next start.
await metadataWorkerTask;
await app.DisposeAsync();
if (exitCode == RestartExitCode && !handedOff)
{
    // Left by an update long finished, a swapper pid would have the launcher wait on whatever
    // process has that number now.
    try
    {
        File.Delete(Path.Combine(paths.DataDir, "update", "swapper.pid"));
    }
    catch (Exception e) when (e is IOException or UnauthorizedAccessException)
    {
        /* the launcher waits a moment longer */
    }
}
return exitCode;

partial class Program
{
    /// <summary>Load osu!'s calculator and say whether it worked, as --check-only reports it.</summary>
    private static bool ReportPpCalculator()
    {
        var (calculator, problem) = OfficialCalculator.Create();
        if (calculator is not null)
        {
            Console.WriteLine("\n  pp: osu!'s official calculator");
            return true;
        }
        Console.WriteLine($"\n  pp: NOT AVAILABLE -- scores would be tracked with no pp or star rating ({problem})");
        return false;
    }

    /// <summary>Whether this build can read data.ppy.sh's archives, to keep its rank curves current (docs/rank-self-update.md).</summary>
    private static bool ReportRankCurves()
    {
        var ok = OsuLocalProfiles.Calc.Bzip2Blocks.SelfCheck();
        Console.WriteLine(ok ? "  rank curves: can read data.ppy.sh's archives" : "  rank curves: CANNOT read data.ppy.sh's archives -- they would never update");
        return ok;
    }

    /// <summary>What tells the tray launcher to start the app again (src/update/index.ts).</summary>
    private const int RestartExitCode = 75;
}
