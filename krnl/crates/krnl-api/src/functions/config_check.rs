//! What is wrong with a hosted core's configuration, for `/api/health?deep=1` (TS: hub/server/configCheck.ts).
//!
//! krnl-serve refuses to start without the settings it cannot run without (the database key, sign-in, file
//! storage). This lists the ones it starts without but then quietly works around: a value set but unusable, or
//! one half of a pair. Each problem is one plain sentence that names the variable and what to do, and never
//! prints a value, since several are secrets.
//!
//! Ported from the TS check, with these left out:
//! - Variables only the TS backend reads (`ATLAS_DATABASE_URL`, Supabase, `WHAT_CHANGED_SECRET`).
//! - Asking each what changed? and what's true? origin whether it answers: health has a three second budget,
//!   and the origin is checked when a project links to it.
//! - The other "is not set" checks: krnl-serve refuses to start without what it needs. `ATLAS_PUBLIC_URL` is
//!   the one kept, as the core starts without it but then refuses remote MCP.
//! - `WHATS_TRUE_ENCRYPTION_KEY` unset while what's true? is in use: the core only opens links the TS
//!   backend sealed with it, so a core with none of those has no need of it.
//! - `WHAT_CHANGED_ENCRYPTION_KEY` unset in production: a hosted core seals and opens what changed? links with
//!   it (what_changed/lib.rs `key`), but whether a deployment keeps those links is the owner's choice (D4 in
//!   docs/cutover.md). Only a value set but unusable is named.
//!
//! A local core (the desktop) has none of these settings, so it lists nothing (krnl/DECISIONS.md, 21 Nov 2026,
//! "desktop health checks the local store").

use super::js::js_trim;
use super::what_changed;
use super::whats_true;

type Env<'a> = &'a dyn Fn(&str) -> Option<String>;

/// The TS key's length check: `Buffer.from(value, 'base64').length !== 32`.
const KEY_BYTES: usize = 32;
/// TS: lib/whatChanged.ts:81 MIN_SECRET_BYTES.
const MIN_SECRET_BYTES: usize = 32;

/// what's true? is optional: nothing about it is asked for until a deployment sets one of these.
/// TS: hub/server/configCheck.ts:63 WHATS_TRUE_VARIABLES.
const WHATS_TRUE_VARIABLES: [&str; 4] =
    ["WHATS_TRUE_ORIGIN", "WHATS_TRUE_SECRET", "WHATS_TRUE_ORIGINS", "WHATS_TRUE_ENCRYPTION_KEY"];

/// What is wrong with this configuration, in the order the TS lists it. Empty when it is ready, and always
/// empty on a local core.
pub(crate) fn problems(hosted: bool, env: Env<'_>) -> Vec<String> {
    if !hosted {
        return Vec::new();
    }
    let get = |name: &str| env(name).map(|v| js_trim(&v).to_owned()).filter(|v| !v.is_empty());
    let mut problems = Vec::new();

    // TS: configCheck.ts:91-95. Remote MCP takes its address from this alone (mcp_config.rs), and refuses
    // every client without it.
    match get("ATLAS_PUBLIC_URL") {
        None => problems.push(
            "ATLAS_PUBLIC_URL is not set. It is for the address KRNL OS is served at, such as https://os.krnl.studio."
                .to_owned(),
        ),
        Some(url) if !is_https_address(&url) => {
            problems.push("ATLAS_PUBLIC_URL must be an https address, such as https://os.krnl.studio.".to_owned())
        }
        Some(_) => {}
    }
    // TS: configCheck.ts:96-99, for each app in its order. The raw value, as Buffer reads it.
    for name in ["WHAT_CHANGED_ENCRYPTION_KEY", "WHATS_TRUE_ENCRYPTION_KEY"] {
        if env(name)
            .filter(|v| !js_trim(v).is_empty())
            .is_some_and(|raw| whats_true::decode_node_base64(&raw).map_or(true, |key| key.len() != KEY_BYTES))
        {
            problems.push(format!("{name} is not 32 bytes in base64. Make one with: openssl rand -base64 32"));
        }
    }
    problems.extend(devmode_problems(env("ATLAS_DEVMODE_KEYS")));

    // TS: configCheck.ts:101-105, without asking each origin whether it answers.
    problems.extend(origin_problems(
        "WHAT_CHANGED_ORIGINS",
        "https://changes.example.com",
        what_changed::approved_origins(get("WHAT_CHANGED_ORIGINS").as_deref()),
    ));
    let whats_true = WHATS_TRUE_VARIABLES.iter().any(|name| get(name).is_some());
    if whats_true {
        problems.extend(origin_problems(
            "WHATS_TRUE_ORIGINS",
            "https://true.example.com",
            whats_true::approved_origins(get("WHATS_TRUE_ORIGINS").as_deref()),
        ));
    }
    problems.extend(hand_off_problems(&get));
    problems
}

