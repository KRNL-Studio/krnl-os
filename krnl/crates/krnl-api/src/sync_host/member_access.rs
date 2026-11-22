//! Translate explicit app grants and workspace roles into effective signed scope policies.
use super::*;
use krnl_identity::{GrantLevels, Hash32, MemberGrants, ScopePolicy, UserId};
use krnl_sync::profile::MemberAccessChange;

use crate::access::{Level, Perms};

fn levels(perms: Perms) -> Result<GrantLevels> {
    fn right(level: Level) -> Result<Option<ScopeRight>> {
        match level {
            Level::None => Ok(None),
            Level::View => Ok(Some(ScopeRight::View)),
            Level::Edit => Ok(Some(ScopeRight::Edit)),
            Level::Comment => Err(AppError::app("unavailable", "Shared comment access has no signed scope").into()),
        }
    }
    Ok(GrantLevels {
        chat: right(perms.chat)?,
        issues: right(perms.issues)?,
        docs: right(perms.docs)?,
        boards: right(perms.boards)?,
    })
}

fn signed_level(levels: GrantLevels, feature: ControlFeature) -> Option<ScopeRight> {
    match feature {
        ControlFeature::Workspace if levels.issues == Some(ScopeRight::Edit) => Some(ScopeRight::Edit),
        ControlFeature::Workspace => [levels.chat, levels.issues, levels.docs, levels.boards]
            .into_iter()
            .any(|right| right.is_some())
            .then_some(ScopeRight::View),
        ControlFeature::Chat => levels.chat,
        ControlFeature::Issues => levels.issues,
        ControlFeature::Docs => levels.docs,
        ControlFeature::Boards => levels.boards,
    }
}

fn cap(role: Role, right: Option<ScopeRight>) -> Option<ScopeRight> {
    if role == Role::Guest {
        right.map(|_| ScopeRight::View)
    } else {
        right
    }
}

fn local_levels(levels: GrantLevels, role: Role) -> Perms {
    let level = |feature| match cap(role, signed_level(levels, feature)) {
        None => Level::None,
        Some(ScopeRight::View) => Level::View,
        Some(ScopeRight::Edit) => Level::Edit,
    };
    Perms {
        agents: Level::None,
        chat: level(ControlFeature::Chat),
        issues: level(ControlFeature::Issues),
        docs: level(ControlFeature::Docs),
        boards: level(ControlFeature::Boards),
    }
}

fn app_grants(state: &State, user: UserId) -> Option<&MemberGrants> {
    let member = state.member(&user)?;
    let (admission, grants) = state.controls.member_grants.get(&user)?;
    (*admission == member.admitted_by).then_some(grants)
}

fn original_grants(state: &State, user: UserId) -> MemberGrants {
    let mut grants = MemberGrants::default();
    for (address, policy) in &state.controls.policies {
        let ControlPlace::Project(project) = &address.place else { continue };
        let Some(right) = policy.grants.get(&user).copied() else { continue };
        let levels = grants.projects.entry(project.clone()).or_default();
        match address.feature {
            ControlFeature::Workspace => {}
            ControlFeature::Chat => levels.chat = Some(right),
            ControlFeature::Issues => levels.issues = Some(right),
            ControlFeature::Docs => levels.docs = Some(right),
            ControlFeature::Boards => levels.boards = Some(right),
        }
    }
    grants
}

fn restricts(state: &State, user: UserId, folder: &str) -> bool {
    let address =
        PolicyAddress { place: ControlPlace::RestrictedFolder(folder.to_owned()), feature: ControlFeature::Workspace };
    state.controls.policies.get(&address).is_some_and(|policy| policy.grants.contains_key(&user))
}

