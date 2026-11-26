//! Artillery — server-authoritative turn-based mini game.
//!
//! Faithful port of the original `game-engine.js`: same world, weapons, physics,
//! crates, mines, bots and the same JSON view shape consumed by `public/app.js`.

use crate::util::{clamp, js_round, now_ms, random_id, rand_int};
use indexmap::IndexMap;
use serde::Serialize;
use serde_json::{json, Value};
use std::f64::consts::PI;

pub const ARTILLERY_TITLE: &str = "Артиллерия";

const WORLD_WIDTH: f64 = 3200.0;
const WORLD_HEIGHT: f64 = 960.0;
const TERRAIN_STEP: f64 = 5.0;
const MOVE_PER_TURN: f64 = 250.0;
const MAX_HEALTH: f64 = 1000.0;
const HEALTH_CRATE: f64 = 300.0;
const MAX_SHIELD: f64 = 650.0;
const BIOMES: [&str; 4] = ["highlands", "desert", "arctic", "volcanic"];
const BOT_NAMES: [&str; 16] = [
    "Rook", "Viper", "Mantis", "Nova", "Kilo", "Echo", "Raptor", "Pixel", "Ghost", "Iris", "Cobra", "Orbit", "Mako", "Nyx", "Atlas", "Zero",
];

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Mode {
    Ballistic,
    Hitscan,
    Target,
    Teleport,
    Mine,
}
impl Mode {
    fn as_str(self) -> &'static str {
        match self {
            Mode::Ballistic => "ballistic",
            Mode::Hitscan => "hitscan",
            Mode::Target => "target",
            Mode::Teleport => "teleport",
            Mode::Mine => "mine",
        }
    }
}

#[derive(Debug)]
pub struct Weapon {
    pub id: &'static str,
    pub title: &'static str,
    pub icon: &'static str,
    pub ammo: Option<i64>,
    pub mode: Mode,
    pub speed: f64,
    pub gravity: f64,
    pub wind: f64,
    pub radius: f64,
    pub max_damage: f64,
    pub crater: f64,
    pub color: &'static str,
    pub desc: &'static str,
    pub bounces: u32,
}

macro_rules! weapon {
    ($id:expr, $title:expr, $icon:expr, $ammo:expr, $mode:expr, $speed:expr, $gravity:expr, $wind:expr, $radius:expr, $dmg:expr, $crater:expr, $color:expr, $desc:expr) => {
        weapon!($id, $title, $icon, $ammo, $mode, $speed, $gravity, $wind, $radius, $dmg, $crater, $color, $desc, 0)
    };
    ($id:expr, $title:expr, $icon:expr, $ammo:expr, $mode:expr, $speed:expr, $gravity:expr, $wind:expr, $radius:expr, $dmg:expr, $crater:expr, $color:expr, $desc:expr, $bounces:expr) => {
        Weapon { id: $id, title: $title, icon: $icon, ammo: $ammo, mode: $mode, speed: $speed, gravity: $gravity, wind: $wind, radius: $radius, max_damage: $dmg, crater: $crater, color: $color, desc: $desc, bounces: $bounces }
    };
}

pub static WEAPONS: [Weapon; 18] = [
    weapon!("bazooka", "Базука", "🚀", None, Mode::Ballistic, 3.45, 78.0, 12.0, 56.0, 135.0, 48.0, "#ffd166", "Надёжная ракета без ограничения боезапаса."),
    weapon!("heavy", "Титан", "💣", Some(4), Mode::Ballistic, 3.15, 82.0, 10.0, 78.0, 210.0, 69.0, "#ff8c66", "Тяжёлая ракета. Большой взрыв и сильный отбрасывающий импульс."),
    weapon!("cluster", "Рой", "✨", Some(3), Mode::Ballistic, 3.25, 80.0, 11.0, 35.0, 66.0, 27.0, "#f8e16c", "Семь зарядов накрывают широкую зону."),
    weapon!("mortar", "Миномёт", "🧨", Some(4), Mode::Ballistic, 2.82, 108.0, 7.0, 66.0, 176.0, 58.0, "#d9a7ff", "Высокая дуга и тяжёлый фугас. Удобно перебрасывать горы."),
    weapon!("grenade", "Рикошет", "🟢", Some(5), Mode::Ballistic, 2.72, 102.0, 5.0, 58.0, 150.0, 48.0, "#8ef0a8", "Граната делает до двух отскоков от земли.", 2),
    weapon!("napalm", "Огненный вал", "🔥", Some(2), Mode::Ballistic, 3.08, 84.0, 9.5, 31.0, 58.0, 21.0, "#ff7a45", "После попадания прожигает длинную полосу земли."),
    weapon!("drill", "Сейсмобур", "🌀", Some(2), Mode::Ballistic, 3.12, 83.0, 8.0, 84.0, 235.0, 102.0, "#ca9cff", "Уходит под поверхность и взрывается глубже обычного."),
    weapon!("railgun", "Рельсотрон", "⚡", Some(3), Mode::Hitscan, 0.0, 0.0, 0.0, 25.0, 245.0, 19.0, "#77e8ff", "Мгновенный прямой выстрел. Ветер и сила не влияют."),
    weapon!("airstrike", "Штурмовая эскадрилья", "✈️", Some(2), Mode::Target, 0.0, 0.0, 0.0, 43.0, 78.0, 31.0, "#91d7ff", "Семь бомб по выбранному участку."),
    weapon!("orbital", "Орбитальный луч", "☄️", Some(1), Mode::Target, 0.0, 0.0, 0.0, 61.0, 135.0, 48.0, "#bffcff", "Три концентрированных удара с орбиты."),
    weapon!("nuke", "Солнцепёк", "☢️", Some(1), Mode::Ballistic, 2.98, 86.0, 8.0, 148.0, 430.0, 126.0, "#d8ff6a", "Редкая чудовищная боеголовка. Не стой рядом. Вообще."),
    weapon!("mirv", "MIRV-9", "🌠", Some(2), Mode::Ballistic, 3.02, 84.0, 8.8, 40.0, 82.0, 31.0, "#ffd27a", "После падения разбрасывает девять боевых частей по огромной площади."),
    weapon!("meteor", "Метеоритный дождь", "🌋", Some(1), Mode::Target, 0.0, 0.0, 0.0, 54.0, 112.0, 43.0, "#ff9c5b", "Девять метеоров падают вокруг выбранной точки."),
    weapon!("bunker", "Бункеробой", "🔩", Some(2), Mode::Ballistic, 3.35, 92.0, 6.4, 102.0, 285.0, 132.0, "#c9b6ff", "Прошивает грунт и взрывается глубоко под целью."),
    weapon!("plasma", "Плазменная пика", "🔷", Some(3), Mode::Hitscan, 0.0, 0.0, 0.0, 34.0, 310.0, 24.0, "#78f3ff", "Мгновенный энергетический пробой с чудовищным прямым уроном."),
    weapon!("armageddon", "АРМАГЕДДОН", "🌞", Some(1), Mode::Ballistic, 2.76, 88.0, 6.0, 205.0, 620.0, 180.0, "#fff07a", "Последний аргумент. Огромный кратер, огромный урон, огромные вопросы к балансу."),
    weapon!("teleport", "Квантовый прыжок", "🌀", Some(2), Mode::Teleport, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, "#8ed4ff", "Телепортирует бойца в выбранную свободную точку и завершает ход."),
    weapon!("mine", "Умная мина", "🔻", Some(4), Mode::Mine, 0.0, 0.0, 0.0, 64.0, 190.0, 48.0, "#ff6b76", "Ставит мину рядом. Враг наступил — сервер делает остальное."),
];

fn weapon_by_id(id: &str) -> Option<&'static Weapon> {
    WEAPONS.iter().find(|w| w.id == id)
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct World {
    pub width: f64,
    pub height: f64,
    pub terrain_step: f64,
    pub move_per_turn: f64,
}

#[derive(Clone, Serialize)]
pub struct Hole {
    pub x: f64,
    pub r: f64,
}

#[derive(Clone, Serialize)]
pub struct Platform {
    pub id: String,
    pub x1: f64,
    pub x2: f64,
    pub y: f64,
    pub thickness: f64,
    pub kind: &'static str,
    pub theme: &'static str,
    pub holes: Vec<Hole>,
}

#[derive(Clone, Serialize)]
pub struct Crater {
    pub x: f64,
    pub y: f64,
    pub r: f64,
}

