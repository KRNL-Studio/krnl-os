//! The signed authority owns the private grace deadline and runs the due job.
use super::super::{ensure_app, Control};
use super::*;
use crate::functions::{account_deletion, now_ms as app_now};
use krnl_store::Write;

const BOOK: &str = "sync:account-deletion/1";
pub(crate) const JOB: &str = "accountDeletion:sharedDue";

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum AccountRequest {
    Schedule,
    Cancel,
}

impl AccountRequest {
    pub(in crate::sync_host) fn from_path(path: &str) -> Option<Self> {
        match path {
            "accountDeletion:schedule" => Some(Self::Schedule),
            "accountDeletion:cancel" => Some(Self::Cancel),
            _ => None,
        }
    }

    fn path(self) -> &'static str {
        match self {
            Self::Schedule => "accountDeletion:schedule",
            Self::Cancel => "accountDeletion:cancel",
        }
    }
}

#[derive(Clone, Serialize, Deserialize)]
struct Scheduled {
    person: UserId,
    requested_on: DeviceId,
    admission: Hash32,
    request: Hash32,
    at: f64,
    job: String,
}

#[derive(Default, Serialize, Deserialize)]
pub(in crate::sync_host) struct Schedules(Vec<Scheduled>);

impl Schedules {
    pub(in crate::sync_host) fn load(read: &Read) -> Result<Self> {
        let raw: Option<String> =
            read.conn().query_row("select value from meta where key=?1", [BOOK], |row| row.get(0)).optional()?;
        Ok(raw.as_deref().map(serde_json::from_str).transpose()?.unwrap_or_default())
    }

    fn save(&self, write: &Write) -> Result<()> {
        write
            .conn()
            .execute("insert or replace into meta (key,value) values (?1,?2)", (BOOK, serde_json::to_string(self)?))?;
        Ok(())
    }

    pub(in crate::sync_host) fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}

impl Scheduled {
    fn schedule(&self, write: &Write) -> AppResult<String> {
        crate::scheduler::run_at(write, self.at, JOB, serde_json::json!({"operation":self.request}))
    }
}

impl SyncHost {
    pub(in crate::sync_host) fn change_account_schedule(
        &self,
        peer: EndpointId,
        epoch: u64,
        intent: AccountRequest,
        op: &str,
    ) -> AppResult<Value> {
        ensure_app(valid_op_id(op), AppError::BadArgs("Invalid operation ID".into()))?;
        let app = self.app.upgrade().ok_or_else(authority_unavailable)?;
        let _membership = self.membership.lock().unwrap();
        self.finish_member_change(&app)?;
        let (reply, writes) = self
            .sync
            .with_active_policy(|state| {
                let (pin, workspace) = authority(state)?;
                ensure!(pin.device == self.profile.device.id().0 .0 && pin.epoch == epoch, authority_unavailable());
                let device = state.device_by_endpoint(peer.as_bytes()).ok_or(AppError::Unauthenticated)?;
                let requested_on = device.card.device;
                let (person, row) = state.shared_principal(&requested_on).ok_or(AppError::Unauthenticated)?;
                let member = state.member(&person).ok_or(AppError::Unauthenticated)?;
                if matches!(intent, AccountRequest::Schedule) {
                    ensure_can_erase(state, self.profile.device.id(), person)?;
                }
                let (operation, command) = policy_command(pin, person, Some(op), intent.path(), &Value::Null)?;
                app.store.write_tracked(|w| {
                    ensure!(
                        peer_member(w, workspace, row)?["role"] == role_name(member.role),
                        AppError::Unauthenticated
                    );
                    let receipt = w.execute_authority(pin, &command, |w, _| {
                        let mut book = Schedules::load(w)?;
                        let previous = book.0.iter().position(|record| record.person == person);
                        let reply = match intent {
                            AccountRequest::Schedule => {
                                if let Some(position) = previous {
                                    let record = &book.0[position];
                                    ensure!(
                                        record.requested_on == requested_on,
                                        AppError::app(
                                            "conflict",
                                            "This account already has a deletion scheduled on another device."
                                        )
                                    );
                                    return Ok(serde_json::json!({"at":record.at}));
                                }
                                let at = app_now() + account_deletion::ACCOUNT_GRACE_MS;
                                let mut record = Scheduled {
                                    person,
                                    requested_on,
                                    admission: member.admitted_by,
                                    request: operation,
                                    at,
                                    job: String::new(),
                                };
                                record.job = record.schedule(w)?;
                                book.0.push(record);
                                serde_json::json!({"at":at})
                            }
                            AccountRequest::Cancel => {
                                if let Some(position) = previous.filter(|&p| book.0[p].requested_on == requested_on) {
                                    let record = &book.0[position];
                                    ensure!(
                                        record.at > app_now(),
                                        AppError::app("conflict", "The cancellation period has ended")
                                    );
                                    crate::scheduler::cancel(w, &record.job)?;
                                    book.0.remove(position);
                                }
                                Value::Null
                            }
                        };
                        book.save(w)?;
                        Ok(reply)
                    })?;
                    let book = Schedules::load(w)?;
                    let current = book
                        .0
                        .iter()
                        .find(|record| record.person == person && record.requested_on == requested_on)
                        .map(|record| serde_json::json!({"at": record.at, "operation": record.request}));
                    Ok(serde_json::json!({"result": receipt.reply.result, "current": current}))
                })
            })
            .map_err(refused)?;
        self.policy.publish(writes)?;
        Ok(reply)
    }
}