/// TS: configCheck.ts:163-178 devmodeProblems. Dev mode signs passes with these keys. Without one, the published
/// key set is empty and every app's dev mode refuses its passes.
fn devmode_problems(raw: Option<String>) -> Option<String> {
    const FIX: &str = "Dev mode cannot sign anyone in. See \"The keys\" in docs/devmode.md.";
    match super::devmode::pass::devmode_keys(raw.as_deref()) {
        Ok(Some(_)) => None,
        Ok(None) => Some(format!("ATLAS_DEVMODE_KEYS is not set, so the published key set is empty. {FIX}")),
        // The key could not be loaded: the TS names no reason, as importJWK's is not one of its own. Never the
        // value, which is a private key.
        Err(why) if why.0 == "Invalid keyData" => {
            Some(format!("ATLAS_DEVMODE_KEYS cannot be used (its first key could not be loaded). {FIX}"))
        }
        Err(why) => Some(format!("{why}. {FIX}")),
    }
}

/// TS: configCheck.ts:181-196 originProblems: every origin a project may link to has to be an https origin.
fn origin_problems(list: &str, another: &str, origins: Vec<String>) -> Vec<String> {
    origins
        .into_iter()
        .filter(|origin| !whats_true::is_https_origin(origin))
        .map(|origin| {
            format!(
                "{list} has \"{origin}\", which is not an https origin such as {another}. It will never be approved."
            )
        })
        .collect()
}

/// TS: configCheck.ts:121-148 handOffProblems, for what's true?. The core checks what's true?'s events with
/// WHATS_TRUE_SECRET (whats_true/events.rs), and only once WHATS_TRUE_ORIGIN is set too. One without the
/// other, or a secret too short to use, leaves the events refused with nothing saying why.
fn hand_off_problems(get: &dyn Fn(&str) -> Option<String>) -> Vec<String> {
    const STOPPED: &str = "what's true? cannot tell KRNL OS when a doc goes stale";
    let (origin, listed) = (get("WHATS_TRUE_ORIGIN"), get("WHATS_TRUE_SECRET"));
    let (origin, listed) = match (origin, listed) {
        (None, None) => return Vec::new(),
        (None, Some(_)) => {
            return vec![format!(
                "WHATS_TRUE_SECRET is set but WHATS_TRUE_ORIGIN is not. Set both, or neither, or {STOPPED}."
            )]
        }
        (Some(_), None) => {
            return vec![format!(
                "WHATS_TRUE_ORIGIN is set but WHATS_TRUE_SECRET is not. Set both, or neither, or {STOPPED}."
            )]
        }
        (Some(origin), Some(listed)) => (origin, listed),
    };
    let mut problems = Vec::new();
    if !whats_true::is_https_origin(&origin) {
        problems.push(format!(
            "WHATS_TRUE_ORIGIN is not an https origin such as {} (no path, and no slash on the end).",
            whats_true::DEFAULT_WHATS_TRUE_ORIGIN
        ));
    } else if !whats_true::approved_origins(get("WHATS_TRUE_ORIGINS").as_deref()).contains(&origin) {
        problems.push(
            "WHATS_TRUE_ORIGIN is not one of the approved what's true? origins. Add it to WHATS_TRUE_ORIGINS too."
                .to_owned(),
        );
    }
    let secrets: Vec<&str> = listed.split(',').map(js_trim).filter(|s| !s.is_empty()).collect();
    if secrets.is_empty() {
        problems.push("WHATS_TRUE_SECRET has no secret in it. Make one with: openssl rand -hex 32".to_owned());
    }
    for (i, secret) in secrets.iter().enumerate() {
        if secret.len() < MIN_SECRET_BYTES {
            let which = if secrets.len() > 1 { format!(" (the {} one)", ordinal(i + 1)) } else { String::new() };
            problems.push(format!(
                "WHATS_TRUE_SECRET{which} is shorter than 32 bytes, so anyone could guess it and send events as \
                 what's true?. Make one with: openssl rand -hex 32"
            ));
        }
    }
    problems
}

/// A usable ATLAS_DEVMODE_KEYS value, for tests outside this module.
#[cfg(test)]
pub(crate) fn tests_key_set() -> String {
    super::devmode::pass::new_key_set()
}

fn ordinal(n: usize) -> String {
    match n {
        1 => "first".into(),
        2 => "second".into(),
        3 => "third".into(),
        n => format!("number {n}"),
    }
}