#[derive(Clone, Serialize)]
pub struct Crate {
    pub id: String,
    pub x: f64,
    pub y: f64,
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub amount: f64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Mine {
    pub id: String,
    pub x: f64,
    pub y: f64,
    pub owner_id: String,
}

#[derive(Clone)]
pub struct Player {
    pub id: String,
    pub name: String,
    pub x: f64,
    pub y: f64,
    pub health: f64,
    pub shield: f64,
    pub fury: f64,
    pub alive: bool,
    pub move_remaining: f64,
    pub kills: u32,
    pub damage_done: f64,
    pub ammo: IndexMap<String, i64>,
    pub is_bot: bool,
    pub bot_difficulty: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Aim {
    pub player_id: String,
    pub weapon: String,
    pub angle: f64,
    pub power: f64,
    pub target_x: f64,
    pub updated_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bot: Option<bool>,
}

#[derive(Clone, Copy)]
struct Explosion {
    x: f64,
    y: f64,
    radius: f64,
    max_damage: f64,
    crater: f64,
    delay: f64,
    damage_scale: Option<f64>,
}
impl Explosion {
    fn to_json(self) -> Value {
        let mut v = json!({"x": self.x, "y": self.y, "radius": self.radius, "maxDamage": self.max_damage, "crater": self.crater, "delay": self.delay});
        if let Some(s) = self.damage_scale {
            v["damageScale"] = json!(s);
        }
        v
    }
}

#[derive(Clone, Default)]
struct DamageTotal {
    damage: f64,
    hp_damage: f64,
    shield_damage: f64,
}

#[derive(Clone)]
pub struct ArtilleryState {
    pub status: &'static str,
    pub seed: u32,
    pub biome: &'static str,
    pub world: World,
    pub terrain: Vec<f64>,
    pub platforms: Vec<Platform>,
    pub craters: Vec<Crater>,
    pub crates: Vec<Crate>,
    pub mines: Vec<Mine>,
    pub players: Vec<Player>,
    pub turn_index: usize,
    pub turn_number: u32,
    pub wind: f64,
    pub damage_scale: f64,
    pub supply_storm: u32,
    pub message: String,
    pub last_shot: Value,
    pub last_move: Value,
    pub last_pickup: Value,
    pub winner_id: Option<String>,
    pub bot_difficulty: String,
    pub current_aim: Option<Aim>,
}

#[derive(Clone, Copy, PartialEq)]
enum SurfaceKind {
    Ground,
    Platform,
}
#[derive(Clone, Copy)]
struct Surface {
    y: f64,
    #[allow(dead_code)]
    kind: SurfaceKind,
}

pub type GameResult<T> = Result<T, String>;

// ---------------------------------------------------------------------------
// Terrain & geometry
// ---------------------------------------------------------------------------

fn terrain_samples(seed: u32, biome: &str) -> Vec<f64> {
    let phase = (seed % 997) as f64 / 997.0 * PI * 2.0;
    let (base, a, b, c, min, max) = match biome {
        "desert" => (805.0, 70.0, 36.0, 18.0, 690.0, 900.0),
        "arctic" => (775.0, 90.0, 51.0, 24.0, 640.0, 900.0),
        "volcanic" => (800.0, 112.0, 45.0, 34.0, 640.0, 915.0),
        _ => (790.0, 98.0, 46.0, 25.0, 650.0, 905.0),
    };
    let mut out = Vec::new();
    let mut x = 0.0;
    while x <= WORLD_WIDTH {
        let macro_ = a * (x / 245.0 + phase).sin() + b * (x / 97.0 + phase * 1.71).sin() + c * (x / 43.0 + phase * 0.47).sin() + 10.0 * (x / 19.0 + phase * 2.1).sin();
        let ridge = 28.0 * (x / 545.0 + phase * 0.7).sin() * (x / 151.0 + phase * 1.2).sin();
        out.push(js_round(clamp(base + macro_ + ridge, min, max)));
        x += TERRAIN_STEP;
    }
    out
}

fn seed01(seed: u32, n: u32) -> f64 {
    let s = if seed == 0 { 1 } else { seed };
    let mul = ((n as u64).wrapping_mul(0x9e37_79b9) & 0xffff_ffff) as u32;
    let mut x = s ^ mul;
    x = (x ^ (x >> 16)).wrapping_mul(0x21f0_aaad);
    x = (x ^ (x >> 15)).wrapping_mul(0x735a_2d97);
    x ^= x >> 15;
    x as f64 / 4_294_967_295.0
}

fn generate_platforms(seed: u32, biome: &str) -> Vec<Platform> {
    let mut out: Vec<Platform> = Vec::new();
    let w = WORLD_WIDTH;
    let theme: &'static str = match biome {
        "volcanic" => "basalt",
        "arctic" => "ice",
        "desert" => "sandstone",
        _ => "rock",
    };
    let mut add = |x1: f64, x2: f64, y: f64, thickness: f64, kind: &'static str| {
        let id = format!("pf_{}_{}", out.len(), js_round(x1) as i64);
        out.push(Platform { id, x1: js_round(clamp(x1, 24.0, w - 24.0)), x2: js_round(clamp(x2, 24.0, w - 24.0)), y: js_round(y), thickness, kind, theme, holes: vec![] });
    };
    for zone in 0..4u32 {
        let left = zone as f64 * 800.0 + 55.0;
        let jitter = (seed01(seed, zone) - 0.5) * 70.0;
        let odd = zone % 2 == 1;
        let high = 155.0 + (zone % 2) as f64 * 28.0 + (seed01(seed, 10 + zone) - 0.5) * 24.0;
        let upper = 300.0 + if odd { 35.0 } else { -5.0 } + (seed01(seed, 20 + zone) - 0.5) * 26.0;
        let mid = 445.0 + if odd { -15.0 } else { 24.0 } + (seed01(seed, 30 + zone) - 0.5) * 28.0;
        let low = 590.0 + (seed01(seed, 40 + zone) - 0.5) * 32.0;
        add(left + 95.0 + jitter, left + 410.0 + jitter, high, 34.0, "crown");
        add(left + 430.0 - jitter * 0.25, left + 710.0 - jitter * 0.25, upper, 32.0, "upper");
        add(left + 45.0 - jitter * 0.2, left + 310.0 - jitter * 0.2, mid, 34.0, "mid");
        add(left + 350.0 + jitter * 0.15, left + 690.0 + jitter * 0.15, low, 38.0, "lower");
        add(left + 355.0, left + 470.0, (high + upper) / 2.0, 26.0, "step");
        add(left + 285.0, left + 405.0, (upper + mid) / 2.0, 26.0, "step");
        add(left + 310.0, left + 445.0, (mid + low) / 2.0, 28.0, "step");
    }
    add(680.0, 1160.0, 250.0, 28.0, "bridge");
    add(1230.0, 1740.0, 390.0, 30.0, "bridge");
    add(1820.0, 2310.0, 235.0, 28.0, "bridge");
    add(2380.0, 2920.0, 415.0, 32.0, "bridge");
    add(1450.0, 1605.0, 145.0, 26.0, "island");
    add(2650.0, 2820.0, 175.0, 26.0, "island");
    add(330.0, 505.0, 365.0, 26.0, "island");
    out.retain(|p| p.x2 - p.x1 > 70.0);
    out
}

fn sample_terrain(s: &ArtilleryState, x: f64) -> f64 {
    let xx = clamp(x, 0.0, s.world.width);
    let idx = xx / s.world.terrain_step;
    let a = (idx.floor() as usize).min(s.terrain.len() - 1);
    let b = (s.terrain.len() - 1).min(a + 1);
    let mut y = s.terrain[a] + (s.terrain[b] - s.terrain[a]) * (idx - a as f64);
    for c in &s.craters {
        let dx = xx - c.x;
        if dx.abs() < c.r {
            let depth = (c.r * c.r - dx * dx).max(0.0).sqrt() * 0.68;
            y = y.max(c.y + depth);
        }
    }
    y
}

fn platform_has_floor(p: &Platform, x: f64) -> bool {
    if x < p.x1 || x > p.x2 {
        return false;
    }
    !p.holes.iter().any(|h| (x - h.x).abs() < h.r)
}

fn surfaces_at(s: &ArtilleryState, x: f64) -> Vec<Surface> {
    let mut list = vec![Surface { y: sample_terrain(s, x), kind: SurfaceKind::Ground }];
    for p in &s.platforms {
        if platform_has_floor(p, x) {
            list.push(Surface { y: p.y, kind: SurfaceKind::Platform });
        }
    }
    list.sort_by(|a, b| a.y.partial_cmp(&b.y).unwrap_or(std::cmp::Ordering::Equal));
    list
}

fn top_surface(s: &ArtilleryState, x: f64) -> f64 {
    surfaces_at(s, x).first().map(|v| v.y).unwrap_or_else(|| sample_terrain(s, x))
}

fn support_below(s: &ArtilleryState, x: f64, y: f64) -> Surface {
    surfaces_at(s, x).into_iter().find(|v| v.y >= y - 3.0).unwrap_or(Surface { y: sample_terrain(s, x), kind: SurfaceKind::Ground })
}

