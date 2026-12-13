using System.Buffers.Binary;
using System.Text;
using OsuLocalProfiles.Clients;
using OsuLocalProfiles.Clients.Stable;
using OsuLocalProfiles.Replays;
using OsuLocalProfiles.Settings;
using OsuLocalProfiles.Tracker;

namespace OsuLocalProfiles.Tests;

/// <summary>
/// Reading osu!stable while it runs (Clients/Stable, Tracker/StableWatcher.cs): tosu's patterns and
/// pointers over a made-up memory laid out as osu!'s is, the frames turned into what is recorded, and
/// what is written. No osu! is needed: the layout is the one tosu reads.
/// </summary>
public sealed class StableMemoryTests : IDisposable
{
    private readonly TempDb h = new();

    public void Dispose() => h.Dispose();

    private const string Md5 = "0123456789abcdef0123456789abcdef";

    /// <summary>One region of memory at <see cref="Start"/>, written by hand.</summary>
    private sealed class FakeMemory : IProcessMemory
    {
        public const long Start = 0x10000;
        private readonly byte[] bytes = new byte[0x4000];

        public bool Alive => true;

        public bool Read(long address, Span<byte> into)
        {
            var at = address - Start;
            if (at < 0 || at + into.Length > bytes.Length) return false;
            bytes.AsSpan((int)at, into.Length).CopyTo(into);
            return true;
        }

        public IEnumerable<(long Start, long Size)> Regions() => [(Start, bytes.Length)];

        public void Bytes(long address, string pattern)
        {
            var parts = pattern.Split(' ');
            for (var i = 0; i < parts.Length; i++) bytes[address - Start + i] = parts[i] == "??" ? (byte)0xAB : Convert.ToByte(parts[i], 16);
        }

        public void Int(long address, long value) => BinaryPrimitives.WriteInt32LittleEndian(bytes.AsSpan((int)(address - Start)), (int)value);
        public void UShort(long address, int value) => BinaryPrimitives.WriteUInt16LittleEndian(bytes.AsSpan((int)(address - Start)), (ushort)value);
        public void Double(long address, double value) => BinaryPrimitives.WriteDoubleLittleEndian(bytes.AsSpan((int)(address - Start)), value);
        public void Byte(long address, byte value) => bytes[address - Start] = value;

        /// <summary>A .NET string object: its length 4 bytes in, then UTF-16.</summary>
        public void String(long address, string text)
        {
            Int(address + 4, text.Length);
            Encoding.Unicode.GetBytes(text).CopyTo(bytes, address - Start + 8);
        }

        public void Dispose() { }
    }

    /// <summary>
    /// osu!stable mid-play, as tosu finds it: each pattern, and the pointers hanging off them to the
    /// beatmap, the retry count, the play and its health bar, the screen, and the replay flag.
    /// </summary>
    private static FakeMemory Playing(int screen = StableScreen.Play, int retries = 2, int mods = 1 << 3 | 1 << 6, double health = 150)
    {
        var m = new FakeMemory();
        const long baseAddr = 0x10100, rulesets = 0x10200, status = 0x10300, canRunSlowly = 0x10400;
        m.Bytes(baseAddr, "F8 01 74 04 83 65");
        m.Bytes(rulesets, "7D 15 A1 ?? ?? ?? ?? 85 C0");
        m.Bytes(status, "48 83 F8 04 73 1E");
        m.Bytes(canRunSlowly, "55 8B EC 80 3D ?? ?? ?? ?? 00 75 26 80 3D");

        // The beatmap: [[base - 0xC]].
        m.Int(baseAddr - 0xc, 0x11000);
        m.Int(0x11000, 0x11100);
        m.Int(0x11100 + 0x6c, 0x11400);
        m.String(0x11400, Md5.ToUpperInvariant());
        m.Int(0x11100 + 0x12c, 4);
        m.Int(0x11100 + 0xc8, 123);
        m.Int(0x11100 + 0xcc, 45);
        // Retries: [[base - 0x33] + 0x8].
        m.Int(baseAddr - 0x33, 0x11800);
        m.Int(0x11800 + 0x8, retries);
        // The play: [[rulesets - 0xB] + 0x4] + 0x64, its score + 0x38 and health bar + 0x40.
        m.Int(rulesets - 0xb, 0x12000);
        m.Int(0x12000 + 0x4, 0x12100);
        m.Int(0x12100 + 0x64, 0x12200);
        m.Int(0x12200 + 0x38, 0x12300);
        m.Int(0x12200 + 0x40, 0x12400);
        m.Int(0x12300 + 0x1c, 0x12500);
        const int key = 0x5a5a5a5a;
        m.Int(0x12500 + 0x8, key);
        m.Int(0x12500 + 0xc, key ^ mods);
        m.Int(0x12300 + 0x28, 0x12600);
        m.String(0x12600, "Tangy");
        m.Int(0x12300 + 0x64, 0);
        m.UShort(0x12300 + 0x68, 321);
        m.UShort(0x12300 + 0x94, 120);
        m.Int(0x12300 + 0x78, 1_234_567);
        m.UShort(0x12300 + 0x8a, 300);
        m.UShort(0x12300 + 0x88, 20);
        m.UShort(0x12300 + 0x8c, 3);
        m.UShort(0x12300 + 0x92, 4);
        m.UShort(0x12300 + 0x8e, 50);
        m.UShort(0x12300 + 0x90, 10);
        m.Double(0x12400 + 0x1c, health);
        // The screen: [[status - 0x4]].
        m.Int(status - 0x4, 0x12800);
        m.Int(0x12800, screen);
        // Watching a replay: [[canRunSlowly + 0x46]].
        m.Int(canRunSlowly + 0x46, 0x12900);
        m.Byte(0x12900, 0);
        return m;
    }

