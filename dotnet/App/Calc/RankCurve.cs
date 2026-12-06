using System.Text;
using System.Text.RegularExpressions;

namespace OsuLocalProfiles.Calc;

/// <summary>
/// The pp-to-rank curve, built from a dump's stats tables (docs/rank-self-update.md): what
/// scripts/build-rank-table.mjs does once it has the SQL, ported line for line, so both build the
/// same curve from the same dump. The reasons for each step are in the script.
/// </summary>
internal static partial class RankCurve
{
    /// <summary>How many points the curve below the exact top is thinned to (<c>SAMPLES</c>).</summary>
    public const int Samples = 300;

    /// <summary>The best ranks kept one point each, read as exact (<c>EXACT</c>).</summary>
    public const int Exact = 1000;

    /// <summary>How far a stored rank among the best <see cref="Exact"/> may be from its pp order (<c>DRIFT</c>).</summary>
    private const int Drift = Exact / 100;

    [GeneratedRegex(@"CREATE TABLE [^(]*\(([\s\S]*?)\n\) ENGINE", RegexOptions.IgnoreCase)]
    private static partial Regex CreateTable();

    [GeneratedRegex(@"^\s*`([^`]+)`\s+")]
    private static partial Regex ColumnLine();

    [GeneratedRegex(@"INSERT INTO [^)]*?VALUES\s*([\s\S]*?);\r?\n")]
    private static partial Regex Insert();

    /// <summary>Column names, in order, from the dump's CREATE TABLE block (<c>columnsOf</c>).</summary>
    public static List<string> Columns(string sql)
    {
        var create = CreateTable().Match(sql);
        if (!create.Success) throw new InvalidOperationException("no CREATE TABLE block found in the dump");
        var names = new List<string>();
        foreach (var line in create.Groups[1].Value.Split('\n'))
        {
            var m = ColumnLine().Match(line);
            if (m.Success) names.Add(m.Groups[1].Value);
        }
        return names;
    }

    /// <summary>One <c>(...),(...)</c> VALUES list as rows of raw fields (<c>rows</c>): a state machine, since values hold commas, brackets and escaped quotes.</summary>
    public static IEnumerable<List<string>> Rows(string values)
    {
        var field = new StringBuilder();
        var row = new List<string>();
        var inString = false;
        var escaped = false;
        var depth = 0;
        foreach (var c in values)
        {
            if (inString)
            {
                if (escaped) { field.Append(c); escaped = false; continue; }
                if (c == '\\') { field.Append(c); escaped = true; continue; }
                if (c == '\'') { inString = false; continue; }
                field.Append(c);
                continue;
            }
            if (c == '\'') { inString = true; continue; }
            if (c == '(')
            {
                if (depth++ == 0) { row = []; field.Clear(); }
                continue;
            }
            if (c == ')')
            {
                if (--depth == 0)
                {
                    row.Add(field.ToString());
                    field.Clear();
                    yield return row;
                }
                continue;
            }
            if (c == ',' && depth == 1) { row.Add(field.ToString()); field.Clear(); continue; }
            if (depth == 1) field.Append(c);
        }
    }

    /// <summary>Every ranked player's [pp, rank] (<c>pairsFrom</c>); inactive players, with no rank or no pp, are left out.</summary>
    public static List<(double Pp, double Rank)> Pairs(string sql)
    {
        var columns = Columns(sql);
        var ppAt = columns.IndexOf("rank_score");
        var rankAt = columns.IndexOf("rank_score_index");
        if (ppAt < 0 || rankAt < 0) throw new InvalidOperationException($"expected rank_score and rank_score_index columns; the dump has: {string.Join(", ", columns)}");
        var pairs = new List<(double, double)>();
        foreach (Match match in Insert().Matches(sql))
        {
            foreach (var row in Rows(match.Groups[1].Value))
            {
                var pp = row.Count > ppAt ? Js.StringToNumber(row[ppAt]) : double.NaN;
                var rank = row.Count > rankAt ? Js.StringToNumber(row[rankAt]) : double.NaN;
                if (double.IsFinite(pp) && double.IsFinite(rank) && pp > 0 && rank > 0) pairs.Add((pp, rank));
            }
        }
        return pairs;
    }

    /// <summary>The top dump's players ranked by their pp (<c>rankedByPp</c>), refused when a stored rank among the best is too far from it.</summary>
    public static (List<(double Pp, double Rank)> Pairs, double Drift) RankedByPp(List<(double Pp, double Rank)> pairs)
    {
        var sorted = pairs.OrderByDescending(p => p.Pp).ThenBy(p => p.Rank).ToList();
        if (sorted.Count < Exact) throw new InvalidOperationException($"the top dump has only {sorted.Count} players; the best {Exact} cannot be exact");
        double drift = 0;
        var ranked = new List<(double, double)>(sorted.Count);
        for (var i = 0; i < sorted.Count; i++)
        {
            if (i < Exact) drift = Math.Max(drift, Math.Abs(sorted[i].Rank - (i + 1)));
            ranked.Add((sorted[i].Pp, i + 1));
        }
        if (drift > Drift) throw new InvalidOperationException($"a stored rank among the top dump's best {Exact} is {drift} places off its pp order; refusing to call them exact");
        return (ranked, drift);
    }

