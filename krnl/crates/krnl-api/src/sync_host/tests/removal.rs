use super::*;

#[tokio::test]
async fn sync_member_removal_is_owner_only_retryable_and_projected() {
    let f = Enrolled::new().await;
    let who = call(&f.b, "query", "users:me", json!({})).await;
    let user = who["value"]["_id"].as_str().unwrap();
    let member = f.a.store.read(|r| Ok(peer_member(r, &f.workspace, user)?)).unwrap();
    let member_id = member["_id"].as_str().unwrap();
    let removal = json!({"calls":[{"kind":"mutation","path":"members:remove","opId":"signed-remove-test-01",
        "args":{"memberId":member_id}}]});
    let refused = dispatch_rpc(f.b.clone(), f.b.identity.clone(), removal.clone()).await;
    assert_eq!(refused["results"][0]["errorData"]["code"], "unavailable");
    let first = dispatch_rpc(f.a.clone(), f.a.identity.clone(), removal.clone()).await;
    assert_eq!(first["results"][0]["status"], "success", "{first}");
    let after = f.ah.profile().entries().unwrap();
    assert_eq!(dispatch_rpc(f.a.clone(), f.a.identity.clone(), removal).await, first);
    assert_eq!(f.ah.profile().entries().unwrap(), after);
    let projected = f.a.store.read(|r| r.get(Table::Members, member_id)).unwrap().unwrap();
    assert_eq!(projected["removed"], true);
    assert_eq!(projected["userId"], user);

    let progress = f.bh.pull_next(f.a_address.clone()).await.unwrap();
    assert!(progress.committed > 0);
    let retired = f.bh.profile().device.id();
    let workspace = TypedRowId::new(Table::Workspaces, f.workspace.clone()).unwrap();
    // Native replicas retain a v2 pin. The legacy Profile::state reads the v1 workspace key.
    let owner = signed_state(f.ah.profile(), &workspace).unwrap();
    let received = signed_state(f.bh.profile(), &workspace).unwrap();
    let removal = owner.devices[&retired].removed_by.expect("owner signed a removal");
    assert!(received.live_device(&retired).is_none());
    assert_eq!(received.devices[&retired].removed_by, Some(removal));
    let projected = f.b.store.read(|r| r.get(Table::Members, member_id)).unwrap().unwrap();
    assert_eq!(projected["removed"], true);
    assert_eq!(projected["userId"], user);
    assert!(f.b.store.read(|r| Ok(peer_member(r, &f.workspace, user)?)).is_err());
    f.stop().await;
}

#[tokio::test]
async fn sync_project_grant_reduction_projects_view_on_both_profiles() {
    let f = Enrolled::new().await;
    let who = call(&f.b, "query", "users:me", json!({})).await;
    let user = who["value"]["_id"].as_str().unwrap();
    let member = f.a.store.read(|r| Ok(peer_member(r, &f.workspace, user)?)).unwrap();
    let id = member["_id"].as_str().unwrap();
    let mut grant = f.a.store.read(|r| Ok(project_grant(r, id, &f.project)?.unwrap()["perms"].clone())).unwrap();
    assert_eq!(grant["issues"], "edit");
    grant["issues"] = json!("view");
    call(&f.a, "mutation", ACCESS_PATH, json!({"memberId":id,"projectId":f.project,"perms":grant})).await;
    pull(&f.bh, &f.a_address).await;
    for app in [&f.a, &f.b] {
        let perm =
            app.store.read(|r| Ok(project_grant(r, id, &f.project)?.unwrap()["perms"]["issues"].clone())).unwrap();
        assert_eq!(perm, "view");
    }
    let first = call(
        &f.a,
        "mutation",
        "issues:create",
        json!({"projectId":f.project,"title":"Readable by viewers","status":"todo","priority":2}),
    )
    .await;
    f.round().await;
    let id = &first["value"]["id"];
    assert_eq!(
        call(&f.b, "query", "issues:get", json!({"issueId":id})).await["value"]["issue"]["title"],
        "Readable by viewers"
    );
    let denied = dispatch_rpc(
        f.b.clone(),
        f.b.identity.clone(),
        json!({"calls":[{"kind":"mutation","path":"issues:update","args":{"issueId":id,"title":"Denied"}}]}),
    )
    .await;
    assert_eq!(denied["results"][0]["status"], "error", "{denied}");
    f.stop().await;
}