fn sort_by_distance(list: &mut [Surface], y: f64) {
    list.sort_by(|a, b| (a.y - y).abs().partial_cmp(&(b.y - y).abs()).unwrap_or(std::cmp::Ordering::Equal));
}

fn support_near(s: &ArtilleryState, x: f64, y: f64, max_up: f64, max_down: f64) -> Option<Surface> {
    let mut list: Vec<Surface> = surfaces_at(s, x).into_iter().filter(|v| v.y >= y - max_up && v.y <= y + max_down).collect();
    if list.is_empty() {
        return None;
    }
    sort_by_distance(&mut list, y);
    list.first().copied()
}

fn nearest_surface(s: &ArtilleryState, x: f64, y: f64) -> Option<Surface> {
    let mut list = surfaces_at(s, x);
    sort_by_distance(&mut list, y);
    list.first().copied()
}

fn solid_at(s: &ArtilleryState, x: f64, y: f64) -> bool {
    if y >= sample_terrain(s, x) {
        return true;
    }
    s.platforms.iter().any(|p| platform_has_floor(p, x) && y >= p.y && y <= p.y + p.thickness)
}

fn punch_platforms(s: &mut ArtilleryState, x: f64, y: f64, r: f64) {
    for p in s.platforms.iter_mut() {
        let dy = (p.y - y).abs();
        if dy > r + p.thickness {
            continue;
        }
        let rr = (r * r - dy * dy).max(0.0).sqrt() * 0.88;
        if rr < 10.0 {
            continue;
        }
        p.holes.push(Hole { x: js_round(clamp(x, p.x1, p.x2)), r: js_round(rr.min(150.0)) });
        if p.holes.len() > 22 {
            p.holes.remove(0);
        }
    }
}

fn settle_player(s: &mut ArtilleryState, idx: usize, apply_fall: bool) {
    if !s.players[idx].alive {
        return;
    }
    let (px, old_y) = (s.players[idx].x, s.players[idx].y);
    let support = support_below(s, px, old_y + 2.0);
    let fall = (support.y - old_y).max(0.0);
    s.players[idx].y = js_round(support.y);
    if apply_fall && fall > 115.0 {
        let dmg = 280.0f64.min(js_round((fall - 95.0) * 0.72));
        if dmg > 0.0 {
            damage_player(s, None, idx, dmg);
        }
    }
}

fn settle_all(s: &mut ArtilleryState, apply_fall: bool) {
    for i in 0..s.players.len() {
        settle_player(s, i, apply_fall);
    }
}

fn random_wind(s: &ArtilleryState) -> f64 {
    let scale = if s.turn_number > 28 { 1.6 } else if s.turn_number > 16 { 1.3 } else { 1.0 };
    js_round(((rand_int(281) as f64 - 140.0) / 100.0) * scale * 100.0) / 100.0
}

fn starting_ammo() -> IndexMap<String, i64> {
    WEAPONS.iter().filter_map(|w| w.ammo.map(|a| (w.id.to_string(), a))).collect()
}

fn spawn_x(s: &ArtilleryState, index: usize, count: usize) -> f64 {
    let width = s.world.width;
    let margin = 115.0;
    let base = margin + (width - margin * 2.0) * (index as f64 / (count.max(2) - 1) as f64);
    let mut best = clamp(base + (rand_int(101) as f64 - 50.0), 60.0, width - 60.0);
    let mut best_slope = 999.0;
    let mut offset = -110.0;
    while offset <= 110.0 {
        let x = clamp(base + offset, 60.0, width - 60.0);
        let slope = (sample_terrain(s, x - 10.0) - sample_terrain(s, x + 10.0)).abs();
        if slope < best_slope {
            best = x;
            best_slope = slope;
        }
        offset += 10.0;
    }
    js_round(best)
}

fn spot_open(s: &ArtilleryState, idx: usize, new_x: f64) -> bool {
    let x = clamp(new_x, 32.0, s.world.width - 32.0);
    let me = &s.players[idx];
    !s.players.iter().any(|p| p.alive && p.id != me.id && (p.x - x).abs() < 30.0 && (p.y - me.y).abs() < 44.0)
}

fn crate_type() -> &'static str {
    let roll = rand_int(100);
    if roll < 34 {
        "health"
    } else if roll < 58 {
        "ammo"
    } else if roll < 75 {
        "shield"
    } else if roll < 89 {
        "mobility"
    } else {
        "fury"
    }
}

fn spawn_crate(s: &mut ArtilleryState, forced: Option<&'static str>) {
    if s.crates.len() >= 22 {
        return;
    }
    let width = s.world.width;
    let mut chosen: Option<(f64, f64)> = None;
    for _ in 0..60 {
        let x = 90.0 + rand_int(((width - 180.0) as u32).max(1)) as f64;
        let surfaces = surfaces_at(s, x);
        if surfaces.is_empty() {
            continue;
        }
        let surf = surfaces[rand_int(surfaces.len() as u32) as usize];
        let y = js_round(surf.y);
        let crowded = s.players.iter().any(|p| p.alive && (p.x - x).abs() < 72.0 && (p.y - y).abs() < 55.0)
            || s.crates.iter().any(|c| (c.x - x).abs() < 58.0 && (c.y - y).abs() < 55.0)
            || s.mines.iter().any(|m| (m.x - x).abs() < 45.0 && (m.y - y).abs() < 40.0);
        if !crowded {
            chosen = Some((x, y));
            break;
        }
    }
    let (cx, cy) = chosen.unwrap_or_else(|| {
        let x = 90.0 + rand_int(((width - 180.0) as u32).max(1)) as f64;
        (x, js_round(top_surface(s, x)))
    });
    let kind = forced.unwrap_or_else(crate_type);
    let amount = match kind {
        "health" => HEALTH_CRATE,
        "shield" => 325.0,
        "mobility" => 140.0,
        _ => 1.0,
    };
    s.crates.push(Crate { id: random_id("crate"), x: js_round(cx), y: js_round(cy), kind, amount });
}

fn begin_turn(s: &mut ArtilleryState, index: usize, message: &str) {
    s.current_aim = None;
    s.turn_index = index;
    s.turn_number += 1;
    s.wind = random_wind(s);
    s.damage_scale = 2.25f64.min(1.0 + ((s.turn_number.saturating_sub(1)) / 8) as f64 * 0.15);
    let mpt = s.world.move_per_turn;
    if let Some(p) = s.players.get_mut(index) {
        p.move_remaining = mpt;
    }
    if s.turn_number > 1 && s.turn_number % 2 == 0 {
        spawn_crate(s, None);
    }
    if s.turn_number > 1 && s.turn_number % 8 == 0 {
        spawn_crate(s, None);
        spawn_crate(s, None);
        spawn_crate(s, None);
        s.supply_storm += 1;
    }
    s.message = if message.is_empty() {
        format!("Ход: {}", s.players.get(index).map(|p| p.name.as_str()).unwrap_or("—"))
    } else {
        message.to_string()
    };
}

pub fn normalize_bot_difficulty(value: &str) -> String {
    let d = value.to_lowercase();
    if ["normal", "hard", "nightmare"].contains(&d.as_str()) {
        d
    } else {
        "hard".into()
    }
}

pub struct PlayerSeed {
    pub id: String,
    pub name: String,
    pub is_bot: bool,
    pub bot_difficulty: Option<String>,
}

