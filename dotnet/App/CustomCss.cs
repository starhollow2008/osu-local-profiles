namespace OsuLocalProfiles;

/// <summary>
/// The player's own stylesheet, <c>data/custom.css</c>: Settings -> Appearance -> Custom CSS. The page
/// loads it after its own, so it can change anything about how the page looks, with no setting for
/// each thing. It belongs to the install, as config.json does, so a backup leaves it out. The page
/// opened with <c>?safe</c> leaves it out too, so a stylesheet that hides Settings can be undone.
/// </summary>
internal static class CustomCss
{
    public const string File = "custom.css";

    /// <summary>A stylesheet, not a place to keep files: far more than any page needs.</summary>
    public const int MaxBytes = 256 * 1024;

    private static string PathIn(string dataDir) => NodePath.Join(dataDir, File);

    /// <summary>What it says, or nothing when there is none.</summary>
    public static string Read(string dataDir)
    {
        try
        {
            return System.IO.File.ReadAllText(PathIn(dataDir));
        }
        catch (Exception e) when (e is FileNotFoundException or DirectoryNotFoundException)
        {
            return "";
        }
    }

    /// <summary>Kept as written; nothing but whitespace deletes the file.</summary>
    public static void Write(string dataDir, string css)
    {
        if (string.IsNullOrWhiteSpace(css))
        {
            System.IO.File.Delete(PathIn(dataDir));
            return;
        }
        Directory.CreateDirectory(dataDir);
        System.IO.File.WriteAllText(PathIn(dataDir), css);
    }
}
