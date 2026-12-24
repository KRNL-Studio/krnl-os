//! Who KRNL Cloud lets into a provisioned core. Cloud owns who may sign in. What a guest may do in a
//! project is the core's (functions/sharing.rs): a change here gives a level only with a project it adds.
use super::*;
use crate::access::{clear_grants, guest_project, own_projects, Perms, Projects};
use crate::functions::sharing::may_share;
use crate::functions::{fields, members::end_membership, str_of};
use krnl_store::sign_in::{self, Binding, Via};
use krnl_store::Write;

pub const PEOPLE_PATH: &str = "/api/admin/cloud-person";

pub const PROJECTS_PATH: &str = "/api/admin/cloud-guest-projects";

#[derive(Deserialize)]
pub(super) struct Selection {
    workspace: Uuid,
    member: Option<String>,
    /// None asks only who the guests are.
    projects: Vec<String>,
    /// The WorkOS subject of a member who wants to share these projects.
    by: Option<String>,
}

/// What this core lets Cloud offer. A core from before sharing answers 204, with nothing.
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Sharing {
    /// The levels a project can be shared at.
    pub levels: Vec<String>,
    /// The members who are guests now. One Cloud still lists and this does not was removed here.
    pub guests: Vec<String>,
    /// Whether the person asked about may share the chosen projects.
    pub may_share: bool,
}

// Check before sending mail. An imported guest keeps any live grants they already have.
pub(super) async fn validate(State(app): State<Arc<App>>, Json(input): Json<Selection>) -> Response {
    let checked = tokio::task::spawn_blocking(move || {
        app.store.read(|r| {
            ensure!(app.provisioned_workspace == Some(input.workspace), BootstrapConflict);
            let ws: String =
                r.conn().query_row("SELECT value FROM meta WHERE key=?1", [WORKSPACE_ROW], |r| r.get(0))?;
            let mut projects = input.projects;
            projects.sort();
            projects.dedup();
            for p in &projects {
                ensure!(guest_project(r, &ws, p)?, BootstrapConflict);
            }
            if let Some(id) = input.member {
                let m = r.get(Table::Members, &id)?.context("missing member")?;
                ensure!(!m.contains_key("supportId"), BootstrapConflict);
                ensure!(m["workspaceId"] == ws && m["role"] == "guest" && m["kind"] == "human", BootstrapConflict);
                let Projects::Only(mut held) = own_projects(r, &m)? else { return Err(BootstrapConflict.into()) };
                held.sort();
                ensure!(held.is_empty() || held == projects, BootstrapConflict);
            }
            let by = input.by.map(|subject| Identity {
                token_identifier: format!("workos|{subject}"),
                name: String::new(),
                email: String::new(),
            });
            Ok(Sharing {
                levels: ShareLevel::ALL.map(String::from).to_vec(),
                guests: guests(r)?.into_iter().map(|(member, _)| member).collect(),
                may_share: match by {
                    Some(by) if !projects.is_empty() => may_share(&Ctx::new(&app, &by), r, &ws, &projects)?,
                    _ => false,
                },
            })
        })
    })
    .await;
    match checked {
        Ok(Ok(sharing)) => Json(sharing).into_response(),
        _ => StatusCode::CONFLICT.into_response(),
    }
}

/// The current guests: their member id and their sign-in.
fn guests(r: &krnl_store::Read) -> Result<Vec<(String, String)>> {
    let mut q = r.conn().prepare(
        "SELECT m.id, coalesce(u.doc->>'$.tokenIdentifier', '') FROM members m JOIN users u ON u.id=m.doc->>'$.userId'
         WHERE m.doc->>'$.supportId' IS NULL AND m.doc->>'$.role'='guest' AND m.doc->>'$.kind'='human' AND coalesce(m.doc->>'$.removed',0)=0
           AND m.doc->>'$.workspaceId'=(SELECT value FROM meta WHERE key=?1)",
    )?;
    let rows = q.query_map([WORKSPACE_ROW], |r| Ok((r.get(0)?, r.get(1)?)))?;
    Ok(rows.collect::<krnl_store::rusqlite::Result<_>>()?)
}