#[tokio::test]
async fn sync_role_and_wide_grant_changes_keep_the_project_grant_and_are_retryable() {
    let f = Enrolled::new().await;
    let who = call(&f.b, "query", "users:me", json!({})).await;
    let user = who["value"]["_id"].as_str().unwrap();
    let member = f.a.store.read(|r| Ok(peer_member(r, &f.workspace, user)?)).unwrap();
    let member_id = &member["_id"];

    let grant = |issues| json!({"issues":issues,"chat":"none","docs":"none","boards":"none","agents":"none"});
    call(&f.a, "mutation", ACCESS_PATH, json!({"memberId":member_id,"projectId":f.project,"perms":grant("view")}))
        .await;
    call(&f.a, "mutation", ACCESS_PATH, json!({"memberId":member_id,"perms":grant("edit")})).await;
    pull(&f.bh, &f.a_address).await;
    let principal = |app: &App| app.store.read(|r| Ok(peer_member(r, &f.workspace, user)?)).unwrap();
    let perm = |app: &App, project: Option<&str>| {
        let member = principal(app);
        app.store.read(|r| Ok(crate::access::granted_perms(r, &member, project)?.issues)).unwrap()
    };
    assert_eq!(perm(&f.b, None), crate::access::Level::Edit);

    call(&f.a, "mutation", ROLE_PATH, json!({"memberId":member_id,"role":"admin"})).await;
    pull(&f.bh, &f.a_address).await;
    assert_eq!(principal(&f.b)["role"], "admin");
    call(&f.a, "mutation", ACCESS_PATH, json!({"memberId":member_id,"perms":null})).await;

    let body = json!({"calls":[{"kind":"mutation","path":ROLE_PATH,"opId":"lower-role-id-0001",
        "args":{"memberId":member_id,"role":"member"}}]});
    let first = dispatch_rpc(f.a.clone(), f.a.identity.clone(), body.clone()).await;
    assert_eq!(first["results"][0]["status"], "success", "{first}");
    let entries = f.ah.profile().entries().unwrap();
    assert_eq!(dispatch_rpc(f.a.clone(), f.a.identity.clone(), body).await, first);
    assert_eq!(f.ah.profile().entries().unwrap(), entries);
    pull(&f.bh, &f.a_address).await;
    assert_eq!(principal(&f.b)["role"], "member");
    assert_eq!(perm(&f.b, None), crate::access::Level::None);
    assert_eq!(perm(&f.b, Some(&f.project)), crate::access::Level::View);

    let state =
        signed_state(f.bh.profile(), &TypedRowId::new(Table::Workspaces, f.workspace.clone()).unwrap()).unwrap();
    let address = PolicyAddress { place: ControlPlace::Project(f.project.clone()), feature: ControlFeature::Issues };
    let policy = &state.controls.policies[&address];
    assert_eq!(state.scope_right(&f.bh.profile().device.id(), &address, policy.epoch), Some(ScopeRight::View));
    assert!(state.controls.cuts.keys().any(|cut| cut.address == address && cut.device == f.bh.profile().device.id()));
    f.stop().await;
}

