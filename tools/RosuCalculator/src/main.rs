use rosu_pp::{Beatmap, model::mode::GameMode};
use rosu_pp_older::*;
use std::{env, error::Error};

fn calculate() -> Result<(), Box<dyn Error>> {
    let mut args = env::args_os().skip(1);
    let version = args.next().ok_or("missing rework")?;
    if version == "--check" {
        println!("rosu-reworks-1");
        return Ok(());
    }
    let bytes = std::fs::read(args.next().ok_or("missing map")?)?;
    let map = Beatmap::from_bytes(&bytes)?;
    map.check_suspicion()?;
    if map.mode != GameMode::Osu {
        return Err("rosu reworks require an osu!standard map".into());
    }
    let mut number = || -> Result<u32, Box<dyn Error>> {
        Ok(args
            .next()
            .ok_or("missing score field")?
            .into_string()
            .map_err(|_| "invalid number")?
            .parse()?)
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
    use rosu_pp::model::mods::rosu_mods::{GameModIntermode, GameModsIntermode};
    let mut modern_mods = GameModsIntermode::from_bits(mods);
    if lazer && classic {
        modern_mods.insert(GameModIntermode::Classic);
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
                .mods(&modern_mods)
                .lazer(lazer)
                .slider_end_hits(tails)
                .large_tick_hits(large)
                .small_tick_hits(small)
        };
    }
    macro_rules! output {
        ($a:expr, $reading:expr) => {{
            let a = $a;
            println!(
                "{} {} {} {} {} {} {}",
                a.pp, a.difficulty.stars, a.pp_aim, a.pp_speed, a.pp_acc, a.pp_flashlight, $reading
            );
        }};
    }
    macro_rules! old {
        ($m:ident) => {
            output!(score!($m::OsuPP::new(&map)).calculate(), 0)
        };
    }
    match version.to_str().ok_or("invalid rework")? {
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
    }
    Ok(())
}

fn main() -> std::process::ExitCode {
    match calculate() {
        Ok(()) => std::process::ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("{e}");
            std::process::ExitCode::FAILURE
        }
    }
}