fn ensure_can_erase(state: &State, authority: DeviceId, person: UserId) -> Result<()> {
    let (device, owner) = state.live_device(&authority).ok_or_else(authority_unavailable)?;
    ensure!(
        device.card.user != person,
        AppError::app("unavailable", "Hand off authority before deleting this account")
    );
    ensure!(
        owner.role == Role::Owner,
        AppError::app("unavailable", "Choose an owner as the authority before deleting this account")
    );
    let member = state.member(&person).ok_or(AppError::Unauthenticated)?;
    ensure!(
        member.role != Role::Owner || state.owners().count() > 1,
        AppError::app("bad_request", "A workspace needs at least one owner. Make someone else an owner first.")
    );
    Ok(())
}

impl SyncHost {
    /// The native profile checks its own recent OS proof and confirmation. The
    /// signed authority sets the deadline using its clock and persists the job.
    pub(in crate::sync_host) async fn account_request(
        self: &std::sync::Arc<Self>,
        caller: crate::Identity,
        intent: AccountRequest,
        op: Option<&str>,
        args: Value,
    ) -> AppResult<Value> {
        let app = self.app.upgrade().ok_or_else(authority_unavailable)?;
        let _local_request = self.account_requests.lock().await;
        let op = op.map(str::to_owned).unwrap_or_else(|| Hash32(rand::random()).hex());
        let local = self.profile.device.id();
        let user = self
            .sync
            .with_active_policy(|state| {
                let (_, row) = state.shared_principal(&local).ok_or(AppError::Unauthenticated)?;
                let ctx = Ctx::new(&app, &caller);
                super::super::trial_member_change(&ctx, row, |w| {
                    account_deletion::validate_signed_request(&ctx, w, intent, &op, args)?;
                    Ok(row.to_owned())
                })
            })
            .map_err(crate::rpc::app_error)?;
        let wire = super::super::authority_transport::Command::Account { intent, op: op.clone() };
        let request = Hash32::of(op.as_bytes()).0[..16].try_into().expect("account request ID");
        let mut result = self.forward_command(caller, wire, request).await?;
        if result["status"] == "success" {
            let (_, writes) = app.store.write_tracked(|w| {
                account_deletion::apply_signed_status(w, &user, &op, &result["value"]["current"])?;
                Ok(())
            })?;
            crate::scheduler::announce(&app, &writes);
            result["value"] = result["value"]["result"].take();
        }
        Ok(result)
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DueArgs {
    operation: Hash32,
}

pub(crate) fn due(ctx: &crate::rpc::ActionCtx, args: Value) -> AppResult<Value> {
    let DueArgs { operation } = serde_json::from_value(args)?;
    let app = ctx.app;
    let host = app.sync.0.lock().unwrap().upgrade().ok_or_else(authority_unavailable)?;
    let _membership = host.membership.lock().unwrap();
    host.finish_member_change(app)?;
    host.sync
        .with_active_policy(|state| {
            let (pin, _) = authority(state)?;
            ensure!(pin.device == host.profile.device.id().0 .0, authority_unavailable());
            app.store.write(|w| {
                let mut book = Schedules::load(w)?;
                let Some(index) = book.0.iter().position(|entry| entry.request == operation) else { return Ok(()) };
                let entry = &book.0[index];
                ensure!(entry.at <= app_now(), "account deletion is not due yet");
                if state.member(&entry.person).is_none_or(|member| member.admitted_by != entry.admission) {
                    book.0.remove(index);
                    return book.save(w);
                }
                ensure_can_erase(state, host.profile.device.id(), entry.person)?;
                let op = Hash32::of(&[b"account/due/1".as_slice(), &operation.0].concat());
                let (_, command) = policy_command(pin, entry.person, Some(&op.hex()), JOB, &Value::Null)?;
                w.execute_authority(pin, &command, |w, _| {
                    let effect =
                        Effect::AccountEnd { user: entry.person, admission: entry.admission, scheduled: operation };
                    w.conn().execute(
                        "insert into meta (key,value) values (?1,?2)",
                        (PENDING, serde_json::to_string(&Pending { pin, operation: op, effect })?),
                    )?;
                    Ok(Value::Null)
                })?;
                Ok(())
            })
        })
        .map_err(refused)?;
    host.finish_policy_change(app)?;
    Ok(Value::Null)
}

impl SyncHost {
    pub(super) fn publish_account_erasure(
        &self,
        app: &App,
        user: UserId,
        admission: Hash32,
        scheduled: Hash32,
    ) -> Result<()> {
        let needs_marker = self.sync.with_active_policy(|state| {
            Ok(state.member(&user).is_some_and(|member| member.admitted_by == admission)
                && !state.controls.account_erasures.contains(&(user, admission)))
        })?;
        if needs_marker {
            self.sync.author_control(Control::EraseAccount { user, admission }, super::super::now_ms())?;
        }
        self.sync.author_removals(|state| {
            Ok(state
                .member(&user)
                .filter(|member| member.admitted_by == admission)
                .map(|_| RemovalTarget::Member(user))
                .into_iter()
                .collect())
        })?;
        app.store.write(|w| {
            let mut book = Schedules::load(w)?;
            book.0.retain(|record| record.request != scheduled);
            book.save(w)
        })
    }
}
