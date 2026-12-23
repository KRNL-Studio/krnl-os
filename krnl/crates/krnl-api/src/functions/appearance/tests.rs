use super::*;
use crate::functions::world::World;

fn legacy() -> Value {
    serde_json::from_str(include_str!("../../../../../../hub/tests/fixtures/theme-v1.json")).unwrap()
}

fn linen() -> Value {
    serde_json::from_str(include_str!("../../../../../../hub/tests/fixtures/theme-v2.json")).unwrap()
}

#[test]
fn shared_contract() {
    let cases: Vec<(String, Value, bool)> =
        serde_json::from_str(include_str!("../../../../../../hub/tests/fixtures/theme-cases.json")).unwrap();
    assert_eq!(model::read(legacy()).unwrap(), linen());
    for (path, replacement, valid) in cases {
        let mut theme = linen();
        let (base, key) = path.rsplit_once('/').unwrap();
        theme.pointer_mut(base).unwrap()[key] = replacement;
        assert_eq!(model::read(theme).is_ok(), valid, "{path}");
    }
}

fn made() -> Value {
    serde_json::from_str(include_str!("../../../../../../hub/tests/fixtures/theme-own.json")).unwrap()
}

/// A theme somebody made, without the picture, which has to be a stored one.
fn quilt(id: &str) -> Value {
    let mut theme = linen();
    theme["id"] = json!(id);
    theme["own"] = made()["own"].clone();
    let own = theme["own"].as_object_mut().unwrap();
    own.remove("picture");
    own.remove("css");
    theme
}

/// The fixture writes its long values short: `times` repeats one, and `ring` is a round outline of that many points.
fn long(v: &Value) -> Value {
    if let Some(n) = v.get("ring").and_then(Value::as_u64) {
        let at = |i: u64| std::f64::consts::TAU * i as f64 / n as f64;
        let line = (0..n).flat_map(|i| [at(i).cos(), at(i).sin()]).map(|x| (200. * x).round() as i64);
        return json!([line.collect::<Vec<_>>()]);
    }
    let Some(times) = v.get("times") else { return v.clone() };
    let n = times[1].as_u64().unwrap() as usize;
    match &times[0] {
        Value::String(s) => json!(s.repeat(n)),
        list => json!(std::iter::repeat_n(list.as_array().unwrap(), n).flatten().collect::<Vec<_>>()),
    }
}

#[test]
fn what_a_maker_adds_is_checked_as_the_browser_checks_it() {
    let made = made();
    let with = |own: Value| {
        let mut theme = linen();
        theme["own"] = own;
        model::read(theme)
    };
    assert_eq!(with(made["own"].clone()).unwrap()["own"], made["own"]);
    for case in made["cases"].as_array().unwrap() {
        let path = case[0].as_str().unwrap();
        let (base, key) = path.rsplit_once('/').unwrap();
        let mut own = made["own"].clone();
        own.pointer_mut(base).unwrap()[key] = long(&case[1]);
        assert_eq!(with(own).is_ok(), case[2] == true, "{path} {}", case[1]);
    }
    let rule = |on: &Value, set: Value| with(json!({"rules":[{"on":on,"set":set}]}));
    for case in made["sets"].as_array().unwrap() {
        let set = json!({case[0].as_str().unwrap(): case[1]});
        assert_eq!(rule(&json!("a"), set).is_ok(), case[2] == true, "{case}");
    }
    for case in made["selectors"].as_array().unwrap() {
        assert_eq!(rule(&case[0], json!({"gap":"1px"})).is_ok(), case[1] == true, "{case}");
    }
    let mut old = legacy();
    old["own"] = made["own"].clone();
    assert!(model::read(old).is_err());
}

