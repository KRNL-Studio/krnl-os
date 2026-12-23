//! Claims (TS: atlas-runner.mjs claims). A claim's answer can be lost after the hub has won the
//! run for us. So each claim is sent with a nonce that is written to claims.json first, and when
//! the answer is lost the same nonce is sent again: the hub returns the same win with a fresh
//! token. The runner asks for launch authorisation before starting the command. If it dies before
//! authorisation, the hub's sweep can put the run back in the queue. Only one claim is in flight
//! at a time, so the file holds at most one.

use std::fs;
use std::io;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use super::api::Fence;
use super::{random_uuid, write_private, Claim, Runner};

const CLAIM_TRIES: u32 = 4;

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct ClaimFile<T> {
    id: T,
    nonce: T,
    at: u64,
}

// TS: atlas-runner.mjs forgetClaim
fn forget_claim(path: &Path) -> io::Result<()> {
    match fs::remove_file(path) {
        Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
        _ => Ok(()),
    }
}

impl Runner {
    /// TS: atlas-runner.mjs rememberClaim
    fn remember_claim(&self, id: &str, nonce: &str) -> io::Result<()> {
        let at = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis());
        let text = serde_json::to_vec(&ClaimFile { id, nonce, at: at as u64 })?;
        write_private(&self.claims_path, &text)
    }

    /// A claim left by a runner that stopped before its answer came back: that run is for the
    /// hub's sweep to release.
    pub(super) fn forget_leftover_claim(&self) -> io::Result<()> {
        let cfg = &self.hub.cfg;
        let legacy;
        let path = match fs::symlink_metadata(&self.claims_path) {
            Ok(_) => &self.claims_path,
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                legacy = cfg.path.with_file_name("claims.json");
                if legacy == cfg.path {
                    return Ok(());
                }
                match fs::symlink_metadata(&legacy) {
                    Ok(st) if st.is_file() => {}
                    Ok(_) => return Ok(()),
                    Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
                    Err(e) => return Err(e),
                }
                // A neighbouring config can also be called claims.json.
                let text = match fs::read(&legacy) {
                    Ok(text) => text,
                    Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
                    Err(e) => return Err(e),
                };
                if serde_json::from_slice::<ClaimFile<String>>(&text).is_err() {
                    return Ok(());
                }
                &legacy
            }
            Err(e) => return Err(e),
        };
        tracing::info!(
            "a claim was left unanswered when the runner last stopped; the hub releases the run if it never started"
        );
        forget_claim(path)
    }

    /// TS: atlas-runner.mjs claimRun. An answer that never came (no response, a dropped
    /// connection, a server error) is asked again with the same nonce, up to CLAIM_TRIES times. A
    /// refusal (other 4xx) is final, and is the error.
    pub async fn claim_run(&self, id: &str) -> anyhow::Result<Claim> {
        #[derive(Serialize)]
        struct Args<'a> {
            id: &'a str,
            device: &'a str,
            runner: &'a str,
            hold: bool,
            levels: bool,
            nonce: &'a str,
            authorize: bool,
            #[serde(rename = "authorityEpoch", skip_serializing_if = "Option::is_none")]
            authority_epoch: Option<u64>,
            #[serde(skip_serializing_if = "Option::is_none")]
            generation: Option<u64>,
            /// Have the run itself with the claim, as it is then.
            run: bool,
            answers: Vec<&'a str>,
        }
        let version = self.hub.claim_version(id);
        let nonce = random_uuid();
        self.remember_claim(id, &nonce)?;
        let args = Args {
            id,
            device: &self.hub.cfg.device,
            runner: &self.runner_id,
            hold: true,
            levels: true,
            nonce: &nonce,
            authorize: true,
            authority_epoch: version.map(|v| v.authority_epoch),
            generation: version.map(|v| v.generation),
            run: true,
            answers: self.hub.agents_with_a_preset(),
        };
        let mut tries = 1;
        let answer = loop {
            match self.hub.api("run_claim", &args).await {
                Ok(answer) => break Ok(answer),
                Err(e) if e.refused() || tries >= CLAIM_TRIES => break Err(e),
                Err(e) => {
                    tracing::debug!("claim of {id} not answered ({e}); asking again");
                    tokio::time::sleep(self.timing.claim_retry * tries).await;
                    tries += 1;
                }
            }
        };
        // TS: `finally { forgetClaim() }`, whose own failure is the one thrown.
        forget_claim(&self.claims_path)?;
        let answer = match answer {
            Err(e) if version.is_some() && e.status == Some(409) => return Ok(Claim::default()),
            other => other?,
        };
        let mut claim: Claim = serde_json::from_value(answer.clone())?;
        if let Some(version) = version.filter(|_| claim.won) {
            let fence: Fence = serde_json::from_value(answer["fence"].clone())?;
            anyhow::ensure!(
                fence.epoch == version.authority_epoch && fence.generation.checked_sub(1) == Some(version.generation),
                "shared claim returned an unexpected fence"
            );
            self.hub.keep_fence(nonce.clone(), fence);
        }
        claim.nonce = Some(nonce);
        Ok(claim)
    }
}
