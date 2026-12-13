using System.Buffers.Binary;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using System.Text;

namespace OsuLocalProfiles.Clients.Stable;

/// <summary>
/// Another process's memory, read and never written: what osu!stable's live state is read from
/// (<see cref="StableReader"/>). Ported from tosu's tsprocess (LGPL-3.0, THIRD-PARTY-NOTICES.md).
/// </summary>
internal interface IProcessMemory : IDisposable
{
    /// <summary>Whether the process is still running.</summary>
    bool Alive { get; }

    /// <summary>Fill <paramref name="into"/> from <paramref name="address"/>; false where any of it can't be read.</summary>
    bool Read(long address, Span<byte> into);

    /// <summary>The committed, writable regions, where .NET keeps osu!'s objects and its compiled code.</summary>
    IEnumerable<(long Start, long Size)> Regions();
}

/// <summary>Typed reads over <see cref="IProcessMemory"/>: osu!stable is a 32-bit .NET process.</summary>
internal static class ProcessMemoryReads
{
    public static int Int(this IProcessMemory m, long address)
    {
        Span<byte> b = stackalloc byte[4];
        return m.Read(address, b) ? BinaryPrimitives.ReadInt32LittleEndian(b) : 0;
    }

    public static long Long(this IProcessMemory m, long address)
    {
        Span<byte> b = stackalloc byte[8];
        return m.Read(address, b) ? BinaryPrimitives.ReadInt64LittleEndian(b) : 0;
    }

    public static int UShort(this IProcessMemory m, long address)
    {
        Span<byte> b = stackalloc byte[2];
        return m.Read(address, b) ? BinaryPrimitives.ReadUInt16LittleEndian(b) : 0;
    }

    public static int Byte(this IProcessMemory m, long address)
    {
        Span<byte> b = stackalloc byte[1];
        return m.Read(address, b) ? b[0] : 0;
    }

    public static double Double(this IProcessMemory m, long address)
    {
        Span<byte> b = stackalloc byte[8];
        return m.Read(address, b) ? BinaryPrimitives.ReadDoubleLittleEndian(b) : 0;
    }

    /// <summary>A 32-bit pointer, as an address.</summary>
    public static long Ptr(this IProcessMemory m, long address) => (uint)m.Int(address);

    /// <summary>
    /// A .NET string at <paramref name="address"/>: its length 4 bytes in, its UTF-16 text after.
    /// Empty for none, or for a length no string osu! holds would have.
    /// </summary>
    public static string SharpString(this IProcessMemory m, long address)
    {
        if (address == 0) return "";
        var length = m.Int(address + 4);
        if (length is <= 0 or > 4096) return "";
        var bytes = new byte[length * 2];
        return m.Read(address + 8, bytes) ? Encoding.Unicode.GetString(bytes) : "";
    }
}

/// <summary>
/// A pattern of bytes with wildcards, as tosu writes them (<c>"F8 01 74 04 ?? 65"</c>), found in a
/// process by reading each region once.
/// </summary>
internal sealed record MemoryPattern(byte[] Bytes, bool[] Known)
{
    public static MemoryPattern Parse(string text)
    {
        var parts = text.Split(' ', StringSplitOptions.RemoveEmptyEntries);
        var bytes = new byte[parts.Length];
        var known = new bool[parts.Length];
        for (var i = 0; i < parts.Length; i++)
        {
            if (parts[i] == "??") continue;
            bytes[i] = Convert.ToByte(parts[i], 16);
            known[i] = true;
        }
        return new MemoryPattern(bytes, known);
    }

    /// <summary>Where the pattern first starts in <paramref name="buffer"/>, or -1.</summary>
    public int IndexIn(ReadOnlySpan<byte> buffer)
    {
        // The first known byte narrows the search to where it can start.
        var anchor = Array.IndexOf(Known, true);
        if (anchor < 0) return buffer.Length >= Bytes.Length ? 0 : -1;
        var from = 0;
        while (from + Bytes.Length <= buffer.Length)
        {
            var hit = buffer[(from + anchor)..].IndexOf(Bytes[anchor]);
            if (hit < 0) return -1;
            var start = from + hit;
            if (start + Bytes.Length > buffer.Length) return -1;
            var matches = true;
            for (var i = 0; i < Bytes.Length && matches; i++)
            {
                if (Known[i] && buffer[start + i] != Bytes[i]) matches = false;
            }
            if (matches) return start;
            from = start + 1;
        }
        return -1;
    }

