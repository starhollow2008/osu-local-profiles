using System.Text.Json;

namespace OsuLocalProfiles.Cloud;

/// <summary>
/// The app's own sign-in registrations, which every copy shares: GitHub's OAuth app (device flow,
/// owned by jonathant09) and Google's "Desktop app" client (project <c>osu-local-profiles</c>).
/// They identify the app, not anyone using it, and are public by design: a GitHub device flow
/// needs no secret, and Google says a desktop client's secret is not treated as one, since every
/// copy of an installed app carries it. Each person's own sign-in stays on their computer
/// (<see cref="CloudFile"/>).
/// </summary>
internal static class CloudClients
{
    public const string GitHubClientId = "Ov23liXTjnWkAIHLyUIN";

    public const string GoogleClientId = "82416886651-ckoc724t9oashsaptu4a1rukdi6v104j.apps.googleusercontent.com";
    public const string GoogleClientSecret = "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";

    /// <summary>What GitHub's API asks every request to name itself as.</summary>
    public const string UserAgent = "osu-local-profiles";
}

/// <summary>
/// A sign-in kept in <c>data/</c> (<c>github.json</c>, <c>google.json</c>): never part of a backup,
/// which takes only profile data (<see cref="Backup.IsProfileFile"/>). Written whole through a
/// temporary file, so a crash mid-write leaves the old one.
/// </summary>
internal static class CloudFile
{
    private static readonly JsonSerializerOptions Options = new(JsonSerializerDefaults.Web) { WriteIndented = true };

    public static T? Read<T>(string file) where T : class
    {
        try
        {
            return File.Exists(file) ? JsonSerializer.Deserialize<T>(File.ReadAllText(file), Options) : null;
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or JsonException)
        {
            return null;
        }
    }

    public static void Write<T>(string file, T value)
    {
        var temp = file + ".tmp";
        File.WriteAllText(temp, JsonSerializer.Serialize(value, Options));
        File.Move(temp, file, overwrite: true);
    }

    public static void Delete(string file)
    {
        try
        {
            File.Delete(file);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            /* gone already, or held: forgotten next time it is read */
        }
    }
}
