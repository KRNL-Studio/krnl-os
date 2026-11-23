//! Translate explicit app grants and workspace roles into effective signed scope policies.
use super::{policy_commands::SavedPolicy, *};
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

/// An explicit folder invitation may inherit per-feature access. Implicit
/// project administrator rights do not set the audience of a sealed scope.
pub(super) fn inherited_folder_right(
    state: &State,
    user: UserId,
    parent: &PolicyAddress,
    right: ScopeRight,
) -> Option<ScopeRight> {
    if parent.feature == ControlFeature::Workspace || matches!(parent.place, ControlPlace::RestrictedFolder(_)) {
        return Some(right);
    }
    match app_grants(state, user).filter(|_| state.member(&user).is_some_and(|member| member.role.can_admin())) {
        Some(grants) => root_right(grants, &parent.place, parent.feature).map(|explicit| explicit.min(right)),
        None => Some(right),
    }
}

pub(super) fn effective_policies(
    r: &Read,
    state: &State,
    user: UserId,
    after: Role,
    grants: &MemberGrants,
) -> Result<Vec<ScopePolicy>> {
    let mut update = Vec::new();
    for previous in state.controls.policies.values() {
        let address = &previous.address;
        let current = previous.grants.get(&user).copied();
        let right = if let ControlPlace::RestrictedFolder(folder) = &address.place {
            // A role change never adds a principal to a sealed folder's audience.
            match (current, after.can_admin()) {
                (Some(current), false) => {
                    let row = r.get(Table::Folders, folder)?.context("signed restricted folder is missing")?;
                    let root =
                        row["projectId"].as_str().map_or(ControlPlace::Workspace, |p| ControlPlace::Project(p.into()));
                    root_right(grants, &root, address.feature).map(|right| right.min(current))
                }
                _ => current,
            }
        } else if after.can_admin() {
            Some(ScopeRight::Edit)
        } else {
            root_right(grants, &address.place, address.feature)
        };
        let right = cap(after, right);
        if right == current {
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
        let grants = changed_grants(state, user, project, before.unwrap_or(Perms::NONE), after.unwrap_or(Perms::NONE))?;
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
    Ok((user, (before != role).then_some(role), role_grants(state, user)))
}

#[derive(Serialize, Deserialize)]
pub(super) struct MemberPolicy {
    user: UserId,
    role: Option<Role>,
    grants: MemberGrants,
    policies: Vec<SavedPolicy>,
}

impl MemberPolicy {
    pub(super) fn signed(self, operation: Hash32) -> MemberAccessChange {
        MemberAccessChange {
            user: self.user,
            role: self.role,
            grants: self.grants,
            policies: self.policies.into_iter().map(Into::into).collect(),
            operation: Some(operation),
        }
    }
}

pub(super) fn plan(
    state: &State,
    ctx: &Ctx,
    workspace: &str,
    actor: &str,
    path: &str,
    args: Value,
) -> Result<MemberPolicy> {
    let (user, role, grants) = if path == ROLE_PATH {
        draft_role(state, ctx, workspace, actor, args)?
    } else {
        draft_access(state, ctx, workspace, actor, args)?
    };
    finish_plan(state, ctx, user, role, grants)
}

fn finish_plan(
    state: &State,
    ctx: &Ctx,
    user: UserId,
    role: Option<Role>,
    grants: MemberGrants,
) -> Result<MemberPolicy> {
    let member = state.member(&user).ok_or_else(|| AppError::not_found("Member"))?;
    let after = role.unwrap_or(member.role);
    check_authority_role(state, user, member.role, after)?;
    let policies = ctx.app.store.read(|r| effective_policies(r, state, user, after, &grants))?;
    Ok(MemberPolicy { user, role, grants, policies: policies.into_iter().map(Into::into).collect() })
}

pub(super) fn role_grants(state: &State, user: UserId) -> MemberGrants {
    app_grants(state, user).cloned().unwrap_or_else(|| original_grants(state, user))
}

pub(super) fn check_authority_role(state: &State, user: UserId, before: Role, after: Role) -> AppResult<()> {
    let authority = state.controls.authority.ok_or_else(authority_unavailable)?;
    let retaining = if before == Role::Owner { after == Role::Owner } else { after.can_admin() };
    if retaining || state.devices.get(&authority.device).is_none_or(|device| device.card.user != user) {
        Ok(())
    } else {
        Err(AppError::app("unavailable", "Hand off authority before lowering its role"))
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

pub(super) fn plan_agent_policy(
    state: &State,
    ctx: &Ctx,
    actor: &str,
    agent: &Doc,
    action: &str,
    args: &Value,
) -> Result<(MemberPolicy, super::policy_commands::PermissionReply)> {
    use crate::functions::agent_api::{self, SignedMemberChange};

    let (change, result) =
        trial_member_change(ctx, actor, |w| Ok(agent_api::trial_member_policy(ctx, w, agent, action, args)?))?;
    let principal = |target: &Doc| {
        let row = target
            .get("userId")
            .and_then(Value::as_str)
            .ok_or_else(|| AppError::app("unavailable", "This member has no signed principal"))?;
        signed_user(state, row)
    };
    let (user, role, grants, targets, owner_required) = match change {
        SignedMemberChange::Role { target, role } => {
            let user = principal(&target)?;
            let before = state.member(&user).ok_or_else(|| AppError::not_found("Member"))?.role;
            (
                user,
                (before != role).then_some(role),
                role_grants(state, user),
                vec![user],
                before == Role::Owner || role == Role::Owner,
            )
        }
        SignedMemberChange::Access { target, project, before, after } => {
            let user = principal(&target)?;
            let grants = changed_grants(state, user, project.as_deref(), before, after)?;
            (user, None, grants, Vec::new(), false)
        }
    };
    Ok((
        finish_plan(state, ctx, user, role, grants)?,
        super::policy_commands::PermissionReply::new(result, targets, owner_required),
    ))
}

fn changed_grants(
    state: &State,
    user: UserId,
    project: Option<&str>,
    before: Perms,
    after: Perms,
) -> Result<MemberGrants> {
    ensure!(before.agents == after.agents, AppError::app("unavailable", "Shared agent access has no signed scope"));
    let levels = levels(after)?;
    let mut grants = role_grants(state, user);
    if let Some(project) = project {
        grants.projects.insert(project.to_owned(), levels);
    } else {
        grants.workspace = Some(levels);
    }
    Ok(grants)
}
