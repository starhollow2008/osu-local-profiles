//! rosu-pp's osu!standard pp reworks, for Settings -> Calculator (dotnet/App/Calc/RosuHelper.cs).
//!
//! Never shipped with the app: a player who wants a rework builds this on their own machine, and
//! cargo fetches rosu-pp and its older versions then. It runs as one process for a whole session,
//! asked one score per line on stdin, so a recalculation costs no process start per score.
//!
//! A request is tab-separated: the rework (`2019-02`), the beatmap's path, then twelve numbers --
//! mod bits, combo, 300s, 100s, 50s, misses, lazer (0/1), slider ends, large ticks, small ticks,
//! stable's total score, Classic (0/1) -- then the mods as osu!lazer writes them, with their
//! settings and without Classic (`[{"acronym":"DT","settings":{"speed_change":1.3}}]`). The answer
//! is one line: `ok` and seven numbers (pp, stars, aim, speed, accuracy, flashlight and reading
//! pp), or `error` and why.
//!
//! The reworks from 2024 on read the mods with their settings, so a custom rate or Difficulty
//! Adjust is priced as played. The older ones read the bits alone, and the app never asks them
//! about a play the bits can't describe.

use rosu_mods::{GameMod, GameMode as ModsMode, GameMods, generated_mods::ClassicOsu, serde::GameModsSeed};
use rosu_pp::{Beatmap, model::mode::GameMode};
use rosu_pp_older::*;
use serde::de::DeserializeSeed;
use std::error::Error;
use std::io::{BufRead, Write};

/// What the app checks it is talking to; bumped whenever a request or an answer changes.
const PROTOCOL: &str = "rosu-reworks-3";

fn calculate(request: &str) -> Result<String, Box<dyn Error>> {
    let mut args = request.split('\t');
    let version = args.next().ok_or("missing rework")?;
    let bytes = std::fs::read(args.next().ok_or("missing map")?)?;
    let map = Beatmap::from_bytes(&bytes)?;
    map.check_suspicion()?;
    if map.mode != GameMode::Osu {
        return Err("rosu reworks require an osu!standard map".into());
    }
    let mut number = || -> Result<u32, Box<dyn Error>> {
        Ok(args.next().ok_or("missing score field")?.trim().parse()?)
    };
    let mods = number()?;
    let combo = number()?;
    let great = number()?;
    let ok = number()?;
    let meh = number()?;
    let miss = number()?;
    let lazer = number()? != 0;
    let tails = number()?;
    let large = number()?;
    let small = number()?;
    let legacy_score = number()?;
    let classic = number()? != 0;
    // A setting this rosu-pp doesn't know is refused, never priced as if it were off.
    let mut json = serde_json::Deserializer::from_str(args.next().ok_or("missing mods")?);
    let mut modern_mods: GameMods = GameModsSeed::Mode { mode: ModsMode::Osu, deny_unknown_fields: true }
        .deserialize(&mut json)?;
    json.end()?;
    if args.next().is_some() {
        return Err("too many score fields".into());
    }
    if lazer && classic {
        modern_mods.insert(GameMod::ClassicOsu(ClassicOsu::default()));
    }
    macro_rules! score {
        ($b:expr) => {
            $b.mods(mods)
                .combo(combo)
                .n300(great)
                .n100(ok)
                .n50(meh)
                .misses(miss)
        };
    }
    macro_rules! modern {
        ($b:expr) => {
            score!($b)
                .mods(modern_mods.clone())
                .lazer(lazer)
                .slider_end_hits(tails)
                .large_tick_hits(large)
                .small_tick_hits(small)
        };
    }
    macro_rules! output {
        ($a:expr, $reading:expr) => {{
            let a = $a;
            format!(
                "{} {} {} {} {} {} {}",
                a.pp, a.difficulty.stars, a.pp_aim, a.pp_speed, a.pp_acc, a.pp_flashlight, $reading
            )
        }};
    }
    macro_rules! old {
        ($m:ident) => {
            output!(score!($m::OsuPP::new(&map)).calculate(), 0)
        };
    }
    Ok(match version {
        "2014-05" => old!(osu_2014_may),
        "2014-07" => old!(osu_2014_july),
        "2015-02" => old!(osu_2015_february),
        "2015-04" => old!(osu_2015_april),
        "2018-05" => old!(osu_2018),
        "2019-02" => old!(osu_2019),
        "2021-01" => old!(osu_2021_january),
        "2021-07" => old!(osu_2021_july),
        "2021-11" => old!(osu_2021_november),
        "2022-09" => old!(osu_2022),
        "2024-10" => output!(modern!(osu_2024::OsuPP::new(&map)).calculate(), 0),
        "2025-03" => output!(modern!(osu_2025::OsuPP::new(&map)).calculate()?, 0),
        "2025-11" => {
            let builder = modern!(rosu_pp::osu::OsuPerformance::new(&map));
            let builder = if legacy_score > 0 {
                builder.legacy_total_score(legacy_score)
            } else {
                builder
            };
            output!(builder.calculate()?, 0)
        }
        "2026-07" => {
            let july = july_pp::Beatmap::from_bytes(&bytes)?;
            july.check_suspicion()?;
            let builder = modern!(july_pp::osu::OsuPerformance::new(&july));
            let builder = if legacy_score > 0 {
                builder.legacy_total_score(legacy_score)
            } else {
                builder
            };
            let result = builder.calculate()?;
            let reading = result.pp_reading;
            output!(result, reading)
        }
        _ => return Err("unknown rework".into()),
    })
}

fn main() {
    // `--check`: which protocol this build speaks, and nothing else.
    if std::env::args().nth(1).as_deref() == Some("--check") {
        println!("{PROTOCOL}");
        return;
    }
    let stdout = std::io::stdout();
    let mut out = stdout.lock();
    let _ = writeln!(out, "ready {PROTOCOL}");
    let _ = out.flush();
    for line in std::io::stdin().lock().lines() {
        let Ok(line) = line else { break };
        let answer = match calculate(line.trim_end_matches('\r')) {
            Ok(values) => format!("ok {values}"),
            // One line whatever the error says, so the next answer is still the next request's.
            Err(e) => format!("error {}", e.to_string().replace(['\r', '\n'], " ")),
        };
        if writeln!(out, "{answer}").and_then(|_| out.flush()).is_err() {
            break;
        }
    }
}
