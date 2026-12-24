using OsuLocalProfiles.Db;

namespace OsuLocalProfiles.Tests;

/// <summary>test/profiles.test.ts, against the C# port (the stats half waits for phase 2).</summary>
public class ProfilesTests
{
    [Fact]
    public void The_config_name_seeds_only_an_empty_database_and_a_rename_does_not_bring_it_back()
    {
        using var temp = new TempDirectory("olp-cs-");
        var folder = temp.Root;
        using (var db = Database.Open(Path.Combine(folder, "test.db")))
        {
            Profiles.SeedFirst(db, "Local Profile");
            var id = Profiles.ActiveId(db);
            Profiles.Rename(db, id, "Tangy");
            Profiles.SeedFirst(db, "Local Profile");
            Assert.Equal(["Tangy"], Profiles.List(db).Select(p => p.Name));
        }
    }

    [Fact]
    public void Looking_a_profile_up_by_name_never_creates_one()
    {
        using var h = new TempDb();
        Assert.Null(Profiles.FindByName(h.Db, "Nobody"));
        Assert.Single(Profiles.List(h.Db));
        Assert.Equal(h.ProfileId, Profiles.FindByName(h.Db, "First")!.Id);
    }

    [Fact]
    public void Names_must_be_unique_and_non_empty()
    {
        using var h = new TempDb();
        Profiles.Create(h.Db, "Tablet");
        Assert.Contains("already exists", Assert.Throws<UserError>(() => Profiles.Create(h.Db, "Tablet")).Message);
        Assert.Contains("needs a name", Assert.Throws<UserError>(() => Profiles.Create(h.Db, "   ")).Message);
        Assert.Contains("needs a name", Assert.Throws<UserError>(() => Profiles.Create(h.Db, "")).Message);
        Assert.Contains("too long", Assert.Throws<UserError>(() => Profiles.Create(h.Db, new string('x', 61))).Message);
        // Surrounding whitespace is trimmed rather than making a near-duplicate.
        Assert.Contains("already exists", Assert.Throws<UserError>(() => Profiles.Create(h.Db, "  Tablet  ")).Message);
    }

    [Fact]
    public void Renaming_keeps_the_profile_and_its_scores()
    {
        using var h = new TempDb();
        var id = Profiles.ActiveId(h.Db);
        h.InsertScore(id, "a");

        var renamed = Profiles.Rename(h.Db, id, "Right hand");
        Assert.Equal("Right hand", renamed.Name);
        Assert.Equal(id, renamed.Id);
        Assert.Equal(1L, renamed.ScoreCount);
        Assert.Equal(id, Profiles.ActiveId(h.Db));
    }

    [Fact]
    public void Switching_changes_which_profile_is_live_and_survives_a_reopen()
    {
        using var h = new TempDb();
        var first = Profiles.ActiveId(h.Db);
        var second = Profiles.Create(h.Db, "Second");

        Profiles.SetActive(h.Db, second.Id);
        Assert.Equal(second.Id, Profiles.ActiveId(h.Db));
        Assert.Equal(second.Id, Profiles.List(h.Db).Single(p => p.Active).Id);
        Assert.Equal(second.Id, Profiles.ActiveId(h.Reopen()));

        Profiles.SetActive(h.Db, first);
        Assert.Equal(first, Profiles.ActiveId(h.Db));
        Assert.Contains("no profile with id", Assert.Throws<UserError>(() => Profiles.SetActive(h.Db, 9999)).Message);
    }

    [Fact]
    public void Tracking_selection_is_saved_ordered_and_keeps_at_least_one_existing_profile()
    {
        using var h = new TempDb();
        var first = Profiles.ActiveId(h.Db);
        var second = Profiles.Create(h.Db, "Second").Id;
        var third = Profiles.Create(h.Db, "Third").Id;

        Assert.Equal([first], Profiles.TrackingIds(h.Db));
        Assert.Equal([first, third], Profiles.SetTrackingIds(h.Db, [third, first, third]).ToArray());
        Assert.Equal([first, third], Profiles.TrackingIds(h.Reopen()));
        Assert.True(Profiles.List(h.Db).Single(p => p.Id == third).Tracking);
        Assert.False(Profiles.List(h.Db).Single(p => p.Id == second).Tracking);

        Assert.Contains("at least one", Assert.Throws<UserError>(() => Profiles.SetTrackingIds(h.Db, [])).Message);
        Assert.Contains("no profile with id", Assert.Throws<UserError>(() => Profiles.SetTrackingIds(h.Db, [9999])).Message);
        Assert.Contains("no profile with id", Assert.Throws<UserError>(() => Profiles.SetTrackingIds(h.Db, [1.5])).Message);

        // The profile in view always records, so it is added to whatever is asked for.
        Assert.Equal([first, second], Profiles.SetTrackingIds(h.Db, [second]).ToArray());
        Profiles.SetTrackingIds(h.Db, [third]);

        // Deleting the profile in view moves to the oldest left, which records from then on.
        Profiles.Delete(h.Db, first);
        Assert.Equal([second, third], Profiles.TrackingIds(h.Db));
    }

