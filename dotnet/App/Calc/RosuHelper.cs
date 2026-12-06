using System.Diagnostics;
using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using OsuLocalProfiles.PpCalculator;

namespace OsuLocalProfiles.Calc;

/// <summary>
/// rosu-pp's osu!standard pp reworks, from 2014 to 2026 (#66): Settings -> Calculator. Built from the
/// wrapper in <c>tools/RosuCalculator/</c> (by cooperative3035) on the player's own machine, never
/// shipped: cargo fetches rosu-pp and its older versions then, and the result is kept in
/// <c>data/rosu-pp/</c>. Like a calculator built from the player's osu! source (<see cref="SourceHelper"/>),
/// one in use prices the whole app, every score is recalculated on a switch, and it never stands in for
/// osu!'s when it fails. Taiko, catch and mania are priced by osu! all the same.
/// </summary>
internal static class RosuHelper
{
    /// <summary>A rework as config.json's <c>ppSource</c> names it: <c>rosu-pp:2019-02</c>.</summary>
    public const string Prefix = "rosu-pp:";

    /// <summary>What a build must answer <c>--check</c> with, or it speaks another protocol.</summary>
    public const string Protocol = "rosu-reworks-3";

    /// <summary>Every rework the wrapper prices, oldest first, by the month it went live.</summary>
    public static readonly string[] Reworks =
    [
        "2014-05", "2014-07", "2015-02", "2015-04", "2018-05", "2019-02", "2021-01",
        "2021-07", "2021-11", "2022-09", "2024-10", "2025-03", "2025-11", "2026-07",
    ];

    /// <summary>
    /// The reworks that read a play's mods with their settings, so a custom rate or Difficulty Adjust
    /// is priced as played. The older ones read only stable's mod bits.
    /// </summary>
    public static readonly string[] ReadLazerMods = ["2024-10", "2025-03", "2025-11", "2026-07"];

    /// <summary>
    /// The wrapper's request line for one score (tools/RosuCalculator/src/main.rs). A rework that reads
    /// only the bits is never asked about mods they can't carry, and it throws with the reason instead.
    /// </summary>
    public static string Request(string rework, string beatmapPath, long[] fields, ReworkMods mods)
    {
        if (!ReadLazerMods.Contains(rework) && mods.BitsCantCarry is { } reason) throw new InvalidOperationException(reason);
        return string.Join('\t', [rework, beatmapPath, .. fields.Select(n => n.ToString(CultureInfo.InvariantCulture)), mods.Lazer]);
    }

    private static readonly string[] SourceFiles = ["Cargo.toml", "Cargo.lock", "src/main.rs"];

    private static readonly TimeSpan BuildTimeout = TimeSpan.FromMinutes(30);

    /// <summary>The rework a <c>ppSource</c> names, or null when it names none this app knows.</summary>
    public static string? Rework(string? source) =>
        source is not null && source.StartsWith(Prefix, StringComparison.Ordinal) && Reworks.Contains(source[Prefix.Length..])
            ? source[Prefix.Length..]
            : null;

    /// <summary>How a score priced by it is labelled: <c>rosu-pp 2019-02</c>.</summary>
    public static string Label(string rework) => $"rosu-pp {rework}";

    private static string RootOf(string dataDir) => NodePath.Join(dataDir, "rosu-pp");

    private static string BinaryName => OperatingSystem.IsWindows() ? "rework.exe" : "rework";

