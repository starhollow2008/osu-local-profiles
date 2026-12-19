using OsuLocalProfiles.Db;

namespace OsuLocalProfiles;

/// <summary>One tracked playstyle, as <c>/api/state</c> lists it.</summary>
internal sealed record Profile(long Id, string Name, long CreatedAt, long TrackingSince, long ScoreCount, bool Active, bool Tracking);

/// <summary>A refusal the page shows as it is, such as a name already taken.</summary>
internal sealed class UserError(string message) : Exception(message);

/// <summary>
/// Several tracked playstyles in one install: src/profiles.ts. The active one is kept in
/// <c>kv</c>, not config.json, so a rename never orphans the selection.
/// </summary>
internal static class Profiles
{
    private const string ActiveKey = "activeProfileId";
    private const string TrackingKey = "trackingProfileIds";

    /// <summary>
    /// The player's order: the profiles they have placed, then the rest in the order they were made,
    /// so a new one joins at the end.
    /// </summary>
    private const string Order = "p.position IS NULL, p.position, p.created_at, p.id";

    public static List<Profile> List(Database db)
    {
        var active = ActiveId(db);
        var tracking = TrackingIds(db, active).ToHashSet();
        return db.All($"""
            SELECT p.id, p.name, p.created_at, p.tracking_since,
                   ((SELECT COUNT(*) FROM scores s WHERE s.profile_id = p.id)
                    + (SELECT COUNT(*) FROM incomplete_plays i WHERE i.profile_id = p.id))
                     AS score_count
              FROM profiles p
             ORDER BY {Order}
            """, r => new Profile(
            r.Long("id"), r.Text("name"), r.Long("created_at"), r.Long("tracking_since"), r.Long("score_count"),
            r.Long("id") == active, tracking.Contains(r.Long("id"))));
    }

    /// <summary>
    /// The profiles receiving live plays: the active one, always, and any other ticked Track. Older
    /// databases track only the active profile.
    /// </summary>
    public static List<long> TrackingIds(Database db, long? fallback = null)
    {
        var defaultId = fallback ?? ActiveId(db);
        var stored = db.Get("SELECT value FROM kv WHERE key = ?", r => r.GetString(0), TrackingKey);
        if (stored is null) return [defaultId];

        var requested = stored.Split(',', StringSplitOptions.RemoveEmptyEntries)
            .Select(s => long.TryParse(s, System.Globalization.NumberStyles.None, System.Globalization.CultureInfo.InvariantCulture, out var id) ? id : 0)
            .Where(id => id > 0 && db.Exists("SELECT 1 AS hit FROM profiles WHERE id = ?", id))
            .ToHashSet();
        requested.Add(defaultId);
        return db.All($"SELECT id FROM profiles p ORDER BY {Order}", r => r.Long("id"))
            .Where(requested.Contains).ToList();
    }

    /// <summary>Save a non-empty selection of existing profiles, in the player's profile order.</summary>
    public static List<long> SetTrackingIds(Database db, IEnumerable<double> ids)
    {
        var requested = ids.ToList();
        if (requested.Count == 0) throw new UserError("at least one profile must be selected for tracking");
        foreach (var id in requested)
        {
            if (!double.IsFinite(id) || id != Math.Floor(id) || id <= 0 ||
                !db.Exists("SELECT 1 AS hit FROM profiles WHERE id = ?", id))
            {
                throw new UserError($"no profile with id {Js.NumberToString(id)}");
            }
        }

        // The profile in view always records: Track only ever adds others to it.
        var selected = requested.Select(id => (long)id).Append(ActiveId(db)).ToHashSet();
        var ordered = db.All($"SELECT id FROM profiles p ORDER BY {Order}", r => r.Long("id"))
            .Where(selected.Contains).ToList();
        var value = string.Join(",", ordered);
        db.Run("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = ?",
            TrackingKey, value, value);
        return ordered;
    }

    /// <summary>Create the first profile, named from config.json, only when there are none yet.</summary>
    public static void SeedFirst(Database db, string name)
    {
        if (Convert.ToInt64(db.Scalar("SELECT COUNT(*) AS n FROM profiles")) == 0) db.GetOrCreateProfile(name);
    }

    /// <summary>An existing profile by its exact name, or null. Never creates one.</summary>
    public static Profile? FindByName(Database db, string name) => List(db).Find(p => p.Name == name);

    public static Profile? Get(Database db, long id) => List(db).Find(p => p.Id == id);

