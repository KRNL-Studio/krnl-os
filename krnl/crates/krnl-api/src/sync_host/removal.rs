//! Resolve app targets to signed principals on the pinned owner's device.
use super::*;
use krnl_identity::{DeviceId, Hash32};
use krnl_sync::profile::RemovalTarget;

pub(super) mod agent;
pub(super) mod batch;

pub(super) const PATH: &str = "members:remove";
pub(super) const LEAVE_PATH: &str = "members:leave";

impl SyncHost {
    pub(crate) fn remove_shared_member(&self, identity: &Identity, args: Value, op: Option<&str>) -> AppResult<Value> {
        let app = self.app.upgrade().ok_or_else(authority_unavailable)?;
        let _membership = self.membership.lock().unwrap();
        self.finish_member_change(&app)?;
        let owner = &identity.token_identifier;
        let ctx = Ctx::new(&app, identity);
        if let Some(op) = op {
            if app.store.read(|r| member_receipt(r, owner, op, PATH))? {
                self.sync
                    .with_active_policy(|state| self.removal_owner(&ctx, state).map(|_| ()))
                    .map_err(crate::rpc::app_error)?;
                return Ok(Value::Null);
            }
        }
        self.sync
            .author_membership_ends(|state| {
                let workspace = self.removal_owner(&ctx, state)?;
                Ok(app.store.read(|r| {
                    let member = crate::functions::validate_member_remove(&ctx, r, args)?;
                    ensure!(member["workspaceId"] == workspace, AppError::forbidden());
                    let mut selected = batch::Selection::default();
                    selected.add(state, &member)?;
                    selected.targets(state)
                })?)
            })
            .map_err(crate::rpc::app_error)?;
        self.policy.publish(Scopes::default())?;
        if let Some(op) = op {
            app.store.write(|w| {
                let at = now_ms() as f64;
                w.conn().execute(
                    "insert into receipts (owner, op_id, path, result, writes, at) values (?1, ?2, ?3, 'null', '{}', ?4)",
                    (owner, op, PATH, at),
                )?;
                w.conn().execute("delete from receipts where at < ?1", [at - 86_400_000.0])?;
                Ok(())
            })?;
        }
        Ok(Value::Null)
    }

    pub(super) fn leave_on_authority(
        &self,
        app: &App,
        peer: EndpointId,
        epoch: u64,
        op: Option<&str>,
        args: Value,
    ) -> AppResult<Value> {
        let mut receipt_owner = None;
        self.sync
            .author_removals(|state| {
                let (pin, workspace) = authority(state)?;
                let local = self.profile.device.id();
                ensure!(pin.device == local.0 .0 && pin.epoch == epoch, authority_unavailable());
                let device = state.device_by_endpoint(peer.as_bytes()).ok_or(AppError::Unauthenticated)?;
                let (user, row) = state.shared_principal(&device.card.device).ok_or(AppError::Unauthenticated)?;
                let role = state.member(&user).ok_or(AppError::Unauthenticated)?.role;
                let owner = format!("signed-leave:{}", hex::encode(device.card.device.0 .0));
                let replay = app.store.read(|r| {
                    let member = peer_member(r, workspace, row)?;
                    ensure!(member["role"] == json!(role_name(role)), AppError::Unauthenticated);
                    if op.map_or(Ok(false), |op| member_receipt(r, &owner, op, LEAVE_PATH))? {
                        return Ok(true);
                    }
                    let ctx = Ctx::new(app, &app.identity).with_signed_user(row);
                    let member = crate::functions::validate_leave(&ctx, r, args)?;
                    ensure!(member["workspaceId"] == workspace, AppError::forbidden());
                    ensure!(
                        device.card.device != local
                            && !state.devices.get(&local).is_some_and(|device| device.card.user == user),
                        AppError::app("unavailable", "Hand off authority before leaving this workspace")
                    );
                    Ok(false)
                })?;
                if replay {
                    return Ok(Vec::new());
                }
                receipt_owner = Some(owner);
                Ok(vec![RemovalTarget::Member(user)])
            })
            .map_err(crate::rpc::app_error)?;
        self.policy.publish(Scopes::default())?;
        if let Some(owner) = receipt_owner {
            save_member_change(app, MemberChange::default(), &owner, LEAVE_PATH, op)?;
        }
        Ok(Value::Null)
    }

    pub(crate) fn revoke_shared_device(&self, identity: &Identity, device: DeviceId) -> AppResult<Hash32> {
        let app = self.app.upgrade().ok_or_else(authority_unavailable)?;
        let _membership = self.membership.lock().unwrap();
        self.finish_member_change(&app)?;
        let ctx = Ctx::new(&app, identity);
        let hash = self
            .sync
            .author_removal(|state| {
                self.removal_owner(&ctx, state)?;
                ensure!(
                    device != self.profile.device.id(),
                    AppError::app("unavailable", "Hand off authority before revoking this device")
                );
                ensure!(state.devices.contains_key(&device), AppError::not_found("Device"));
                Ok(RemovalTarget::Device(device))
            })
            .map_err(crate::rpc::app_error)?;
        self.policy.publish(Scopes::default())?;
        Ok(hash)
    }

    pub(crate) fn shared_devices(&self, identity: &Identity) -> AppResult<Value> {
        let app = self.app.upgrade().ok_or_else(authority_unavailable)?;
        let ctx = Ctx::new(&app, identity);
        self.sync
            .with_active_policy(|state| {
                self.removal_owner(&ctx, state)?;
                let devices = state
                    .devices
                    .iter()
                    .filter(|(id, _)| state.live_device(id).is_some())
                    .map(|(id, device)| {
                        json!({
                            "deviceId": hex::encode(id.0 .0),
                            "personId": device.card.user.0.hex(),
                            "name": device.card.name,
                            "local": *id == self.profile.device.id(),
                        })
                    })
                    .collect::<Vec<_>>();
                Ok(json!(devices))
            })
            .map_err(crate::rpc::app_error)
    }

    fn removal_owner<'a>(&self, ctx: &Ctx, state: &'a State) -> Result<&'a str> {
        let local = self.profile.device.id();
        let refused = || AppError::app("unavailable", "Changing shared access requires a signed control");
        let (pin, workspace) = authority(state).map_err(|_| refused())?;
        ensure!(pin.device == local.0 .0, refused());
        let (person, user) = state.shared_principal(&local).ok_or_else(refused)?;
        ensure!(state.member(&person).is_some_and(|member| member.role == Role::Owner), refused());
        ensure!(
            ctx.app.store.read(|r| Ok(ctx.user(r)?.is_some_and(|row| row["_id"] == user)))?,
            AppError::Unauthenticated
        );
        Ok(workspace)
    }
}