    /// <summary>
    /// The wrapper's source as a short hash, line endings aside. A build records it, so one made from
    /// an older wrapper is built again. Null when the source can't be read.
    /// </summary>
    public static string? Stamp(string sourceDir)
    {
        try
        {
            var text = string.Concat(SourceFiles.Select(f => File.ReadAllText(NodePath.Join(sourceDir, f)).Replace("\r\n", "\n")));
            return Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(text)))[..12];
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            return null;
        }
    }

    /// <summary>The build, as <c>data/rosu-pp/rosu.json</c> records it: its program and the source it was built from.</summary>
    public static (string Binary, string? Stamp, double BuiltAt)? Built(string dataDir)
    {
        try
        {
            if (!JsonText.TryParse(File.ReadAllText(NodePath.Join(RootOf(dataDir), "rosu.json")), out var built)) return null;
            if (!Js.IsString(Js.Get(built, "binary"), out var binary) || !File.Exists(binary)) return null;
            var stamp = Js.IsString(Js.Get(built, "stamp"), out var s) ? s : null;
            var at = Js.Get(built, "builtAt") is { ValueKind: JsonValueKind.Number } n ? n.GetDouble() : 0;
            return (binary, stamp, at);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            return null;
        }
    }

    /// <summary>Built from an older wrapper than this app's: it may not answer what this one asks.</summary>
    public static bool Outdated(string dataDir, string sourceDir) =>
        Built(dataDir) is { } built && Stamp(sourceDir) is { } now && built.Stamp != now;

    /// <summary>Whether Rust's <c>cargo</c> answers on this machine, which building needs.</summary>
    public static bool CargoFound() => Cargo() is not null;

    /// <summary>
    /// Rust's <c>cargo</c>: on the PATH, or where Rust's installer puts it (<c>CARGO_HOME</c>, or
    /// <c>.cargo/bin</c> in the user's home). The installer adds that folder to the PATH, but a program
    /// already running keeps the PATH it started with, so Rust installed while the app runs is found
    /// without restarting it. Null when neither answers.
    /// </summary>
    /// <param name="home">The user's home folder; the tests give their own.</param>
    /// <param name="path">Whether to try the PATH first; the tests leave it out.</param>
    public static string? Cargo(string? home = null, bool path = true)
    {
        if (path && Answers("cargo")) return "cargo";
        var cargoHome = Environment.GetEnvironmentVariable("CARGO_HOME") is { Length: > 0 } set
            ? set
            : NodePath.Join(home ?? Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".cargo");
        var installed = NodePath.Join(cargoHome, "bin", OperatingSystem.IsWindows() ? "cargo.exe" : "cargo");
        return File.Exists(installed) && Answers(installed) ? installed : null;
    }

    /// <summary>Whether <paramref name="cargo"/> runs and says its version.</summary>
    private static bool Answers(string cargo)
    {
        try
        {
            using var process = Process.Start(new ProcessStartInfo(cargo, "--version")
            {
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
            });
            if (process is null) return false;
            if (!process.WaitForExit(10_000))
            {
                process.Kill(true);
                return false;
            }
            return process.ExitCode == 0;
        }
        catch (Exception e) when (e is System.ComponentModel.Win32Exception or InvalidOperationException)
        {
            return false;
        }
    }

    /// <summary>
    /// Build the wrapper from <paramref name="sourceDir"/> with cargo, into <c>data/rosu-pp/</c>. Its
    /// build folder, hundreds of MB, is deleted afterwards, keeping the one program. Throws with the
    /// end of cargo's own output when it fails.
    /// </summary>
    public static async Task Build(string sourceDir, string dataDir, Action<string>? onOutput = null)
    {
        var stamp = Stamp(sourceDir) ?? throw new InvalidOperationException("this app's rosu-pp wrapper (tools/RosuCalculator) is missing");
        var root = RootOf(dataDir);
        var project = NodePath.Join(root, "project");
        var target = NodePath.Join(root, "target");
        foreach (var file in SourceFiles)
        {
            var to = NodePath.Join(project, file);
            Directory.CreateDirectory(Path.GetDirectoryName(to)!);
            File.Copy(NodePath.Join(sourceDir, file), to, true);
        }

        var cargo = Cargo() ?? throw new InvalidOperationException("building rosu-pp needs Rust's cargo, which was not found");
        var start = new ProcessStartInfo(cargo)
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            WorkingDirectory = project,
        };
        // Found in Rust's own folder rather than on the PATH: the rest of Rust lives beside it, so the
        // build looks there too.
        if (Path.IsPathRooted(cargo))
        {
            start.Environment["PATH"] = $"{Path.GetDirectoryName(cargo)}{Path.PathSeparator}{Environment.GetEnvironmentVariable("PATH")}";
        }
        foreach (var arg in new[] { "build", "--release", "--locked", "--target-dir", target }) start.ArgumentList.Add(arg);
        Process process;
        try
        {
            process = Process.Start(start) ?? throw new InvalidOperationException("cargo did not start");
        }
        catch (System.ComponentModel.Win32Exception)
        {
            throw new InvalidOperationException("building rosu-pp needs Rust's cargo, which was not found");
        }

        var tail = new List<string>();
        void Line(string? line)
        {
            if (string.IsNullOrWhiteSpace(line)) return;
            lock (tail)
            {
                tail.Add(line.Trim());
                if (tail.Count > 12) tail.RemoveAt(0);
            }
            onOutput?.Invoke(line.Trim());
        }
        using (process)
        {
            // cargo reports its progress on stderr.
            process.OutputDataReceived += (_, e) => Line(e.Data);
            process.ErrorDataReceived += (_, e) => Line(e.Data);
            process.BeginOutputReadLine();
            process.BeginErrorReadLine();
            using var timeout = new CancellationTokenSource(BuildTimeout);
            try
            {
                await process.WaitForExitAsync(timeout.Token);
            }
            catch (OperationCanceledException)
            {
                process.Kill(true);
                throw new InvalidOperationException("building rosu-pp took more than 30 minutes and was stopped");
            }
            if (process.ExitCode != 0)
            {
                lock (tail) throw new InvalidOperationException($"the build failed:{(char)10}{string.Join((char)10, tail.TakeLast(8))}");
            }
        }

        // The program alone, in a folder of its own: one still running keeps its own until the next start.
        var dir = NodePath.Join(root, $"build-{Js.NumberToString(Js.Now())}");
        Directory.CreateDirectory(dir);
        var binary = NodePath.Join(dir, BinaryName);
        File.Copy(NodePath.Join(target, "release", BinaryName), binary, true);
        if (!OperatingSystem.IsWindows()) File.SetUnixFileMode(binary, (UnixFileMode)0b111_101_101);
        File.WriteAllText(NodePath.Join(root, "rosu.json"), JsonText.Stringify(new { binary, stamp, builtAt = Js.Now() }) + "\n");

        foreach (var old in Directory.GetDirectories(root).Where(d => Path.GetFileName(d).StartsWith("build-", StringComparison.Ordinal) && d != dir))
        {
            Quietly(() => Directory.Delete(old, true));
        }
        Quietly(() => Directory.Delete(target, true));
    }

    private static void Quietly(Action act)
    {
        try
        {
            act();
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            /* in use: the next build tries again */
        }
    }
}

