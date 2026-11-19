//! Claims (TS: atlas-runner.mjs claims). A claim's answer can be lost after the hub has won the
//! run for us. So each claim is sent with a nonce that is written to claims.json first, and when
//! the answer is lost the same nonce is sent again: the hub returns the same win with a fresh
//! token, and the run starts once, from the answer that arrives. Only one claim is in flight at a
//! time, so the file holds at most one. A runner that dies in between leaves the run to the hub's
//! sweep (releaseUnstarted in convex/agentApi.ts): nothing had started, so nothing is lost by that.

use std::fs;
use std::io::{self, Write};
use std::os::unix::fs::OpenOptionsExt;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;

use super::{random_uuid, Claim, Runner};

const CLAIM_TRIES: u32 = 4;

impl Runner {
    /// TS: atlas-runner.mjs rememberClaim
    fn remember_claim(&self, id: &str, nonce: &str) -> io::Result<()> {
        let at = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis());
        let text = serde_json::json!({ "id": id, "nonce": nonce, "at": at as u64 }).to_string();
        let tmp = self.claims_path.with_file_name("claims.json.tmp");
        let mut f = fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(&tmp)?;
        f.write_all(text.as_bytes())?;
        f.sync_all()?;
        drop(f);
        fs::rename(&tmp, &self.claims_path)
    }

    /// TS: atlas-runner.mjs forgetClaim
    fn forget_claim(&self) -> io::Result<()> {
        match fs::remove_file(&self.claims_path) {
            Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
            _ => Ok(()),
        }
    }

    /// A claim left by a runner that stopped before its answer came back: that run is for the
    /// hub's sweep to release.
    pub(super) fn forget_leftover_claim(&self) -> io::Result<()> {
        if self.claims_path.exists() {
            tracing::info!("a claim was left unanswered when the runner last stopped; the hub releases the run if it never started");
            self.forget_claim()?;
        }
        Ok(())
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
        }
        let nonce = random_uuid();
        self.remember_claim(id, &nonce)?;
        // hold: the hub returns the run's token and a release secret (an older hub ignores it and returns neither).
        let args =
            Args { id, device: &self.hub.cfg.device, runner: &self.runner_id, hold: true, levels: true, nonce: &nonce };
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
        self.forget_claim()?;
        Ok(serde_json::from_value(answer?)?)
    }
}