#[tokio::test]
async fn sync_bulk_removal_replays_its_result_and_projects_credential_teardown_on_both_cores() {
    let f = Enrolled::new().await;
    let who = call(&f.b, "query", "users:me", json!({})).await;
    let user = who["value"]["_id"].as_str().unwrap();
    let member = f.a.store.read(|r| Ok(peer_member(r, &f.workspace, user)?)).unwrap();
    let id = member["_id"].as_str().unwrap();
    let seed = |app: &App| {
        app.store
            .write(|w| {
                w.project_locally(|w| {
                    let key = w.insert(
                        Table::ApiKeys,
                        crate::functions::fields(json!({
                            "workspaceId":f.workspace,"createdBy":id,"revoked":false
                        })),
                    )?;
                    let mcp = w.insert(
                        Table::McpGrants,
                        crate::functions::fields(json!({
                            "workspaceId":f.workspace,"userId":user,"memberId":id
                        })),
                    )?;
                    let site = w.insert(Table::SiteConnections, crate::functions::fields(json!({"memberId":id})))?;
                    let run = w.insert(
                        Table::Runs,
                        crate::functions::fields(json!({
                            "workspaceId":f.workspace,"deviceKeyId":key,"status":"running","tokenHash":"local-token"
                        })),
                    )?;
                    Ok((key, mcp, site, run))
                })
            })
            .unwrap()
    };
    let a = seed(&f.a);
    let b = seed(&f.b);
    let gone = new_id(Table::Members);
    let request = json!({"calls":[{"kind":"mutation","path":"members:removeMany","opId":"sync-bulk-removal-01",
        "args":{"workspaceId":f.workspace,"memberIds":[id,gone,id]}}]});
    let first = dispatch_rpc(f.a.clone(), f.a.identity.clone(), request.clone()).await;
    assert_eq!(first["results"][0]["value"], json!({"done":1,"skipped":[{"id":gone,"reason":"gone"}]}), "{first}");
    let entries = f.ah.profile().entries().unwrap();
    assert_eq!(dispatch_rpc(f.a.clone(), f.a.identity.clone(), request).await, first);
    assert_eq!(f.ah.profile().entries().unwrap(), entries);
    f.bh.pull_next(f.a_address.clone()).await.unwrap();
    for (app, (key, mcp, site, run)) in [(&f.a, a), (&f.b, b)] {
        app.store
            .read(|r| {
                assert_eq!(r.get(Table::ApiKeys, &key)?.unwrap()["revoked"], true);
                let mcp = r.get(Table::McpGrants, &mcp)?.unwrap();
                assert!(mcp["revokedAt"].is_number());
                assert_eq!(mcp["revokedAt"], r.get(Table::SiteConnections, &site)?.unwrap()["revokedAt"]);
                let run = r.get(Table::Runs, &run)?.unwrap();
                assert_eq!(run["status"], "failed");
                assert!(run.get("tokenHash").is_none_or(Value::is_null));
                assert_eq!(run["endedAt"], mcp["revokedAt"]);
                Ok(())
            })
            .unwrap();
    }
    f.stop().await;
}

#[tokio::test]
async fn sync_agent_member_remove_confirms_the_name_and_has_a_durable_receipt() {
    use crate::functions::agent_dispatch::tests::agent_tool;
    let f = Enrolled::new().await;
    let who = call(&f.b, "query", "users:me", json!({})).await;
    let user = who["value"]["_id"].as_str().unwrap();
    let member = f.a.store.read(|r| Ok(peer_member(r, &f.workspace, user)?)).unwrap();
    let name = &member["name"];
    let key = "test-signed-member-remover";
    let agent = "codex@revocation";
    let ctx = Ctx::new(&f.a, &f.a.identity);
    f.a.store
        .write(|w| {
            let owner = crate::access::require_member(&ctx, w, &f.workspace)?;
            w.insert(
                Table::ApiKeys,
                crate::functions::fields(json!({
                    "workspaceId":f.workspace,"createdBy":owner["_id"],"label":"Removal agent",
                    "tokenHash":crate::functions::sha256_hex(key),"perms":crate::access::Perms::ALL_EDIT
                })),
            )?;
            Ok(())
        })
        .unwrap();
    assert_eq!(agent_tool(&f.a, key, agent, "checkin", json!({})).await.0, 200);
    let rejected = agent_tool(&f.a, key, agent, "member_remove", json!({"member":name,"confirm":"Another name"})).await;
    assert_eq!(rejected.0, 400);
    let args = json!({"member":name,"confirm":name});
    let first = agent_tool(&f.a, key, agent, "member_remove", args.clone()).await;
    assert_eq!(first.0, 200, "{}", first.1);
    let entries = f.ah.profile().entries().unwrap();
    assert_eq!(agent_tool(&f.a, key, agent, "member_remove", args).await, first);
    assert_eq!(f.ah.profile().entries().unwrap(), entries);
    f.bh.pull_next(f.a_address.clone()).await.unwrap();
    assert!(f.b.store.read(|r| Ok(peer_member(r, &f.workspace, user)?)).is_err());
    f.stop().await;
}