    [Fact]
    public void A_pattern_is_found_with_its_wildcards_and_nowhere_it_is_not()
    {
        var pattern = MemoryPattern.Parse("7D 15 A1 ?? ?? ?? ?? 85 C0");
        Assert.Equal(3, pattern.IndexIn([0, 0, 0, 0x7D, 0x15, 0xA1, 1, 2, 3, 4, 0x85, 0xC0, 0]));
        Assert.Equal(-1, pattern.IndexIn([0x7D, 0x15, 0xA1, 1, 2, 3, 4, 0x85, 0xC1]));
        Assert.Equal(-1, pattern.IndexIn([0x7D, 0x15, 0xA1, 1, 2, 3, 4, 0x85]));
        // A false start just before the real one.
        Assert.Equal(1, MemoryPattern.Parse("7D 15").IndexIn([0x7D, 0x7D, 0x15]));
    }

    [Fact]
    public void The_reader_follows_tosus_pointers_to_the_beatmap_the_play_and_the_screen()
    {
        var reader = StableReader.Attach(Playing())!;
        Assert.NotNull(reader);
        var frame = reader.Frame();
        Assert.Equal(StableScreen.Play, frame.Screen);
        Assert.Equal(new StableBeatmap(Md5, 4, 123, 45), frame.Beatmap);
        Assert.Equal(2, frame.Retries);
        Assert.False(frame.WatchingReplay);
        Assert.Equal(new StablePlay("Tangy", 0, 1 << 3 | 1 << 6, 300, 20, 3, 4, 50, 10, 321, 1_234_567, 150, Combo: 120), frame.Play);
        Assert.Equal(387, frame.Play!.Judged);

        // Off the play screen, no play is read.
        Assert.Null(StableReader.Attach(Playing(StableScreen.SongSelect))!.Frame().Play);
        // A process without the patterns isn't osu!stable, or not a version tosu knows: nothing to read.
        Assert.Null(StableReader.Attach(new FakeMemory()));
    }

    [Fact]
    public void Stables_ranked_status_becomes_osus_web_numbering_and_unknown_says_nothing()
    {
        Assert.Equal(Calc.Status.Ranked, StableReader.WebStatus(4));
        Assert.Equal(Calc.Status.Approved, StableReader.WebStatus(5));
        Assert.Equal(Calc.Status.Qualified, StableReader.WebStatus(6));
        Assert.Equal(Calc.Status.Loved, StableReader.WebStatus(7));
        Assert.Equal(Calc.Status.Pending, StableReader.WebStatus(2));
        Assert.Equal(Calc.Status.Unresolved, StableReader.WebStatus(1));
        Assert.Null(StableReader.WebStatus(0));
    }

    /* ----------------------------------------------------------- the session */

    private static StablePlay Play(int judged, double health = 150, int mods = 0) =>
        new("Tangy", 0, mods, judged, 0, 0, 0, 0, 0, judged, judged * 300, health);

    private static StableFrame At(int screen, StablePlay? play = null, int retries = 0, bool replay = false, int status = 4, string md5 = Md5) =>
        new(screen, new StableBeatmap(md5, status, 1, 1), screen == StableScreen.Play ? play : null, retries, replay);

