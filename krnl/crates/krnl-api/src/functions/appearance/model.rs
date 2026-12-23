//! The JSON contract in hub/src/theme/contract.ts. The fixture tests exercise both readers.
use std::sync::LazyLock;

use krnl_core::{AppError, AppResult};
use regex::Regex;
use serde_json::{json, Value};

use super::super::js::{js_len, js_trim};
use super::own;

const MAX_BYTES: usize = 16 * 1024;

fn invalid() -> AppError {
    AppError::app("bad_request", "Invalid theme")
}

pub(super) fn id(s: &str) -> bool {
    static ID: LazyLock<Regex> = LazyLock::new(|| Regex::new("^[a-z0-9][a-z0-9-]{0,63}$").unwrap());
    s != "system" && ID.is_match(s)
}

pub(super) fn colour(v: &Value) -> bool {
    static HEX: LazyLock<Regex> = LazyLock::new(|| Regex::new("^#[0-9a-fA-F]{6}$").unwrap());
    static RGB: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^rgb\(([0-9]{1,3}) ([0-9]{1,3}) ([0-9]{1,3}) / (0(\.[0-9]{1,4})?|1)\)$").unwrap()
    });
    let Some(s) = v.as_str() else { return false };
    HEX.is_match(s) || RGB.captures(s).is_some_and(|m| (1..=3).all(|i| m[i].parse::<u8>().is_ok()))
}

fn opaque(v: &Value) -> bool {
    colour(v) && v.as_str().is_some_and(|c| c.starts_with('#') || c.ends_with(" / 1)"))
}

fn range(v: &Value, min: f64, max: f64) -> bool {
    v.as_f64().is_some_and(|n| (min..=max).contains(&n))
}

fn unit(v: &Value) -> bool {
    range(v, 0., 1.)
}

type Check = fn(&Value) -> bool;

// Every field is required. Count them too so extra keys fail at any depth.
fn fields(v: &Value, groups: &[(&str, Check)]) -> bool {
    let Some(map) = v.as_object() else { return false };
    let mut count = 0;
    for (names, check) in groups {
        for name in names.split_ascii_whitespace() {
            count += 1;
            if !map.get(name).is_some_and(check) {
                return false;
            }
        }
    }
    count == map.len()
}

fn surface(v: &Value, legacy: bool) -> bool {
    const CONTROLS: &str = "line border input focus hover selected pressed outline divider subtle wash";
    let shadows = if legacy { "edge shadow panelEdge floatEdge shade depth" } else { "" };
    v.as_object().is_some_and(|m| m.len() == 6)
        && fields(
            &v["surfaces"],
            &[
                ("bg card raised floating soft highlight", opaque),
                ("overlay texture textureAccent", colour),
                ("textureOpacity textureQuiet textureStrong grain", unit),
            ],
        )
        && fields(&v["text"], &[("fg secondary muted faint inverted selection", colour)])
        && fields(&v["controls"], &[(CONTROLS, colour), (shadows, colour)])
        && fields(
            &v["actions"],
            &[("strong brand accent accentHover accentInk accentSoft accentTint attention glow", colour)],
        )
        && fields(
            &v["feedback"],
            &[("danger dangerInk positive positiveInk warning warningInk info infoInk review reviewInk", colour)],
        )
        && fields(
            &v["data"],
            &[
                ("category1 category1Ink category2 category2Ink category3 category3Ink", colour),
                ("communication work knowledge planning agent system series1 series2 series3 series4 series5", colour),
                ("identityLightness identityChroma initialLightness tintLightness tintChroma", unit),
            ],
        )
}

fn motion(v: &Value) -> bool {
    fields(v, &[("tempo", |n| range(n, 0.5, 1.5)), ("distance", |n| range(n, 0., 1.5)), ("still", Value::is_boolean)])
}

fn print(v: &Value) -> bool {
    matches!(v.as_str(), Some("full" | "quiet" | "off"))
}

fn colours(v: &Value) -> bool {
    matches!(v.as_str(), Some("loud" | "quiet" | "off"))
}

fn art(v: &Value) -> bool {
    fields(v, &[("print", print), ("colours", colours), ("drawing", |d| d == "krnl")])
}

// What a person turned up or down. Either part may be missing.
fn art_choice(v: &Value) -> bool {
    v.as_object().is_some_and(|m| {
        m.iter().all(|(k, v)| match k.as_str() {
            "print" => print(v),
            "colours" => colours(v),
            _ => false,
        })
    })
}

fn layer(v: &Value) -> bool {
    fields(v, &[("x y spread", |n| range(n, -64., 64.)), ("blur", |n| range(n, 0., 128.)), ("colour", colour)])
}

fn depth(v: &Value) -> bool {
    fields(v, &[("edge panelEdge floatEdge shade depth", layer), ("shadow", |v| v.is_null() || layer(v))])
}