/// TS: configCheck.ts:213-219 isHttpsAddress.
fn is_https_address(value: &str) -> bool {
    url::Url::parse(js_trim(value)).is_ok_and(|url| url.scheme() == "https")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    /// A P-256 key set in the shape ATLAS_DEVMODE_KEYS takes, made fresh for each test.
    fn keys() -> String {
        super::super::devmode::pass::new_key_set()
    }

    fn check(hosted: bool, vars: &[(&str, &str)]) -> Vec<String> {
        let vars: HashMap<String, String> = vars.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
        problems(hosted, &move |name| vars.get(name).cloned())
    }

    /// A hosted core with its dev mode keys and public address, and `vars` over them.
    fn hosted(vars: &[(&str, &str)]) -> Vec<String> {
        let keys = keys();
        let mut all = vec![("ATLAS_DEVMODE_KEYS", keys.as_str()), ("ATLAS_PUBLIC_URL", "https://os.krnl.studio")];
        all.extend_from_slice(vars);
        check(true, &all)
    }

    const SECRET: &str = "0123456789abcdef0123456789abcdef";

    #[test]
    fn a_local_core_lists_nothing_whatever_is_set() {
        assert!(check(false, &[]).is_empty());
        assert!(check(false, &[("ATLAS_PUBLIC_URL", "http://x"), ("WHATS_TRUE_SECRET", "short")]).is_empty());
    }

    #[test]
    fn a_hosted_core_with_dev_mode_keys_and_its_address_is_ready() {
        assert_eq!(hosted(&[]), Vec::<String>::new());
    }

    // TS: hub/server/configCheck.test.ts, dev mode keys.
    #[test]
    fn dev_mode_keys_are_needed_on_a_hosted_core_and_never_printed() {
        assert_eq!(
            check(true, &[("ATLAS_PUBLIC_URL", "https://os.krnl.studio")]),
            ["ATLAS_DEVMODE_KEYS is not set, so the published key set is empty. Dev mode cannot sign anyone in. \
              See \"The keys\" in docs/devmode.md."]
        );
        let said = check(true, &[("ATLAS_PUBLIC_URL", "https://os.krnl.studio"), ("ATLAS_DEVMODE_KEYS", "{not json")]);
        assert_eq!(
            said,
            ["ATLAS_DEVMODE_KEYS is not JSON. Dev mode cannot sign anyone in. See \"The keys\" in docs/devmode.md."]
        );
        let broken = keys().replacen("\"d\":\"", "\"d\":\"AAAA", 1);
        assert_eq!(
            check(true, &[("ATLAS_PUBLIC_URL", "https://os.krnl.studio"), ("ATLAS_DEVMODE_KEYS", &broken)]),
            ["ATLAS_DEVMODE_KEYS cannot be used (its first key could not be loaded). Dev mode cannot sign anyone in. \
              See \"The keys\" in docs/devmode.md."]
        );
    }

    #[test]
    fn the_public_address_must_be_https() {
        assert_eq!(
            hosted(&[("ATLAS_PUBLIC_URL", "http://os.krnl.studio")]),
            ["ATLAS_PUBLIC_URL must be an https address, such as https://os.krnl.studio."]
        );
        assert_eq!(hosted(&[("ATLAS_PUBLIC_URL", "not a url")]).len(), 1);
    }

    #[test]
    fn a_hosted_core_without_its_public_address_is_named() {
        let set = "ATLAS_PUBLIC_URL is not set. It is for the address KRNL OS is served at, such as \
                   https://os.krnl.studio.";
        assert_eq!(hosted(&[("ATLAS_PUBLIC_URL", "  ")]), [set]);
        assert_eq!(hosted(&[("ATLAS_PUBLIC_URL", "")]), [set]);
        let keys = keys();
        assert_eq!(check(true, &[("ATLAS_DEVMODE_KEYS", &keys)]), [set]);
    }

    #[test]
    fn the_whats_true_key_must_be_32_bytes() {
        let good = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";
        assert!(hosted(&[("WHATS_TRUE_ENCRYPTION_KEY", good)]).is_empty());
        assert_eq!(
            hosted(&[("WHATS_TRUE_ENCRYPTION_KEY", "AAEC")]),
            ["WHATS_TRUE_ENCRYPTION_KEY is not 32 bytes in base64. Make one with: openssl rand -base64 32"]
        );
    }

    // Work package 5: a hosted core seals what changed? links with this key, so one it cannot use is named,
    // before the what's true? key as the TS lists them.
    #[test]
    fn the_what_changed_key_must_be_32_bytes() {
        let good = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";
        assert!(hosted(&[("WHAT_CHANGED_ENCRYPTION_KEY", good)]).is_empty());
        let pasted = format!("{good}\n");
        assert!(hosted(&[("WHAT_CHANGED_ENCRYPTION_KEY", pasted.as_str())]).is_empty());
        assert!(hosted(&[("WHAT_CHANGED_ENCRYPTION_KEY", " ")]).is_empty());
        assert_eq!(
            hosted(&[("WHAT_CHANGED_ENCRYPTION_KEY", "AAEC"), ("WHATS_TRUE_ENCRYPTION_KEY", "AAEC")]),
            [
                "WHAT_CHANGED_ENCRYPTION_KEY is not 32 bytes in base64. Make one with: openssl rand -base64 32",
                "WHATS_TRUE_ENCRYPTION_KEY is not 32 bytes in base64. Make one with: openssl rand -base64 32",
            ]
        );
        assert!(check(false, &[("WHAT_CHANGED_ENCRYPTION_KEY", "AAEC")]).is_empty());
    }

    #[test]
    fn a_linkable_origin_that_is_not_https_is_named() {
        assert_eq!(
            hosted(&[("WHAT_CHANGED_ORIGINS", "https://a.example.com, http://b.example.com")]),
            ["WHAT_CHANGED_ORIGINS has \"http://b.example.com\", which is not an https origin such as \
              https://changes.example.com. It will never be approved."]
        );
        // what's true?'s list is read only once it is in use, as the TS does.
        assert_eq!(
            hosted(&[("WHATS_TRUE_ORIGINS", "https://true.example.com/path")]),
            ["WHATS_TRUE_ORIGINS has \"https://true.example.com/path\", which is not an https origin such as \
              https://true.example.com. It will never be approved."]
        );
    }

    #[test]
    fn whats_true_origin_and_secret_go_together() {
        let stop = "Set both, or neither, or what's true? cannot tell KRNL OS when a doc goes stale.";
        assert_eq!(
            hosted(&[("WHATS_TRUE_SECRET", SECRET)]),
            [format!("WHATS_TRUE_SECRET is set but WHATS_TRUE_ORIGIN is not. {stop}")]
        );
        assert_eq!(
            hosted(&[("WHATS_TRUE_ORIGIN", "https://true.krnl.studio")]),
            [format!("WHATS_TRUE_ORIGIN is set but WHATS_TRUE_SECRET is not. {stop}")]
        );
        assert!(hosted(&[("WHATS_TRUE_ORIGIN", "https://true.krnl.studio"), ("WHATS_TRUE_SECRET", SECRET)]).is_empty());
    }

    #[test]
    fn whats_true_origin_must_be_an_approved_https_origin() {
        assert_eq!(
            hosted(&[("WHATS_TRUE_ORIGIN", "https://true.krnl.studio/"), ("WHATS_TRUE_SECRET", SECRET)]),
            ["WHATS_TRUE_ORIGIN is not an https origin such as https://true.krnl.studio (no path, and no slash on \
              the end)."]
        );
        assert_eq!(
            hosted(&[("WHATS_TRUE_ORIGIN", "https://mine.example.com"), ("WHATS_TRUE_SECRET", SECRET)]),
            ["WHATS_TRUE_ORIGIN is not one of the approved what's true? origins. Add it to WHATS_TRUE_ORIGINS too."]
        );
        assert!(hosted(&[
            ("WHATS_TRUE_ORIGIN", "https://mine.example.com"),
            ("WHATS_TRUE_ORIGINS", "https://mine.example.com"),
            ("WHATS_TRUE_SECRET", SECRET),
        ])
        .is_empty());
    }

    #[test]
    fn each_short_secret_is_named_during_a_rotation() {
        let origin = ("WHATS_TRUE_ORIGIN", "https://true.krnl.studio");
        assert_eq!(
            hosted(&[origin, ("WHATS_TRUE_SECRET", "short")]),
            ["WHATS_TRUE_SECRET is shorter than 32 bytes, so anyone could guess it and send events as what's \
              true?. Make one with: openssl rand -hex 32"]
        );
        let said = hosted(&[origin, ("WHATS_TRUE_SECRET", &format!("{SECRET},short"))]);
        assert_eq!(said.len(), 1);
        assert!(said[0].starts_with("WHATS_TRUE_SECRET (the second one) is shorter"), "{said:?}");
        assert_eq!(
            hosted(&[origin, ("WHATS_TRUE_SECRET", " , ")]),
            ["WHATS_TRUE_SECRET has no secret in it. Make one with: openssl rand -hex 32"]
        );
    }
}