fn create_artillery(players: Vec<PlayerSeed>, bot_difficulty: &str) -> ArtilleryState {
    let seed = rand_int(1 << 30);
    let biome = BIOMES[rand_int(BIOMES.len() as u32) as usize];
    let terrain = terrain_samples(seed, biome);
    let mut s = ArtilleryState {
        status: "playing",
        seed,
        biome,
        world: World { width: WORLD_WIDTH, height: WORLD_HEIGHT, terrain_step: TERRAIN_STEP, move_per_turn: MOVE_PER_TURN },
        terrain,
        platforms: generate_platforms(seed, biome),
        craters: vec![],
        crates: vec![],
        mines: vec![],
        players: vec![],
        turn_index: 0,
        turn_number: 0,
        wind: 0.0,
        damage_scale: 1.0,
        supply_storm: 0,
        message: String::new(),
        last_shot: Value::Null,
        last_move: Value::Null,
        last_pickup: Value::Null,
        winner_id: None,
        bot_difficulty: normalize_bot_difficulty(bot_difficulty),
        current_aim: None,
    };
    let mut spawn_points: Vec<(f64, f64)> = Vec::new();
    for pf in &s.platforms {
        if pf.x2 - pf.x1 > 125.0 {
            spawn_points.push((js_round((pf.x1 + pf.x2) / 2.0), pf.y));
        }
    }
    let mut x = 120.0;
    while x < s.world.width {
        spawn_points.push((x, sample_terrain(&s, x)));
        x += 260.0;
    }
    let seedf = seed as f64;
    spawn_points.sort_by(|a, b| {
        let ka = (a.0 * 17.0 + a.1 * 7.0 + seedf) % 997.0;
        let kb = (b.0 * 17.0 + b.1 * 7.0 + seedf) % 997.0;
        ka.partial_cmp(&kb).unwrap_or(std::cmp::Ordering::Equal)
    });
    let count = players.len();
    let mut built = Vec::with_capacity(count);
    for (i, p) in players.into_iter().enumerate() {
        let len = spawn_points.len();
        let sp = if len > 0 { Some(spawn_points[(i * 5 + (seed as usize % len.max(1))) % len]) } else { None };
        let (sx, sy) = sp.unwrap_or_else(|| (spawn_x(&s, i, count), 0.0));
        let x = js_round(sx);
        let support = support_near(&s, x, sy, 8.0, 8.0).unwrap_or_else(|| support_below(&s, x, sy - 3.0));
        built.push(Player {
            id: p.id,
            name: p.name,
            x,
            y: js_round(support.y),
            health: MAX_HEALTH,
            shield: 0.0,
            fury: 0.0,
            alive: true,
            move_remaining: 0.0,
            kills: 0,
            damage_done: 0.0,
            ammo: starting_ammo(),
            is_bot: p.is_bot,
            bot_difficulty: normalize_bot_difficulty(p.bot_difficulty.as_deref().unwrap_or(bot_difficulty)),
        });
    }
    s.players = built;
    spawn_crate(&mut s, Some("health"));
    spawn_crate(&mut s, Some("ammo"));
    spawn_crate(&mut s, Some("mobility"));
    if count >= 3 {
        spawn_crate(&mut s, Some("shield"));
    }
    if count >= 5 {
        spawn_crate(&mut s, Some("fury"));
    }
    let first = rand_int(s.players.len() as u32) as usize;
    begin_turn(&mut s, first, "Поле развёрнуто. Ищи ящики, двигайся, ломай рельеф.");
    s
}

fn next_alive(s: &ArtilleryState, from: usize) -> usize {
    let n = s.players.len();
    for step in 1..=n {
        let i = (from + step) % n;
        if s.players[i].alive {
            return i;
        }
    }
    from
}

fn current_player(s: &ArtilleryState, player_id: &str) -> GameResult<usize> {
    if s.status != "playing" {
        return Err("Бой уже закончен".into());
    }
    let idx = s.turn_index;
    let p = s.players.get(idx).ok_or("Сейчас ход другого игрока")?;
    if p.id != player_id {
        return Err("Сейчас ход другого игрока".into());
    }
    if !p.alive {
        return Err("Этот боец уже выбыл".into());
    }
    Ok(idx)
}

fn player_can_stand(s: &ArtilleryState, idx: usize, new_x: f64, jump: bool) -> Option<Surface> {
    let width = s.world.width;
    if new_x < 28.0 || new_x > width - 28.0 {
        return None;
    }
    let me = &s.players[idx];
    if s.players.iter().any(|p| p.alive && p.id != me.id && (p.x - new_x).abs() < 28.0 && (p.y - me.y).abs() < 42.0) {
        return None;
    }
    let from_y = me.y;
    if jump {
        let mut c: Vec<Surface> = surfaces_at(s, new_x).into_iter().filter(|v| v.y >= from_y - 125.0 && v.y <= from_y + 105.0).collect();
        if c.is_empty() {
            return None;
        }
        sort_by_distance(&mut c, from_y - 55.0);
        return c.first().copied();
    }
    let support = support_near(s, new_x, from_y, 26.0, 34.0)?;
    let steps = 2.0f64.max(((new_x - me.x).abs() / 6.0).ceil()) as i64;
    for i in 1..=steps {
        let x = me.x + (new_x - me.x) * (i as f64 / steps as f64);
        support_near(s, x, from_y, 30.0, 38.0)?;
    }
    Some(support)
}

fn pickup(s: &mut ArtilleryState, idx: usize) {
    let (px, py) = (s.players[idx].x, s.players[idx].y);
    let Some(ci) = s.crates.iter().position(|c| (c.x - px).abs() <= 25.0 && (c.y - py).abs() <= 36.0) else { return };
    let c = s.crates.remove(ci);
    let p = &mut s.players[idx];
    let text = match c.kind {
        "health" => {
            let before = p.health;
            p.health = MAX_HEALTH.min(p.health + c.amount);
            format!("+{} HP", p.health - before)
        }
        "shield" => {
            let before = p.shield;
            p.shield = MAX_SHIELD.min(before + c.amount);
            format!("+{} щита", p.shield - before)
        }
        "mobility" => {
            p.move_remaining += c.amount;
            format!("+{} движения", c.amount)
        }
        "fury" => {
            p.fury = 2.0f64.min(p.fury + 1.0);
            "усиление следующего выстрела".to_string()
        }
        _ => {
            let specials: Vec<&Weapon> = WEAPONS.iter().filter(|w| w.ammo.is_some() && w.id != "teleport").collect();
            let w = specials[rand_int(specials.len() as u32) as usize];
            let bonus = if rand_int(100) < 18 { 2 } else { 1 };
            *p.ammo.entry(w.id.to_string()).or_insert(0) += bonus;
            format!("+{} {}", bonus, w.title)
        }
    };
    let name = p.name.clone();
    s.last_pickup = json!({"id": random_id("pickup"), "playerId": p.id, "crateType": c.kind, "text": text, "x": px});
    s.message = format!("{}: {}", name, text);
}

struct Dealt {
    total: f64,
    hp: f64,
    shield: f64,
}

fn damage_player(s: &mut ArtilleryState, shooter: Option<usize>, idx: usize, raw: f64) -> Dealt {
    let p = &mut s.players[idx];
    let mut damage = js_round(raw).max(0.0);
    let before_shield = p.shield;
    let shield_hit = before_shield.min(damage);
    p.shield = (before_shield - shield_hit).max(0.0);
    damage -= shield_hit;
    let hp_damage = p.health.min(damage);
    p.health = (p.health - damage).max(0.0);
    let total = shield_hit + hp_damage;
    let was_alive = p.alive;
    p.alive = p.health > 0.0;
    let killed = was_alive && !p.alive;
    if let Some(si) = shooter {
        if si != idx {
            s.players[si].damage_done += total;
            if killed {
                s.players[si].kills += 1;
            }
        }
    }
    Dealt { total, hp: hp_damage, shield: shield_hit }
}

fn apply_explosion(s: &mut ArtilleryState, shooter: Option<usize>, e: Explosion, totals: &mut IndexMap<String, DamageTotal>) {
    let max_damage = e.max_damage * e.damage_scale.unwrap_or(s.damage_scale);
    let positions: Vec<f64> = s.players.iter().map(|p| p.y - 17.0).collect();
    for i in 0..s.players.len() {
        if !s.players[i].alive {
            continue;
        }
        let py = positions[i];
        let dist = (s.players[i].x - e.x).hypot(py - e.y);
        if dist > e.radius {
            continue;
        }
        let ratio = (1.0 - dist / e.radius).max(0.0);
        let mut damage = js_round(max_damage * ratio.powf(0.88));
        if dist < 15.0 {
            damage = damage.max(js_round(max_damage * 1.05));
        }
        if damage <= 0.0 {
            continue;
        }
        let dealt = damage_player(s, shooter, i, damage);
        if dealt.total > 0.0 {
            let entry = totals.entry(s.players[i].id.clone()).or_default();
            entry.damage += dealt.total;
            entry.hp_damage += dealt.hp;
            entry.shield_damage += dealt.shield;
        }
        let dir = if s.players[i].x >= e.x { 1.0 } else { -1.0 };
        let push = js_round(dir * ratio * 42.0f64.min(18.0 + e.radius * 0.22));
        if push != 0.0 && s.players[i].alive {
            let nx = clamp(s.players[i].x + push, 28.0, s.world.width - 28.0);
            let (pid, py2) = (s.players[i].id.clone(), s.players[i].y);
            if !s.players.iter().any(|o| o.alive && o.id != pid && (o.x - nx).abs() < 26.0 && (o.y - py2).abs() < 40.0) {
                s.players[i].x = js_round(nx);
                settle_player(s, i, true);
            }
        }
    }
    if e.crater > 0.0 {
        let gy = sample_terrain(s, e.x);
        if (gy - e.y).abs() <= e.crater * 1.25 {
            let h = s.world.height;
            s.craters.push(Crater { x: js_round(e.x), y: js_round(clamp(e.y, 110.0, h - 28.0)), r: e.crater });
            if s.craters.len() > 80 {
                s.craters.remove(0);
            }
        }
        punch_platforms(s, e.x, e.y, e.crater);
        settle_all(s, true);
    }
}

