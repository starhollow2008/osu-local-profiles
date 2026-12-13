namespace OsuLocalProfiles.Clients.Stable;

/// <summary>osu!stable's screens, by the number its memory holds (tosu's <c>GameState</c>).</summary>
internal static class StableScreen
{
    public const int Menu = 0, Play = 2, Exit = 3, SongSelect = 5, Results = 7, MultiResults = 14;
}

/// <summary>The beatmap osu!stable has selected: its MD5, ids, and ranked status in stable's own numbering.</summary>
internal sealed record StableBeatmap(string Md5, int RankedStatus, int BeatmapId, int BeatmapsetId);

/// <summary>A play in progress, as osu!stable is keeping it: who, which ruleset and mods, the judgements so far, and the health bar.</summary>
internal sealed record StablePlay(
    string Player,
    int Mode,
    int Mods,
    int Great,
    int Ok,
    int Meh,
    int Miss,
    int Geki,
    int Katu,
    int MaxCombo,
    long Score,
    double Health,
    int Combo = 0)
{
    /// <summary>How many objects have been judged: none yet is a play that never really started.</summary>
    public int Judged => Great + Ok + Meh + Miss + Geki + Katu;
}

/// <summary>Everything read from osu!stable at one moment.</summary>
internal sealed record StableFrame(int Screen, StableBeatmap? Beatmap, StablePlay? Play, int Retries, bool WatchingReplay);

/// <summary>
/// osu!stable's live state, read from its memory as tosu reads it: tosu's patterns and pointer
/// offsets, from <c>packages/tosu/src/memory/stable.ts</c> (LGPL-3.0, THIRD-PARTY-NOTICES.md), the
/// few this app needs. Nothing is ever written to osu!.
/// </summary>
internal sealed class StableReader(IProcessMemory memory, IReadOnlyDictionary<string, long> found)
{
    /// <summary>tosu's patterns for what this reads, and how far from each match its address is.</summary>
    public static readonly IReadOnlyDictionary<string, (MemoryPattern Pattern, int Offset)> Patterns =
        new Dictionary<string, (MemoryPattern, int)>
        {
            ["baseAddr"] = (MemoryPattern.Parse("F8 01 74 04 83 65"), 0),
            ["rulesetsAddr"] = (MemoryPattern.Parse("7D 15 A1 ?? ?? ?? ?? 85 C0"), 0),
            ["statusPtr"] = (MemoryPattern.Parse("48 83 F8 04 73 1E"), -0x4),
            ["canRunSlowlyAddr"] = (MemoryPattern.Parse("55 8B EC 80 3D ?? ?? ?? ?? 00 75 26 80 3D"), 0),
        };

    /// <summary>
    /// A reader for this process, once every pattern is found: osu! has to have started up first, so
    /// null means look again later.
    /// </summary>
    public static StableReader? Attach(IProcessMemory memory)
    {
        var matched = MemoryPattern.FindAll(memory, Patterns.ToDictionary(p => p.Key, p => p.Value.Pattern));
        if (matched.Count != Patterns.Count) return null;
        return new StableReader(memory, matched.ToDictionary(m => m.Key, m => m.Value + Patterns[m.Key].Offset));
    }

    public bool Alive => memory.Alive;

    private long BaseAddr => found["baseAddr"];

    /// <summary>The current ruleset's object: what a play and its score hang off.</summary>
    private long Ruleset => memory.Ptr(memory.Ptr(found["rulesetsAddr"] - 0xb) + 0x4);

    public int Screen() => memory.Int(memory.Ptr(found["statusPtr"]));

    /// <summary>How many times the current beatmap has been retried this session.</summary>
    public int Retries() => memory.Int(memory.Ptr(BaseAddr - 0x33) + 0x8);

    public bool WatchingReplay() => memory.Byte(memory.Ptr(found["canRunSlowlyAddr"] + 0x46)) == 1;

    public StableBeatmap? Beatmap()
    {
        var beatmap = memory.Ptr(memory.Ptr(BaseAddr - 0xc));
        if (beatmap == 0) return null;
        var md5 = memory.SharpString(memory.Ptr(beatmap + 0x6c));
        if (md5.Length != 32) return null;
        return new StableBeatmap(md5.ToLowerInvariant(), memory.Int(beatmap + 0x12c), memory.Int(beatmap + 0xc8), memory.Int(beatmap + 0xcc));
    }

    public StablePlay? Play()
    {
        var ruleset = Ruleset;
        if (ruleset == 0) return null;
        var gameplay = memory.Ptr(ruleset + 0x64);
        if (gameplay == 0) return null;
        var score = memory.Ptr(gameplay + 0x38);
        var healthBar = memory.Ptr(gameplay + 0x40);
        if (score == 0 || healthBar == 0) return null;
        var modsAt = memory.Ptr(score + 0x1c);
        // Stable keeps its mods xor-ed with a key beside them.
        var mods = memory.Int(modsAt + 0xc) ^ memory.Int(modsAt + 0x8);
        return new StablePlay(
            memory.SharpString(memory.Ptr(score + 0x28)),
            memory.Int(score + 0x64),
            mods,
            Great: memory.UShort(score + 0x8a),
            Ok: memory.UShort(score + 0x88),
            Meh: memory.UShort(score + 0x8c),
            Miss: memory.UShort(score + 0x92),
            Geki: memory.UShort(score + 0x8e),
            Katu: memory.UShort(score + 0x90),
            MaxCombo: memory.UShort(score + 0x68),
            Score: memory.Int(score + 0x78),
            Health: memory.Double(healthBar + 0x1c),
            // The combo now, beside the best: a drop with no new miss is a slider break (tosu's rule).
            Combo: memory.UShort(score + 0x94));
    }

    /// <summary>One moment of osu!stable: the screen, the beatmap, and the play while one is on.</summary>
    public StableFrame Frame()
    {
        var screen = Screen();
        return new StableFrame(screen, Beatmap(), screen == StableScreen.Play ? Play() : null, Retries(), WatchingReplay());
    }

    /// <summary>
    /// Stable's ranked status as osu!'s web numbering (<see cref="Calc.Status"/>), or null for
    /// "unknown", which says nothing. Stable files pending, WIP and graveyard maps together as pending.
    /// </summary>
    public static int? WebStatus(int stableStatus) => stableStatus switch
    {
        1 => Calc.Status.Unresolved,
        2 => Calc.Status.Pending,
        4 => Calc.Status.Ranked,
        5 => Calc.Status.Approved,
        6 => Calc.Status.Qualified,
        7 => Calc.Status.Loved,
        _ => null,
    };
}
