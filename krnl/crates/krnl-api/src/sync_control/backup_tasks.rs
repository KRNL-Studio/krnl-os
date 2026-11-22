//! The desktop launch owns scheduled checkpoints and cancels them before closing the profile.

use std::sync::{Arc, OnceLock};

use anyhow::{ensure, Context, Result};
use krnl_keys::BackupEntry;
use tokio::sync::{watch, Mutex};
use tokio::task::JoinHandle;

use super::Control;
use crate::backup_host::keys;
use crate::backup_host::schedule::{run_backup_scheduler, BackupActivity};
use crate::backup_host::{receipt_pin, BackupHost, HostedTransport};

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Progress {
    Idle,
    Uploading,
    Retrying,
}

pub(super) struct BackupTasks {
    pub(super) entry: OnceLock<BackupEntry>,
    pub(super) work: Mutex<()>,
    pub(super) recovered_copy: std::sync::Mutex<Option<crate::backup_host::recovered_copy::RecoveredCopy>>,
    pub(super) progress: watch::Sender<Progress>,
    unlocked: watch::Sender<bool>,
    task: std::sync::Mutex<Option<JoinHandle<Result<()>>>>,
}

impl Default for BackupTasks {
    fn default() -> Self {
        let (unlocked, _) = watch::channel(false);
        let (progress, _) = watch::channel(Progress::Idle);
        Self {
            entry: OnceLock::new(),
            work: Mutex::new(()),
            recovered_copy: Default::default(),
            progress,
            unlocked,
            task: Default::default(),
        }
    }
}

impl Control {
    /// Call from the desktop's before-serve hook with the selected profile. The database is
    /// already canonicalized and locked by the app. Hosted backup requires rollout and standard transport.
    pub fn install_backup(self: &Arc<Self>, profile: &str) -> Result<()> {
        if !self.status().rollout_enabled || self.loopback || receipt_pin().is_err() {
            return Ok(());
        }
        let entry = BackupEntry::new(profile, self.app.store.path())?;
        if self.backup.entry.set(entry).is_err() {
            return Ok(());
        }
        self.backup.unlocked.send_replace(true);
        let unlocked = self.backup.unlocked.subscribe();
        let activity = self.clone();
        let checkpoint = self.clone();
        let task = tokio::spawn(run_backup_scheduler(
            unlocked,
            move || activity.backup_activity(),
            move || {
                let control = checkpoint.clone();
                async move { control.backup_checkpoint().await }
            },
        ));
        *self.backup.task.lock().unwrap() = Some(task);
        Ok(())
    }

    pub(super) async fn stop_backup(&self) -> Result<()> {
        self.backup.unlocked.send_replace(false);
        let task = self.backup.task.lock().unwrap().take();
        if let Some(task) = task {
            task.await??;
        }
        let _quiescent = self.backup.work.lock().await;
        Ok(())
    }

    fn backup_activity(&self) -> Result<Option<BackupActivity>> {
        if !self.status().active || !*self.backup.unlocked.borrow() {
            return Ok(None);
        }
        let Some(host) = self.host.as_ref() else { return Ok(None) };
        let Some(state) = host.enrollment().backup_state()? else { return Ok(None) };
        let Some(controls) = state.shared_controls() else { return Ok(None) };
        let Some(w) = controls.backup.as_ref().filter(|w| w.enabled()) else { return Ok(None) };
        if controls.authority.is_none_or(|authority| authority.device != host.profile().device.id())
            || host.enrollment().backup_kit_pending(w.activation)?
        {
            return Ok(None);
        }
        let (completed_outbox, last_checkpoint_ms, checkpoint_needed) =
            host.enrollment().backup_checkpoint_progress()?;
        let outbox = self.app.store.read(|read| read.backup_outbox_head_v2())?;
        Ok(Some(BackupActivity { outbox, completed_outbox, last_checkpoint_ms, checkpoint_needed }))
    }

    pub(super) async fn backup_checkpoint(&self) -> Result<()> {
        let _work = self.backup.work.lock().await;
        if self.backup_activity()?.is_none() {
            return Ok(());
        }
        let host = self.host()?;
        let state = host.enrollment().backup_state()?.context("backup workspace is unavailable")?;
        let entry = self.backup.entry.get().context("backup is unavailable for this profile")?;
        self.backup.progress.send_replace(Progress::Uploading);
        let mut profile = self.subscribe();
        let mut open = self.backup.unlocked.subscribe();
        let result = tokio::select! {
            biased;
            _ = open.wait_for(|open| !*open) => Ok(()),
            _ = profile.wait_for(|status| !status.active) => Ok(()),
            result = async {
                let keys = keys::load(entry)?.context("the backup keys are missing from the keychain")?;
                ensure!(state.controls.backup.as_ref().is_some_and(|w| keys.backup_id().0 == w.receipt.backup_id.0),
                    "keychain backup keys do not match the active backup");
                let client = BackupHost::<HostedTransport>::hosted(host, keys.locator(), state.workspace)?;
                client.checkpoint(keys.keys()).await?;
                Ok(())
            } => result,
        };
        self.backup.progress.send_replace(if result.is_ok() { Progress::Idle } else { Progress::Retrying });
        result
    }
}