fn root_right(grants: &MemberGrants, place: &ControlPlace, feature: ControlFeature) -> Option<ScopeRight> {
    match place {
        ControlPlace::Workspace if feature == ControlFeature::Workspace || grants.workspace.is_none() => {
            Some(ScopeRight::View)
        }
        ControlPlace::Workspace => grants.workspace.and_then(|wide| signed_level(wide, feature)),
        ControlPlace::Project(project) => {
            let project = grants.projects.get(project).and_then(|levels| signed_level(*levels, feature));
            let wide = grants.workspace.and_then(|levels| signed_level(levels, feature));
            project.max(wide)
        }
        ControlPlace::RestrictedFolder(_) => unreachable!("restricted rights inherit a root scope"),
    }
}

fn effective_policies(
    r: &Read,
    state: &State,
    user: UserId,
    before: Role,
    after: Role,
    grants: &MemberGrants,
) -> Result<Vec<ScopePolicy>> {
    let mut update = Vec::new();
    for previous in state.controls.policies.values() {
        let address = &previous.address;
        let right = if after.can_admin() {
            Some(ScopeRight::Edit)
        } else if let ControlPlace::RestrictedFolder(folder) = &address.place {
            let allowed = if before.can_admin() {
                grants.folders.as_ref().is_some_and(|folders| folders.contains(folder))
            } else {
                restricts(state, user, folder)
            };
            if allowed {
                let row = r.get(Table::Folders, folder)?.context("signed restricted folder is missing")?;
                let root =
                    row["projectId"].as_str().map_or(ControlPlace::Workspace, |p| ControlPlace::Project(p.into()));
                root_right(grants, &root, address.feature)
            } else {
                None
            }
        } else {
            root_right(grants, &address.place, address.feature)
        };
        let right = cap(after, right);
        if right == previous.grants.get(&user).copied() {
            continue;
        }
        let mut policy = previous.clone();
        match right {
            Some(right) => {
                policy.grants.insert(user, right);
            }
            None => {
                policy.grants.remove(&user);
            }
        }
        update.push(policy);
    }
    Ok(update)
}

fn draft_access(
    state: &State,
    ctx: &Ctx,
    workspace: &str,
    actor: &str,
    args: Value,
) -> Result<(UserId, Option<Role>, MemberGrants)> {
    trial_member_change(ctx, actor, |w| {
        let member_id = args["memberId"].as_str().unwrap_or_default();
        let project = args["projectId"].as_str();
        let before = find_grant(w, member_id, project)?.map(|row| Perms::of(&row["perms"])).transpose()?;
        crate::functions::validate_member_access(ctx, w, args.clone())?;
        if let Some(project) = project {
            ensure!(
                w.get(Table::Projects, project)?.is_some_and(|row| row["workspaceId"] == workspace),
                AppError::forbidden()
            );
        }
        let (_, user_row) = human_target(w, workspace, &args)?;
        let user = signed_user(state, &user_row)?;
        let after = find_grant(w, member_id, project)?.map(|row| Perms::of(&row["perms"])).transpose()?;
        let perms = after.unwrap_or(Perms::NONE);
        ensure!(
            before.unwrap_or(Perms::NONE).agents == perms.agents,
            AppError::app("unavailable", "Shared agent access has no signed scope")
        );
        let levels = levels(perms)?;
        let mut grants = app_grants(state, user).cloned().unwrap_or_else(|| original_grants(state, user));
        if let Some(project) = project {
            grants.projects.insert(project.to_owned(), levels);
        } else {
            grants.workspace = Some(levels);
        }
        Ok((user, None, grants))
    })
}

fn draft_role(
    state: &State,
    ctx: &Ctx,
    workspace: &str,
    actor: &str,
    args: Value,
) -> Result<(UserId, Option<Role>, MemberGrants)> {
    let (user, role) = check_role_change(ctx, workspace, actor, args)?;
    let user = signed_user(state, &user)?;
    let before = state.member(&user).ok_or_else(|| AppError::not_found("Member"))?.role;
    let mut grants = app_grants(state, user).cloned().unwrap_or_else(|| original_grants(state, user));
    if !before.can_admin() && role.can_admin() {
        grants.folders = Some(
            state
                .controls
                .policies
                .keys()
                .filter_map(|address| match &address.place {
                    ControlPlace::RestrictedFolder(folder) if restricts(state, user, folder) => Some(folder.clone()),
                    _ => None,
                })
                .collect(),
        );
    }
    Ok((user, (before != role).then_some(role), grants))
}