    /// <summary>Ascending pp, a rank never worse than one below it (<c>monotonic</c>).</summary>
    private static List<(double Pp, double Rank)> Monotonic(IEnumerable<(double Pp, double Rank)> pairs)
    {
        var best = double.PositiveInfinity;
        return [.. pairs.OrderBy(p => p.Pp).ThenByDescending(p => p.Rank).Select(p =>
        {
            best = Math.Min(best, p.Rank);
            return (p.Pp, best);
        })];
    }

    /// <summary>Thinned to points evenly spaced in log-rank, the extremes kept (<c>thin</c>).</summary>
    private static List<(double Pp, double Rank)> Thin(List<(double Pp, double Rank)> points)
    {
        if (points.Count == 0) return [];
        var lo = Math.Log(points[0].Rank);
        var hi = Math.Log(points[^1].Rank);
        var span = hi - lo;
        // `hi - lo || 1`: no span, or not a number, divides by 1.
        if (span == 0 || double.IsNaN(span)) span = 1;
        var picked = new Dictionary<int, (double, double)>();
        foreach (var point in points)
        {
            var t = (Math.Log(point.Rank) - lo) / span;
            picked[(int)Js.Round(t * (Samples - 1))] = point;
        }
        picked[-1] = points[0];
        picked[Samples] = points[^1];
        return [.. picked.OrderBy(p => p.Key).Select(p => p.Value)];
    }

    /// <summary>The curve from the random sample and the top players (<c>buildCurve</c>): [pp, rank], ascending pp.</summary>
    public static double[][] Build(List<(double Pp, double Rank)> random, List<(double Pp, double Rank)> top)
    {
        var topWorst = top.Aggregate(0.0, (worst, p) => Math.Max(worst, p.Rank));
        var exact = top.Where(p => p.Rank <= Exact);
        var rest = top.Where(p => p.Rank > Exact).Concat(random.Where(p => p.Rank > topWorst));

        var curve = new List<double[]>();
        foreach (var (pp, rank) in Monotonic([.. Thin(Monotonic(rest)), .. exact]))
        {
            var entry = new[] { Js.ToFixed(pp, 2), rank };
            if (curve.Count > 0 && entry[0] <= curve[^1][0])
            {
                curve[^1][1] = Math.Min(curve[^1][1], rank);
                continue;
            }
            curve.Add(entry);
        }
        return [.. curve];
    }

    /// <summary>
    /// Why a curve built here must not be used, or null when it is fine: the checks the maintenance
    /// job makes before it ships one (docs/automated-maintenance.md). It names the dump it was asked
    /// for, its best 1,000 are exact, it has about as many points as the curve it replaces (half to
    /// double), pp only rises along it while rank never does, and it ends at #1.
    /// </summary>
    public static string? Problem(RankTable table, string dump, RankTable? previous)
    {
        if (table.Dump != dump) return $"built from {table.Dump}, not {dump}";
        if (table.Exact != Exact) return $"its exact top is {table.Exact}, not {Exact}";
        var points = table.Points;
        var before = previous?.Points.Length ?? 1300;
        if (points.Length < before / 2 || points.Length > before * 2) return $"{points.Length} points, where the curve it replaces has {before}";
        for (var i = 1; i < points.Length; i++)
        {
            if (!(points[i][0] > points[i - 1][0])) return $"pp does not rise at point {i}";
            if (points[i][1] > points[i - 1][1]) return $"rank gets worse as pp rises at point {i}";
        }
        if (points[^1][1] != 1) return $"its best point is #{points[^1][1]}, not #1";
        return null;
    }

    /// <summary>
    /// A mode's table from its two archives' stats tables (<c>buildMode</c>), as the script writes it.
    /// Fewer than 100 usable rows in either is refused, as the script refuses it.
    /// </summary>
    public static RankTable Table(string mode, string dump, string randomSource, string randomSql, string topSource, string topSql, string generatedAt)
    {
        var random = Pairs(randomSql);
        if (random.Count < 100) throw new InvalidOperationException($"only {random.Count} usable rows in random_10000; refusing to build a curve");
        var stored = Pairs(topSql);
        if (stored.Count < 100) throw new InvalidOperationException($"only {stored.Count} usable rows in top_10000; refusing to build a curve");
        var (top, _) = RankedByPp(stored);
        return new RankTable(mode, dump, randomSource, random.Count + top.Count, generatedAt, Build(random, top), topSource, Exact);
    }
}
