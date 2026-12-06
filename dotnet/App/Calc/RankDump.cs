using System.Buffers.Binary;
using System.Net;
using System.Net.Http.Headers;
using System.Text;
using SharpCompress.Compressors;
using SharpCompress.Compressors.BZip2;

namespace OsuLocalProfiles.Calc;

/// <summary>
/// bzip2's blocks, found and decoded one at a time (docs/rank-self-update.md). A .bz2 file is a
/// header and a run of blocks, each starting with a 48-bit marker at any bit position, not
/// byte-aligned, and each decodable alone: cut one out and wrap it as a stream of its own, as
/// bzip2recover does.
/// </summary>
internal static class Bzip2Blocks
{
    public const ulong BlockMarker = 0x314159265359;
    public const ulong EndMarker = 0x177245385090;
    private const ulong Mask48 = (1UL << 48) - 1;

    /// <summary>The bit position of every block marker in <paramref name="data"/>, and of the end marker, if any.</summary>
    public static List<(long Bit, bool End)> Markers(ReadOnlySpan<byte> data)
    {
        var found = new List<(long, bool)>();
        ulong window = 0;
        long bits = 0;
        foreach (var b in data)
        {
            for (var i = 7; i >= 0; i--)
            {
                window = (window << 1) | (uint)((b >> i) & 1);
                bits++;
                if (bits < 48) continue;
                var last48 = window & Mask48;
                if (last48 == BlockMarker) found.Add((bits - 48, false));
                else if (last48 == EndMarker) found.Add((bits - 48, true));
            }
        }
        return found;
    }

    /// <summary>
    /// The block whose marker is at <paramref name="start"/> and which ends where the next marker is,
    /// decoded; null when it does not decode (a marker that was compressed data by chance, or a
    /// block cut short).
    /// </summary>
    public static byte[]? Decode(ReadOnlySpan<byte> data, long start, long end)
    {
        if (end - start < 48 + 32) return null;
        var crc = ReadBits(data, start + 48, 32);
        var writer = new BitWriter();
        foreach (var c in "BZh9"u8) writer.Write(c, 8);
        for (var bit = start; bit < end;)
        {
            var take = (int)Math.Min(32, end - bit);
            writer.Write(ReadBits(data, bit, take), take);
            bit += take;
        }
        writer.Write(EndMarker, 48);
        // A stream of one block: its combined CRC is the block's own.
        writer.Write(crc, 32);
        try
        {
            using var input = new MemoryStream(writer.ToArray());
            using var bz = BZip2Stream.Create(input, CompressionMode.Decompress, false, false, false);
            using var output = new MemoryStream();
            bz.CopyTo(output);
            return output.ToArray();
        }
        catch (Exception e) when (e is not OutOfMemoryException)
        {
            return null;
        }
    }

    /// <summary>bzip2 of "osu! local profiles reads data.ppy.sh", made with <c>bzip2 -9</c>.</summary>
    private const string Sample = "QlpoOTFBWSZTWcbf71MAAAwRgGABL2TeICAAMU0yMTExCmjTI2k0yRgYlKoMPBaBiNSqLMnREOm7OnxdyRThQkMbf71M";

    /// <summary>
    /// Whether this build can still find and decode a block: the package checks it (<c>--check-only</c>),
    /// since a trimmed build that had lost the decoder would otherwise only fail on the player's machine.
    /// </summary>
    public static bool SelfCheck()
    {
        var data = Convert.FromBase64String(Sample);
        var markers = Markers(data);
        return markers is [(var start, false), (var end, true)]
            && Decode(data, start, end) is { } text
            && Encoding.ASCII.GetString(text) == "osu! local profiles reads data.ppy.sh";
    }

    private static ulong ReadBits(ReadOnlySpan<byte> data, long bit, int count)
    {
        ulong value = 0;
        for (var i = 0; i < count; i++)
        {
            var at = bit + i;
            value = (value << 1) | (uint)((data[(int)(at >> 3)] >> (7 - (int)(at & 7))) & 1);
        }
        return value;
    }