#[tokio::test]
async fn sync_member_can_leave_but_cannot_leave_for_another_workspace() {
    let f = Enrolled::new().await;
    f.ah.stop().await.unwrap();
    let address = f.ah.start_local_admission(Net::loopback()).await.unwrap();
    pull(&f.bh, &address).await;
    let denied = dispatch_rpc(
        f.b.clone(),
        f.b.identity.clone(),
        json!({
            "calls":[{"kind":"mutation","path":"members:leave","args":{"workspaceId":new_id(Table::Workspaces)}}]
        }),
    )
    .await;
    assert_eq!(denied["results"][0]["status"], "error");
    let user = call(&f.b, "query", "users:me", json!({})).await["value"]["_id"].as_str().unwrap().to_owned();
    assert!(call(&f.b, "mutation", "members:leave", json!({"workspaceId":f.workspace})).await["value"].is_null());
    f.bh.pull_next(address).await.unwrap();
    assert!(f.b.store.read(|r| Ok(peer_member(r, &f.workspace, &user)?)).is_err());
    f.stop().await;
}

#[tokio::test]
async fn sync_removal_reopens_after_interrupted_teardown_and_keeps_a_late_run_retired() {
    use krnl_core::sync_types::{
        BatchProvenance, Operation, Placement, RowMutation, RowOrigin, TransactionId, WriteKind,
    };
    use krnl_core::Hlc;

    let disk = AppFixture::new();
    let (a, workspace, project) = source(true).await;
    let f = Enrolled::from_pair(a, disk.open(true), workspace.clone(), project).await;
    let user = call(&f.b, "query", "users:me", json!({})).await["value"]["_id"].as_str().unwrap().to_owned();
    let member = f.a.store.read(|r| Ok(peer_member(r, &workspace, &user)?)).unwrap();
    let member = member["_id"].as_str().unwrap();
    let workspace_row = TypedRowId::new(Table::Workspaces, workspace.clone()).unwrap();
    let scope = Scope { workspace: workspace_row.clone(), place: Place::Workspace, feature: Feature::Issues, epoch: 1 };
    let run = TypedRowId::new(Table::Runs, new_id(Table::Runs)).unwrap();
    let author = f.ah.profile().device.id().0 .0;
    let creation = TransactionId([1; 16]);
    let origin = RowOrigin::Created { device: author, transaction: creation };
    let change = |millis, column: &str, value| Operation {
        kind: WriteKind::User,
        hlc: Hlc { millis, counter: 0, device: 1 },
        change: Change::Set { field: Field::Column(column.into()), value },
    };
    let key =
        f.b.store
            .write(|w| {
                w.apply_batch_v2(
                    &BatchProvenance { scope: scope.clone(), author, sequence: 1, batch_hash: [1; 32] },
                    &[RowMutation {
                        transaction: creation,
                        row: run.clone(),
                        origin: origin.clone(),
                        placement: Placement { before: None, after: Some(scope.clone()) },
                        operations: vec![
                            change(1, "_creationTime", json!(1)),
                            change(1, "workspaceId", json!(workspace)),
                            change(1, "requestedBy", json!(member)),
                            change(1, "status", json!("queued")),
                        ],
                    }],
                )?;
                w.project_locally(|w| {
                    w.patch(Table::Runs, run.id(), crate::functions::fields(json!({"tokenHash":"run-fixture"})))?;
                    w.insert(
                        Table::ApiKeys,
                        crate::functions::fields(json!({
                            "workspaceId":workspace,"createdBy":member,"revoked":false
                        })),
                    )
                })
            })
            .unwrap();
    // The sync log and app store are separate commits. Interrupt the app writer at the
    // retirement receipt, after it has staged the run and key changes within its transaction.
    f.b.store
        .write(|w| {
            w.conn().execute_batch(
                "create temp trigger interrupt_retirement before insert on meta
          when new.key like 'sync:projected-removal/2/%'
          begin select raise(abort, 'interrupted before app retirement commit'); end",
            )?;
            Ok(())
        })
        .unwrap();
    call(&f.a, "mutation", "members:remove", json!({"memberId":member})).await;
    let error = f.bh.pull_next(f.a_address.clone()).await.unwrap_err();
    assert!(format!("{error:#}").contains("interrupted before app retirement commit"), "{error:#}");
    let device = f.bh.profile().device.id();
    let state = signed_state(f.bh.profile(), &workspace_row).unwrap();
    let hash = state.devices[&device].removed_by.unwrap();
    let at =
        f.bh.profile().entries().unwrap().into_iter().find(|entry| entry.hash() == hash).unwrap().open().unwrap().at_ms;
    f.b.store
        .read(|r| {
            assert_ne!(r.get(Table::Members, member)?.unwrap().get("removed"), Some(&Value::Bool(true)));
            assert_eq!(r.get(Table::ApiKeys, &key)?.unwrap()["revoked"], false);
            assert_eq!(r.get(Table::Runs, run.id())?.unwrap()["status"], "queued");
            Ok(())
        })
        .unwrap();
    f.stop().await;
    drop(f);

    let replica = disk.open(true);
    let host = SyncHost::prepare(&replica).unwrap();
    assert_eq!(host.profile().device.id(), device);
    let check_retired = |r: &Read<'_>| {
        assert_eq!(r.get(Table::Members, member)?.unwrap()["removed"], true);
        assert_eq!(r.get(Table::ApiKeys, &key)?.unwrap()["revoked"], true);
        let row = r.get(Table::Runs, run.id())?.unwrap();
        assert_eq!(row["status"], "failed");
        assert_eq!(row["endedAt"].as_f64(), Some(at as f64));
        assert!(row.get("tokenHash").is_none());
        Ok(())
    };
    replica.store.read(check_retired).unwrap();

    // Simulate an already verified late row revision at the app apply boundary. A
    // terminal profile has no endpoint from which to fetch a new live run.
    replica
        .store
        .write(|w| {
            w.apply_batch_v2(
                &BatchProvenance { scope: scope.clone(), author, sequence: 2, batch_hash: [2; 32] },
                &[RowMutation {
                    transaction: TransactionId([2; 16]),
                    row: run.clone(),
                    origin,
                    placement: Placement { before: Some(scope.clone()), after: Some(scope.clone()) },
                    operations: vec![change(2, "status", json!("running"))],
                }],
            )?;
            assert_eq!(w.get(Table::Runs, run.id())?.unwrap()["status"], "running");
            Ok(())
        })
        .unwrap();
    host.policy.publish(Scopes::default()).unwrap();
    replica.store.read(check_retired).unwrap();
}

