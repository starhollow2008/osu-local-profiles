namespace OsuLocalProfiles.Tests;

internal sealed class TempDirectory(string prefix, bool ignoreIoErrors = false) : IDisposable
{
    public string Root { get; } = Directory.CreateTempSubdirectory(prefix).FullName;

    public void Dispose()
    {
        try
        {
            Directory.Delete(Root, recursive: true);
        }
        catch (IOException) when (ignoreIoErrors)
        {
            /* left for the system */
        }
    }
}
