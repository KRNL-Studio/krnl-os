//! Translate the app's established project grants to a signed policy reduction.
use super::*;
use krnl_identity::ScopePolicy;

impl SyncHost {
    pub(super) fn reduce_project_grant(&self, ctx: &Ctx, args: Value, epoch: u64) -> AppResult<bool> {
        let changed =
            self.sync
                .author_scope_reduction(|state| {
                    let local = self.profile.device.id();
                    let (pin, workspace) = authority(state)?;
                    let (actor, actor_row) = state.shared_principal(&local).ok_or(AppError::Unauthenticated)?;
                    ensure!(
                        pin.device == local.0 .0
                            && pin.epoch == epoch
                            && state.member(&actor).is_some_and(|m| m.role.can_admin()),
                        authority_unavailable()
                    );
                    let (user, project, before, after) = check_grant_change(ctx, workspace, actor_row, args)?;
                    let user = signed_user(state, &user)?;
                    ensure!(state.member(&user).is_some(), AppError::not_found("Member"));
                    ensure!(
                        before["agents"] == after["agents"],
                        AppError::app("unavailable", "Shared agent access has no signed scope")
                    );
                    let mut policies: Vec<ScopePolicy> = Vec::new();
                    for (feature, label) in SCOPED_LEVELS {
                        if before[label] == after[label] {
                            continue;
                        }
                        let address = PolicyAddress { place: ControlPlace::Project(project.clone()), feature };
                        let mut policy = state.controls.policies.get(&address).cloned().ok_or_else(|| {
                            AppError::app("unavailable", "This project's signed scope is unavailable")
                        })?;
                        match after[label].as_str() {
                            Some("none") => {
                                policy.grants.remove(&user);
                            }
                            Some("view") => {
                                policy.grants.insert(user, ScopeRight::View);
                            }
                            Some("edit") => {
                                policy.grants.insert(user, ScopeRight::Edit);
                            }
                            _ => {
                                return Err(
                                    AppError::app("unavailable", "This access level has no signed equivalent").into()
                                )
                            }
                        }
                        policies.push(policy);
                    }
                    Ok(policies)
                })
                .map_err(crate::rpc::app_error)?;
        if changed {
            self.policy.publish(Scopes::default())?;
        }
        Ok(changed)
    }
}