#[tokio::test]
async fn sync_removal_ends_queued_runs_requested_by_the_removed_member_on_both_cores() {
    let f = Enrolled::new().await;
    let user = call(&f.b, "query", "users:me", json!({})).await["value"]["_id"].as_str().unwrap().to_owned();
    let member = f.a.store.read(|r| Ok(peer_member(r, &f.workspace, &user)?)).unwrap();
    let member = member["_id"].as_str().unwrap();
    let seed =
        |app: &Arc<App>| {
            app.store
                .write(|w| {
                    w.project_locally(|w| {
                        let requested = w.insert(Table::Runs, crate::functions::fields(json!({
                "workspaceId":f.workspace,"requestedBy":member,"status":"queued","claimNonceHash":"fixture"
            })))?;
                        let unrelated = w.insert(
                            Table::Runs,
                            crate::functions::fields(json!({
                                "workspaceId":f.workspace,"status":"queued"
                            })),
                        )?;
                        Ok((requested, unrelated))
                    })
                })
                .unwrap()
        };
    let a = seed(&f.a);
    let b = seed(&f.b);
    call(&f.a, "mutation", "members:remove", json!({"memberId":member})).await;
    f.bh.pull_next(f.a_address.clone()).await.unwrap();
    let verify = |app: &Arc<App>, (requested, unrelated): (String, String)| {
        app.store
            .read(|r| {
                let requested = r.get(Table::Runs, &requested)?.unwrap();
                assert_eq!(requested["status"], "failed");
                assert!(requested.get("claimNonceHash").is_none());
                assert!(requested["endedAt"].is_number());
                assert_eq!(r.get(Table::Runs, &unrelated)?.unwrap()["status"], "queued");
                Ok(requested["endedAt"].clone())
            })
            .unwrap()
    };
    assert_eq!(verify(&f.a, a), verify(&f.b, b));
    f.stop().await;
}