    [Fact]
    public void Deleting_a_profile_takes_its_scores_and_repairs_the_selection()
    {
        using var h = new TempDb();
        var first = Profiles.ActiveId(h.Db);
        var second = Profiles.Create(h.Db, "Doomed");
        h.InsertScore(second.Id, "a");
        Profiles.SetActive(h.Db, second.Id);

        var (deletedScores, nextActive) = Profiles.Delete(h.Db, second.Id);
        Assert.Equal(1L, deletedScores);
        Assert.Equal(first, nextActive);
        Assert.Equal(first, Profiles.ActiveId(h.Db));
        Assert.Equal(0L, h.Db.Scalar("SELECT COUNT(*) AS n FROM scores WHERE profile_id = ?", second.Id));
    }

    [Fact]
    public void A_deleted_profiles_id_is_never_given_to_a_new_one()
    {
        using var h = new TempDb();
        var second = Profiles.Create(h.Db, "Second");
        Profiles.Delete(h.Db, second.Id);
        var third = Profiles.Create(h.Db, "Third");
        Assert.True(third.Id > second.Id, $"{third.Id} reused {second.Id}");

        // An install from before the last id was kept: the delete itself remembers it.
        var fourth = Profiles.Create(h.Db, "Fourth");
        h.Db.Run("DELETE FROM kv WHERE key = ?", "lastProfileId");
        Profiles.Delete(h.Db, fourth.Id);
        Assert.True(Profiles.Create(h.Db, "Fifth").Id > fourth.Id);
    }

    [Fact]
    public void A_profiles_pictures_and_me_images_go_with_it_and_a_new_profile_starts_with_none()
    {
        using var temp = new TempDirectory("olp-cs-files-");
        var data = temp.Root;
        byte[] png = [0x89, (byte)'P', (byte)'N', (byte)'G', 13, 10, 26, 10, 0, 0, 0, 0];
        Identity.SaveImage(data, 2, "avatar", png, ".png");
        Identity.SaveImage(data, 2, "cover", png, ".png");
        Identity.SaveImage(data, 2, "team", png, ".png");
        Identity.SaveImage(data, 3, "cover", png, ".png");
        Assert.NotNull(Identity.SaveAboutImage(data, 2, png));

        Identity.DeleteFiles(data, 2);
        Assert.Equal((false, false), Identity.ImageState(data, 2));
        Assert.Null(Identity.FindImage(data, 2, "team"));
        Assert.False(Directory.Exists(Path.Combine(data, "about-images", "2")));
        // Another profile's are its own.
        Assert.Equal((false, true), Identity.ImageState(data, 3));

        // The pictures from before there was a second profile are the first profile's alone.
        File.WriteAllBytes(Path.Combine(data, "avatar.png"), png);
        Assert.NotNull(Identity.FindImage(data, 1, "avatar"));
        Assert.Null(Identity.FindImage(data, 4, "avatar"));
        Identity.DeleteFiles(data, 1);
        Assert.True(File.Exists(Path.Combine(data, "avatar.png")));
    }

    [Fact]
    public void A_pictures_address_names_its_profile_and_changes_when_it_is_replaced()
    {
        using var temp = new TempDirectory("olp-cs-url-");
        var data = temp.Root;
        byte[] png = [0x89, (byte)'P', (byte)'N', (byte)'G', 13, 10, 26, 10, 0, 0, 0, 0];
        Assert.Null(Identity.ImageUrl(data, 2, "cover"));
        var file = Identity.SaveImage(data, 2, "cover", png, ".png");
        File.SetLastWriteTimeUtc(file, new DateTime(2026, 1, 1, 0, 0, 0, DateTimeKind.Utc));
        var first = Identity.ImageUrl(data, 2, "cover");
        Assert.StartsWith("/api/image/cover?profile=2&v=", first);

        Identity.SaveImage(data, 3, "cover", png, ".png");
        Assert.StartsWith("/api/image/cover?profile=3&", Identity.ImageUrl(data, 3, "cover"));

        file = Identity.SaveImage(data, 2, "cover", png, ".png");
        File.SetLastWriteTimeUtc(file, new DateTime(2026, 1, 2, 0, 0, 0, DateTimeKind.Utc));
        Assert.NotEqual(first, Identity.ImageUrl(data, 2, "cover"));
    }

    [Fact]
    public void The_last_profile_cannot_be_deleted()
    {
        using var h = new TempDb();
        var only = Profiles.ActiveId(h.Db);
        Assert.Contains("only profile", Assert.Throws<UserError>(() => Profiles.Delete(h.Db, only)).Message);
        Assert.Single(Profiles.List(h.Db));
    }

