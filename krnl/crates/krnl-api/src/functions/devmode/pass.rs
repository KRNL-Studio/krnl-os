//! hub/convex/lib/devmodePass.ts: configured ES256 keys, pass minting and issuer. Callers read
//! ATLAS_DEVMODE_KEYS and ATLAS_PUBLIC_URL and hand them in, as the TS reads `process.env` at each call.
use crate::functions::js::{js_trim, truthy};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use p256::{elliptic_curve::sec1::ToSec1Point, SecretKey};
use serde_json::{json, Value};

#[derive(Clone, Debug, PartialEq)]
pub(in crate::functions) struct DevmodeKeysError(pub String);
impl std::fmt::Display for DevmodeKeysError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}
impl std::error::Error for DevmodeKeysError {}
#[derive(Clone)]
pub(in crate::functions) struct DevmodeKeys {
    pub signing: (String, SecretKey),
    pub jwks: Value,
}
// TS: hub/convex/lib/devmodePass.ts:27 (devmodeKeys), given ATLAS_DEVMODE_KEYS as `raw`.
pub(in crate::functions) fn devmode_keys(raw: Option<&str>) -> Result<Option<DevmodeKeys>, DevmodeKeysError> {
    let Some(raw) = raw.filter(|s| !js_trim(s).is_empty()) else { return Ok(None) };
    type Parsed = Result<Option<DevmodeKeys>, DevmodeKeysError>;
    static CACHE: std::sync::OnceLock<std::sync::Mutex<Option<(String, Parsed)>>> = std::sync::OnceLock::new();
    let mut cache = CACHE.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner());
    if let Some((kept, keys)) = &*cache {
        if kept == raw {
            return keys.clone();
        }
    }
    let keys = parse_keys(raw);
    *cache = Some((raw.into(), keys.clone()));
    keys
}
fn parse_keys(raw: &str) -> Result<Option<DevmodeKeys>, DevmodeKeysError> {
    let parsed: Value =
        serde_json::from_str(raw).map_err(|_| DevmodeKeysError("ATLAS_DEVMODE_KEYS is not JSON".into()))?;
    let list = parsed
        .as_array()
        .or_else(|| parsed.get("keys").and_then(Value::as_array))
        .cloned()
        .unwrap_or_else(|| vec![parsed]);
    if list.is_empty() {
        return Err(DevmodeKeysError("ATLAS_DEVMODE_KEYS has no keys".into()));
    }
    let mut kids = std::collections::HashSet::new();
    let mut published = Vec::new();
    for (i, k) in list.iter().enumerate() {
        if k["kty"] != "EC" || k["crv"] != "P-256" || !["x", "y", "d"].iter().all(|f| truthy(k.get(*f))) {
            return Err(DevmodeKeysError(format!(
                "ATLAS_DEVMODE_KEYS key {} is not an ES256 (P-256) private key",
                i + 1
            )));
        }
        let kid = k["kid"]
            .as_str()
            .filter(|s| !js_trim(s).is_empty())
            .ok_or_else(|| DevmodeKeysError(format!("ATLAS_DEVMODE_KEYS key {} has no kid", i + 1)))?;
        if !kids.insert(kid) {
            return Err(DevmodeKeysError(format!("ATLAS_DEVMODE_KEYS has two keys named {kid}")));
        }
        published.push(json!({"kty":"EC","crv":"P-256","x":k["x"],"y":k["y"],"kid":kid,"alg":"ES256","use":"sig"}));
    }
    let invalid = || DevmodeKeysError("Invalid keyData".into());
    let decode = |f: &str| {
        URL_SAFE_NO_PAD.decode(list[0][f].as_str().ok_or_else(invalid)?.trim_end_matches('=')).map_err(|_| invalid())
    };
    let d = decode("d")?;
    if d.len() != 32 {
        return Err(invalid());
    }
    let secret = SecretKey::from_slice(&d).map_err(|_| invalid())?;
    let point = secret.public_key().to_sec1_point(false);
    if point.x().map(|x| x.as_slice()) != Some(decode("x")?.as_slice())
        || point.y().map(|y| y.as_slice()) != Some(decode("y")?.as_slice())
    {
        return Err(invalid());
    }
    Ok(Some(DevmodeKeys {
        signing: (list[0]["kid"].as_str().unwrap().into(), secret),
        jwks: json!({"keys":published}),
    }))
}

/// Where a local core keeps its own key set: the profile's `meta` table, in its encrypted database. It never
/// syncs, and a portable export leaves it out (`snapshot::strip_host_bindings`).
pub(crate) const LOCAL_KEYS: &str = "devmode_keys";

/// ATLAS_DEVMODE_KEYS when it holds anything. Once set, it is the key set, usable or not.
pub(in crate::functions) fn configured(raw: Option<String>) -> Option<String> {
    raw.filter(|s| !js_trim(s).is_empty())
}