fn damages_json(s: &ArtilleryState, totals: &IndexMap<String, DamageTotal>) -> Value {
    Value::Array(
        totals
            .iter()
            .map(|(pid, v)| {
                let p = s.players.iter().find(|p| &p.id == pid);
                json!({
                    "id": pid, "damage": v.damage, "hpDamage": v.hp_damage, "shieldDamage": v.shield_damage,
                    "health": p.map(|p| p.health).unwrap_or(0.0), "shield": p.map(|p| p.shield).unwrap_or(0.0), "alive": p.map(|p| p.alive).unwrap_or(false)
                })
            })
            .collect(),
    )
}

fn trigger_mine(s: &mut ArtilleryState, idx: usize) -> bool {
    let (pid, px, py) = (s.players[idx].id.clone(), s.players[idx].x, s.players[idx].y);
    let Some(mi) = s.mines.iter().position(|m| m.owner_id != pid && (m.x - px).abs() <= 29.0 && (m.y - py).abs() <= 38.0) else { return false };
    let mine = s.mines.remove(mi);
    let owner = s.players.iter().position(|p| p.id == mine.owner_id).unwrap_or(idx);
    let y = mine.y;
    let mut totals = IndexMap::new();
    let e = Explosion { x: mine.x, y, radius: 64.0, max_damage: 190.0, crater: 48.0, delay: 0.0, damage_scale: None };
    apply_explosion(s, Some(owner), e, &mut totals);
    let damages = damages_json(s, &totals);
    s.last_shot = json!({
        "id": random_id("shot"), "by": s.players[owner].id, "weapon": "mine", "weaponTitle": "Умная мина", "angle": 0, "power": 0,
        "targetX": mine.x, "trajectory": [], "impact": {"x": mine.x, "y": y}, "hitPlayerId": pid, "explosions": [e.to_json()],
        "damages": damages, "mineTriggered": true
    });
    s.message = format!("{} наступил на мину", s.players[idx].name);
    true
}

fn number_of(v: &Value) -> f64 {
    match v {
        Value::Number(n) => n.as_f64().unwrap_or(f64::NAN),
        Value::String(t) => {
            let t = t.trim();
            if t.is_empty() {
                0.0
            } else {
                t.parse().unwrap_or(f64::NAN)
            }
        }
        Value::Bool(b) => {
            if *b {
                1.0
            } else {
                0.0
            }
        }
        Value::Null => 0.0,
        _ => f64::NAN,
    }
}

fn artillery_move(s: &mut ArtilleryState, idx: usize, direction: f64, jump: bool) -> GameResult<()> {
    let dir = if direction < 0.0 { -1.0 } else { 1.0 };
    let (distance, cost) = if jump { (76.0, 52.0) } else { (20.0, 20.0) };
    if s.players[idx].move_remaining < cost {
        return Err("Очки перемещения закончились".into());
    }
    s.last_pickup = Value::Null;
    let from_x = s.players[idx].x;
    let from_y = s.players[idx].y;
    let target_x = js_round(clamp(from_x + dir * distance, 28.0, s.world.width - 28.0));
    if target_x == from_x {
        return Err("Дальше край карты".into());
    }
    let support = player_can_stand(s, idx, target_x, jump).ok_or_else(|| if jump { "Туда не допрыгнуть".to_string() } else { "Там нет прохода на этом уровне".to_string() })?;
    {
        let p = &mut s.players[idx];
        p.x = target_x;
        p.y = js_round(support.y);
        p.move_remaining = (p.move_remaining - cost).max(0.0);
    }
    let to_y = s.players[idx].y;
    s.last_move = json!({"id": random_id("move"), "playerId": s.players[idx].id, "fromX": from_x, "toX": target_x, "fromY": from_y, "toY": to_y, "jump": jump, "cost": cost});
    pickup(s, idx);
    let mine_boom = trigger_mine(s, idx);
    let picked_by_me = s.last_pickup.get("playerId").and_then(Value::as_str) == Some(s.players[idx].id.as_str());
    if !mine_boom && !picked_by_me {
        let p = &s.players[idx];
        s.message = format!("{} {} · уровень {} · осталось {}", p.name, if jump { "прыгает" } else { "перемещается" }, js_round(p.y), p.move_remaining);
    }
    if !s.players[idx].alive {
        finish_or_advance(s);
    }
    Ok(())
}

struct Sim {
    trajectory: Vec<(f64, f64)>,
    impact: (f64, f64),
    hit_player: Option<String>,
}

fn simulate_projectile(s: &ArtilleryState, shooter: usize, angle: f64, power: f64, spec: &Weapon) -> Sim {
    let rad = angle * PI / 180.0;
    let sh = &s.players[shooter];
    let mut x = sh.x;
    let mut y = sh.y - 22.0;
    let mut vx = rad.cos() * power * spec.speed;
    let mut vy = -rad.sin() * power * spec.speed;
    let dt = 0.035;
    let g = spec.gravity;
    let wind_acc = s.wind * spec.wind;
    let mut trajectory = Vec::new();
    let mut impact = (x, y);
    let mut hit = None;
    let mut bounces = spec.bounces;
    let (w, h) = (s.world.width, s.world.height);
    for step in 0..1900 {
        vx += wind_acc * dt;
        vy += g * dt;
        x += vx * dt;
        y += vy * dt;
        if step % 3 == 0 {
            trajectory.push((js_round(x * 10.0) / 10.0, js_round(y * 10.0) / 10.0));
        }
        if x < 0.0 || x > w || y > h + 100.0 {
            impact = (clamp(x, 0.0, w), (h - 8.0).min(y));
            break;
        }
        if y < -160.0 {
            continue;
        }
        if step > 10 {
            if let Some(p) = s.players.iter().find(|p| p.alive && (x - p.x).hypot(y - (p.y - 17.0)) < 17.0) {
                hit = Some(p.id.clone());
                impact = (x, y);
                break;
            }
        }
        if step > 8 && solid_at(s, x, y) {
            if bounces > 0 && vy.abs() > 36.0 {
                bounces -= 1;
                y -= 4.0;
                vy = -vy.abs() * 0.58;
                vx *= 0.72;
                trajectory.push((x, y));
                continue;
            }
            impact = (x, y);
            break;
        }
    }
    Sim { trajectory, impact: (js_round(clamp(impact.0, 0.0, w)), js_round(clamp(impact.1, 0.0, h))), hit_player: hit }
}

fn simulate_ray(s: &ArtilleryState, shooter: usize, angle: f64) -> Sim {
    let rad = angle * PI / 180.0;
    let (dx, dy) = (rad.cos() * 4.0, -rad.sin() * 4.0);
    let sh = &s.players[shooter];
    let mut x = sh.x;
    let mut y = sh.y - 22.0;
    let mut impact = (x, y);
    let mut hit = None;
    let mut trajectory = vec![(x, y)];
    let (w, h) = (s.world.width, s.world.height);
    for step in 0..900 {
        x += dx;
        y += dy;
        if step % 5 == 0 {
            trajectory.push((x, y));
        }
        if x < 0.0 || x > w || y < 0.0 || y > h {
            impact = (clamp(x, 0.0, w), clamp(y, 0.0, h));
            break;
        }
        if step > 7 {
            if let Some(p) = s.players.iter().find(|p| p.alive && p.id != sh.id && (x - p.x).hypot(y - (p.y - 17.0)) < 16.0) {
                hit = Some(p.id.clone());
                impact = (x, y);
                break;
            }
        }
        if step > 6 && solid_at(s, x, y) {
            impact = (x, y);
            break;
        }
    }
    Sim { trajectory, impact: (js_round(impact.0), js_round(impact.1)), hit_player: hit }
}

