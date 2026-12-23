//! A standalone WorkOS home has its own grant and device key. The web view sees neither.

use super::*;
use futures_util::FutureExt;
use krnl_api::cloud_device::{
    self,
    client::{Client, DeviceKey},
};

const MAX_CLOCK_CORRECTION_SECS: u64 = 10 * 60;

impl RemoteHomes {
    async fn body_proof(&self, origin: &Url) -> Result<bool, Probe> {
        // Saved grants can be used before the first probe after a restart.
        let cached = self.body_proofs.lock().unwrap().get(&origin_of(origin)).copied();
        if let Some(enabled) = cached {
            return Ok(enabled);
        }
        let health = self.health(origin).await?;
        if health.home_auth.as_deref() != Some("workos") {
            return Err(Probe::fail("server", "This server does not offer browser sign-in."));
        }
        Ok(health.device_proof.as_deref() == Some("v2"))
    }

    pub(super) async fn sign_in(
        &self,
        auth_ref: &str,
        address: &str,
        device: &str,
        open: impl FnOnce(&Url) -> bool,
    ) -> Result<String, String> {
        self.sign_in_on(auth_ref, address, device, 0, Duration::from_secs(600), open).await
    }

    pub(super) async fn sign_in_on(
        &self,
        auth_ref: &str,
        address: &str,
        device: &str,
        port: u16,
        wait: Duration,
        open: impl FnOnce(&Url) -> bool,
    ) -> Result<String, String> {
        check_auth_ref(auth_ref)?;
        let origin = endpoint(address)?;
        let generation = self.generation(&format!("ref:{auth_ref}"));
        let cancel = Arc::new(Notify::new());
        if let Some(old) = self.signing_in.lock().unwrap().replace(cancel.clone()) {
            old.notify_one();
        }
        let result = async {
            let probe = tokio::select! {
                biased;
                () = cancel.notified() => return Err("Sign-in cancelled.".into()),
                probe = self.probe(address, None, None) => probe,
            };
            if !probe.ok {
                return Err(probe.message);
            }
            if probe.home_auth.as_deref() != Some("workos") {
                return Err("This server does not offer browser sign-in.".into());
            }
            let client = Client::new(origin.as_str())
                .map_err(|_| "Check the server address.")?
                .with_body_proof(self.body_proof(&origin).await.map_err(|e| e.message)?);
            let key = DeviceKey::generate().map_err(|_| "Could not make a device key.")?;
            let mut pending = client
                .begin_on(device, port)
                .await
                .map_err(|_| "Could not listen for your browser on this computer. Try again.")?;
            pending.authorize_url.query_pairs_mut().append_pair("device_key", &key.public());
            // Cancel may have arrived while we made the key or reserved the port.
            if cancel.notified().now_or_never().is_some() {
                return Err("Sign-in cancelled.".into());
            }
            if !open(&pending.authorize_url) {
                return Err("KRNL OS could not open your browser.".into());
            }
            let signed = tokio::select! {
                biased;
                () = cancel.notified() => return Err("Sign-in cancelled.".into()),
                signed = client.finish_home(pending, &key, wait) =>
                    signed.map_err(|_| "Sign-in did not finish. Try again in your browser.")?,
            };
            let record = Record {
                endpoint: origin_of(&origin),
                token: signed.grant,
                cloud: None,
                key: Some(B64.encode(key.pkcs8())),
            };
            let lock = self.record_lock(auth_ref);
            let _held = lock.lock().await;
            // Sign-out in another window may have overtaken the browser.
            let save = async {
                if self.generation(&format!("ref:{auth_ref}")) != generation {
                    return Err("Sign-in cancelled.".to_owned());
                }
                let previous = self.saved(auth_ref).await?;
                if previous.as_ref().is_some_and(|(saved, _)| origin_of(saved) != origin_of(&origin)) {
                    return Err("This sign-in name is already used for another address.".to_owned());
                }
                let text = serde_json::to_string(&record).map_err(|e| e.to_string())?;
                let name = auth_ref.to_owned();
                self.blocking(move |k| k.save(&name, &text)).await??;
                Ok(previous)
            }
            .await;
            match save {
                Err(error) => {
                    if self.sign_outs.queue(&origin, &record.token, &key).await.is_err() {
                        // The keychain may be the reason saving the new home failed.
                        let _ = client.sign_out(&record.token, &key).await;
                    }
                    Err(error)
                }
                Ok(previous) => {
                    self.close_home(auth_ref);
                    if let Some((_, Cred::Workos(grant, old))) = previous {
                        if self.sign_outs.queue(&origin, &grant, &old).await.is_err() {
                            let _ = client.sign_out(&grant, &old).await;
                        }
                    }
                    Ok(signed.email)
                }
            }
        }
        .await;
        let mut current = self.signing_in.lock().unwrap();
        if current.as_ref().is_some_and(|v| Arc::ptr_eq(v, &cancel)) {
            *current = None;
        }
        result
    }

    /// A proof covers the method and the whole path including any query. Only a signed
    /// request refused for clock skew is retried, once, before the route ran.
    pub(super) async fn send(
        &self,
        request: reqwest::RequestBuilder,
        cred: Option<&Cred>,
    ) -> Result<reqwest::Response, Probe> {
        let Some(Cred::Workos(grant, key)) = cred else {
            return request.send().await.map_err(|e| failure(&e));
        };
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs() as i64);
        self.send_signed_at(request, grant, key, now).await
    }

    pub(super) async fn send_signed_at(
        &self,
        request: reqwest::RequestBuilder,
        grant: &str,
        key: &DeviceKey,
        now: i64,
    ) -> Result<reqwest::Response, Probe> {
        let request = request.build().map_err(|e| failure(&e))?;
        let url = request.url();
        let v2 = self.body_proof(url).await?;
        let target = &url[url::Position::BeforePath..url::Position::AfterQuery];
        let send = |at: i64| {
            let failed = || Probe::fail("server", "Could not sign this request.");
            let mut signed = request.try_clone().ok_or_else(failed)?;
            let method = signed.method().as_str();
            let proof = if v2 {
                let bytes = match signed.body() {
                    None => &[][..],
                    Some(body) => body.as_bytes().ok_or_else(failed)?,
                };
                key.body_proof_at(method, target, grant, at, bytes)
            } else {
                key.proof_at(method, target, grant, at)
            }
            .map_err(|_| failed())?;
            signed.headers_mut().insert(cloud_device::PROOF_HEADER, proof.parse().map_err(|_| failed())?);
            Ok::<_, Probe>(self.http.execute(signed))
        };
        let answer = send(now)?.await.map_err(|e| failure(&e))?;
        if answer.status() == reqwest::StatusCode::UNAUTHORIZED {
            if let Some(clock) = answer.headers().get(cloud_device::CLOCK_HEADER) {
                let check_clock = || Probe::fail("server", "Check the clock on this computer and try again.");
                let at = clock
                    .to_str()
                    .ok()
                    .and_then(|v| v.parse().ok())
                    .filter(|at| now.abs_diff(*at) <= MAX_CLOCK_CORRECTION_SECS)
                    .ok_or_else(check_clock)?;
                let retried = send(at)?.await.map_err(|e| failure(&e))?;
                if retried.headers().contains_key(cloud_device::CLOCK_HEADER) {
                    return Err(check_clock());
                }
                return Ok(retried);
            }
        }
        Ok(answer)
    }
}