#[test]
fn an_app_from_before_the_maker_sees_and_keeps_a_good_theme() {
    let w = World::new("old-app");
    let theme = quilt("quilt");
    let mut plain = theme.clone();
    let own = plain.as_object_mut().unwrap().remove("own").unwrap();
    let choice = |theme: &Value, density: &str| json!({"value":{"themeId":"quilt","mode":"light","density":density,"custom":theme}});
    w.ok(&w.owner, "appearance:save", json!({"value":theme}));
    w.ok(&w.owner, "appearance:setPersonal", choice(&theme, "regular"));
    let get = |w: &World| w.ok(&w.owner, "appearance:get", json!({"workspaceId":w.ws}));
    assert_eq!(get(&w)["personal"]["custom"], plain);
    assert_eq!(get(&w)["own"], json!({"workspace":null,"personal":own}));
    assert_eq!(w.ok(&w.owner, "appearance:list", json!({})), json!([plain]));
    assert_eq!(w.ok(&w.owner, "appearance:library", json!({})), json!([theme]));
    // It writes back what it was given.
    w.ok(&w.owner, "appearance:setPersonal", choice(&plain, "compact"));
    w.ok(&w.owner, "appearance:save", json!({"value":plain}));
    assert_eq!(get(&w)["personal"]["density"], "compact");
    assert_eq!(get(&w)["own"]["personal"], own);
    assert_eq!(w.ok(&w.owner, "appearance:library", json!({})), json!([theme]));
    // Another theme does not take it over.
    let value = json!({"themeId":"linen","mode":"light","density":"regular","custom":linen()});
    w.ok(&w.owner, "appearance:setPersonal", json!({"value":value}));
    assert!(get(&w).get("own").is_none());
}

