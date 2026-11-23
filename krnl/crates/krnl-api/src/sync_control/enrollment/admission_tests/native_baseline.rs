use super::*;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn sync_native_baseline_seeds_existing_board_chat_and_agent_without_rewriting_source() {
    let shell = TestProfile::new().open(false).await;
    let (workspace_id, existing) = shell
        .app
        .store
        .write(|w| {
            let user = w.insert(Table::Users, fields(json!({"name":"Owner"})))?;
            sign_in::bind(w, &shell.app.identity.token_identifier, &user, sign_in::Via::Ensure)?;
            let workspace = w.insert(Table::Workspaces, fields(json!({"name":"Used workspace","createdBy":user})))?;
            let owner = w.insert(
                Table::Members,
                fields(json!({"workspaceId":workspace,"userId":user,"name":"Owner","role":"owner","kind":"human"})),
            )?;
            let project = w.insert(
                Table::Projects,
                fields(json!({"workspaceId":workspace,"name":"Used project","key":"USED","status":"active"})),
            )?;
            let board = w.insert(
                Table::Boards,
                fields(json!({"workspaceId":workspace,"projectId":project,"name":"Existing board"})),
            )?;
            let comment = w.insert(
                Table::BoardComments,
                fields(json!({"workspaceId":workspace,"boardId":board,"authorId":owner,"body":"Existing comment"})),
            )?;
            let channel = w.insert(
                Table::Channels,
                fields(json!({"workspaceId":workspace,"projectId":project,"name":"Existing channel"})),
            )?;
            let message = w.insert(
                Table::Messages,
                fields(json!({"workspaceId":workspace,"channelId":channel,"authorId":owner,"body":"Existing post"})),
            )?;
            let agent = w.insert(
                Table::Members,
                fields(json!({"workspaceId":workspace,"name":"Existing runner","kind":"agent","hostKeyId":"local"})),
            )?;
            let existing = [
                (Table::Workspaces, workspace.clone()),
                (Table::Members, owner),
                (Table::Projects, project),
                (Table::Boards, board),
                (Table::BoardComments, comment),
                (Table::Channels, channel),
                (Table::Messages, message),
                (Table::Members, agent),
            ]
            .into_iter()
            .map(|(table, id)| Ok((table, w.get(table, &id)?.unwrap())))
            .collect::<anyhow::Result<Vec<_>>>()?;
            Ok((workspace, existing))
        })
        .unwrap();

    let result = shell.execute(Action::Create { workspace_id, device_name: "Source".into() }).await;
    assert!(result.is_ok(), "existing content should enroll: {:?}", result.err());
    shell
        .app
        .store
        .read(|r| {
            for (table, before) in &existing {
                let id = before["_id"].as_str().unwrap();
                assert_eq!(r.get(*table, id)?.as_ref(), Some(before), "source {} changed", table.name());
            }
            Ok(())
        })
        .unwrap();
    let agent = existing.last().unwrap().1["_id"].as_str().unwrap();
    let baseline: Baseline = read_meta(&shell.app.store, BASELINE).unwrap().unwrap();
    assert!(baseline.pages.iter().flat_map(|page| &page.rows).all(|row| row.row.id() != agent));
    shell.shutdown().await.unwrap();
}