    /// <summary>
    /// Where each pattern first starts in the process, by name: every region read once, and the
    /// search over as soon as all are found. A pattern found nowhere is left out.
    /// </summary>
    public static Dictionary<string, long> FindAll(IProcessMemory memory, IReadOnlyDictionary<string, MemoryPattern> patterns)
    {
        var found = new Dictionary<string, long>();
        foreach (var (start, size) in memory.Regions())
        {
            if (size is <= 0 or > 512L * 1024 * 1024) continue;
            var buffer = new byte[size];
            if (!memory.Read(start, buffer)) continue;
            foreach (var (name, pattern) in patterns)
            {
                if (found.ContainsKey(name)) continue;
                var at = pattern.IndexIn(buffer);
                if (at >= 0) found[name] = start + at;
            }
            if (found.Count == patterns.Count) break;
        }
        return found;
    }
}

/// <summary>A process's memory on Windows: <c>ReadProcessMemory</c>, with read and query rights only.</summary>
[SupportedOSPlatform("windows")]
internal sealed class WindowsProcessMemory : IProcessMemory
{
    private const uint ProcessVmRead = 0x0010, ProcessQueryInformation = 0x0400;
    private const uint MemCommit = 0x1000, PageReadWrite = 0x04, PageExecuteReadWrite = 0x40, StillActive = 259;

    private readonly nint handle;

    private WindowsProcessMemory(nint handle) => this.handle = handle;

    /// <summary>The process with this id, opened to read; null when it is gone or not allowed.</summary>
    public static WindowsProcessMemory? Open(int pid)
    {
        var handle = OpenProcess(ProcessVmRead | ProcessQueryInformation, false, (uint)pid);
        return handle == 0 ? null : new WindowsProcessMemory(handle);
    }

    public bool Alive => GetExitCodeProcess(handle, out var code) && code == StillActive;

    /// <summary>Whether the process is 32-bit, as osu!stable is and osu!lazer, also <c>osu!.exe</c>, is not.</summary>
    public bool Is32Bit => IsWow64Process(handle, out var wow64) && wow64;

    public bool Read(long address, Span<byte> into)
    {
        if (address <= 0 || into.Length == 0) return false;
        var buffer = new byte[into.Length];
        if (!ReadProcessMemory(handle, (nint)address, buffer, (nuint)buffer.Length, out var read) || read != (nuint)buffer.Length) return false;
        buffer.CopyTo(into);
        return true;
    }

    public IEnumerable<(long Start, long Size)> Regions()
    {
        long address = 0;
        // osu!stable is 32-bit: everything it has is below 4 GB.
        while (address < 0x1_0000_0000L)
        {
            if (VirtualQueryEx(handle, (nint)address, out var info, (nuint)Marshal.SizeOf<MemoryBasicInformation>()) == 0) yield break;
            var size = (long)info.RegionSize;
            if (size <= 0) yield break;
            if ((info.State & MemCommit) != 0 && (info.Protect & (PageReadWrite | PageExecuteReadWrite)) != 0) yield return ((long)info.BaseAddress, size);
            address = (long)info.BaseAddress + size;
        }
    }

    public void Dispose() => CloseHandle(handle);

    [StructLayout(LayoutKind.Sequential)]
    private struct MemoryBasicInformation
    {
        public nint BaseAddress;
        public nint AllocationBase;
        public uint AllocationProtect;
        public ushort PartitionId;
        public nuint RegionSize;
        public uint State;
        public uint Protect;
        public uint Type;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern nint OpenProcess(uint access, bool inherit, uint pid);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool ReadProcessMemory(nint process, nint address, [Out] byte[] buffer, nuint size, out nuint read);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern nuint VirtualQueryEx(nint process, nint address, out MemoryBasicInformation info, nuint length);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetExitCodeProcess(nint process, out uint code);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool IsWow64Process(nint process, out bool wow64);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(nint handle);

    /// <summary>Why opening failed, for the log.</summary>
    public static string LastError() => new Win32Exception(Marshal.GetLastWin32Error()).Message;
}
