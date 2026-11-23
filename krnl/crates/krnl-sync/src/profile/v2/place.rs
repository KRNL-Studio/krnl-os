//! A new place's signed policy and captured rows share a durable app commit.
//! Until that commit, only its writer can plan against the proposed policy.

use super::*;
use krnl_identity::ScopePolicy;
use krnl_store::Write;
use std::cell::RefCell;

const PENDING: &str = "sync:pending-new-place/2";
type Capture = (Arc<Profile>, Arc<CaptureSnapshot>);

thread_local! {
    static PROPOSED: RefCell<Option<Capture>> = const { RefCell::new(None) };
}

struct RestoreCapture(Option<Capture>);

impl Drop for RestoreCapture {
    fn drop(&mut self) {
        PROPOSED.replace(self.0.take());
    }
}

#[derive(Deserialize, Serialize)]
pub struct PlaceCommit {
    entries: Vec<SignedEntry>,
    scopes: Vec<Scope>,
}

impl PlaceCommit {
    /// Commit the signed policies with the app rows and receipt.
    pub fn stage(&self, write: &Write<'_>) -> Result<()> {
        write
            .conn()
            .execute("insert into meta (key, value) values (?1, ?2)", (PENDING, serde_json::to_string(self)?))?;
        Ok(())
    }
}

pub(super) fn capture_for(profile: &Arc<Profile>, write: &Write<'_>) -> Result<Option<Arc<CaptureSnapshot>>> {
    let proposed = PROPOSED.with_borrow(|capture| {
        capture.as_ref().filter(|(owner, _)| Arc::ptr_eq(owner, profile)).map(|(_, snapshot)| snapshot.clone())
    });
    if proposed.is_some() {
        let staged: bool =
            write.conn().query_row("select exists(select 1 from meta where key = ?1)", [PENDING], |row| row.get(0))?;
        ensure!(staged, "new place capture requires its durable policy intent");
    }
    Ok(proposed)
}

impl V2Profile {
    /// Called under the authority's active-policy guard. The app effect stages the verified
    /// policies in its own transaction, so a rolled-back mutation has nothing to publish.
    pub fn commit_new_place<T>(
        &self,
        state: &State,
        policies: Vec<(Scope, ScopePolicy)>,
        effect: impl FnOnce(&PlaceCommit) -> Result<T>,
    ) -> Result<T> {
        let base = self.profile.current_capture().context("signed capture policy is not ready")?;
        ensure!(state.heads == base.state().heads, "signed capture frontier changed during place preparation");
        ensure!(
            state.shared_controls().and_then(|c| c.authority).is_some_and(|a| a.device == self.profile.device.id()),
            "the shared authority must create the place"
        );
        ensure!(!policies.is_empty(), "a new place needs signed policies");
        let (_, log) = self.graph()?;
        let mut log = (*log).clone();
        let mut next = state.clone();
        let mut intent = PlaceCommit { entries: Vec::new(), scopes: Vec::new() };
        for (scope, policy) in policies {
            ensure!(
                scope.epoch == 1
                    && v2_address(&scope) == policy.address
                    && policy.epoch == scope.epoch
                    && state.controls.bootstrap.as_ref().is_some_and(|pin| pin.workspace_row == scope.workspace.id())
                    && !next.controls.policies.contains_key(&policy.address),
                "place creation can only start a new scope"
            );
            let at = now_ms();
            let following = next.follow_all(&self.profile.device, at);
            let entry = SignedEntry::sign_control(
                next.workspace,
                following.parents,
                at,
                &ControlRecord {
                    predecessor: next.controls.head.context("new place has no signed predecessor")?,
                    change: Control::SetPolicy { policy, cuts: Vec::new() },
                },
                &self.profile.device,
            );
            let head = entry.hash();
            for entry in following.merges.into_iter().chain(std::iter::once(entry)) {
                log.insert(entry.hash(), entry.open()?);
                intent.entries.push(entry);
            }
            next = replay_opened(&state.workspace, &log)?;
            ensure!(next.controls.head == Some(head), "new place policy was refused");
            intent.scopes.push(scope);
        }
        let preview = CaptureSnapshot::new(base.generation(), Arc::new(next), &log, self.profile.device.id())?;
        let result = {
            let _restore = RestoreCapture(PROPOSED.replace(Some((self.profile.clone(), Arc::new(preview)))));
            effect(&intent)?
        };
        self.finish_new_place()?;
        Ok(result)
    }

    /// Recover committed scopes before publishing newer authority work or sealing their rows.
    pub(super) fn finish_new_place(&self) -> Result<()> {
        let intent = self.profile.store.read(|read| {
            let pending: Option<String> = read
                .conn()
                .query_row("select value from meta where key = ?1", [PENDING], |row| row.get(0))
                .optional()?;
            pending.map(|value| serde_json::from_str::<PlaceCommit>(&value).map_err(Into::into)).transpose()
        })?;
        let Some(intent) = intent else { return Ok(()) };
        self.db().keep_v2_controls(&intent.entries)?;
        *self.profile.opened.lock().unwrap() = None;
        for scope in &intent.scopes {
            self.publish_keys_locked(scope)?;
        }
        self.profile.store.write(|write| {
            write.conn().execute("delete from meta where key = ?1", [PENDING])?;
            Ok(())
        })
    }
}