/// A local core's own key set, read from its database, or made and kept the first time it is needed. A
/// desktop profile has nobody to set ATLAS_DEVMODE_KEYS, so it signs its passes with this one. A kept set that
/// no longer signs (damaged or edited by hand) is replaced, so the profile never stays without keys.
pub(in crate::functions) fn local_keys(store: &krnl_store::Store) -> anyhow::Result<String> {
    use krnl_store::rusqlite::{Connection, OptionalExtension};
    let kept = |conn: &Connection| {
        conn.query_row("select value from meta where key = ?1", [LOCAL_KEYS], |row| row.get::<_, String>(0)).optional()
    };
    if let Some(raw) = store.read(|r| Ok(kept(r.conn())?))?.filter(|raw| signs(Some(raw))) {
        return Ok(raw);
    }
    store.write(|w| {
        // Two first calls at once both get here: the first one's set stays.
        match kept(w.conn())? {
            Some(raw) if signs(Some(&raw)) => return Ok(raw),
            Some(_) => tracing::warn!("[devmode] this profile's dev mode key set was unusable, so it was replaced"),
            None => {}
        }
        let made = new_key_set();
        w.conn().execute("insert or replace into meta (key, value) values (?1, ?2)", [LOCAL_KEYS, &made])?;
        Ok(made)
    })
}

/// One new ES256 private key as a JWK set, in the shape ATLAS_DEVMODE_KEYS takes.
pub(in crate::functions) fn new_key_set() -> String {
    use rand::RngCore;
    let secret = loop {
        let mut d = [0u8; 32];
        rand::rngs::OsRng.fill_bytes(&mut d);
        // Almost any 32 bytes is a valid key; draw again on the rare value that is not.
        if let Ok(secret) = SecretKey::from_slice(&d) {
            break secret;
        }
    };
    let point = secret.public_key().to_sec1_point(false);
    let part = |bytes: Option<&[u8]>| URL_SAFE_NO_PAD.encode(bytes.unwrap_or_default());
    let mut id = [0u8; 6];
    rand::rngs::OsRng.fill_bytes(&mut id);
    json!({"keys":[{
        "kty":"EC","crv":"P-256",
        "x":part(point.x().map(|x| x.as_slice())),
        "y":part(point.y().map(|y| y.as_slice())),
        "d":URL_SAFE_NO_PAD.encode(secret.to_bytes()),
        "kid":format!("local-{}", hex::encode(id)),
        "alg":"ES256","use":"sig",
    }]})
    .to_string()
}

/// TS: lib/devmodePass.ts:13. The app's verifier refuses any longer lifetime.
const PASS_SECONDS: i64 = 300;

// TS: hub/convex/devmode.ts:110 signing: `!!keys?.jwks.keys.length`, an unusable set counting as none.
pub(in crate::functions) fn signs(raw: Option<&str>) -> bool {
    devmode_keys(raw).ok().flatten().is_some_and(|k| k.jwks["keys"].as_array().is_some_and(|keys| !keys.is_empty()))
}

// TS: hub/convex/lib/devmodePass.ts:90 (passIssuer), given ATLAS_PUBLIC_URL as `public_url`. A configured
// URL wins, even if unusable.
pub(in crate::functions) fn pass_issuer(
    public_url: Option<&str>,
    request_url: &str,
) -> Result<String, url::ParseError> {
    Ok(url::Url::parse(public_url.unwrap_or(request_url))?.origin().ascii_serialization())
}

// TS: hub/convex/lib/devmodePass.ts:74 (mintPass). JOSE ES256 signatures are fixed-width r || s, not DER.
pub(in crate::functions) fn mint_pass(
    keys: &DevmodeKeys,
    issuer: &str,
    audience: &str,
    member: &str,
    site: &str,
    now: f64,
) -> Value {
    use p256::ecdsa::{signature::Signer, Signature, SigningKey};
    let iat = (now / 1000.0).floor() as i64;
    let exp = iat + PASS_SECONDS;
    let jti = crate::storage::new_path();
    let header = json!({"alg":"ES256","kid":keys.signing.0,"typ":"JWT"});
    let claims =
        json!({"scope":"devmode","site":site,"iss":issuer,"aud":audience,"sub":member,"iat":iat,"exp":exp,"jti":jti});
    let input = format!(
        "{}.{}",
        URL_SAFE_NO_PAD.encode(krnl_mcp::js_text(&header)),
        URL_SAFE_NO_PAD.encode(krnl_mcp::js_text(&claims))
    );
    let signing = SigningKey::from(&keys.signing.1);
    let signature: Signature = signing.sign(input.as_bytes());
    json!({"token":format!("{input}.{}", URL_SAFE_NO_PAD.encode(signature.to_bytes())),"expiresAt":exp * 1000})
}