fn explosions_for(s: &ArtilleryState, spec: &Weapon, impact: (f64, f64), target_x: f64, damage_scale: f64) -> Vec<Explosion> {
    let (w, h) = (s.world.width, s.world.height);
    let make = |x: f64, y: f64, r: f64, d: f64, c: f64, delay: f64| Explosion {
        x: js_round(clamp(x, 12.0, w - 12.0)),
        y: js_round(clamp(y, 0.0, h)),
        radius: r,
        max_damage: d,
        crater: c,
        delay,
        damage_scale: Some(damage_scale),
    };
    let spread = |center: f64, offsets: &[f64], step_delay: f64| -> Vec<Explosion> {
        offsets
            .iter()
            .enumerate()
            .map(|(i, o)| {
                let x = center + o;
                make(x, top_surface(s, clamp(x, 12.0, w - 12.0)), spec.radius, spec.max_damage, spec.crater, i as f64 * step_delay)
            })
            .collect()
    };
    match spec.id {
        "cluster" => spread(impact.0, &[-96.0, -64.0, -32.0, 0.0, 32.0, 64.0, 96.0], 55.0),
        "mirv" => spread(impact.0, &[-220.0, -165.0, -110.0, -55.0, 0.0, 55.0, 110.0, 165.0, 220.0], 48.0),
        "meteor" => spread(target_x, &[-240.0, -180.0, -120.0, -60.0, 0.0, 60.0, 120.0, 180.0, 240.0], 75.0),
        "airstrike" => spread(target_x, &[-144.0, -96.0, -48.0, 0.0, 48.0, 96.0, 144.0], 70.0),
        "napalm" => spread(impact.0, &[-128.0, -96.0, -64.0, -32.0, 0.0, 32.0, 64.0, 96.0, 128.0], 45.0),
        "orbital" => spread(target_x, &[-52.0, 0.0, 52.0], 130.0),
        "drill" => vec![make(impact.0, (h - 25.0).min(impact.1 + 52.0), spec.radius, spec.max_damage, spec.crater, 0.0)],
        "bunker" => vec![make(impact.0, (h - 25.0).min(impact.1 + 88.0), spec.radius, spec.max_damage, spec.crater, 0.0)],
        _ => vec![make(impact.0, impact.1, spec.radius, spec.max_damage, spec.crater, 0.0)],
    }
}

fn finish_or_advance(s: &mut ArtilleryState) {
    let alive: Vec<usize> = (0..s.players.len()).filter(|&i| s.players[i].alive).collect();
    if alive.len() <= 1 {
        s.status = "finished";
        match alive.first() {
            Some(&i) => {
                s.winner_id = Some(s.players[i].id.clone());
                s.message = format!("{} победил · {} убийств", s.players[i].name, s.players[i].kills);
            }
            None => {
                s.winner_id = None;
                s.message = "Поле боя уничтожено полностью".into();
            }
        }
        return;
    }
    let next = next_alive(s, s.turn_index);
    let msg = format!("Ход: {}", s.players[next].name);
    begin_turn(s, next, &msg);
}

fn traj_json(t: &[(f64, f64)]) -> Value {
    Value::Array(t.iter().map(|(x, y)| json!({"x": x, "y": y})).collect())
}

struct FireAction {
    weapon: String,
    angle: f64,
    power: f64,
    target_x: f64,
}

fn fire(s: &mut ArtilleryState, idx: usize, a: FireAction) -> GameResult<()> {
    s.current_aim = None;
    let spec = weapon_by_id(&a.weapon).unwrap_or(&WEAPONS[0]);
    let weapon_id = a.weapon.clone();
    let mut ammo_left: Option<i64> = None;
    if spec.ammo.is_some() {
        let left = *s.players[idx].ammo.get(&weapon_id).unwrap_or(&0);
        if left <= 0 {
            return Err(format!("Боезапас «{}» закончился", spec.title));
        }
        ammo_left = Some(left);
    }
    let consume = |s: &mut ArtilleryState| {
        if let Some(left) = ammo_left {
            s.players[idx].ammo.insert(weapon_id.clone(), left - 1);
        }
    };
    let angle = clamp(a.angle, 5.0, 175.0);
    let power = clamp(a.power, 20.0, 100.0);
    let target_x = js_round(clamp(a.target_x, 38.0, s.world.width - 38.0));
    let shooter_id = s.players[idx].id.clone();

    if spec.mode == Mode::Teleport {
        if !spot_open(s, idx, target_x) {
            return Err("Точка телепорта занята или слишком крутая".into());
        }
        consume(s);
        let from_x = s.players[idx].x;
        let from_y = s.players[idx].y;
        let tp = nearest_surface(s, target_x, from_y);
        let ty = js_round(tp.map(|v| v.y).unwrap_or_else(|| sample_terrain(s, target_x)));
        s.players[idx].x = target_x;
        s.players[idx].y = ty;
        s.last_move = json!({"id": random_id("move"), "playerId": shooter_id, "fromX": from_x, "toX": target_x, "fromY": from_y, "toY": ty, "jump": true, "teleport": true, "cost": 0});
        pickup(s, idx);
        s.last_shot = json!({"id": random_id("shot"), "by": shooter_id, "weapon": spec.id, "weaponTitle": spec.title, "angle": angle, "power": power, "targetX": target_x, "trajectory": [], "impact": {"x": target_x, "y": ty}, "explosions": [], "damages": [], "utility": true});
        finish_or_advance(s);
        return Ok(());
    }
    if spec.mode == Mode::Mine {
        let sx = s.players[idx].x;
        let limited = clamp(target_x, sx - 165.0, sx + 165.0);
        if !spot_open(s, idx, limited) {
            return Err("Мину туда не поставить".into());
        }
        consume(s);
        let x = js_round(limited);
        let sy = s.players[idx].y;
        let y = js_round(nearest_surface(s, x, sy).map(|v| v.y).unwrap_or_else(|| sample_terrain(s, x)));
        s.mines.push(Mine { id: random_id("mine"), x, y, owner_id: shooter_id.clone() });
        if s.mines.len() > 18 {
            s.mines.remove(0);
        }
        s.last_shot = json!({"id": random_id("shot"), "by": shooter_id, "weapon": spec.id, "weaponTitle": spec.title, "angle": angle, "power": power, "targetX": x, "trajectory": [], "impact": {"x": x, "y": y}, "explosions": [], "damages": [], "minePlaced": true});
        s.message = format!("{} установил мину", s.players[idx].name);
        finish_or_advance(s);
        return Ok(());
    }
    consume(s);
    let (trajectory, impact, hit) = match spec.mode {
        Mode::Target => {
            let iy = js_round(top_surface(s, target_x));
            (vec![(target_x, 0.0), (target_x, iy)], (target_x, iy), None)
        }
        Mode::Hitscan => {
            let sim = simulate_ray(s, idx, angle);
            (sim.trajectory, sim.impact, sim.hit_player)
        }
        _ => {
            let sim = simulate_projectile(s, idx, angle, power, spec);
            (sim.trajectory, sim.impact, sim.hit_player)
        }
    };
    let fury = if s.players[idx].fury > 0.0 { 1.35 } else { 1.0 };
    if s.players[idx].fury > 0.0 {
        s.players[idx].fury -= 1.0;
    }
    let explosions = explosions_for(s, spec, impact, target_x, fury * s.damage_scale);
    let mut totals = IndexMap::new();
    for e in &explosions {
        apply_explosion(s, Some(idx), *e, &mut totals);
    }
    let damages = damages_json(s, &totals);
    s.last_shot = json!({
        "id": random_id("shot"), "by": shooter_id, "weapon": spec.id, "weaponTitle": spec.title, "angle": angle, "power": power, "targetX": target_x,
        "trajectory": traj_json(&trajectory), "impact": {"x": impact.0, "y": impact.1}, "hitPlayerId": hit,
        "explosions": explosions.iter().map(|e| e.to_json()).collect::<Vec<_>>(), "damages": damages, "fury": fury > 1.0
    });
    s.last_pickup = Value::Null;
    finish_or_advance(s);
    Ok(())
}

fn number_or(v: &Value, fallback: f64) -> f64 {
    let n = number_of(v);
    if n.is_nan() || n == 0.0 {
        fallback
    } else {
        n
    }
}

fn artillery_action(s: &mut ArtilleryState, player_id: &str, action: &Value) -> GameResult<()> {
    let idx = current_player(s, player_id)?;
    let kind = action.get("type").and_then(Value::as_str).unwrap_or("");
    if s.players[idx].is_bot && action.get("bot") != Some(&Value::Bool(true)) {
        return Err("Ботом управляет сервер".into());
    }
    let field = |k: &str| action.get(k).cloned().unwrap_or(Value::Null);
    match kind {
        "aim" => {
            let px = s.players[idx].x;
            let w = s.world.width;
            s.current_aim = Some(Aim {
                player_id: s.players[idx].id.clone(),
                weapon: action.get("weapon").and_then(Value::as_str).unwrap_or("bazooka").to_string(),
                angle: clamp(number_or(&field("angle"), 45.0), 5.0, 175.0),
                power: clamp(number_or(&field("power"), 70.0), 20.0, 100.0),
                target_x: clamp(number_or(&field("targetX"), px), 38.0, w - 38.0),
                updated_at: now_ms(),
                bot: None,
            });
            Ok(())
        }
        "move" => artillery_move(s, idx, number_of(&field("direction")), false),
        "jump" => artillery_move(s, idx, number_of(&field("direction")), true),
        "skip" => {
            let next = next_alive(s, s.turn_index);
            let msg = format!("{} пропустил ход · теперь {}", s.players[idx].name, s.players[next].name);
            begin_turn(s, next, &msg);
            Ok(())
        }
        "fire" => {
            let weapon = match action.get("weapon") {
                Some(Value::String(t)) if !t.is_empty() => t.clone(),
                Some(Value::Null) | None => "bazooka".into(),
                Some(Value::String(_)) => "bazooka".into(),
                Some(other) => other.to_string(),
            };
            fire(s, idx, FireAction { weapon, angle: number_of(&field("angle")), power: number_of(&field("power")), target_x: number_of(&field("targetX")) })
        }
        _ => Err("Неизвестное действие артиллерии".into()),
    }
}