    private sealed class BitWriter
    {
        private readonly List<byte> bytes = [];
        private int used;
        private byte current;

        public void Write(ulong value, int count)
        {
            for (var i = count - 1; i >= 0; i--)
            {
                current = (byte)((current << 1) | (int)((value >> i) & 1));
                if (++used == 8)
                {
                    bytes.Add(current);
                    used = 0;
                    current = 0;
                }
            }
        }

        public byte[] ToArray()
        {
            var copy = new List<byte>(bytes);
            if (used > 0) copy.Add((byte)(current << (8 - used)));
            return [.. copy];
        }
    }
}

/// <summary>Ranged reads of one file, counted, and kept: a range read again is not downloaded again.</summary>
internal sealed class RangedFile(HttpClient http, string url)
{
    private readonly Dictionary<long, byte[]> read = [];

    public long Downloaded { get; private set; }
    public int Requests { get; private set; }

    public async Task<long> Length()
    {
        using var request = new HttpRequestMessage(HttpMethod.Head, url);
        using var response = await http.SendAsync(request);
        response.EnsureSuccessStatusCode();
        if (response.Headers.AcceptRanges is not { } ranges || !ranges.Contains("bytes")) throw new InvalidOperationException($"{url} does not serve byte ranges");
        return response.Content.Headers.ContentLength ?? throw new InvalidOperationException($"{url} has no length");
    }

    /// <summary>A pause before each request, so a refresh is a trickle to data.ppy.sh rather than a burst. Shorter in tests.</summary>
    internal static TimeSpan Pause = TimeSpan.FromMilliseconds(200);

    /// <summary>The wait before a retry, times the square of the attempt. Shorter in tests.</summary>
    internal static TimeSpan RetryUnit = TimeSpan.FromSeconds(5);

    /// <summary>
    /// Bytes <paramref name="from"/> to <paramref name="from"/> + <paramref name="length"/>, or fewer at
    /// the end. A failed request is tried up to four more times, further apart each time.
    /// </summary>
    /// <remarks>
    /// data.ppy.sh now and then answers a range with the whole file (200, measured on 2026-12-06);
    /// asked again, it answers the range. The whole file is gigabytes, so its body is never read:
    /// the response is dropped and the range asked for again, like any other failure.
    /// </remarks>
    public async Task<byte[]> Read(long from, long length)
    {
        if (read.TryGetValue(from, out var kept) && kept.Length >= length) return kept[..(int)length];
        for (var attempt = 1; ; attempt++)
        {
            await Task.Delay(Pause);
            try
            {
                using var request = new HttpRequestMessage(HttpMethod.Get, url);
                request.Headers.Range = new RangeHeaderValue(from, from + length - 1);
                using var response = await http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead);
                if (response.StatusCode != HttpStatusCode.PartialContent) throw new HttpRequestException($"{url} answered {(int)response.StatusCode} to a range");
                var body = await response.Content.ReadAsByteArrayAsync();
                Downloaded += body.Length;
                Requests++;
                read[from] = body;
                return body;
            }
            catch (Exception e) when (e is HttpRequestException or IOException or TaskCanceledException && attempt < 5)
            {
                await Task.Delay(RetryUnit * (attempt * attempt));
            }
        }
    }
}

/// <summary>
/// One table out of a data.ppy.sh dump archive, fetched by range without the rest of the archive
/// (docs/rank-self-update.md): a binary search for the block where it starts, then the blocks it
/// spans, decoded.
/// </summary>
internal static class RankDump
{
    /// <summary>
    /// How much of the archive is read at a time. A probe reads on in these until a whole block
    /// decodes, a block of SQL being 150 to 300 KB compressed.
    /// </summary>
    private const int StepBytes = 160 * 1024;

    /// <summary>Where a probe that lands inside the table looks for its start: the most the stats table compresses to, and room to spare.</summary>
    private const int TableReach = 1536 * 1024;