    [Fact]
    public void A_profile_moves_one_place_at_a_time_and_a_new_one_joins_at_the_end()
    {
        using var h = new TempDb();
        var b = Profiles.Create(h.Db, "B").Id;
        var c = Profiles.Create(h.Db, "C").Id;
        string Names() => string.Join(",", Profiles.List(h.Db).Select(p => p.Name));
        Assert.Equal("First,B,C", Names());

        Profiles.Move(h.Db, c, -1);
        Assert.Equal("First,C,B", Names());
        Profiles.Move(h.Db, c, -1);
        Assert.Equal("C,First,B", Names());
        // Already first: stays put.
        Profiles.Move(h.Db, c, -1);
        Assert.Equal("C,First,B", Names());
        Profiles.Move(h.Db, b, 1);
        Assert.Equal("C,First,B", Names());

        Profiles.Create(h.Db, "D");
        Profiles.Duplicate(h.Db, b, "B copy");
        Assert.Equal("C,First,B,D,B copy", Names());
        Profiles.Move(h.Db, b, 1);
        Assert.Equal("C,First,D,B,B copy", Names());

        Assert.Throws<UserError>(() => Profiles.Move(h.Db, 999, 1));
        Assert.Throws<UserError>(() => Profiles.Move(h.Db, 1.5, 1));
        Assert.Throws<UserError>(() => Profiles.Move(h.Db, b, 2));
        Assert.Throws<UserError>(() => Profiles.Move(h.Db, b, 0));
        Assert.Equal("C,First,D,B,B copy", Names());
    }

    [Fact]
    public void A_dangling_active_id_falls_back_instead_of_throwing()
    {
        using var h = new TempDb();
        var first = Profiles.ActiveId(h.Db);
        h.Db.Run("UPDATE kv SET value = ? WHERE key = ?", "4242", "activeProfileId");
        Assert.Equal(first, Profiles.ActiveId(h.Db));
        // And it is repaired, not only worked around.
        Assert.Equal(first.ToString(), h.Db.Scalar("SELECT value FROM kv WHERE key = 'activeProfileId'"));
    }

    [Fact]
    public void A_read_only_database_falls_back_without_writing()
    {
        using var h = new TempDb();
        var first = Profiles.ActiveId(h.Db);
        h.Db.Run("UPDATE kv SET value = ? WHERE key = ?", "4242", "activeProfileId");
        using var readOnly = Database.Open(h.File, writable: false);
        Assert.Equal(first, Profiles.ActiveId(readOnly));
        Assert.Equal("4242", h.Db.Scalar("SELECT value FROM kv WHERE key = 'activeProfileId'"));
    }

    [Fact]
    public void A_duplicate_is_a_copy_of_every_profile_row_under_its_own_name_and_ids()
    {
        using var h = new TempDb();
        var from = h.ProfileId;
        h.InsertScore(from, "a");
        h.InsertScore(from, "b");
        h.Db.Run("UPDATE scores SET hidden_at = 1 WHERE dedupe_key = 'b'");
        h.Db.Run("INSERT INTO favorite_beatmapsets (profile_id, beatmapset_id, favorited_at) VALUES (?, 99, 1)", from);
        h.Db.Run("INSERT INTO deleted_scores (profile_id, dedupe_key, deleted_at) VALUES (?, 'gone', 1)", from);
        Settings.SettingsStore.Update(h.Db, from, JsonText.From(new { aboutMe = $"[img]/api/about-image/{from}/0123456789abcdef.png[/img]", tagline = "left hand" }));

        var copy = Profiles.Duplicate(h.Db, from, "Left hand copy");
        Assert.NotEqual(from, copy.Id);
        Assert.Equal("Left hand copy", copy.Name);
        Assert.Equal(Profiles.Get(h.Db, from)!.TrackingSince, copy.TrackingSince);

        long Count(string table, long profile) => Convert.ToInt64(h.Db.Scalar($"SELECT COUNT(*) FROM {table} WHERE profile_id = ?", profile));
        foreach (var table in new[] { "scores", "favorite_beatmapsets", "deleted_scores", "profile_settings" })
        {
            Assert.True(Count(table, from) > 0, table);
            Assert.Equal(Count(table, from), Count(table, copy.Id));
        }
        // Its own rows, with the same removed score still removed.
        Assert.Empty(h.Db.All("SELECT id FROM scores WHERE profile_id = ? AND id IN (SELECT id FROM scores WHERE profile_id = ?)", r => r.GetInt64(0), copy.Id, from));
        Assert.Equal(1L, h.Db.Scalar("SELECT COUNT(*) FROM scores WHERE profile_id = ? AND hidden_at IS NOT NULL", copy.Id));
        var settings = Settings.SettingsStore.Get(h.Db, copy.Id);
        Assert.Equal($"[img]/api/about-image/{copy.Id}/0123456789abcdef.png[/img]", settings.AboutMe);
        Assert.Equal($"[img]/api/about-image/{from}/0123456789abcdef.png[/img]", Settings.SettingsStore.Get(h.Db, from).AboutMe);

        Assert.Throws<UserError>(() => Profiles.Duplicate(h.Db, from, "Left hand copy"));
        Assert.Throws<UserError>(() => Profiles.Duplicate(h.Db, 999, "Another"));
    }
}