// ---------------------------------------------------------------------------
// Bots
// ---------------------------------------------------------------------------

fn bot_choose_weapon(s: &ArtilleryState, bot: usize, target: usize) -> &'static Weapon {
    let b = &s.players[bot];
    let available: Vec<&'static Weapon> = WEAPONS
        .iter()
        .filter(|w| w.ammo.is_none() || *b.ammo.get(w.id).unwrap_or(&0) > 0)
        .filter(|w| w.id != "teleport" && w.id != "mine")
        .collect();
    let distance = (s.players[target].x - b.x).abs();
    let mut priority: Vec<&str> = Vec::new();
    if distance > 1200.0 {
        priority.extend(["meteor", "airstrike", "orbital", "plasma", "railgun"]);
    }
    if distance < 300.0 {
        priority.extend(["grenade", "bazooka", "plasma", "railgun"]);
    }
    if s.turn_number > 14 {
        priority.extend(["armageddon", "nuke", "bunker", "mirv", "heavy", "drill"]);
    }
    priority.extend(["heavy", "mirv", "cluster", "mortar", "napalm", "bazooka"]);
    for id in priority {
        if let Some(w) = available.iter().find(|w| w.id == id) {
            if w.ammo.is_none() || rand_int(100) < 68 {
                return w;
            }
        }
    }
    available.first().copied().unwrap_or(&WEAPONS[0])
}

struct BotAim {
    angle: f64,
    power: f64,
    target_x: f64,
}

fn jitter_int(j: i64) -> f64 {
    (rand_int((j * 2 + 1) as u32) as i64 - j) as f64
}

fn bot_aim(s: &ArtilleryState, bot: usize, target: usize, spec: &Weapon, difficulty: &str) -> BotAim {
    let t = &s.players[target];
    let b = &s.players[bot];
    let target_y = t.y - 17.0;
    let noise: i64 = match difficulty {
        "normal" => 42,
        "hard" => 18,
        _ => 7,
    };
    if spec.mode == Mode::Target {
        return BotAim { angle: 45.0, power: 70.0, target_x: clamp(t.x + jitter_int(noise), 40.0, s.world.width - 40.0) };
    }
    if spec.mode == Mode::Hitscan {
        let dx = t.x - b.x;
        let dy = target_y - (b.y - 22.0);
        let mut angle = (-dy).atan2(dx) * 180.0 / PI;
        if angle < 0.0 {
            angle = if dx >= 0.0 { 5.0 } else { 175.0 };
        }
        angle += match difficulty {
            "normal" => jitter_int(6),
            "hard" => jitter_int(3),
            _ => jitter_int(1),
        };
        return BotAim { angle: clamp(angle, 5.0, 175.0), power: 100.0, target_x: t.x };
    }
    let right = t.x >= b.x;
    let (a0, a1) = if right { (14.0, 86.0) } else { (96.0, 166.0) };
    let (a_step, p_step) = match difficulty {
        "normal" => (6.0, 10.0),
        "hard" => (4.0, 7.0),
        _ => (3.0, 5.0),
    };
    let mut best_score = 1e9;
    let mut best = BotAim { angle: if right { 45.0 } else { 135.0 }, power: 70.0, target_x: t.x };
    let mut angle = a0;
    while angle <= a1 {
        let mut power = 40.0;
        while power <= 100.0 {
            let sim = simulate_projectile(s, bot, angle, power, spec);
            let dist = (sim.impact.0 - t.x).hypot(sim.impact.1 - target_y);
            let score = dist - if sim.hit_player.as_deref() == Some(t.id.as_str()) { 130.0 } else { 0.0 };
            if score < best_score {
                best_score = score;
                best = BotAim { angle, power, target_x: t.x };
            }
            power += p_step;
        }
        angle += a_step;
    }
    let jitter: i64 = match difficulty {
        "normal" => 3,
        "hard" => 1,
        _ => 0,
    };
    best.angle = clamp(best.angle + if jitter > 0 { jitter_int(jitter) } else { 0.0 }, 5.0, 175.0);
    best.power = clamp(best.power + if jitter > 0 { (rand_int((jitter * 4 + 1) as u32) as i64 - jitter * 2) as f64 } else { 0.0 }, 20.0, 100.0);
    best
}

fn bot_turn(s: &mut ArtilleryState) -> GameResult<bool> {
    if s.status != "playing" {
        return Ok(false);
    }
    let bot = s.turn_index;
    let Some(bp) = s.players.get(bot) else { return Ok(false) };
    if !bp.alive || !bp.is_bot {
        return Ok(false);
    }
    let bot_id = bp.id.clone();
    let difficulty = normalize_bot_difficulty(if bp.bot_difficulty.is_empty() { &s.bot_difficulty } else { &bp.bot_difficulty });
    let enemies: Vec<usize> = (0..s.players.len()).filter(|&i| s.players[i].alive && s.players[i].id != bot_id).collect();
    if enemies.is_empty() {
        finish_or_advance(s);
        return Ok(true);
    }
    let bx = s.players[bot].x;
    let mut near: Vec<&Crate> = s.crates.iter().filter(|c| (c.x - bx).abs() < 260.0).collect();
    near.sort_by(|a, b| (a.x - bx).abs().partial_cmp(&(b.x - bx).abs()).unwrap_or(std::cmp::Ordering::Equal));
    if let Some(crate_x) = near.first().map(|c| c.x) {
        if s.players[bot].move_remaining >= 18.0 {
            let dir = if crate_x < s.players[bot].x { -1.0 } else { 1.0 };
            for _ in 0..5 {
                if !(s.players[bot].move_remaining >= 18.0 && (crate_x - s.players[bot].x).abs() > 24.0) {
                    break;
                }
                if artillery_move(s, bot, dir, false).is_err() && artillery_move(s, bot, dir, true).is_err() {
                    break;
                }
                if s.players.get(s.turn_index).map(|p| p.id.as_str()) != Some(bot_id.as_str()) || !s.players[bot].alive {
                    return Ok(true);
                }
            }
        }
    }
    let bx = s.players[bot].x;
    let mut enemies: Vec<usize> = (0..s.players.len()).filter(|&i| s.players[i].alive && s.players[i].id != bot_id).collect();
    enemies.sort_by(|&a, &b| {
        let human = (s.players[a].is_bot as i32) - (s.players[b].is_bot as i32);
        if human != 0 {
            return human.cmp(&0);
        }
        (s.players[a].x - bx).abs().partial_cmp(&(s.players[b].x - bx).abs()).unwrap_or(std::cmp::Ordering::Equal)
    });
    let Some(&target) = enemies.first() else {
        finish_or_advance(s);
        return Ok(true);
    };
    if let Some(prepared) = s.current_aim.clone().filter(|a| a.player_id == bot_id) {
        fire(s, bot, FireAction { weapon: prepared.weapon, angle: prepared.angle, power: prepared.power, target_x: prepared.target_x })?;
        return Ok(true);
    }
    let spec = bot_choose_weapon(s, bot, target);
    let aim = bot_aim(s, bot, target, spec, &difficulty);
    s.current_aim = Some(Aim { player_id: bot_id, weapon: spec.id.into(), angle: aim.angle, power: aim.power, target_x: aim.target_x, updated_at: now_ms(), bot: Some(true) });
    s.message = format!("{} прицеливается…", s.players[bot].name);
    Ok(true)
}

// ---------------------------------------------------------------------------
// View
// ---------------------------------------------------------------------------

fn weapon_catalog() -> Vec<Value> {
    WEAPONS
        .iter()
        .map(|w| {
            json!({"id": w.id, "title": w.title, "icon": w.icon, "ammo": w.ammo, "mode": w.mode.as_str(), "color": w.color, "speed": w.speed,
                   "gravity": w.gravity, "wind": w.wind, "radius": w.radius, "maxDamage": w.max_damage, "desc": w.desc, "bounces": w.bounces})
        })
        .collect()
}