    /// <summary>How close the search gets before reading forward: past this, a probe costs more than the walk it saves.</summary>
    private const int CloseEnough = 768 * 1024;

    /// <summary>The table's SQL; where in the archive it starts, as a fraction, for next time; and what fetching it cost.</summary>
    public sealed record Fetched(string Sql, double Start, long Downloaded, int Requests, long ArchiveLength);

    /// <param name="entry">The tar entry's path, e.g. <c>2026_12_01_performance_catch_random_10000/osu_user_stats_fruits.sql</c>.</param>
    /// <param name="hint">Where the table started in the last archive of its kind (<see cref="Fetched.Start"/>), which it seldom moves far from.</param>
    public static async Task<Fetched> Table(HttpClient http, string url, string entry, double? hint = null, Action<string>? trace = null)
    {
        var file = new RangedFile(http, url);
        var length = await file.Length();
        var fileName = entry[(entry.LastIndexOf('/') + 1)..];

        // Whether the table starts after `at`: tables are in name order.
        async Task<(bool After, bool Inside)> Look(long at, string why)
        {
            var table = await TableAt(file, at, length);
            trace?.Invoke($"probe {at / (double)length:P3} -> {table}{why}");
            if (table is null) throw new InvalidOperationException($"no table could be told apart {at} bytes into {url}");
            return (string.CompareOrdinal(table, fileName) < 0, table == fileName);
        }

        long lo = 0, hi = length;
        // Last time's start first. Between November and December 2026 the start moved by at most 1.5%
        // of an archive, so a probe 2% either side of it brackets the table, leaving a small search.
        if (hint is > 0 and < 1)
        {
            var guess = (long)(hint.Value * length);
            var reach = Math.Max(TableReach, length / 50);
            var below = Math.Max(0, guess - reach);
            if ((await Look(below, " (hint)")).After)
            {
                lo = below;
                var above = Math.Min(length - 1, guess + reach);
                if ((await Look(above, " (hint)")).After) lo = above;
                else hi = above;
            }
            else
            {
                hi = below;
            }
        }

        while (hi - lo > CloseEnough)
        {
            var mid = lo + (hi - lo) / 2;
            var (after, inside) = await Look(mid, "");
            if (after)
            {
                lo = mid;
                continue;
            }
            hi = mid;
            // Inside the table itself: its start is close behind, so one probe there usually ends the search.
            if (inside && mid - TableReach > lo)
            {
                var before = mid - TableReach;
                if ((await Look(before, " (just before)")).After) lo = before;
                else hi = before;
            }
        }

        // Then forward from there, block by block, until the whole entry has been decoded.
        trace?.Invoke($"walk from {lo / (double)length:P3}, after {file.Downloaded / 1048576.0:F1} MB in {file.Requests} requests");
        var (sql, start) = await ReadEntry(file, lo, length, entry);
        return new Fetched(sql, start / (double)length, file.Downloaded, file.Requests, length);
    }

    /// <summary>Which table's file the archive is in where the first whole block after <paramref name="offset"/> ends.</summary>
    /// <remarks>
    /// A block in the middle of one long INSERT names nothing, so the probe reads on, up to a few
    /// windows, until a block does: guessing would send the search past the table's start.
    /// </remarks>
    private static async Task<string?> TableAt(RangedFile file, long offset, long length)
    {
        var data = new List<byte>();
        var tried = 0L;
        for (var step = 0; step < 24 && offset + data.Count < length; step++)
        {
            data.AddRange(await file.Read(offset + data.Count, Math.Min(StepBytes, length - offset - data.Count)));
            var bytes = data.ToArray();
            var markers = Bzip2Blocks.Markers(bytes);
            for (var i = 0; i + 1 < markers.Count; i++)
            {
                if (markers[i].End || markers[i].Bit < tried) continue;
                tried = markers[i + 1].Bit;
                if (Bzip2Blocks.Decode(bytes, markers[i].Bit, markers[i + 1].Bit) is not { } text) continue;
                if (LastTableIn(text) is { } name) return name;
            }
        }
        return null;
    }

