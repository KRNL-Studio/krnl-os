//! hub/convex/lib/devmodePass.ts: configured ES256 keys, pass minting and issuer.
use crate::functions::js::{js_trim, truthy};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use p256::{elliptic_curve::sec1::ToEncodedPoint, SecretKey};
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
// TS: hub/convex/lib/devmodePass.ts:27 (devmodeKeys)
pub(super) fn devmode_keys(raw: Option<&str>) -> Result<Option<DevmodeKeys>, DevmodeKeysError> {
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
    let point = secret.public_key().to_encoded_point(false);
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

/// TS: lib/devmodePass.ts:15. The app's verifier refuses any longer lifetime.
const PASS_SECONDS: i64 = 300;

/// Private per-App fixtures: tests never read or mutate process-wide signing configuration.
#[cfg(test)]
#[derive(Default)]
pub(crate) struct TestConfig {
    pub keys: Option<String>,
    pub public_url: Option<String>,
    pub frame_now: Option<f64>,
}

// Reuse signing's existing native ATLAS_DEVMODE_KEYS semantics for all three callers.
pub(in crate::functions) fn configured_keys(app: &crate::App) -> Result<Option<DevmodeKeys>, DevmodeKeysError> {
    #[cfg(test)]
    let raw = app.devmode_config.keys.clone();
    #[cfg(not(test))]
    let raw = {
        let _ = app;
        std::env::var("ATLAS_DEVMODE_KEYS").ok()
    };
    devmode_keys(raw.as_deref())
}

// TS: hub/convex/lib/devmodePass.ts:90 (passIssuer). A configured URL wins, even if unusable.
pub(in crate::functions) fn pass_issuer(app: &crate::App, request_url: &str) -> Result<String, url::ParseError> {
    #[cfg(test)]
    let configured = app.devmode_config.public_url.clone();
    #[cfg(not(test))]
    let configured = {
        let _ = app;
        std::env::var("ATLAS_PUBLIC_URL").ok()
    };
    Ok(url::Url::parse(configured.as_deref().unwrap_or(request_url))?.origin().ascii_serialization())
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