fn artillery_view(s: &ArtilleryState, viewer_id: &str) -> Value {
    let current = s.players.get(s.turn_index);
    let me = s.players.iter().find(|p| p.id == viewer_id);
    let catalog = weapon_catalog();
    let mine = s.status == "playing" && current.map(|c| c.id == viewer_id && !c.is_bot).unwrap_or(false);
    let players: Vec<Value> = s
        .players
        .iter()
        .map(|p| {
            let mut v = json!({"id": p.id, "name": p.name, "x": p.x, "y": p.y, "health": p.health, "shield": p.shield, "fury": p.fury, "alive": p.alive,
                               "moveRemaining": p.move_remaining, "kills": p.kills, "damageDone": p.damage_done, "isBot": p.is_bot, "botDifficulty": p.bot_difficulty});
            if p.id == viewer_id {
                v["ammo"] = json!(p.ammo);
            }
            v
        })
        .collect();
    let actions = if mine {
        let weapons: Vec<&str> = WEAPONS.iter().filter(|w| w.ammo.is_none() || me.and_then(|m| m.ammo.get(w.id)).copied().unwrap_or(0) > 0).map(|w| w.id).collect();
        json!({"fire": true, "move": true, "jump": true, "skip": true, "moveRemaining": current.map(|c| c.move_remaining), "weapons": weapons})
    } else {
        json!({})
    };
    json!({
        "status": s.status, "message": s.message, "maxHealth": MAX_HEALTH, "maxShield": MAX_SHIELD, "world": s.world, "terrain": s.terrain,
        "platforms": s.platforms, "craters": s.craters, "crates": s.crates, "mines": s.mines, "wind": s.wind, "turnNumber": s.turn_number,
        "damageScale": s.damage_scale, "biome": s.biome, "supplyStorm": s.supply_storm, "botDifficulty": s.bot_difficulty,
        "players": players, "currentPlayerId": current.map(|c| c.id.clone()), "currentAim": s.current_aim, "winnerId": s.winner_id,
        "lastShot": s.last_shot, "lastMove": s.last_move, "lastPickup": s.last_pickup, "weaponCatalog": catalog,
        "selfAmmo": me.map(|m| json!(m.ammo)).unwrap_or_else(|| json!({})), "actions": actions
    })
}

// ---------------------------------------------------------------------------
// Public session API (mirrors the JS exports)
// ---------------------------------------------------------------------------

#[derive(Clone)]
pub struct GameSession {
    pub id: String,
    pub kind: String,
    pub title: String,
    pub created_at: i64,
    pub updated_at: i64,
    pub bots: u32,
    pub bot_difficulty: String,
    pub state: ArtilleryState,
}

pub struct Participant {
    pub id: String,
    pub name: String,
}

fn player_name(v: &str) -> String {
    let t: String = v.trim().chars().take(28).collect();
    if t.is_empty() {
        "Игрок".into()
    } else {
        t
    }
}

pub fn create_game_session(kind: &str, participants: &[Participant], options: &Value) -> GameResult<GameSession> {
    let normalized = kind.to_lowercase();
    if normalized != "artillery" {
        return Err("Эта мини-игра удалена. Доступна только Артиллерия".into());
    }
    let humans: Vec<PlayerSeed> = participants.iter().take(12).map(|p| PlayerSeed { id: p.id.clone(), name: player_name(&p.name), is_bot: false, bot_difficulty: None }).collect();
    let raw = options.get("bots").cloned().unwrap_or(Value::Null);
    let requested_raw = if raw.is_null() { if humans.len() < 2 { 1.0 } else { 0.0 } } else { number_of(&raw) };
    let requested = js_round(clamp(requested_raw, 0.0, 12.0)) as i64;
    let minimum = (2 - humans.len() as i64).max(0);
    let bot_count = requested.max(minimum).min((16 - humans.len() as i64).max(0)) as usize;
    let difficulty = normalize_bot_difficulty(options.get("botDifficulty").and_then(Value::as_str).unwrap_or("hard"));
    if humans.len() + bot_count < 2 {
        return Err("Не удалось собрать минимум двух бойцов для артиллерии".into());
    }
    let mut all = humans;
    for i in 0..bot_count {
        let suffix = if i >= BOT_NAMES.len() { format!(" {}", i + 1) } else { String::new() };
        all.push(PlayerSeed { id: format!("bot_{}", random_id("ai")), name: format!("BOT {}{}", BOT_NAMES[i % BOT_NAMES.len()], suffix), is_bot: true, bot_difficulty: Some(difficulty.clone()) });
    }
    let state = create_artillery(all, &difficulty);
    let now = now_ms();
    Ok(GameSession { id: random_id("game"), kind: normalized, title: ARTILLERY_TITLE.into(), created_at: now, updated_at: now, bots: bot_count as u32, bot_difficulty: difficulty, state })
}

impl GameSession {
    pub fn options_json(&self) -> Value {
        json!({"bots": self.bots, "botDifficulty": self.bot_difficulty})
    }
    pub fn summary(&self) -> Value {
        json!({"id": self.id, "type": self.kind, "title": self.title, "status": self.state.status, "createdAt": self.created_at, "options": self.options_json()})
    }
    pub fn view(&self, viewer_id: &str) -> Value {
        let mut v = self.summary();
        v["viewerId"] = json!(viewer_id);
        v["data"] = artillery_view(&self.state, viewer_id);
        v
    }
    pub fn apply_action(&mut self, player_id: &str, action: &Value) -> GameResult<()> {
        artillery_action(&mut self.state, player_id, action)?;
        self.updated_at = now_ms();
        Ok(())
    }
    pub fn run_automated_turn(&mut self) -> GameResult<bool> {
        if self.state.status != "playing" {
            return Ok(false);
        }
        if !self.state.players.get(self.state.turn_index).map(|p| p.is_bot).unwrap_or(false) {
            return Ok(false);
        }
        let changed = bot_turn(&mut self.state)?;
        if changed {
            self.updated_at = now_ms();
        }
        Ok(changed)
    }
    pub fn handle_player_leave(&mut self, player_id: &str) {
        let s = &mut self.state;
        if s.status == "finished" {
            return;
        }
        if let Some(p) = s.players.iter_mut().find(|p| p.id == player_id) {
            p.alive = false;
            p.health = 0.0;
        }
        let alive: Vec<usize> = (0..s.players.len()).filter(|&i| s.players[i].alive).collect();
        if alive.len() <= 1 {
            s.status = "finished";
            s.winner_id = alive.first().map(|&i| s.players[i].id.clone());
            s.message = match alive.first() {
                Some(&i) => format!("{} победил", s.players[i].name),
                None => "Бой завершён".into(),
            };
        } else if s.players.get(s.turn_index).map(|p| p.id == player_id).unwrap_or(false) {
            let next = next_alive(s, s.turn_index);
            let msg = format!("Ход: {}", s.players[next].name);
            begin_turn(s, next, &msg);
        }
        self.updated_at = now_ms();
    }
    pub fn status(&self) -> &'static str {
        self.state.status
    }
    /// The id of the bot whose turn it is, if any.
    pub fn current_bot(&self) -> Option<String> {
        if self.state.status != "playing" {
            return None;
        }
        self.state.players.get(self.state.turn_index).filter(|p| p.is_bot).map(|p| p.id.clone())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn humans(n: usize) -> Vec<Participant> {
        (0..n).map(|i| Participant { id: format!("p{i}"), name: format!("Player {i}") }).collect()
    }

    #[test]
    fn solo_game_gets_a_bot() {
        let g = create_game_session("artillery", &humans(1), &json!({})).unwrap();
        assert_eq!(g.state.players.len(), 2);
        assert!(g.state.players.iter().any(|p| p.is_bot));
        assert_eq!(g.state.terrain.len(), 641);
    }

    #[test]
    fn rejects_unknown_games() {
        assert!(create_game_session("chess", &humans(2), &json!({})).is_err());
    }

    #[test]
    fn bots_can_play_a_full_match() {
        let mut g = create_game_session("artillery", &[], &json!({"bots": 4, "botDifficulty": "normal"})).unwrap();
        for _ in 0..2000 {
            if g.status() != "playing" {
                break;
            }
            if g.run_automated_turn().is_err() {
                let id = g.current_bot().unwrap();
                g.handle_player_leave(&id);
            }
        }
        let view = g.view("nobody");
        assert!(view["data"]["players"].as_array().unwrap().len() == 4);
    }

    #[test]
    fn human_turn_flow() {
        let mut g = create_game_session("artillery", &humans(2), &json!({"bots": 0})).unwrap();
        let current = g.state.players[g.state.turn_index].id.clone();
        g.apply_action(&current, &json!({"type": "aim", "angle": 60, "power": 80})).unwrap();
        assert!(g.state.current_aim.is_some());
        g.apply_action(&current, &json!({"type": "fire", "weapon": "bazooka", "angle": 60, "power": 80, "targetX": 100})).unwrap();
        assert_ne!(g.state.players[g.state.turn_index].id, current);
        assert!(g.apply_action(&current, &json!({"type": "skip"})).is_err());
        let v = g.view(&current);
        assert!(v["data"]["lastShot"]["trajectory"].is_array());
    }
}