impl SyncHost {
    pub(super) fn change_member_access(
        &self,
        app: &App,
        peer: EndpointId,
        epoch: u64,
        path: &str,
        op: Option<&str>,
        args: Value,
    ) -> AppResult<Value> {
        let mut owner = None;
        self.sync
            .author_member_access(|state| {
                let Some(caller) = self.authorize_policy_caller(app, state, peer, epoch, path, op)? else {
                    return Ok(None);
                };
                let operation = op.map(|op| {
                    Hash32::of(format!("krnl/member-access/3/{}/{path}/{op}", caller.receipt_owner).as_bytes())
                });
                owner = Some(caller.receipt_owner);
                if operation.is_some_and(|id| state.controls.access_operations.contains(&id)) {
                    return Ok(None);
                }
                let ctx = Ctx::new(app, &app.identity).with_signed_user(caller.row);
                let (user, role, grants) = if path == ROLE_PATH {
                    draft_role(state, &ctx, caller.workspace, caller.row, args)?
                } else {
                    draft_access(state, &ctx, caller.workspace, caller.row, args)?
                };
                let member = state.member(&user).ok_or_else(|| AppError::not_found("Member"))?;
                let after = role.unwrap_or(member.role);
                let authority = state.controls.authority.ok_or_else(authority_unavailable)?;
                let retains_authority_role =
                    if member.role == Role::Owner { after == Role::Owner } else { after.can_admin() };
                ensure!(
                    retains_authority_role
                        || state.devices.get(&authority.device).is_none_or(|device| device.card.user != user),
                    AppError::app("unavailable", "Hand off authority before lowering its role")
                );
                let policies = app.store.read(|r| effective_policies(r, state, user, member.role, after, &grants))?;
                Ok(Some(MemberAccessChange { user, role, grants, policies, operation }))
            })
            .map_err(crate::rpc::app_error)?;
        self.policy.publish(Scopes::default())?;
        if let Some(owner) = owner {
            save_member_change(app, MemberChange::default(), &owner, path, op)?;
        }
        Ok(Value::Null)
    }
}

fn find_grant(r: &Read, member: &str, project: Option<&str>) -> AppResult<Option<Doc>> {
    crate::access::unique(r, Table::Grants, &[("memberId", json!(member)), ("projectId", json!(project))])
}

pub(super) fn project(w: &Write, state: &State, workspace: &str, member: &str, user: UserId) -> Result<bool> {
    let Some(grants) = app_grants(state, user) else { return Ok(false) };
    let role = state.member(&user).context("signed grant member is missing")?.role;
    let following = state.controls.policies.keys().filter_map(|address| match (&address.place, address.feature) {
        (ControlPlace::Project(project), ControlFeature::Workspace) => Some(Some(project.as_str())),
        _ => None,
    });
    for project in std::iter::once(None).chain(following) {
        let explicit = match project {
            Some(project) => grants.projects.get(project).copied(),
            None => grants.workspace,
        };
        let mut perms = local_levels(explicit.unwrap_or_default(), role);
        let row = find_grant(w, member, project)?;
        if let Some(row) = row {
            perms.agents = Perms::of(&row["perms"])?.agents;
            let id = crate::functions::str_of(&row, "_id");
            if !perms.any() {
                w.delete(Table::Grants, id)?;
            } else {
                let perms = json!(perms);
                if row["perms"] != perms {
                    w.patch(Table::Grants, id, crate::functions::fields(json!({"perms":perms})))?;
                }
            }
        } else if perms.any() {
            membership_projection::insert_explicit_grant(w, workspace, member, project, json!(perms))?;
        }
    }
    Ok(true)
}