    /// <summary>The last table named in decoded text: a tar entry's file name, or an INSERT's table as its file.</summary>
    private static string? LastTableIn(byte[] text)
    {
        string? name = null;
        var at = -1;
        // mysqldump's statements name their table.
        var insert = "INSERT INTO `"u8;
        var i = text.AsSpan().LastIndexOf(insert);
        if (i >= 0)
        {
            var close = text.AsSpan(i + insert.Length).IndexOf((byte)'`');
            if (close > 0)
            {
                name = Encoding.ASCII.GetString(text, i + insert.Length, close) + ".sql";
                at = i;
            }
        }
        // A tar header further on starts the next file.
        for (var h = text.AsSpan().LastIndexOf("ustar"u8); h >= 257; h = text.AsSpan(0, h).LastIndexOf("ustar"u8))
        {
            var start = h - 257;
            var nameEnd = text.AsSpan(start, 100).IndexOf((byte)0);
            if (nameEnd <= 0) continue;
            var path = Encoding.ASCII.GetString(text, start, nameEnd);
            if (!path.EndsWith(".sql", StringComparison.Ordinal)) continue;
            if (start > at) name = path[(path.LastIndexOf('/') + 1)..];
            break;
        }
        return name;
    }

    /// <summary>The entry's text, and the offset of the block its header is in.</summary>
    private static async Task<(string Sql, long Start)> ReadEntry(RangedFile file, long from, long length, string entry)
    {
        var headerBlock = -1L;
        var compressed = new List<byte>();
        var decoded = new MemoryStream();
        var position = from;
        long nextBlock = -1;
        var path = Encoding.ASCII.GetBytes(entry + "\0");
        var header = -1L;
        long size = -1;

        while (position < length)
        {
            compressed.AddRange(await file.Read(position, Math.Min(StepBytes, length - position)));
            position = from + compressed.Count;
            var data = compressed.ToArray();
            var markers = Bzip2Blocks.Markers(data);
            foreach (var ((start, isEnd), (next, _)) in markers.Zip(markers.Skip(1)))
            {
                if (isEnd || start < nextBlock) continue;
                if (Bzip2Blocks.Decode(data, start, next) is not { } block) continue;
                // Only a run of blocks, each starting where the last ended, makes one stretch of the tar.
                if (nextBlock >= 0 && start != nextBlock) throw new InvalidOperationException("a block in the middle would not decode");
                nextBlock = next;
                decoded.Write(block);
                var text = decoded.GetBuffer().AsSpan(0, (int)decoded.Length);
                if (header < 0 && text.IndexOf(path) is var found and >= 0)
                {
                    // The name opens the header; the magic and the size sit at fixed places after it.
                    if (found + 512 <= text.Length && text.Slice(found + 257, 5).SequenceEqual("ustar"u8))
                    {
                        header = found;
                        headerBlock = from + (start >> 3);
                        size = Convert.ToInt64(Encoding.ASCII.GetString(text.Slice(found + 124, 12)).Trim('\0', ' '), 8);
                    }
                }
                if (header >= 0 && text.Length >= header + 512 + size)
                {
                    return (Encoding.UTF8.GetString(text.Slice((int)header + 512, (int)size)), headerBlock);
                }
            }
            // Keep only what the next block needs: from the last whole block's end.
            if (nextBlock > 0)
            {
                var keepFrom = (int)(nextBlock >> 3);
                compressed.RemoveRange(0, keepFrom);
                from += keepFrom;
                nextBlock -= keepFrom * 8L;
            }
            else if (header < 0 && decoded.Length == 0 && compressed.Count > 4 * 1024 * 1024)
            {
                throw new InvalidOperationException("no block decoded in 4 MB of the archive");
            }
        }
        throw new InvalidOperationException($"{entry} was not found");
    }
}