async fn pair(a: &Arc<Shell>, b: &Arc<Shell>) {
    let field = |reply: Value, key: &str| reply[key].as_str().unwrap().to_owned();
    let offer = field(a.execute(Action::PairOffer).await.unwrap(), "offer");
    let request =
        field(b.execute(Action::PairRequest { offer, device_name: "Replica".into() }).await.unwrap(), "request");
    let challenge = field(a.execute(Action::PairChallenge { request }).await.unwrap(), "challenge");
    let answer = field(b.execute(Action::PairAnswer { challenge }).await.unwrap(), "answer");
    let code = field(a.execute(Action::PairCompare { answer }).await.unwrap(), "code");
    let approval = field(a.execute(Action::PairApprove { code }).await.unwrap(), "approval");
    b.execute(Action::PairAccept { approval }).await.unwrap();
    for (local, remote) in [(a, b), (b, a)] {
        let mut status = remote.subscribe();
        let address = tokio::time::timeout(Duration::from_secs(10), status.wait_for(|value| value.address.is_some()))
            .await
            .unwrap()
            .unwrap()
            .address
            .clone()
            .unwrap();
        local.execute(Action::Peer { address }).await.unwrap();
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn sync_native_baseline_pins_display_members_without_local_credentials_or_authority() {
    let a = TestProfile::new().open(false).await;
    let b = TestProfile::new().open(false).await;
    let (workspace_id, person, member, actor, form, project, shared_work, local_work) = a
        .app
        .store
        .write(|w| {
            let owner = w.insert(Table::Users, fields(json!({"name":"Owner"})))?;
            sign_in::bind(w, &a.app.identity.token_identifier, &owner, sign_in::Via::Ensure)?;
            let workspace = w.insert(Table::Workspaces, fields(json!({"name":"Forms","createdBy":owner})))?;
            w.insert(
                Table::Members,
                fields(json!({"workspaceId":workspace,"userId":owner,"name":"Owner","role":"owner","kind":"human"})),
            )?;
            let person = w.insert(
                Table::Users,
                fields(json!({"name":"Existing member","email":"private@example.test","tokenIdentifier":"fixture"})),
            )?;
            for i in 0..64 {
                w.insert(
                    Table::Members,
                    fields(json!({"workspaceId":workspace,"name":format!("Display agent {i}"),"role":"member","kind":"agent"})),
                )?;
            }
            let member = w.insert(
                Table::Members,
                fields(json!({"workspaceId":workspace,"userId":person,"name":"Existing member","role":"admin","kind":"human"})),
            )?;
            let actor = w.insert(
                Table::Members,
                fields(json!({"workspaceId":workspace,"name":"Form: Intake","kind":"agent","role":"member",
                    "agent":{"keyId":"local-test-key","runtime":"local"}})),
            )?;
            let project = w.insert(
                Table::Projects,
                fields(json!({"workspaceId":workspace,"name":"Releases","key":"R","status":"active",
                    "whatChanged":[{"productId":"release","origin":"https://example.test","token":"fixture-token"}],
                    "whatsTrue":{"credential":"legacy-fixture-credential"}})),
            )?;
            let database = w.insert(Table::Databases, fields(json!({"workspaceId":workspace,"name":"Intake"})))?;
            let form = w.insert(
                Table::DatabaseForms,
                fields(json!({"workspaceId":workspace,"databaseId":database,"name":"Intake","actorId":actor,
                    "enabled":true,"token":"fixture-form-token","tokenHash":"fixture-form-hash"})),
            )?;
            let install = w.insert(
                Table::GithubInstallations,
                fields(json!({"workspaceId":workspace,"installationId":37,"accountLogin":"fixture"})),
            )?;
            let repo = w.insert(
                Table::GithubRepos,
                fields(json!({"workspaceId":workspace,"projectId":project,"installationId":37,"repoId":38,
                    "fullName":"fixture/shared"})),
            )?;
            let feed = w.insert(
                Table::ReleaseFeeds,
                fields(json!({"workspaceId":workspace,"projectId":project,"githubRepoId":repo,"repoId":38,
                    "productId":"release"})),
            )?;
            let future = now_ms() + 86_400_000;
            let send = w.insert(
                Table::ReleaseSends,
                fields(json!({"workspaceId":workspace,"projectId":project,"until":future})),
            )?;
            let queue = w.insert(
                Table::ReleaseFeedQueue,
                fields(json!({"workspaceId":workspace,"projectId":project,"feedId":feed,"repoId":38,
                    "state":"waiting","due":future,"sendId":send})),
            )?;
            let digest = w.insert(Table::StaleDigests, fields(json!({"day":"2000-01-01","notices":0})))?;
            let scheduled = w.insert(
                Table::ScheduledFunctions,
                fields(json!({"name":"issueAging:digest","scheduledTime":future,"state":{"kind":"pending"},"args":[]})),
            )?;
            let shared_work =
                [(Table::GithubInstallations, install), (Table::GithubRepos, repo), (Table::ReleaseFeeds, feed),
                 (Table::ReleaseSends, send)];
            let local_work =
                [(Table::ReleaseFeedQueue, queue), (Table::StaleDigests, digest), (Table::ScheduledFunctions, scheduled)];
            Ok((workspace, person, member, actor, form, project, shared_work, local_work))
        })
        .unwrap();
    a.execute(Action::Create { workspace_id, device_name: "Source".into() }).await.unwrap();
    pair(&a, &b).await;

    let baseline: Baseline = read_meta(&a.app.store, BASELINE).unwrap().unwrap();
    assert!(baseline.manifest.native_people_format());
    assert!(baseline.pages.len() > 1);
    tokio::time::timeout(Duration::from_secs(25), async {
        loop {
            let arrived = b
                .app
                .store
                .read(|r| {
                    let Some(form) = r.get(Table::DatabaseForms, &form)? else { return Ok(false) };
                    let Some(project) = r.get(Table::Projects, &project)? else { return Ok(false) };
                    for (table, id) in &shared_work {
                        if r.get(*table, id)?.is_none() {
                            return Ok(false);
                        }
                    }
                    let person = r.get(Table::Users, &person)?.unwrap();
                    let member = r.get(Table::Members, &member)?.unwrap();
                    let actor_row = r.get(Table::Members, &actor)?.unwrap();
                    assert_eq!(form["actorId"], actor);
                    assert_eq!(member["role"], "admin");
                    assert_eq!(actor_row["name"], "Form: Intake");
                    assert!(!person.contains_key("email") && !person.contains_key("tokenIdentifier"));
                    assert!(!actor_row.contains_key("agent"));
                    assert!(!form.contains_key("token") && !form.contains_key("tokenHash"));
                    assert_eq!(project["whatChanged"][0]["productId"], "release");
                    assert!(project["whatChanged"][0].get("token").is_none());
                    assert!(!project.contains_key("whatsTrue"));
                    let publications: usize =
                        r.conn().query_row("select count(*) from databaseFormPublications", [], |row| row.get(0))?;
                    assert_eq!(publications, 0);
                    for (table, id) in &local_work {
                        assert!(r.get(*table, id)?.is_none(), "remote execution row in {}", table.name());
                    }
                    Ok(true)
                })
                .unwrap();
            if arrived {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .expect("pinned display members and their existing form arrived on the paired device");
    let settings: Settings = read_meta(&b.app.store, SETTINGS).unwrap().unwrap();
    let state = b.signed(&settings).unwrap().unwrap();
    assert_eq!(state.controls.bindings.len(), 1);
    assert!(state.controls.bindings.values().all(|id| id != &person));
    a.app
        .store
        .read(|r| {
            for (table, id) in &local_work {
                assert!(r.get(*table, id)?.is_some(), "source lost {}", table.name());
            }
            Ok(())
        })
        .unwrap();
    a.shutdown().await.unwrap();
    b.shutdown().await.unwrap();
}
