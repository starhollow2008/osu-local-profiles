using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace OsuLocalProfiles;

/// <summary>
/// A font file the player chose for the page: Settings -> Appearance -> Font -> Custom (#55). One
/// at a time, in <c>data/fonts/</c>, named by its content and served back by that name. It belongs
/// to the install, as the font choice in config.json does, so a backup leaves it out as it leaves
/// config.json out, and Reset settings deletes it.
/// </summary>
internal static partial class CustomFont
{
    public const string Dir = "fonts";

    /// <summary>A CJK font with every weight runs to about 20MB.</summary>
    public const int MaxBytes = 32 * 1024 * 1024;

    private static readonly Dictionary<string, string> MimeForExtension = new()
    {
        ["woff2"] = "font/woff2", ["woff"] = "font/woff", ["ttf"] = "font/ttf", ["otf"] = "font/otf",
    };

    [GeneratedRegex(@"^([0-9a-f]{16})\.(woff2|woff|ttf|otf)\z")]
    private static partial Regex StoredName();

    [GeneratedRegex(@"^/api/custom-font/([0-9a-f]{16}\.(?:woff2|woff|ttf|otf))\z")]
    private static partial Regex Route();

    /// <summary>
    /// The file's type from its first bytes, or null when it is not a font the browser can load.
    /// Collections (<c>.ttc</c>) are refused: a page can only use their first font.
    /// </summary>
    public static string? Sniff(byte[] bytes)
    {
        if (bytes.Length < 12) return null;
        var tag = Encoding.Latin1.GetString(bytes, 0, 4);
        return tag switch
        {
            "wOF2" => "woff2",
            "wOFF" => "woff",
            "OTTO" => "otf",
            "true" or "\0\u0001\0\0" => "ttf",
            _ => null,
        };
    }

    /// <summary>
    /// Whether the font has an <c>fvar</c> table, so draws every weight itself. A font without one
    /// is a single weight, which the browser makes bold by itself. Read from the table directory
    /// of each format; anything that does not parse is a single weight.
    /// </summary>
    public static bool IsVariable(byte[] bytes)
    {
        try
        {
            int U16(int at) => (bytes[at] << 8) | bytes[at + 1];
            string Tag(int at) => Encoding.Latin1.GetString(bytes, at, 4);
            switch (Sniff(bytes))
            {
                case "ttf" or "otf":
                    // sfnt: 12-byte header, then 16-byte records, each starting with its tag.
                    for (int i = 0, n = U16(4); i < n; i++)
                    {
                        if (Tag(12 + i * 16) == "fvar") return true;
                    }
                    return false;
                case "woff":
                    // 44-byte header, then 20-byte records.
                    for (int i = 0, n = U16(12); i < n; i++)
                    {
                        if (Tag(44 + i * 20) == "fvar") return true;
                    }
                    return false;
                case "woff2":
                    // 48-byte header, then records of varying length: a flags byte whose low six bits
                    // index the known tags (fvar is 47) or are 63 for a tag that follows, the original
                    // length, and a transformed length when the table is transformed.
                    var at = 48;
                    for (int i = 0, n = U16(12); i < n; i++)
                    {
                        var flags = bytes[at++];
                        var index = flags & 0x3f;
                        var version = flags >> 6;
                        if (index == 63)
                        {
                            if (Tag(at) == "fvar") return true;
                            at += 4;
                        }
                        else if (index == 47) return true;
                        SkipBase128(bytes, ref at);
                        // glyf and loca are transformed unless their version is 3; every other table only when it is not 0.
                        var transformed = index is 10 or 11 ? version != 3 : version != 0;
                        if (transformed) SkipBase128(bytes, ref at);
                    }
                    return false;
                default:
                    return false;
            }
        }
        catch (Exception e) when (e is IndexOutOfRangeException or ArgumentOutOfRangeException)
        {
            return false;
        }
    }

    /// <summary>WOFF2's UIntBase128: up to five bytes, each but the last with its top bit set.</summary>
    private static void SkipBase128(byte[] bytes, ref int at)
    {
        for (var i = 0; i < 5; i++)
        {
            if ((bytes[at++] & 0x80) == 0) return;
        }
    }

    /// <summary>The address of a stored name, or null when config.json holds anything else.</summary>
    public static string? Url(JsonElement? stored) =>
        Js.IsString(stored, out var name) && StoredName().IsMatch(name) ? $"/api/custom-font/{name}" : null;

    /// <summary>
    /// The file kept under its content's name, every other one in the folder deleted. Answers the
    /// name config.json keeps, or null when the bytes are not a font.
    /// </summary>
    public static string? Save(string dataDir, byte[] bytes)
    {
        if (Sniff(bytes) is not { } extension) return null;
        var name = $"{Convert.ToHexStringLower(SHA256.HashData(bytes))[..16]}.{extension}";
        var folder = NodePath.Join(dataDir, Dir);
        Directory.CreateDirectory(folder);
        File.WriteAllBytes(NodePath.Join(folder, name), bytes);
        foreach (var old in Directory.EnumerateFiles(folder).Where(f => Path.GetFileName(f) != name))
        {
            try
            {
                File.Delete(old);
            }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException)
            {
                // Still being served to a tab: the next choice deletes it.
            }
        }
        return name;
    }

    /// <summary>The file behind an address, or null for anything else or a file that is gone.</summary>
    public static (string File, string Mime)? Find(string dataDir, string pathname)
    {
        var m = Route().Match(pathname);
        if (!m.Success) return null;
        var name = m.Groups[1].Value;
        var file = NodePath.Join(dataDir, Dir, name);
        return File.Exists(file) ? (file, MimeForExtension[name[(name.LastIndexOf('.') + 1)..]]) : null;
    }

    /// <summary>
    /// The chosen file's own name, shown in the font list: its last path segment, without control
    /// characters, at most 100 characters, or null when nothing is left.
    /// </summary>
    public static string? DisplayName(string? fileName)
    {
        if (fileName is null) return null;
        var last = fileName.Split('/', '\\')[^1];
        var clean = new string([.. last.Where(c => !char.IsControl(c))]).Trim();
        if (clean.Length > 100) clean = clean[..100];
        return clean.Length == 0 ? null : clean;
    }
}