/// The smallest JPEG the checks take: one grey block, `side` pixels wide and high.
fn jpeg(side: u16, shade: u8) -> Vec<u8> {
    let [a, b] = side.to_be_bytes();
    let mut out = vec![0xff, 0xd8, 0xff, 0xe0, 0, 16];
    out.extend(b"JFIF\0\x01\x01\0\0\x01\0\x01\0\0");
    out.extend([0xff, 0xdb, 0, 67, 0]);
    out.extend([1; 64]);
    out.extend([0xff, 0xc0, 0, 11, 8, a, b, a, b, 1, 1, 0x11, 0]);
    out.extend([0xff, 0xc4, 0, 20, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    out.extend([0xff, 0xda, 0, 8, 1, 1, 0, 0, 63, 0, shade, 0xff, 0, 0x7f, 0xff, 0xd9]);
    out
}

fn base64(bytes: &[u8]) -> String {
    use ::base64::{engine::general_purpose::STANDARD, Engine as _};
    STANDARD.encode(bytes)
}

#[test]
fn a_picture_is_one_small_picture_and_nothing_else() {
    let good = jpeg(1600, 1);
    assert!(pictures::plain_jpeg(&good));
    assert!(!pictures::plain_jpeg(&jpeg(1601, 1)));
    assert!(!pictures::plain_jpeg(&jpeg(0, 1)));
    let end = good.len();
    // Cut short anywhere, it is not whole.
    assert!((0..end).all(|n| !pictures::plain_jpeg(&good[..n])));
    let with = |at: usize, part: &[u8]| [&good[..at], part, &good[at..]].concat();
    // Where a camera writes the place and the time, then a comment, then something after the end.
    for part in [&b"\xff\xe1\0\x08Exif\0\0"[..], b"\xff\xed\0\x05abc", b"\xff\xe2\0\x05abc", b"\xff\xfe\0\x05abc"] {
        assert!(!pictures::plain_jpeg(&with(20, part)));
    }
    assert!(!pictures::plain_jpeg(&with(end, b"more")));
    for other in
        [&b""[..], b"GIF89a", b"\x89PNG\r\n", b"RIFF\0\0\0\0WEBP", b"<svg xmlns=\"http://www.w3.org/2000/svg\"/>"]
    {
        assert!(!pictures::plain_jpeg(other));
    }
}

fn add(w: &World, who: &crate::Identity, shade: u8) -> Value {
    w.ok(who, "appearance:addPicture", json!({"workspaceId":w.ws,"data":base64(&jpeg(64, shade))}))
}

fn pictured(id: &str, picture: &Value) -> Value {
    let mut theme = quilt(id);
    theme["own"]["picture"] =
        json!({"file":picture["file"],"hash":picture["hash"],"way":"dots","strength":60,"blur":0});
    theme
}

fn files(w: &World) -> (u64, u64) {
    w.app.store.read(|r| Ok((r.count(Table::ThemePictures, &[])?, r.count(Table::Storage, &[])?))).unwrap()
}

#[test]
fn a_picture_is_read_by_its_owner_and_by_whoever_the_theme_was_given_to() {
    let w = World::new("theme-pictures");
    let (bea, _) = w.join("bea");
    let (cal, member) = w.join("cal");
    w.patch(Table::Members, &member, json!({"role":"guest"}));
    let outsider = crate::functions::world::person("other");
    w.ok(&outsider, "users:ensure", json!({}));
    let see = |who: &crate::Identity, file: &Value| {
        w.call(who, "appearance:picture", json!({"file":file})).unwrap_or_else(|e| {
            assert!(e.to_string().contains("No access to that picture"));
            Value::Null
        })
    };
    let mine = add(&w, &w.owner, 1);
    assert_eq!(add(&w, &w.owner, 1), mine, "the same picture is kept once");
    assert_eq!(see(&w.owner, &mine["file"])["data"], base64(&jpeg(64, 1)));
    for who in [&bea, &cal, &outsider] {
        assert!(see(who, &mine["file"]).is_null());
    }
    // It is no attachment, so nothing that serves those serves it.
    for who in [&w.owner, &bea] {
        assert!(w.ok(who, "filesAccess:read", json!({"storageId":mine["file"]})).is_null());
    }
    w.refused(&cal, "appearance:addPicture", json!({"workspaceId":w.ws,"data":base64(&jpeg(64, 1))}));
    w.refused(&outsider, "appearance:addPicture", json!({"workspaceId":w.ws,"data":base64(&jpeg(64, 1))}));
    for data in ["", "%%%", &base64(b"<svg/>"), &"A".repeat(600_000)] {
        w.refused(&w.owner, "appearance:addPicture", json!({"workspaceId":w.ws,"data":data}));
    }

    // Naming someone else's picture in a theme does not open it.
    w.ok(&bea, "appearance:save", json!({"value":pictured("stolen", &mine)}));
    assert!(w.ok(&bea, "appearance:library", json!({}))[0]["own"].get("picture").is_none());
    w.ok(&bea, "appearance:offer", json!({"workspaceId":w.ws,"value":pictured("stolen", &mine)}));
    assert!(w.ok(&bea, "appearance:offers", json!({"workspaceId":w.ws}))[0]["theme"]["own"].get("picture").is_none());
    w.ok(&bea, "appearance:withdraw", json!({"workspaceId":w.ws,"themeId":"stolen"}));

    // An offer has a copy of its own, for the people here and no one else.
    w.ok(&w.owner, "appearance:save", json!({"value":pictured("quilt", &mine)}));
    w.ok(&w.owner, "appearance:offer", json!({"workspaceId":w.ws,"value":pictured("quilt", &mine)}));
    let offered = w.ok(&bea, "appearance:offers", json!({"workspaceId":w.ws}))[0]["theme"].clone();
    let shared = offered["own"]["picture"]["file"].clone();
    assert_ne!(shared, mine["file"]);
    assert_eq!(see(&bea, &shared)["data"], base64(&jpeg(64, 1)));
    for who in [&cal, &outsider] {
        assert!(see(who, &shared).is_null());
    }
    w.ok(&bea, "appearance:save", json!({"value":offered}));
    let kept = w.ok(&bea, "appearance:library", json!({}))[1]["own"]["picture"]["file"].clone();
    assert!(kept != shared && kept != mine["file"]);
    assert_eq!(files(&w), (3, 3));
    w.ok(&w.owner, "appearance:withdraw", json!({"workspaceId":w.ws,"themeId":"quilt"}));
    assert!(see(&bea, &shared).is_null());
    assert!(see(&bea, &kept).is_object(), "what someone kept stays theirs");
    assert_eq!(files(&w), (2, 2));

    // A guest sees the one under the workspace's own theme.
    let default = json!({"themeId":"quilt","mode":"light","density":"regular","custom":pictured("quilt", &mine)});
    w.ok(&w.owner, "appearance:setWorkspace", json!({"workspaceId":w.ws,"value":default}));
    let own = w.ok(&cal, "appearance:get", json!({"workspaceId":w.ws}))["own"]["workspace"].clone();
    assert!(see(&cal, &own["picture"]["file"]).is_object());
    assert!(see(&outsider, &own["picture"]["file"]).is_null());
    w.ok(&w.owner, "appearance:setWorkspace", json!({"workspaceId":w.ws,"value":null}));
    assert_eq!(files(&w), (2, 2));
}

#[test]
fn a_picture_no_theme_uses_goes_after_a_day() {
    let w = World::new("theme-picture-tidy");
    let old = add(&w, &w.owner, 1);
    let used = add(&w, &w.owner, 2);
    w.ok(&w.owner, "appearance:save", json!({"value":pictured("quilt", &used)}));
    assert_eq!(files(&w), (2, 2));
    for file in [&old["file"], &used["file"]] {
        let row = w.app.store.read(|r| r.first(Table::ThemePictures, &[("storageId", file.clone())])).unwrap().unwrap();
        w.patch(
            Table::ThemePictures,
            row["_id"].as_str().unwrap(),
            json!({"at":crate::functions::now_ms() - 25. * 3_600_000.}),
        );
    }
    w.ok(&w.owner, "appearance:remove", json!({"themeId":"linen"}));
    assert_eq!(files(&w), (1, 1));
    w.refused(&w.owner, "appearance:picture", json!({"file":old["file"]}));
    assert!(w.ok(&w.owner, "appearance:picture", json!({"file":used["file"]})).is_object());
}

#[test]
fn people_offer_themes_and_guests_and_agents_do_not() {
    let w = World::new("offers");
    let (bea, _) = w.join("bea");
    let (cal, member) = w.join("cal");
    w.patch(Table::Members, &member, json!({"role":"guest"}));
    let outsider = crate::functions::world::person("other");
    w.ok(&outsider, "users:ensure", json!({}));
    let offer = |theme: Value| json!({"workspaceId":w.ws,"value":theme});
    let offers = |who: &crate::Identity| w.ok(who, "appearance:offers", json!({"workspaceId":w.ws}));
    w.ok(&bea, "appearance:offer", offer(quilt("quilt")));
    assert_eq!(offers(&w.owner)[0]["theme"], quilt("quilt"));
    assert_eq!(offers(&w.owner)[0]["by"], offers(&bea)[0]["by"]);
    for who in [&cal, &outsider] {
        assert!(offers(who).is_null());
        w.refused(who, "appearance:offer", offer(quilt("other")));
        w.refused(who, "appearance:withdraw", json!({"workspaceId":w.ws,"themeId":"quilt"}));
    }
    // Only its maker can put a newer one in its place.
    let mut renamed = quilt("quilt");
    renamed["name"] = json!("Patchwork");
    w.refused(&w.owner, "appearance:offer", offer(renamed.clone()));
    w.ok(&bea, "appearance:offer", offer(renamed.clone()));
    assert_eq!(offers(&bea).as_array().unwrap().len(), 1);
    assert_eq!(offers(&bea)[0]["theme"], renamed);
    // What a person wrote freely never leaves their account.
    let mut styled = quilt("styled");
    styled["own"]["css"] = json!("* { display: none }");
    w.ok(&bea, "appearance:save", json!({"value":styled}));
    assert!(w.refused(&bea, "appearance:offer", offer(styled.clone())).contains("CSS"));
    let default = json!({"themeId":"styled","mode":"light","density":"regular","custom":styled});
    assert!(w
        .refused(&w.owner, "appearance:setWorkspace", json!({"workspaceId":w.ws,"value":default}))
        .contains("CSS"));
    // Another member cannot take it back. An owner can.
    let (dan, _) = w.join("dan");
    w.refused(&dan, "appearance:withdraw", json!({"workspaceId":w.ws,"themeId":"quilt"}));
    w.ok(&w.owner, "appearance:withdraw", json!({"workspaceId":w.ws,"themeId":"quilt"}));
    assert_eq!(offers(&bea), json!([]));
    for n in 0..MAX_OFFERS {
        w.ok(&bea, "appearance:offer", offer(quilt(&format!("theme-{n}"))));
    }
    assert!(w.refused(&bea, "appearance:offer", offer(quilt("one-more"))).contains("40"));
}

#[test]
fn personal_choice_follows_the_user_across_workspaces_and_never_changes_the_default() {
    let w = World::new("appearance");
    let (bea, member) = w.join("bea");
    let get = json!({"workspaceId":w.ws});
    let dark = json!({"themeId":"dark","mode":"dark","density":"comfortable"});
    let default = json!({"workspaceId":w.ws,"value":dark});
    w.refused(&bea, "appearance:setWorkspace", default.clone());
    w.ok(&w.owner, "appearance:setWorkspace", default.clone());
    assert_eq!(w.ok(&bea, "appearance:get", get.clone()), json!({"workspace":dark,"personal":null,"canSave":true}));
    let own = json!({"themeId":"linen","mode":"light","density":"compact","custom":legacy()});
    w.ok(&bea, "appearance:setPersonal", json!({"value":own}));
    let saved = w.ok(&bea, "appearance:get", get.clone());
    assert_eq!(saved["personal"]["custom"], linen());
    assert_eq!(saved["workspace"], dark);
    let other = w.ok(&bea, "workspaces:create", json!({"name":"Other"}));
    let second = w.ok(&bea, "appearance:get", json!({"workspaceId":other}));
    assert_eq!(second["personal"], saved["personal"]);
    assert!(second["workspace"].is_null());
    assert!(w.ok(&w.owner, "appearance:get", json!({"workspaceId":other})).is_null());
    assert!(w.ok(&w.owner, "appearance:get", get.clone())["personal"].is_null());
    w.patch(Table::Members, &member, json!({"role":"admin"}));
    w.ok(&bea, "appearance:setWorkspace", json!({"workspaceId":w.ws,"value":null}));
    w.ok(&bea, "appearance:setPersonal", json!({"value":null}));
    assert_eq!(w.ok(&bea, "appearance:get", get), json!({"personal":null,"workspace":null,"canSave":true}));
}

#[test]
fn a_library_is_private_even_when_two_people_use_the_same_id() {
    let w = World::new("private-themes");
    let (bea, _) = w.join("bea");
    w.ok(&w.owner, "appearance:save", json!({"value":legacy()}));
    assert_eq!(w.ok(&bea, "appearance:list", json!({})), json!([]));
    let user = w.ok(&w.owner, "users:me", json!({}))["_id"].clone();
    w.refused(&bea, "appearance:list", json!({"userId":user}));
    let mut custom = linen();
    custom["name"] = json!("My linen");
    w.ok(&bea, "appearance:save", json!({"value":custom}));
    w.ok(&bea, "appearance:save", json!({"value":custom}));
    assert_eq!(w.ok(&bea, "appearance:list", json!({})), json!([custom]));
    w.ok(&bea, "appearance:remove", json!({"themeId":"linen"}));
    assert_eq!(w.ok(&bea, "appearance:list", json!({})), json!([]));
    assert_eq!(w.ok(&w.owner, "appearance:list", json!({})), json!([linen()]));
}

#[test]
fn invalid_and_oversize_themes_are_refused_on_every_write() {
    let w = World::new("invalid-theme");
    for name in ["".to_owned(), "x".repeat(16385)] {
        let mut theme = linen();
        theme["name"] = json!(name);
        let error = w.refused(&w.owner, "appearance:save", json!({"value":theme}));
        if !name.is_empty() {
            assert!(error.contains("16 KiB"));
        }
        let value = json!({"themeId":"linen","mode":"light","density":"regular","custom":theme});
        w.refused(&w.owner, "appearance:setPersonal", json!({"value":value}));
        w.refused(&w.owner, "appearance:setWorkspace", json!({"workspaceId":w.ws,"value":value}));
    }
    for value in [
        json!({"themeId":"dark","mode":"bad","density":"regular"}),
        json!({"themeId":"dark","mode":"dark","density":"dense"}),
        json!({"themeId":"dark","mode":"dark","density":"regular","custom":linen()}),
    ] {
        w.refused(&w.owner, "appearance:setPersonal", json!({"value":value}));
    }
    assert_eq!(w.ok(&w.owner, "appearance:list", json!({})), json!([]));
}

#[test]
fn motion_is_checked_on_preferences_too() {
    let w = World::new("motion");
    let mut value = json!({"themeId":"light","mode":"system","density":"regular",
        "motion":{"tempo":1.15,"distance":1.25,"still":false}});
    w.ok(&w.owner, "appearance:setPersonal", json!({"value":value}));
    assert_eq!(w.ok(&w.owner, "appearance:get", json!({"workspaceId":w.ws}))["personal"], value);
    value["motion"]["tempo"] = json!(1.6);
    w.refused(&w.owner, "appearance:setPersonal", json!({"value":value}));
    w.refused(&w.owner, "appearance:setWorkspace", json!({"workspaceId":w.ws,"value":value}));
}

#[test]
fn art_can_be_turned_up_or_down_on_any_theme() {
    let w = World::new("art");
    let choice = |art: Value| json!({"value":{"themeId":"mixed","mode":"mixed","density":"regular","art":art}});
    for art in [json!({"print":"full"}), json!({"colours":"off"}), json!({"print":"off","colours":"quiet"}), json!({})]
    {
        w.ok(&w.owner, "appearance:setPersonal", choice(art.clone()));
        assert_eq!(w.ok(&w.owner, "appearance:get", json!({"workspaceId":w.ws}))["personal"]["art"], art);
    }
    for art in [json!({"print":"loud"}), json!({"drawing":"krnl"}), json!(null), json!("quiet")] {
        w.refused(&w.owner, "appearance:setPersonal", choice(art));
    }
}

#[test]
fn deleting_a_workspace_leaves_the_library_for_account_deletion() {
    use crate::functions::purge::{purge, Options, Root, RootKind};
    let w = World::new("purge-appearance");
    let user = w.ok(&w.owner, "users:me", json!({}))["_id"].as_str().unwrap().to_owned();
    let value = json!({"themeId":"dark","mode":"dark","density":"regular"});
    w.ok(&w.owner, "appearance:setPersonal", json!({"value":value}));
    w.ok(&w.owner, "appearance:save", json!({"value":linen()}));
    w.ok(&w.owner, "appearance:setWorkspace", json!({"workspaceId":w.ws,"value":value}));
    w.ok(&w.owner, "appearance:offer", json!({"workspaceId":w.ws,"value":linen()}));
    add(&w, &w.owner, 1);
    w.app
        .store
        .write(|tx| {
            purge(tx, &Root { kind: RootKind::Workspace, id: w.ws.clone() }, Options::default())?;
            assert_eq!(tx.count(Table::WorkspaceAppearance, &[])?, 0);
            assert_eq!(tx.count(Table::AppearancePreferences, &[])?, 1);
            assert_eq!(tx.count(Table::SavedThemes, &[])?, 1);
            assert_eq!(tx.count(Table::WorkspaceThemes, &[])?, 0);
            assert_eq!((tx.count(Table::ThemePictures, &[])?, tx.count(Table::Storage, &[])?), (0, 0));
            crate::functions::account_deletion::purge_account(tx, user.clone())?;
            assert_eq!(tx.count(Table::AppearancePreferences, &[])?, 0);
            assert_eq!(tx.count(Table::SavedThemes, &[])?, 0);
            Ok(())
        })
        .unwrap();
}