/// <summary>
/// A rosu-pp build, started once and asked one score per line (tools/RosuCalculator/src/main.rs).
/// One request at a time: osu!'s calculator asks it from inside its own request.
/// </summary>
internal sealed class RosuProcess : IDisposable
{
    private static readonly TimeSpan Timeout = TimeSpan.FromSeconds(25);

    private readonly Process process;
    private readonly object gate = new();

    private RosuProcess(Process process) => this.process = process;

    /// <summary>Started, and said it is ready with the protocol this app speaks; otherwise null.</summary>
    public static RosuProcess? Start(string binary)
    {
        Process process;
        try
        {
            process = Process.Start(new ProcessStartInfo(binary)
            {
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardInput = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                StandardOutputEncoding = new UTF8Encoding(false),
                StandardInputEncoding = new UTF8Encoding(false),
            }) ?? throw new InvalidOperationException();
        }
        catch (Exception e) when (e is System.ComponentModel.Win32Exception or InvalidOperationException)
        {
            return null;
        }
        process.StandardInput.AutoFlush = true;
        _ = process.StandardError.BaseStream.CopyToAsync(Stream.Null);
        var helper = new RosuProcess(process);
        if (helper.ReadLine() == $"ready {RosuHelper.Protocol}") return helper;
        helper.Dispose();
        return null;
    }

    private string? ReadLine()
    {
        var line = process.StandardOutput.ReadLineAsync();
        return line.Wait(Timeout) ? line.Result : null;
    }

    /// <summary>
    /// One score: pp, stars, and aim, speed, accuracy, flashlight and reading pp. Throws with the
    /// rework's own reason when it can't price it.
    /// </summary>
    public double[] Calculate(string rework, string beatmapPath, long[] fields, ReworkMods mods)
    {
        var request = RosuHelper.Request(rework, beatmapPath, fields, mods);
        lock (gate)
        {
            if (process.HasExited) throw new InvalidOperationException("the rosu-pp calculator stopped");
            process.StandardInput.WriteLine(request);
            // One that stops answering is stopped: a late answer would be taken for the next request's.
            if (ReadLine() is not { } answer)
            {
                Dispose();
                throw new TimeoutException("the rosu-pp calculator did not answer");
            }
            if (answer.StartsWith("error ", StringComparison.Ordinal)) throw new InvalidOperationException(answer[6..]);
            if (!answer.StartsWith("ok ", StringComparison.Ordinal)) throw new InvalidOperationException("the rosu-pp calculator answered something else");
            var values = answer[3..].Split(' ').Select(s => double.Parse(s, CultureInfo.InvariantCulture)).ToArray();
            if (values.Length != 7 || values.Any(v => !double.IsFinite(v))) throw new InvalidOperationException("the rosu-pp calculator answered something else");
            return values;
        }
    }

    public void Dispose()
    {
        try
        {
            if (!process.HasExited) process.Kill(true);
        }
        catch (Exception e) when (e is InvalidOperationException or System.ComponentModel.Win32Exception)
        {
            /* gone */
        }
        process.Dispose();
    }
}