/// Read back whom besides its owner a Solo core signs in.
pub(crate) fn read_guests(app: &App) -> Result<()> {
    if app.provisioned_workspace.is_some() && app.remote_auth.workos_org().is_none() {
        let all = app.store.read(guests)?;
        app.remote_auth.guests.replace(all.into_iter().map(|(_, sign_in)| sign_in).collect());
    }
    Ok(())
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub enum AccountChange {
    Lock { at: i64 },
    Cancel,
    Delete,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct PersonChange {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account: Option<AccountChange>,
    pub workspace: Uuid,
    /// None on Solo, which has no organisation: its guests are let in one by one.
    pub organisation: Option<String>,
    pub subject: String,
    pub email: String,
    pub role: Option<String>,
    #[serde(default)]
    pub projects: Vec<String>,
    /// The level of a project this adds, when it is not `view`. Never one a guest is already in.
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub levels: std::collections::BTreeMap<String, ShareLevel>,
    /// A specific former identity selected by the owner after a move.
    pub member: Option<String>,
    /// The control audit sequence. A delayed retry must never undo a later removal.
    pub revision: i64,
}

pub(super) async fn change(State(app): State<Arc<App>>, Json(input): Json<PersonChange>) -> Response {
    match tokio::task::spawn_blocking(move || apply(&app, input)).await {
        Ok(Ok(member)) => Json(json!({"member":member})).into_response(),
        _ => StatusCode::CONFLICT.into_response(),
    }
}

pub(super) fn apply(app: &App, input: PersonChange) -> Result<Option<String>> {
    let _permit = app.shutdown.write_permit().context("stopping")?;
    ensure!(!app.read_only() && app.provisioned_workspace == Some(input.workspace), BootstrapConflict);
    ensure!(app.remote_auth.workos_org() == input.organisation.as_deref(), BootstrapConflict);
    ensure!(matches!(input.role.as_deref(), None | Some("member" | "guest" | "admin")), BootstrapConflict);
    // Solo has one member, its owner. Everyone else is a guest.
    if input.organisation.is_none() {
        ensure!(matches!(input.role.as_deref(), None | Some("guest")), BootstrapConflict);
        ensure!(app.remote_auth.cloud_person(&format!("workos|{}", input.subject)), BootstrapConflict);
    }
    ensure!(
        input
            .subject
            .strip_prefix("user_")
            .is_some_and(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric())),
        BootstrapConflict
    );
    let identity = Identity {
        token_identifier: format!("workos|{}", input.subject),
        // Leave a placeholder until the first sign-in. Otherwise the email
        // prefix would look like a name the member had chosen.
        name: "Someone".into(),
        email: input.email.clone(),
    };
    let ctx = Ctx::new(app, &identity);
    let ((member, revoked), writes) = app.store.write_tracked(|w| {
        let mut revoked = None;
        let member = apply_transaction(&ctx, w, input, &mut revoked)?;
        Ok((member, revoked))
    })?;
    if let Some((user, keys)) = revoked {
        app.hub.admissions.send_modify(|a| a.revoke(&user, keys));
    }
    read_guests(app)?;
    crate::scheduler::announce(app, &writes);
    Ok(member)
}

fn apply_transaction(
    ctx: &Ctx,
    w: &Write,
    input: PersonChange,
    revoked: &mut Option<(String, bool)>,
) -> Result<Option<String>> {
    let conn = w.conn();
    let workspace: String = conn.query_row("SELECT value FROM meta WHERE key=?1", [WORKSPACE_ROW], |r| r.get(0))?;
    let key = format!("cloud_person_{}_{}", input.workspace, input.subject);
    let prior: i64 = conn
        .query_row("SELECT CAST(value AS INTEGER) FROM meta WHERE key=?1", [&key], |r| r.get(0))
        .optional()?
        .unwrap_or_default();
    ensure!(input.revision > 0 && input.revision >= prior, BootstrapConflict);
    conn.execute("INSERT OR REPLACE INTO meta VALUES (?1,?2)", (&key, input.revision.to_string()))?;
    let token = &ctx.identity.token_identifier;
    let unbound = sign_in::bound_user(w, token)? == Binding::Unbound;
    if input.account.is_some() {
        ensure!(input.member.is_some(), BootstrapConflict);
        // A purge may already have detached the member and cleared the binding.
        if prior == input.revision {
            return Ok(input.member);
        }
        ensure!(!unbound, BootstrapConflict);
    }
    if unbound && input.role.is_none() {
        return Ok(None);
    }
    if unbound {
        bind_person(ctx, w, &workspace, &input)?;
    }
    let user = ctx.user(w)?.ok_or(BootstrapConflict)?;
    let existing = w.first(Table::Members, &[("workspaceId", json!(workspace)), ("userId", user["_id"].clone())])?;
    if input.account.is_some() {
        ensure!(existing.is_some(), BootstrapConflict);
    }
    let mut member = None;
    let mut held = std::collections::HashMap::new();
    if let Some(m) = &existing {
        ensure!(!m.contains_key("supportId"), BootstrapConflict);
        let id = str_of(m, "_id");
        ensure!(
            m["kind"] == "human" && m["role"] != "owner" && input.member.as_ref().is_none_or(|expected| expected == id),
            BootstrapConflict
        );
        member = Some(id.to_owned());
        if prior == input.revision {
            return Ok(member);
        }
        // A mutation receipt can contain data the caller has just lost access to.
        conn.execute("DELETE FROM receipts WHERE owner=?1", [token])?;
        let uid = str_of(&user, "_id");
        if let Some(action) = input.account {
            use crate::functions::{account_deletion, members};
            if !matches!(action, AccountChange::Cancel) {
                *revoked = Some((uid.to_owned(), true));
            }
            match action {
                AccountChange::Delete => {
                    ensure!(input.role.is_none(), BootstrapConflict);
                    members::end_for_deleted_account(ctx, w, m)?;
                    account_deletion::purge_account(w, uid.to_owned())?;
                    return Ok(member);
                }
                AccountChange::Lock { at } => {
                    ensure!(at > 0, BootstrapConflict);
                    w.patch(
                        Table::Users,
                        uid,
                        fields(json!({"deletion":{
                            "cloud":true, "at":at*1000, "requestedAt":(at-7*86400)*1000
                        }})),
                    )?;
                    if input.role.is_some() {
                        ensure!(m.get("removed") != Some(&json!(true)), BootstrapConflict);
                        members::disconnect_member(ctx, w, m)?;
                        return Ok(member);
                    }
                }
                AccountChange::Cancel => {
                    ensure!(input.role.is_some() && m.get("removed") != Some(&json!(true)), BootstrapConflict);
                    w.patch(Table::Users, uid, fields(json!({"deletion":null})))?;
                    return Ok(member);
                }
            }
        } else if user.get("deletion").and_then(|d| d.get("cloud")) == Some(&json!(true)) {
            // Removal raced an accepted cancellation. Never leave a stale lock.
            ensure!(input.role.is_none(), BootstrapConflict);
            w.patch(Table::Users, uid, fields(json!({"deletion":null})))?;
        }
        if input.role.as_deref() == Some("guest") && m["role"] == "guest" {
            // Keep what a guest already has in each project. Someone brought in from another server gets no
            // more than the level they were invited at.
            let grants = w.scan(Table::Grants, &[("memberId", json!(id))], krnl_store::Order::Asc, None)?;
            for g in crate::access::take(grants, usize::MAX, |_| true) {
                let project = str_of(&g, "projectId").to_owned();
                let mut perms = Perms::of(&g["perms"])?;
                if unbound {
                    perms = perms.min(level_in(&input.levels, &project));
                }
                held.insert(project, perms);
            }
        }
        *revoked = Some((uid.to_owned(), false));
        if m.get("removed") != Some(&json!(true))
            && (input.role.is_none()
                || (input.role.as_deref() == Some("guest") && (unbound || m["role"] != "guest"))
                || (input.role.as_deref() == Some("member") && m["role"] == "admin"))
        {
            end_membership(ctx, w, m)?;
            *revoked = Some((uid.to_owned(), true));
        }
    }
    let Some(role) = input.role else { return Ok(member) };
    let id = if let Some(id) = member {
        w.patch(Table::Members, &id, fields(json!({"removed":false,"role":role})))?;
        id
    } else {
        ensure!(input.member.is_none(), BootstrapConflict);
        w.insert(
            Table::Members,
            fields(json!({
                "workspaceId":workspace,"kind":"human","userId":user["_id"],"name":user["name"],"role":role
            })),
        )?
    };
    if role == "guest" {
        ensure!(!input.projects.is_empty(), BootstrapConflict);
        clear_grants(w, &id)?;
        for project in input.projects.into_iter().collect::<std::collections::BTreeSet<_>>() {
            // A project can disappear between sending the invitation and accepting it.
            if guest_project(w, &workspace, &project)? {
                let perms = held.get(&project).copied().filter(|p| p.any());
                let perms = perms.unwrap_or_else(|| level_in(&input.levels, &project));
                w.insert(
                    Table::Grants,
                    fields(json!({"workspaceId":workspace,"memberId":id,"projectId":project,"perms":perms})),
                )?;
            }
        }
    } else if !unbound || input.member.is_none() {
        clear_grants(w, &id)?;
        w.insert(Table::Grants, fields(json!({"workspaceId":workspace,"memberId":id,"perms":Perms::ALL_EDIT})))?;
    }
    Ok(Some(id))
}

fn level_in(levels: &std::collections::BTreeMap<String, ShareLevel>, project: &str) -> Perms {
    levels.get(project).copied().unwrap_or(ShareLevel::View).perms(false)
}

fn bind_person(ctx: &Ctx, w: &Write, workspace: &str, input: &PersonChange) -> Result<()> {
    let token = &ctx.identity.token_identifier;
    if let Some(id) = &input.member {
        let m = w.get(Table::Members, id)?.ok_or(BootstrapConflict)?;
        ensure!(!m.contains_key("supportId"), BootstrapConflict);
        ensure!(
            m["workspaceId"] == workspace
                && m["kind"] == "human"
                && m["role"] != "owner"
                && m.get("removed") != Some(&json!(true))
                && m["role"].as_str() == input.role.as_deref(),
            BootstrapConflict
        );
        let uid = str_of(&m, "userId");
        let user = w.get(Table::Users, uid)?.ok_or(BootstrapConflict)?;
        let recorded = str_of(&user, "email").trim().to_ascii_lowercase();
        // An owner can supply an absent address, never replace an existing one.
        let conflict: bool = w.conn().query_row(
            "SELECT EXISTS(SELECT 1 FROM users WHERE id!=?1
             AND (lower(doc->>'$.email')=?2 OR doc->>'$.tokenIdentifier'=?3))",
            (uid, &input.email, token),
            |r| r.get(0),
        )?;
        ensure!(
            (recorded.is_empty() || recorded == input.email)
                && !conflict
                && !input.email.is_empty()
                && w.first(Table::DeviceSignIns, &[("userId", json!(uid))])?.is_none(),
            BootstrapConflict
        );
        sign_in::bind(w, token, uid, Via::Import)?;
        w.patch(Table::Users, uid, fields(json!({"tokenIdentifier":token,"email":input.email})))?;
    } else {
        // An imported person must be chosen explicitly. Email alone never proves ownership.
        let conflict: bool = w.conn().query_row(
            "SELECT EXISTS(SELECT 1 FROM users WHERE lower(doc->>'$.email')=?1 OR doc->>'$.tokenIdentifier'=?2)",
            (&input.email, token),
            |r| r.get(0),
        )?;
        ensure!(!conflict, BootstrapConflict);
        users_ensure(ctx, w, json!({}))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::access::granted_perms;
    use crate::functions::members;
    use crate::remote_auth::{RemoteAuth, Verified, WorkosConfig};
    use krnl_store::test_support::test_dir;
    use serde_json::Value;

    fn person(subject: &str, role: Option<&str>, revision: i64) -> PersonChange {
        PersonChange {
            account: None,
            workspace: Uuid::from_u128(1),
            organisation: Some("org_team".into()),
            levels: Default::default(),
            subject: subject.into(),
            email: "person@example.test".into(),
            member: None,
            projects: vec![],
            role: role.map(String::from),
            revision,
        }
    }

    fn team(dir: &krnl_store::test_support::TempDir) -> (App, Identity) {
        core(dir, Some("org_team"))
    }

    /// A Team core, or a Solo one with no organisation.
    fn core(dir: &krnl_store::test_support::TempDir, organisation: Option<&str>) -> (App, Identity) {
        let store = Store::open(&dir.path().join("core.db"), &[7; 32]).unwrap();
        let id = Uuid::from_u128(1);
        bind_workspace(&store, Some(id), true).unwrap();
        let owner =
            Identity { token_identifier: "workos|user_owner".into(), name: String::new(), email: String::new() };
        let mut app = App::new(store, owner.clone(), None);
        let mut config = WorkosConfig::new("https://keys.example.test".parse().unwrap(), "https://issuer.example.test");
        config.org_id = organisation.map(String::from);
        config.subject = organisation.is_none().then(|| "user_owner".to_owned());
        app.install_remote_auth(RemoteAuth::workos(config, None).unwrap());
        app.set_provisioned_workspace(Some(id));
        bootstrap(
            &app,
            WorkspaceBootstrap {
                workspace_id: id,
                owner_subject: "user_owner".into(),
                organisation: organisation.map(String::from),
                name: "Team".into(),
                seed: None,
                verification: None,
            },
        )
        .unwrap();
        (app, owner)
    }

    fn project_guest(app: &App, revision: i64) -> PersonChange {
        let projects = app
            .store
            .write(|w| {
                let ws: String =
                    w.conn().query_row("SELECT value FROM meta WHERE key=?1", [WORKSPACE_ROW], |r| r.get(0))?;
                (0..2).map(|_| w.insert(Table::Projects, fields(json!({"workspaceId":ws,"status":"active"})))).collect()
            })
            .unwrap();
        PersonChange { projects, ..person("user_person", Some("guest"), revision) }
    }

    #[tokio::test]
    async fn support_takes_no_guest_place_and_cannot_be_invited_or_rebound() {
        let dir = test_dir("support-guest-");
        let (app, _) = team(&dir);
        let app = Arc::new(app);
        let mut change = project_guest(&app, 1);
        let member = app
            .store
            .write(|w| {
                let project = w.get(Table::Projects, &change.projects[0])?.unwrap();
                let permission = krnl_core::new_id(Table::SupportAccess);
                let user =
                    w.insert(Table::Users, fields(json!({"tokenIdentifier":format!("support|{permission}")})))?;
                w.insert(
                    Table::Members,
                    fields(json!({
                        "workspaceId":project["workspaceId"], "kind":"human", "role":"guest",
                        "name":"KRNL Studio support", "supportId":permission, "userId":user
                    })),
                )
            })
            .unwrap();
        assert!(checked(&app, &change.projects, None).await.guests.is_empty());
        let input = Selection {
            workspace: change.workspace,
            projects: change.projects.clone(),
            member: Some(member.clone()),
            by: None,
        };
        assert_eq!(validate(State(app.clone()), Json(input)).await.status(), StatusCode::CONFLICT);
        change.member = Some(member);
        assert!(apply(&app, change).is_err());
    }

    /// A project's level for a guest, as the core holds it.
    fn level(app: &App, member: &str, project: &str) -> Perms {
        app.store.read(|r| Ok(granted_perms(r, &r.get(Table::Members, member)?.unwrap(), Some(project))?)).unwrap()
    }

    async fn checked(app: &Arc<App>, projects: &[String], by: Option<&str>) -> Sharing {
        let input = Selection {
            workspace: Uuid::from_u128(1),
            projects: projects.to_vec(),
            member: None,
            by: by.map(String::from),
        };
        let response = validate(State(app.clone()), Json(input)).await;
        assert_eq!(response.status(), StatusCode::OK);
        serde_json::from_slice(&axum::body::to_bytes(response.into_body(), 9999).await.unwrap()).unwrap()
    }

    /// Solo has no organisation: its owner signs in, and so does each guest while they are one, with no
    /// new settings and no restart. The level is the core's once the guest is in.
    #[tokio::test]
    async fn a_solo_core_lets_guests_in_at_the_level_asked_and_keeps_what_was_changed_here() {
        let dir = test_dir("cloud-solo-");
        let (app, owner) = core(&dir, None);
        let app = Arc::new(app);
        let invited = |revision, levels: &[(usize, ShareLevel)]| {
            let guest = PersonChange { organisation: None, ..project_guest(&app, revision) };
            PersonChange { levels: levels.iter().map(|(n, l)| (guest.projects[*n].clone(), *l)).collect(), ..guest }
        };
        assert!(app.remote_auth.guests.all().is_empty());
        for role in ["member", "admin"] {
            let wrong = PersonChange { role: Some(role.into()), ..invited(1, &[]) };
            assert!(apply(&app, wrong).is_err(), "Solo has one member, its owner");
        }
        assert!(apply(&app, PersonChange { organisation: Some("org_team".into()), ..invited(1, &[]) }).is_err());
        let first = invited(1, &[(0, ShareLevel::Edit)]);
        let mid = apply(&app, first.clone()).unwrap().unwrap();
        let [edited, viewed] = &first.projects[..] else { unreachable!() };
        assert_eq!(level(&app, &mid, edited), ShareLevel::Edit.perms(false));
        assert_eq!(level(&app, &mid, viewed), ShareLevel::View.perms(false));
        assert_eq!(app.remote_auth.guests.all(), ["workos|user_person"]);

        // The owner changes a level here. Neither the same change sent again after a lost reply, nor a
        // later one from Cloud that adds a project, puts the old level back.
        let ctx = Ctx::new(&app, &owner);
        let call = |path: &str, args: Value| {
            let Some(crate::functions::Run::Mutation(run)) = crate::functions::find(path, "mutation") else { panic!() };
            app.store.write(|w| Ok(run(&ctx, w, args)?)).unwrap()
        };
        call("sharing:setLevel", json!({"projectId":edited,"memberId":mid,"level":"comment"}));
        assert_eq!(apply(&app, first.clone()).unwrap().as_deref(), Some(&*mid));
        assert_eq!(level(&app, &mid, edited), ShareLevel::Comment.perms(false));
        let mut more = invited(2, &[]);
        let added = more.projects.pop().unwrap();
        more.projects = vec![edited.clone(), added.clone()];
        more.levels = [(edited.clone(), ShareLevel::Edit), (added.clone(), ShareLevel::Edit)].into();
        apply(&app, more.clone()).unwrap();
        assert_eq!(level(&app, &mid, edited), ShareLevel::Comment.perms(false));
        assert_eq!(level(&app, &mid, &added), ShareLevel::Edit.perms(false));

        // The list a restarted core reads back is the same one.
        app.remote_auth.guests.replace(Default::default());
        read_guests(&app).unwrap();
        assert_eq!(app.remote_auth.guests.all(), ["workos|user_person"]);
        assert_eq!(checked(&app, &[], None).await.guests, std::slice::from_ref(&mid));

        // Stopped here, their sessions end with the last project, they sign in no more, and Cloud hears that
        // they are gone.
        for identity in [owner.token_identifier.as_str(), "workos|user_person"] {
            let identity = Identity { token_identifier: identity.to_owned(), ..owner.clone() };
            let verified = Verified { identity, is_admin: false, expires_at: None, workspace_id: None };
            let cloud = crate::remote_auth::session::MadeFrom::Cloud;
            app.remote_auth.sessions.create(&app, verified, cloud, None, None).unwrap();
        }
        for (project, held) in [(edited, 2), (&added, 1)] {
            call("sharing:stop", json!({"projectId":project,"memberId":mid}));
            assert_eq!(app.remote_auth.sessions.held(), held);
        }
        assert!(app.remote_auth.guests.all().is_empty());
        assert!(checked(&app, &[], None).await.guests.is_empty());
        // The last change sent again brings nobody back. A new invitation does, at its own level.
        assert_eq!(apply(&app, more).unwrap().as_deref(), Some(&*mid));
        assert!(apply(&app, first.clone()).is_err());
        assert_eq!(level(&app, &mid, edited), Perms::NONE);
        assert!(app.remote_auth.guests.all().is_empty());
        let again = invited(3, &[(1, ShareLevel::Comment)]);
        let project = again.projects[1].clone();
        assert_eq!(apply(&app, again).unwrap(), Some(mid.clone()));
        assert_eq!(level(&app, &mid, &project), ShareLevel::Comment.perms(false));
        assert_eq!(level(&app, &mid, edited), Perms::NONE);
    }

    /// What Cloud may offer is this core's to say, and so is whether a member may share.
    #[tokio::test]
    async fn the_core_says_which_levels_it_takes_and_who_may_share() {
        let dir = test_dir("cloud-may-share-");
        let (app, owner) = team(&dir);
        let app = Arc::new(app);
        apply(&app, person("user_person", Some("member"), 1)).unwrap();
        let projects = project_guest(&app, 2).projects;
        let answer = checked(&app, &projects, Some("user_person")).await;
        assert_eq!((answer.levels, answer.may_share), (ShareLevel::ALL.map(String::from).to_vec(), false));
        assert!(checked(&app, &projects, Some("user_owner")).await.may_share);
        assert!(!checked(&app, &projects, Some("user_nobody")).await.may_share);
        let on = |w: &Write| {
            let ws: String =
                w.conn().query_row("SELECT value FROM meta WHERE key=?1", [WORKSPACE_ROW], |r| r.get(0))?;
            let args = json!({"workspaceId":ws,"on":true});
            let Some(crate::functions::Run::Mutation(run)) =
                crate::functions::find("sharing:setMembersCanShare", "mutation")
            else {
                panic!()
            };
            Ok(run(&Ctx::new(&app, &owner), w, args)?)
        };
        app.store.write(on).unwrap();
        assert!(checked(&app, &projects, Some("user_person")).await.may_share);
        // Never with nothing chosen, and never a project that is not there.
        assert!(!checked(&app, &[], Some("user_person")).await.may_share);
    }

    #[test]
    fn guest_project_grants_survive_lock_and_cancel_and_end_on_expiry() {
        let dir = test_dir("cloud-guest-lock-");
        let (app, _) = team(&dir);
        let guest = project_guest(&app, 1);
        let projects = guest.projects.clone();
        let mid = apply(&app, guest).unwrap().unwrap();
        let grants = || {
            app.store
                .read(|r| {
                    let rows = r.scan(Table::Grants, &[("memberId", json!(mid))], krnl_store::Order::Asc, None)?;
                    Ok(crate::access::take(rows, usize::MAX, |_| true))
                })
                .unwrap()
        };
        let before = grants();
        assert_eq!(before.len(), 2);
        for project in projects {
            assert!(before.iter().any(|g| g["projectId"] == project && g["perms"] == json!(Perms::VIEW)));
        }
        let change = |revision, role, action| PersonChange {
            account: Some(action),
            member: Some(mid.clone()),
            ..person("user_person", role, revision)
        };
        let lock = || AccountChange::Lock { at: 1_900_000_000 };
        apply(&app, change(2, Some("guest"), lock())).unwrap();
        assert_eq!(grants(), before);
        apply(&app, change(3, Some("guest"), AccountChange::Cancel)).unwrap();
        assert_eq!(grants(), before);
        apply(&app, change(4, Some("guest"), lock())).unwrap();
        apply(&app, change(5, None, AccountChange::Delete)).unwrap();
        assert!(grants().is_empty());
    }

    #[test]
    fn deletion_survives_removal_and_retries_without_rebinding_the_deleted_author() {
        let dir = test_dir("cloud-delete-");
        let (app, _) = team(&dir);
        let mid = apply(&app, project_guest(&app, 1)).unwrap().unwrap();
        let (uid, history, message, grant, pairing) = app
            .store
            .write(|w| {
                let m = w.get(Table::Members, &mid)?.unwrap();
                let uid = str_of(&m, "userId").to_owned();
                let ws = &m["workspaceId"];
                let history = w.insert(Table::HistorySessions, fields(json!({"userId":uid,"endedAt":1})))?;
                let message =
                    w.insert(Table::Messages, fields(json!({"workspaceId":ws,"authorId":mid,"body":"Keep this"})))?;
                let grant =
                    w.insert(Table::McpGrants, fields(json!({"userId":uid,"workspaceId":ws,"memberId":mid})))?;
                let pairing = w.insert(Table::Pairings, fields(json!({"workspaceId":ws,"createdBy":mid})))?;
                Ok((uid, history, message, grant, pairing))
            })
            .unwrap();
        let change = |revision, role, action| PersonChange {
            account: Some(action),
            member: Some(mid.clone()),
            ..person("user_person", role, revision)
        };
        let lock = || AccountChange::Lock { at: 1_900_000_000 };
        apply(&app, change(2, Some("guest"), lock())).unwrap();
        app.store
            .read(|r| {
                assert!(r.get(Table::McpGrants, &grant)?.unwrap().contains_key("revokedAt"));
                assert!(r.get(Table::Pairings, &pairing)?.is_none());
                assert!(r.get(Table::HistorySessions, &history)?.is_some());
                Ok(())
            })
            .unwrap();
        apply(&app, change(3, None, lock())).unwrap();
        for _ in 0..2 {
            apply(&app, change(4, None, AccountChange::Delete)).unwrap();
        }
        assert!(apply(&app, change(2, Some("guest"), lock())).is_err());
        app.store
            .read(|r| {
                assert!(r.get(Table::Users, &uid)?.is_none());
                assert!(r.get(Table::HistorySessions, &history)?.is_none());
                assert_eq!(r.get(Table::Messages, &message)?.unwrap()["authorId"], mid);
                let m = r.get(Table::Members, &mid)?.unwrap();
                assert_eq!(m["name"], "Deleted user");
                assert!(!m.contains_key("userId"));
                assert_eq!(m["removed"], true);
                Ok(())
            })
            .unwrap();
        let new = apply(&app, project_guest(&app, 5)).unwrap().unwrap();
        assert_ne!(new, mid);
        assert!(apply(&app, change(4, None, AccountChange::Delete)).is_err());
    }

    #[test]
    fn cloud_roles_are_enforced_by_the_core_and_removed_people_keep_their_identity() {
        let dir = test_dir("cloud-people-");
        let (app, owner) = team(&dir);
        let mut wrong = person("user_person", Some("guest"), 1);
        wrong.organisation = Some("org_wrong".into());
        assert!(apply(&app, wrong).is_err());
        assert!(apply(&app, person("user_owner", None, 1)).is_err());
        assert!(apply(&app, person("user_owner", Some("guest"), 1)).is_err());
        assert!(apply(&app, person("user_person", Some("owner"), 1)).is_err());
        let mid = apply(&app, person("user_person", Some("member"), 1)).unwrap().unwrap();
        let rights = || {
            app.store
                .read(|r| {
                    let m = r.get(Table::Members, &mid)?.unwrap();
                    Ok((m["role"].clone(), granted_perms(r, &m, None)?, m.get("removed") == Some(&json!(true))))
                })
                .unwrap()
        };
        assert_eq!(rights(), (json!("member"), Perms::ALL_EDIT, false));
        let project = app
            .store
            .write(|w| {
                let ws = w.get(Table::Members, &mid)?.unwrap()["workspaceId"].clone();
                w.insert(Table::Projects, fields(json!({"workspaceId":ws,"status":"active"})))
            })
            .unwrap();
        let guest = || PersonChange { projects: vec![project.clone()], ..person("user_person", Some("guest"), 2) };
        assert!(apply(&app, person("user_person", Some("guest"), 2)).is_err());
        apply(&app, guest()).unwrap();
        apply(&app, guest()).unwrap();
        assert_eq!(rights(), (json!("guest"), Perms::NONE, false));
        app.store
            .read(|r| {
                let m = r.get(Table::Members, &mid)?.unwrap();
                assert_eq!(granted_perms(r, &m, Some(&project))?, Perms::VIEW);
                Ok(())
            })
            .unwrap();
        let ctx = Ctx::new(&app, &owner);
        app.store
            .write(|w| {
                assert!(members::set_role(&ctx, w, json!({"memberId":mid,"role":"admin"})).is_err());
                assert!(members::set_access(&ctx, w, json!({"memberId":mid,"perms":Perms::ALL_EDIT})).is_err());
                assert!(members::remove(&ctx, w, json!({"memberId":mid})).is_err());
                Ok(())
            })
            .unwrap();
        apply(&app, person("user_person", None, 3)).unwrap();
        assert!(rights().2);
        assert!(apply(&app, person("user_person", Some("member"), 2)).is_err());
        assert_eq!(apply(&app, person("user_person", Some("member"), 4)).unwrap(), Some(mid.clone()));
        assert_eq!(rights(), (json!("member"), Perms::ALL_EDIT, false));

        let (user, old) = app
            .store
            .write(|w| {
                let workspace = w.get(Table::Members, &mid)?.unwrap()["workspaceId"].clone();
                let user = w.insert(
                    Table::Users,
                    fields(json!({"name":"Former","email":"old@example.test","tokenIdentifier":"local|old"})),
                )?;
                let old = w.insert(
                    Table::Members,
                    fields(
                        json!({"workspaceId":workspace,"name":"Former","kind":"human","userId":user,"role":"guest"}),
                    ),
                )?;
                w.insert(
                    Table::Grants,
                    fields(json!({"memberId":old,"workspaceId":workspace,"projectId":project,"perms":Perms::ALL_EDIT})),
                )?;
                Ok((user, old))
            })
            .unwrap();
        let returning = || PersonChange {
            projects: vec![project.clone()],
            email: "old@example.test".into(),
            ..person("user_old", Some("guest"), 5)
        };
        assert!(apply(&app, returning()).is_err());
        let mut restore = returning();
        restore.member = Some(old.clone());
        let impostor = PersonChange { member: Some(old.clone()), ..person("user_other", Some("guest"), 5) };
        assert!(apply(&app, impostor).is_err());
        let wrong_role = PersonChange { member: Some(old.clone()), role: Some("admin".into()), ..returning() };
        assert!(apply(&app, wrong_role).is_err());
        assert_eq!(apply(&app, restore).unwrap(), Some(old.clone()));
        app.store
            .read(|r| {
                let m = r.get(Table::Members, &old)?.unwrap();
                assert_eq!(m["userId"], user);
                assert_eq!(granted_perms(r, &m, None)?, Perms::NONE);
                assert_eq!(granted_perms(r, &m, Some(&project))?, Perms::VIEW);
                assert!(
                    matches!(sign_in::bound_user(r,"workos|user_old")?,Binding::Bound{user_id,..} if user_id==user)
                );
                Ok(())
            })
            .unwrap();

        app.store
            .write(|w| {
                w.delete(Table::Projects, &project)?;
                let m = w.get(Table::Members, &old)?.unwrap();
                assert_eq!(granted_perms(w, &m, Some(&project))?, Perms::NONE);
                assert!(matches!(own_projects(w, &m)?, Projects::Only(ids) if ids.is_empty()));
                Ok(())
            })
            .unwrap();

        let (without_address, former_member) = app
            .store
            .write(|w| {
                let workspace = w.get(Table::Members, &mid)?.unwrap()["workspaceId"].clone();
                let uid =
                    w.insert(Table::Users, fields(json!({"name":"Former member","tokenIdentifier":"local|former"})))?;
                let old = w.insert(
                    Table::Members,
                    fields(json!({
                        "workspaceId":workspace, "name":"Former member", "kind":"human","userId":uid,"role":"member"
                    })),
                )?;
                Ok((uid, old))
            })
            .unwrap();
        let mut request =
            PersonChange { member: Some(former_member.clone()), ..person("user_former", Some("member"), 6) };
        assert!(apply(&app, request).is_err());
        request = PersonChange {
            member: Some(former_member.clone()),
            email: "former@example.test".into(),
            ..person("user_former", Some("member"), 6)
        };
        assert_eq!(apply(&app, request).unwrap(), Some(former_member));
        app.store
            .read(|r| {
                assert_eq!(r.get(Table::Users, &without_address)?.unwrap()["email"], "former@example.test");
                Ok(())
            })
            .unwrap();
    }
}