    /// <summary>The attempts a run of frames leaves unfinished, one second apart.</summary>
    private static List<StableAttempt> Unfinished(params StableFrame[] frames)
    {
        var session = new StableSession();
        var found = new List<StableAttempt>();
        for (var i = 0; i < frames.Length; i++) found.AddRange(session.Observe(frames[i], 1000 * (i + 1)).Unfinished);
        return found;
    }

    [Fact]
    public void A_pass_reaches_the_results_and_leaves_nothing_unfinished()
    {
        Assert.Empty(Unfinished(At(StableScreen.SongSelect), At(StableScreen.Play, Play(10)), At(StableScreen.Play, Play(200)), At(StableScreen.Results)));
    }

    [Fact]
    public void A_quit_retry_or_fail_is_unfinished_from_when_it_started_to_when_it_ended()
    {
        // Quit: back to song select with no results.
        var quit = Assert.Single(Unfinished(At(StableScreen.Play, Play(5)), At(StableScreen.Play, Play(80)), At(StableScreen.SongSelect)));
        Assert.Equal((Md5, 1000.0, 3000.0, 80, false), (quit.Md5, quit.StartedAt, quit.EndedAt, quit.Judged, quit.Failed));

        // Retry: the count moves, or the judgements start again; the next attempt then passes.
        Assert.Single(Unfinished(At(StableScreen.Play, Play(80), 1), At(StableScreen.Play, Play(2), 2), At(StableScreen.Play, Play(300), 2), At(StableScreen.Results)));
        Assert.Single(Unfinished(At(StableScreen.Play, Play(80)), At(StableScreen.Play, Play(1)), At(StableScreen.Results)));

        // A solo fail ends at the fail screen, then song select or a retry.
        var fail = Assert.Single(Unfinished(At(StableScreen.Play, Play(40)), At(StableScreen.Play, Play(60, health: 0)), At(StableScreen.SongSelect)));
        Assert.True(fail.Failed);
        // A multiplayer fail plays on to the results, with no replay written: unfinished all the same.
        Assert.Single(Unfinished(At(StableScreen.Play, Play(40)), At(StableScreen.Play, Play(60, health: 0)), At(StableScreen.Play, Play(400, health: 0)), At(StableScreen.MultiResults)));
        // With No Fail, health at nothing is not a fail.
        Assert.Empty(Unfinished(At(StableScreen.Play, Play(40, health: 0, mods: 1)), At(StableScreen.Results)));
    }

    /// <summary>A moment of a play: so many judged, the combo now, the misses so far, in osu! or another mode.</summary>
    private static StablePlay Moment(int judged, int combo, int miss = 0, int mode = 0, double health = 150) =>
        new("Tangy", mode, 0, judged - miss, 0, 0, miss, 0, 0, Math.Max(combo, 60), judged * 300, health, combo);

    /// <summary>The passes a run of frames reports.</summary>
    private static List<StablePass> Passes(params StableFrame[] frames)
    {
        var session = new StableSession();
        var found = new List<StablePass>();
        for (var i = 0; i < frames.Length; i++) found.AddRange(session.Observe(frames[i], 1000 * (i + 1)).Passed);
        return found;
    }

    [Fact]
    public void A_slider_break_is_the_combo_falling_with_no_miss_then_climbing_again()
    {
        var pass = Assert.Single(Passes(
            At(StableScreen.Play, Moment(10, 10)),
            At(StableScreen.Play, Moment(60, 60)),
            // The combo falls and the misses don't move, then it climbs: a slider break.
            At(StableScreen.Play, Moment(61, 0)),
            At(StableScreen.Play, Moment(90, 29)),
            // It falls with a new miss: a miss, not a slider break.
            At(StableScreen.Play, Moment(91, 0, miss: 1)),
            At(StableScreen.Play, Moment(100, 9, miss: 1)),
            // A slider missed outright: the combo falls at its head, then its end is the miss.
            At(StableScreen.Play, Moment(101, 0, miss: 1)),
            At(StableScreen.Play, Moment(102, 0, miss: 2)),
            At(StableScreen.Play, Moment(110, 8, miss: 2)),
            // A fall still open at the end, with no miss after it, is a slider break.
            At(StableScreen.Play, Moment(111, 0, miss: 2)),
            At(StableScreen.Results)));
        Assert.Equal(2, pass.SliderBreaks);
        // The play's numbers as its replay records them, to find it by.
        Assert.Equal((Md5, 109, 2, 60, 111 * 300L), (pass.Md5, pass.Great, pass.Miss, pass.MaxCombo, pass.Score));
    }

