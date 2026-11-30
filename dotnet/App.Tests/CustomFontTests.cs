using System.Text;

namespace OsuLocalProfiles.Tests;

/// <summary>Settings -> Appearance -> Font -> Custom: the file's type, and whether it draws every weight (dotnet/App/CustomFont.cs).</summary>
public sealed class CustomFontTests
{
    private static string Web(string relative, [System.Runtime.CompilerServices.CallerFilePath] string here = "") =>
        Path.Combine(Path.GetDirectoryName(here)!, "..", "..", "web", relative);

    private static byte[] Ascii(string text) => Encoding.Latin1.GetBytes(text);

    /// <summary>An sfnt header with these tables, each record its tag and twelve zero bytes.</summary>
    private static byte[] Sfnt(string version, params string[] tags) =>
        [.. Ascii(version), 0, (byte)tags.Length, 0, 0, 0, 0, 0, 0, .. tags.SelectMany(t => Ascii(t).Concat(new byte[12]))];

    [Fact]
    public void The_type_is_read_from_the_first_bytes_and_a_collection_is_refused()
    {
        Assert.Equal("ttf", CustomFont.Sniff(Sfnt("\0\u0001\0\0", "head")));
        Assert.Equal("ttf", CustomFont.Sniff(Sfnt("true", "head")));
        Assert.Equal("otf", CustomFont.Sniff(Sfnt("OTTO", "CFF ")));
        Assert.Equal("woff2", CustomFont.Sniff(File.ReadAllBytes(Web("fonts/nunito/nunito-latin.woff2"))));
        Assert.Null(CustomFont.Sniff(Sfnt("ttcf", "head")));
        Assert.Null(CustomFont.Sniff(Ascii("not a font at all")));
        Assert.Null(CustomFont.Sniff(Ascii("OTTO")));
    }

    [Fact]
    public void A_font_with_an_fvar_table_draws_every_weight()
    {
        Assert.True(CustomFont.IsVariable(Sfnt("\0\u0001\0\0", "head", "fvar", "glyf")));
        Assert.True(CustomFont.IsVariable(Sfnt("OTTO", "CFF2", "fvar")));
        Assert.False(CustomFont.IsVariable(Sfnt("\0\u0001\0\0", "head", "glyf")));

        // WOFF: 44-byte header, table count at 12, 20-byte records.
        byte[] Woff(params string[] tags)
        {
            var header = new byte[44];
            Ascii("wOFF").CopyTo(header, 0);
            header[13] = (byte)tags.Length;
            return [.. header, .. tags.SelectMany(t => Ascii(t).Concat(new byte[16]))];
        }
        Assert.True(CustomFont.IsVariable(Woff("head", "fvar")));
        Assert.False(CustomFont.IsVariable(Woff("head", "name")));

        // Nunito, as the app ships it, is variable; osu-web's ruleset icons are not.
        Assert.True(CustomFont.IsVariable(File.ReadAllBytes(Web("fonts/nunito/nunito-latin.woff2"))));
        Assert.False(CustomFont.IsVariable(File.ReadAllBytes(Web("osu-web/modes/modes.ttf"))));
    }

    [Fact]
    public void A_cut_off_table_directory_reads_as_a_single_weight()
    {
        var cut = Sfnt("\0\u0001\0\0", "head", "fvar")[..20];
        Assert.False(CustomFont.IsVariable(cut));
    }

    [Fact]
    public void The_name_shown_is_the_files_own_without_its_folder_or_control_characters()
    {
        Assert.Equal("My Font.ttf", CustomFont.DisplayName(@"C:\fakepath\My Font.ttf"));
        Assert.Equal("a.otf", CustomFont.DisplayName("dir/a\u0007.otf"));
        Assert.Equal(100, CustomFont.DisplayName(new string('x', 300))!.Length);
        Assert.Null(CustomFont.DisplayName("  "));
        Assert.Null(CustomFont.DisplayName(null));
    }
}