    /// <summary>
    /// The profile being tracked. Falls back to the oldest when the stored id is missing or gone,
    /// so the app always has somewhere to write; a read-only database is not repaired.
    /// </summary>
    public static long ActiveId(Database db)
    {
        var stored = db.Get("SELECT value FROM kv WHERE key = ?", r => r.GetString(0), ActiveKey);
        if (stored is not null)
        {
            var id = Js.StringToNumber(stored);
            if (double.IsFinite(id) && db.Exists("SELECT 1 AS hit FROM profiles WHERE id = ?", id)) return (long)id;
        }

        var first = db.Get("SELECT id FROM profiles ORDER BY created_at ASC LIMIT 1", r => (long?)r.GetInt64(0))
            ?? throw new InvalidOperationException("no profiles exist");
        if (db.Writable) SetActive(db, first);
        return first;
    }

    /// <summary>The id as the page sends it, a JavaScript number: one that is no profile's, NaN or 1.5 included, is refused.</summary>
    public static void SetActive(Database db, double id)
    {
        if (!db.Exists("SELECT 1 AS hit FROM profiles WHERE id = ?", id)) throw new UserError($"no profile with id {Js.NumberToString(id)}");
        db.Run("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = ?",
            ActiveKey, Js.NumberToString(id), Js.NumberToString(id));
    }

    private static string CleanName(string? name)
    {
        var trimmed = Js.Trim(name ?? "");
        if (trimmed.Length == 0) throw new UserError("a profile needs a name");
        if (trimmed.Length > 60) throw new UserError("that name is too long (60 characters max)");
        return trimmed;
    }

    /// <summary>The highest profile id ever given out, deleted ones included.</summary>
    private const string LastIdKey = "lastProfileId";

    /// <summary>The highest id any profile has had: a live one, or one remembered when it was deleted.</summary>
    private static long LastGiven(Database db)
    {
        var highest = Convert.ToInt64(db.Scalar("SELECT COALESCE(MAX(id), 0) AS id FROM profiles"));
        var stored = db.Get("SELECT value FROM kv WHERE key = ?", r => r.GetString(0), LastIdKey);
        return long.TryParse(stored, System.Globalization.NumberStyles.None, System.Globalization.CultureInfo.InvariantCulture, out var last)
            ? Math.Max(highest, last)
            : highest;
    }

    private static void RememberGiven(Database db, long id)
    {
        var value = Js.NumberToString(id);
        db.Run("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = ?", LastIdKey, value, value);
    }

    /// <summary>
    /// Every profile deleted with everything it tracked, and the selection with them: Reset profiles
    /// (<see cref="AppReset"/>). The ids stay remembered, so the profile that replaces them is new to
    /// the page too (issue #34). Inside the caller's transaction.
    /// </summary>
    public static void DeleteAll(Database db)
    {
        RememberGiven(db, LastGiven(db));
        db.Run("DELETE FROM profiles");
        db.Run("DELETE FROM kv WHERE key IN (?, ?)", ActiveKey, TrackingKey);
    }

    /// <summary>
    /// A new profile starts empty and tracks from now, never from earlier plays. Its id is one no
    /// profile has had: SQLite would give a deleted profile's id out again, and the page tells
    /// profiles apart by id (issue #34).
    /// </summary>
    public static Profile Create(Database db, string? name)
    {
        var clean = CleanName(name);
        if (db.Exists("SELECT 1 AS hit FROM profiles WHERE name = ?", clean)) throw new UserError($"a profile called \"{clean}\" already exists");

        var now = Js.Now();
        long id = 0;
        db.Transaction(() =>
        {
            id = LastGiven(db) + 1;
            db.Run("INSERT INTO profiles (id, name, created_at, tracking_since, default_mode) VALUES (?, ?, ?, ?, 0)", id, clean, now, now);
            RememberGiven(db, id);
        });
        return Get(db, id)!;
    }