    [Fact]
    public void Only_an_osu_play_that_passes_reports_its_slider_breaks()
    {
        // A retry starts the count again: the attempt that passes is the one reported.
        var retried = Assert.Single(Passes(
            At(StableScreen.Play, Moment(50, 50), 1),
            At(StableScreen.Play, Moment(51, 0), 1),
            At(StableScreen.Play, Moment(5, 5), 2),
            At(StableScreen.Play, Moment(80, 80), 2),
            At(StableScreen.Results)));
        Assert.Equal(0, retried.SliderBreaks);
        // A quit, a fail, and taiko, catch and mania report none.
        Assert.Empty(Passes(At(StableScreen.Play, Moment(50, 50)), At(StableScreen.Play, Moment(51, 0)), At(StableScreen.SongSelect)));
        Assert.Empty(Passes(At(StableScreen.Play, Moment(50, 50)), At(StableScreen.Play, Moment(60, 0, health: 0)), At(StableScreen.Results)));
        Assert.Empty(Passes(At(StableScreen.Play, Moment(50, 50, mode: 1)), At(StableScreen.Play, Moment(51, 0, mode: 1)), At(StableScreen.Results)));
    }

    private static ReplayScore Replay(StablePass p, string client = "stable", int mode = 0) =>
        new(client, mode, 20240101, p.Md5, "Tangy", null, p.Great, p.Ok, p.Meh, 0, 0, p.Miss, (int)p.Score, p.MaxCombo, false, 0,
            1_800_000_000_000, null, null, null, null);

    [Fact]
    public void Slider_breaks_counted_before_the_replay_wait_for_it_and_go_to_that_score_only()
    {
        var log = new SliderBreakLog();
        var pass = new StablePass(Md5, 0, "Tangy", 987_654, 400, 380, 12, 1, 2, SliderBreaks: 3);
        Assert.False(log.Record(h.Db, h.ProfileId, pass, 1000));

        // Another play's replay, or lazer's or another mode's, never takes them.
        Assert.Null(log.Take(Replay(pass with { Score = 1 })));
        Assert.Null(log.Take(Replay(pass, client: "lazer")));
        Assert.Null(log.Take(Replay(pass, mode: 1)));
        Assert.Equal(3, log.Take(Replay(pass)));
        // Taken once.
        Assert.Null(log.Take(Replay(pass)));

        // One that waited past the hour is gone by the next pass.
        log.Record(h.Db, h.ProfileId, pass, 1000);
        log.Record(h.Db, h.ProfileId, pass with { Score = 5 }, 1000 + SliderBreakLog.Wait.TotalMilliseconds + 1);
        Assert.Null(log.Take(Replay(pass)));
    }

    [Fact]
    public void Slider_breaks_counted_after_the_replay_is_tracked_are_written_to_its_score()
    {
        var pass = new StablePass(Md5, 0, "Tangy", 987_654, 400, 380, 12, 1, 2, SliderBreaks: 3);
        h.Db.Run("""
            INSERT INTO scores
              (profile_id, dedupe_key, mode, beatmap_md5, client, mods_json, mods_label,
               count300, count100, count50, count_geki, count_katu, count_miss,
               accuracy, max_combo, total_score, passed, grade, played_at)
             VALUES (?, 'k', 0, ?, 'stable', '[]', 'None', 380, 12, 1, 0, 0, 2, 0.97, 400, 987654, 1, 'A', 0)
            """, h.ProfileId, Md5.ToUpperInvariant());

        // A different play on the same beatmap is left alone, and kept for its own replay.
        var log = new SliderBreakLog();
        Assert.False(log.Record(h.Db, h.ProfileId, pass with { Miss = 3 }, 1000));
        Assert.True(log.Record(h.Db, h.ProfileId, pass, 1000));
        Assert.Equal(3L, h.Db.Scalar("SELECT slider_breaks FROM scores WHERE dedupe_key = 'k'"));
        // Written once: a second reading of the same numbers doesn't change it.
        Assert.False(log.Record(h.Db, h.ProfileId, pass with { SliderBreaks = 9 }, 2000));
        Assert.Equal(3L, h.Db.Scalar("SELECT slider_breaks FROM scores WHERE dedupe_key = 'k'"));
    }

    [Fact]
    public void A_watched_replay_or_an_attempt_with_nothing_judged_is_never_recorded()
    {
        Assert.Empty(Unfinished(At(StableScreen.Play, Play(80), replay: true), At(StableScreen.SongSelect)));
        Assert.Empty(Unfinished(At(StableScreen.Play, Play(0)), At(StableScreen.SongSelect)));
        // osu! closing mid-play ends the attempt.
        var session = new StableSession();
        session.Observe(At(StableScreen.Play, Play(50)), 1000);
        Assert.Single(session.Close(2000));
        Assert.Empty(session.Close(3000));
    }