fn space(density: &Value) -> Option<Value> {
    let delta = match density.as_str()? {
        "compact" => -1,
        "regular" => 0,
        "comfortable" => 1,
        _ => return None,
    };
    Some(json!({"density":density,"small":8+2*delta,"medium":12+2*delta,"large":16+2*delta,"inset":10+2*delta,
        "xs":24+4*delta,"sm":28+4*delta,"control":32+4*delta,"lg":36+4*delta,"row":36+4*delta,
        "twoLine":52+4*delta,"command":40+4*delta}))
}

fn valid_space(v: &Value) -> bool {
    let Some(preset) = space(&v["density"]) else { return false };
    let steps = preset.as_object().unwrap();
    v.as_object().is_some_and(|obj| obj.len() == steps.len())
        && steps.iter().all(|(k, n)| k == "density" || n.as_f64() == v[k].as_f64())
}

fn valid(v: &Value, legacy: bool) -> bool {
    let values = &v["values"];
    let pair = v.get("pair");
    let drawn = v.get("art").filter(|_| !legacy);
    v.as_object().is_some_and(|m| m.len() == 5 + usize::from(pair.is_some()) + usize::from(drawn.is_some()))
        && drawn.is_none_or(art)
        && v["id"].as_str().is_some_and(id)
        && pair.is_none_or(|p| p.as_str().is_some_and(id) && *p != v["id"])
        && v["name"].as_str().is_some_and(|s| {
            js_len(s) <= 80 && !js_trim(s).is_empty() && !s.contains(['(', ')', '{', '}', ';', '<', '>'])
        })
        && matches!(v["appearance"].as_str(), Some("light" | "dark"))
        && values.as_object().is_some_and(|m| m.len() == if legacy { 4 } else { 7 })
        && surface(&values["frame"], legacy)
        && surface(&values["page"], legacy)
        && fields(&values["shape"], &[("small control card panel", |n| range(n, 0., 32.))])
        && fields(
            &values["type"],
            &[
                ("sans mono", |f| matches!(f.as_str(), Some("Geist" | "Geist Mono"))),
                ("initial count caption control body title lead heading display", |n| range(n, 8., 64.)),
            ],
        )
        && (legacy
            || (fields(&values["depth"], &[("frame page", depth)])
                && valid_space(&values["space"])
                && motion(&values["motion"])))
}

/// A theme as it is kept: the values every theme has, and what its maker added (`own`), each within its own limit.
pub(super) fn read(mut v: Value) -> AppResult<Value> {
    let made = v.as_object_mut().and_then(|m| m.remove("own"));
    if made.as_ref().is_some_and(|own| own.to_string().len() > own::MAX_BYTES) {
        return Err(AppError::app("bad_request", "What you added to this theme must be at most 64 KiB"));
    }
    if made.as_ref().is_some_and(|own| v["version"].as_f64() != Some(2.) || !own::valid(own)) {
        return Err(invalid());
    }
    let mut v = base(v)?;
    if let Some(own) = made {
        v["own"] = own;
    }
    Ok(v)
}

fn base(mut v: Value) -> AppResult<Value> {
    if v.to_string().len() > MAX_BYTES {
        return Err(AppError::app("bad_request", "Themes must be at most 16 KiB"));
    }
    let legacy = match v["version"].as_f64() {
        Some(1.) => true,
        Some(2.) => false,
        _ => return Err(invalid()),
    };
    if !valid(&v, legacy) {
        return Err(invalid());
    }
    if legacy {
        let dark = v["appearance"] == "dark";
        v["version"] = json!(2);
        let values = &mut v["values"];
        values["motion"] = json!({"tempo":1, "distance":1, "still":false});
        values["space"] = space(&json!("regular")).unwrap();
        for surface in ["frame", "page"] {
            let controls = values[surface]["controls"].as_object_mut().unwrap();
            let mut layer = |k: &str, y: i32, blur: i32, spread: i32| json!({"colour": controls.remove(k).unwrap(), "x": 0, "y": y, "blur": blur, "spread": spread});
            let shadow = layer("shadow", 1, 2, 0);
            let depth = json!({"edge":layer("edge",0,0,1),"shadow":if dark {Value::Null} else {shadow},
                "panelEdge":layer("panelEdge",0,0,1),"floatEdge":layer("floatEdge",0,0,1),
                "shade":layer("shade",2,6,0),"depth":layer("depth",12,32,if dark {0} else {-8})});
            values["depth"][surface] = depth;
        }
    }
    Ok(v)
}

pub fn preference(mut v: Value) -> AppResult<Value> {
    if v.is_null() {
        return Ok(v);
    }
    if v.as_object()
        .is_none_or(|m| m.len() != 3 + ["custom", "motion", "art"].iter().filter(|k| m.contains_key(**k)).count())
        || !v["themeId"].as_str().is_some_and(id)
        || v.get("motion").is_some_and(|m| !motion(m))
        || v.get("art").is_some_and(|a| !art_choice(a))
        || space(&v["density"]).is_none()
        || !matches!(v["mode"].as_str(), Some("system" | "light" | "dark" | "mixed"))
    {
        return Err(invalid());
    }
    if v.get("custom").is_some() {
        let custom = read(v["custom"].take())?;
        if custom["id"] != v["themeId"] {
            return Err(invalid());
        }
        v["custom"] = custom;
    }
    Ok(v)
}