    /// <summary>
    /// A new profile that starts as a copy of another (#51): its scores, unfinished plays, settings,
    /// medals, favourites, removed and declined plays, and everything else kept per profile, under a
    /// name of its own. Every table with a <c>profile_id</c> is copied, so one added later is copied
    /// too, and a row's own id is given afresh. Its pictures and me! images are files: see
    /// <see cref="Identity.CopyFiles"/>.
    /// </summary>
    public static Profile Duplicate(Database db, double fromId, string? name)
    {
        var clean = CleanName(name);
        if (db.Exists("SELECT 1 AS hit FROM profiles WHERE name = ?", clean)) throw new UserError($"a profile called \"{clean}\" already exists");
        if (!double.IsFinite(fromId) || fromId != Math.Floor(fromId) || Get(db, (long)fromId) is not { } from)
        {
            throw new UserError($"no profile with id {Js.NumberToString(fromId)}");
        }

        long id = 0;
        db.Transaction(() =>
        {
            id = LastGiven(db) + 1;
            db.Run("""
                INSERT INTO profiles (id, name, created_at, tracking_since, default_mode)
                SELECT ?, ?, ?, tracking_since, default_mode FROM profiles WHERE id = ?
                """, id, clean, Js.Now(), from.Id);
            RememberGiven(db, id);
            foreach (var table in db.All("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'profiles'", r => r.GetString(0)))
            {
                var columns = db.All("SELECT name, pk FROM pragma_table_info(?)", r => (Name: r.GetString(0), Key: r.GetInt64(1)), table);
                if (!columns.Any(c => c.Name == "profile_id")) continue;
                // A row's own id (INTEGER PRIMARY KEY alone) is given afresh; the rest are copied as they are.
                var ownId = columns.Count(c => c.Key > 0) == 1 ? columns.Single(c => c.Key > 0).Name : null;
                var copied = columns.Where(c => c.Name != ownId || ownId == "profile_id").Select(c => c.Name).ToList();
                var into = string.Join(", ", copied.Select(c => $"\"{c}\""));
                var from_ = string.Join(", ", copied.Select(c => c == "profile_id" ? "?" : $"\"{c}\""));
                db.Run($"INSERT INTO \"{table}\" ({into}) SELECT {from_} FROM \"{table}\" WHERE profile_id = ?", id, from.Id);
            }
            // The me! images it shows are addressed by profile; the copy shows its own copies of them.
            db.Run("UPDATE profile_settings SET value = REPLACE(value, ?, ?) WHERE profile_id = ? AND key = 'aboutMe'",
                $"/api/about-image/{from.Id}/", $"/api/about-image/{id}/", id);
        });
        return Get(db, id)!;
    }

    public static Profile Rename(Database db, double id, string? name)
    {
        var clean = CleanName(name);
        var clash = db.Get("SELECT id FROM profiles WHERE name = ?", r => (long?)r.GetInt64(0), clean);
        if (clash is not null && clash != id) throw new UserError($"a profile called \"{clean}\" already exists");

        if (db.Run("UPDATE profiles SET name = ? WHERE id = ?", clean, id) == 0) throw new UserError($"no profile with id {Js.NumberToString(id)}");
        return Get(db, (long)id)!;
    }

    /// <summary>
    /// Move a profile one place up (<paramref name="by"/> -1) or down (1) in the list. Every profile
    /// is placed from then on, in the order they were listed in. One already at that end stays put.
    /// </summary>
    public static void Move(Database db, double id, double by)
    {
        if (by is not (-1 or 1)) throw new UserError("a profile moves one place up or down");
        db.Transaction(() =>
        {
            var ids = List(db).Select(p => p.Id).ToList();
            var from = ids.FindIndex(p => p == id);
            if (from < 0) throw new UserError($"no profile with id {Js.NumberToString(id)}");
            var to = from + (int)by;
            if (to >= 0 && to < ids.Count) (ids[from], ids[to]) = (ids[to], ids[from]);
            for (var i = 0; i < ids.Count; i++) db.Run("UPDATE profiles SET position = ? WHERE id = ?", i, ids[i]);
        });
    }

    /// <summary>
    /// Delete a profile and everything it tracked (ON DELETE CASCADE). The last one cannot go:
    /// the app must always have somewhere to put the next score.
    /// </summary>
    public static (long DeletedScores, long NextActive) Delete(Database db, double id)
    {
        if (Convert.ToInt64(db.Scalar("SELECT COUNT(*) AS n FROM profiles")) <= 1)
        {
            throw new UserError("this is the only profile -- reset it instead of deleting it");
        }

        // Abandoned attempts included: they are plays, and the confirmation says how much goes.
        var scores = Convert.ToInt64(db.Scalar("""
            SELECT (SELECT COUNT(*) FROM scores WHERE profile_id = ?)
                 + (SELECT COUNT(*) FROM incomplete_plays WHERE profile_id = ?) AS n
            """, id, id));

        db.Transaction(() =>
        {
            // Remembered before it goes, so Create never gives this id out again.
            RememberGiven(db, LastGiven(db));
            if (db.Run("DELETE FROM profiles WHERE id = ?", id) == 0) throw new UserError($"no profile with id {Js.NumberToString(id)}");
        });

        // ActiveId repairs a dangling selection by falling back to the oldest profile.
        var nextActive = ActiveId(db);
        SetTrackingIds(db, TrackingIds(db, nextActive).Select(id => (double)id));
        return (scores, nextActive);
    }
}