    [Fact]
    public void A_beatmaps_status_is_told_once_each_time_it_changes()
    {
        var session = new StableSession();
        Assert.Equal([(Md5, 4)], session.Observe(At(StableScreen.SongSelect), 1).Statuses);
        Assert.Empty(session.Observe(At(StableScreen.Play, Play(5)), 2).Statuses);
        Assert.Equal([(Md5, 7)], session.Observe(At(StableScreen.SongSelect, status: 7), 3).Statuses);
        // Unknown says nothing.
        Assert.Empty(session.Observe(At(StableScreen.SongSelect, status: 0, md5: "ffffffffffffffffffffffffffffffff"), 4).Statuses);
    }

    /* ----------------------------------------------------------- what is written */

    [Fact]
    public void A_status_read_from_stable_reaches_the_beatmap_and_its_scores()
    {
        h.InsertScore(h.ProfileId, "map");
        h.Db.Run("UPDATE scores SET map_status = ?, mods_ranked = 1", Calc.Status.Unresolved);
        var resolver = new BeatmapResolver(h.Db, []);

        Assert.True(Beatmaps.ApplyStableStatus(h.Db, resolver, "md5-map", 7));
        var score = h.Db.FirstRow("SELECT map_status, ranked FROM scores")!;
        Assert.Equal((Calc.Status.Loved, 0.0), ((int)score.Num("map_status")!, score.Num("ranked")));
        Assert.Equal(Calc.Status.Loved, (int)h.Db.FirstRow("SELECT status FROM beatmaps WHERE md5 = 'md5-map'")!.Num("status")!);

        // Once ranked, it counts again; the same status twice changes nothing; unknown says nothing.
        Assert.True(Beatmaps.ApplyStableStatus(h.Db, resolver, "md5-map", 4));
        Assert.Equal(1.0, h.Db.FirstRow("SELECT ranked FROM scores")!.Num("ranked"));
        Assert.False(Beatmaps.ApplyStableStatus(h.Db, resolver, "md5-map", 4));
        Assert.False(Beatmaps.ApplyStableStatus(h.Db, resolver, "md5-map", 0));

        // An imported score keeps what osu! said.
        h.Db.Run("UPDATE scores SET imported_at = 1");
        Assert.True(Beatmaps.ApplyStableStatus(h.Db, resolver, "md5-map", 7));
        Assert.Equal(1.0, h.Db.FirstRow("SELECT ranked FROM scores")!.Num("ranked"));
    }

    [Fact]
    public void An_unfinished_stable_attempt_is_an_incomplete_play_osu_counted_once()
    {
        var ctx = new IncompleteContext(h.Db, new BeatmapResolver(h.Db, []), h.ProfileId, 0);
        var attempt = new StableAttempt(Md5, 1, 0, "Tangy", 5000, 9000, 120, true);

        Assert.Equal("too-old", Incomplete.CheckStablePlay(attempt, ctx with { TrackingSince = 9001 }).Reason);
        Assert.Equal("ready", Incomplete.CheckStablePlay(attempt, ctx).Status);
        Assert.Equal(0L, Convert.ToInt64(h.Db.Scalar("SELECT COUNT(*) FROM incomplete_plays")));

        var added = Incomplete.IngestStablePlay(attempt, ctx);
        Assert.Equal(("added", false, 1), (added.Status, added.Play!.Unsubmitted, added.Play.Mode));
        var row = h.Db.FirstRow("SELECT * FROM incomplete_plays")!;
        Assert.Equal(($"stable:{Md5}:5000", 9000.0, 5000.0, 0L), (row.Str("dedupe_key"), row.Num("played_at"), row.Num("started_at"), (long)row.Num("unsubmitted")!));
        Assert.Equal("duplicate", Incomplete.IngestStablePlay(attempt, ctx).Reason);

        // The tracking filter judges it by its player's name, as a replay's.
        var onlyHr = ctx with { Filter = new TrackingFilter { Enabled = true, Names = ["TangyHR"], NoName = false } };
        Assert.Equal("filtered", Incomplete.CheckStablePlay(attempt with { StartedAt = 6000 }, onlyHr).Status);
        // Nobody signed in plays as "Guest": no name, which the filter never turns away for that.
        Assert.Null((attempt with { Player = "Guest" }).KnownPlayer);
        Assert.Equal("Tangy", attempt.KnownPlayer);
    }
}
