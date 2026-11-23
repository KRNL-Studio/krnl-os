use super::*;
use crate::functions::agent_dispatch::tests::agent_tool;
use krnl_store::sync_authority_store::Phase;

#[tokio::test]
async fn runner_handoff_transfers_the_retired_generation_and_allows_one_start() {
    let f = Enrolled::new().await;
    f.stop().await;
    let address = f.ah.start_local_admission(Net::loopback()).await.unwrap();
    let peer = f.bh.start_local_admission(Net::loopback()).await.unwrap();
    let who = call(&f.b, "query", "users:me", json!({})).await;
    let member = f.a.store.read(|r| Ok(peer_member(r, &f.workspace, who["value"]["_id"].as_str().unwrap())?)).unwrap();
    call(&f.a, "mutation", ROLE_PATH, json!({"memberId":member["_id"],"role":"admin"})).await;
    pull(&f.bh, &address).await;
    let credential = call(&f.b, "mutation", "keys:create", json!({"workspaceId":f.workspace,"label":"Runner"})).await;
    let key = credential["value"]["key"].as_str().unwrap();
    let name = "codex@handoff-runner";
    let poll = json!({"device":"handoff-runner","agents":[name],"authorize":true,"sealed":true,"levels":true});
    let send = |action, args| agent_tool(&f.b, key, name, action, args);
    let (status, body) = send("runner_poll", poll.clone()).await;
    assert_eq!(status, 200, "{body}");
    let agents = call(&f.a, "query", "runLimits:availability", json!({"workspaceId":f.workspace,"refreshAt":0})).await;
    let runner = agents["value"].as_array().unwrap().iter().find(|row| row["device"] == "handoff-runner").unwrap();
    let run = super::runner_binding::queue_for_runner(&f, &runner["agentId"], &member["_id"]);
    let claimant = |epoch, generation, nonce| {
        json!({
            "id":run, "device":"handoff-runner", "nonce":nonce, "hold":true, "levels":true,
            "authorityEpoch":epoch, "generation":generation
        })
    };
    let old_nonce = "a02ec58a-63a3-4fc9-b756-444641f84323";
    let old_claim = claimant(1, 0, old_nonce);
    let (status, held) = send("run_claim", old_claim.clone()).await;
    assert_eq!(status, 200, "{held}");
    assert_eq!(held["result"]["won"], true);
    assert!(f.ah.handoff_authority(peer.id, 1).is_err());

    // Age only the fixture; the ordinary runner sweep retires the unstarted fence.
    f.a.store
        .write(|w| {
            w.patch(
                Table::Runs,
                &run,
                crate::functions::fields(
                    json!({"startedAt":crate::functions::now_ms() - crate::access::STALE_RUN_MS - 1.0}),
                ),
            )
        })
        .unwrap();
    let (status, body) = send("runner_poll", poll.clone()).await;
    assert_eq!(status, 200, "{body}");
    assert!(body["result"]["runs"].as_array().unwrap().iter().any(|row| row["id"] == run));
    seal(&f.ah);
    pull(&f.bh, &address).await;

    let ticket = f.ah.handoff_authority(peer.id, 1).unwrap();
    assert_eq!(f.ah.handoff_authority(peer.id, 1).unwrap(), ticket);
    assert!(f.ah.accept_authority_handoff(&ticket).is_err());
    pull(&f.bh, &address).await;
    let withheld = send("run_claim", claimant(2, 1, "fc3c12b9-aba4-43b9-bd37-f1bb02468f35")).await;
    assert_ne!(withheld.1["result"]["won"], true);
    assert_eq!(f.bh.accept_authority_handoff(&ticket).unwrap(), 2);
    assert_eq!(f.bh.accept_authority_handoff(&ticket).unwrap(), 2);
    let pin = f.bh.sync.with_active_policy(|state| Ok(authority(state)?.0)).unwrap();
    let resource = format!("run:{}:{run}", runner["agentId"].as_str().unwrap());
    let retired = f.b.store.read(|r| r.authority_reservation(pin.workspace, resource.as_bytes())).unwrap().unwrap();
    assert_eq!((retired.fence.epoch, retired.fence.generation, retired.phase), (1, 1, Phase::Finished));

    f.stop().await;
    f.bh.start_local_admission(Net::loopback()).await.unwrap();
    assert_ne!(send("run_claim", old_claim).await.1["result"]["won"], true);
    let nonce = "3a78efd9-a340-407f-974c-ebb5edc48642";
    let (status, body) = send("run_claim", claimant(2, 1, nonce)).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["result"]["won"], true);
    assert_eq!(body["result"]["fence"]["generation"], 2);
    let redeem = json!({
        "id":run, "nonce":nonce, "requestId":"0123456789abcdeffedcba9876543210",
        "fence":body["result"]["fence"], "operation":"redeem"
    });
    let (status, result) = send("run_update", redeem.clone()).await;
    assert_eq!(status, 200, "{result}");
    assert_eq!(result["result"]["mayStart"], true);
    let (status, result) = send("run_update", redeem).await;
    assert_eq!(status, 200, "{result}");
    assert_eq!(result["result"]["mayStart"], false);
    f.stop().await;
}

async fn policy_call(app: &Arc<App>, path: &str, op: &str, args: Value) -> Value {
    dispatch_rpc(
        app.clone(),
        app.identity.clone(),
        json!({"calls":[{"kind":"mutation","path":path,"opId":op,"args":args}]}),
    )
    .await["results"][0]
        .clone()
}

#[tokio::test]
async fn policy_receipt_rejects_changed_intent() {
    let f = Enrolled::new().await;
    let who = call(&f.b, "query", "users:me", json!({})).await;
    let member = f.a.store.read(|r| Ok(peer_member(r, &f.workspace, who["value"]["_id"].as_str().unwrap())?)).unwrap();
    let op = "policy-changed-intent-01";
    let first = policy_call(&f.a, ROLE_PATH, op, json!({"memberId":member["_id"],"role":"admin"})).await;
    assert_eq!(first["status"], "success", "{first}");
    let entries = f.ah.profile().entries().unwrap();
    let changed = policy_call(&f.a, ROLE_PATH, op, json!({"memberId":member["_id"],"role":"guest"})).await;
    assert_eq!(changed["errorData"]["code"], "bad_request", "{changed}");
    assert_eq!(f.ah.profile().entries().unwrap(), entries);
    f.stop().await;
}

#[tokio::test]
async fn policy_receipt_survives_cleanup_and_authority_handoff() {
    let f = Enrolled::new().await;
    f.stop().await;
    let address = f.ah.start_local_admission(Net::loopback()).await.unwrap();
    let peer = f.bh.start_local_admission(Net::loopback()).await.unwrap();
    let who = call(&f.b, "query", "users:me", json!({})).await;
    let member = f.a.store.read(|r| Ok(peer_member(r, &f.workspace, who["value"]["_id"].as_str().unwrap())?)).unwrap();
    let grant = |issues| {
        json!({"memberId":member["_id"],"perms":{
            "issues":issues,"docs":"none","chat":"none","boards":"none","agents":"none"
        }})
    };
    let op = "policy-expired-receipt-01";
    let first = policy_call(&f.a, ACCESS_PATH, op, grant("view")).await;
    assert_eq!(first["status"], "success", "{first}");
    f.a.store
        .write(|w| {
            w.conn().execute("update receipts set at=0 where op_id=?1", [op])?;
            Ok(())
        })
        .unwrap();
    let later = policy_call(&f.a, ACCESS_PATH, "policy-newer-receipt-01", grant("edit")).await;
    assert_eq!(later["status"], "success", "{later}");
    call(&f.a, "mutation", ROLE_PATH, json!({"memberId":member["_id"],"role":"admin"})).await;
    pull(&f.bh, &address).await;
    let ticket = f.ah.handoff_authority(peer.id, 1).unwrap();
    pull(&f.bh, &address).await;
    assert_eq!(f.bh.accept_authority_handoff(&ticket).unwrap(), 2);
    pull(&f.ah, &peer).await;
    let count = f.bh.profile().entries().unwrap().len();
    assert_eq!(policy_call(&f.a, ACCESS_PATH, op, grant("view")).await, first);
    assert_eq!(f.bh.profile().entries().unwrap().len(), count);
    let access = f.b.store.read(|r| Ok(crate::access::granted_perms(r, &member, None)?.issues)).unwrap();
    assert_eq!(access, crate::access::Level::Edit);
    f.stop().await;
}

#[tokio::test]
async fn staged_policy_receipt_finishes_before_the_restarted_endpoint_serves() {
    let f = Enrolled::new().await;
    let who = call(&f.b, "query", "users:me", json!({})).await;
    let user = who["value"]["_id"].as_str().unwrap();
    let member = || f.a.store.read(|r| Ok(peer_member(r, &f.workspace, user)?)).unwrap();
    let before = member();
    let op = "policy-staged-before-exit";
    let args = json!({"memberId":before["_id"],"role":"admin"});
    let peer = EndpointId::from_bytes(&f.ah.profile().endpoint_id()).unwrap();
    f.ah.stage_policy_change(&f.a, peer, 1, policy_commands::PolicyIntent::Role, Some(op), args.clone()).unwrap();
    assert_eq!(member()["role"], before["role"]);
    f.stop().await;
    f.ah.start_local_admission(Net::loopback()).await.unwrap();
    assert_eq!(member()["role"], "admin");
    let count = f.ah.profile().entries().unwrap().len();
    assert_eq!(policy_call(&f.a, ROLE_PATH, op, args).await["status"], "success");
    assert_eq!(f.ah.profile().entries().unwrap().len(), count);
    f.stop().await;
}

#[tokio::test]
async fn sync_bulk_roles_apply_from_one_control_and_replay_the_first_result() {
    let f = Enrolled::new().await;
    let c = app(true);
    let ch = SyncHost::prepare(&c).unwrap();
    let state = f.ah.profile().state().unwrap();
    let at = now_ms();
    let invite =
        krnl_sync::invite::InviteLink::new(state.workspace, &state.name, f.ah.profile().endpoint_id(), at + 120_000);
    let following = state.follow_all(&f.ah.profile().device, at);
    let entry = SignedEntry::sign(
        Some(state.workspace),
        following.parents,
        at,
        &krnl_identity::Body::Invite {
            key: invite.key().public(),
            role: Role::Member,
            expires_ms: invite.expires_ms,
            license: None,
        },
        &f.ah.profile().device,
    );
    let invite_entries: Vec<_> = following.merges.into_iter().chain([entry]).collect();
    f.ah.sync.retain_controls(&invite_entries).unwrap();
    let join = testing::join(&ch, &invite).unwrap();
    let scope = Scope {
        workspace: TypedRowId::new(Table::Workspaces, f.workspace.clone()).unwrap(),
        place: Place::Project(TypedRowId::new(Table::Projects, f.project.clone()).unwrap()),
        feature: Feature::Issues,
        epoch: 1,
    };
    f.ah.admit_person(join.workspace, &join, &[scope], None, |_, _, _| Ok("fixture".into())).unwrap();
    pull(&f.bh, &f.a_address).await;
    let state = f.ah.profile().state().unwrap();
    let member_id = |device| {
        let (_, user) = state.shared_principal(&device).unwrap();
        f.a.store.read(|r| Ok(peer_member(r, &f.workspace, user)?)).unwrap()["_id"].as_str().unwrap().to_owned()
    };
    let (b, c) = (member_id(f.bh.profile().device.id()), member_id(ch.profile().device.id()));
    let args = json!({"workspaceId":f.workspace,"memberIds":[b,c,b],"role":"guest"});
    let path = "members:setRoleMany";
    let op = "policy-bulk-role-replay-01";
    let prior: BTreeSet<_> = f.ah.profile().entries().unwrap().iter().map(SignedEntry::hash).collect();
    let first = policy_call(&f.a, path, op, args.clone()).await;
    assert_eq!(first["value"], json!({"done":2,"skipped":[]}), "{first}");
    let entries = f.ah.profile().entries().unwrap();
    let batches: Vec<_> = entries
        .iter()
        .filter(|entry| !prior.contains(&entry.hash()))
        .filter_map(|entry| entry.open().unwrap().control)
        .collect();
    assert_eq!(batches.len(), 1);
    let Control::SetMemberRoles { members, policies, .. } = &batches[0].change else {
        panic!("bulk roles need one combined control");
    };
    assert_eq!(members.len(), 2);
    assert!(policies.iter().any(|update| update.cuts.len() >= 2));
    pull(&f.bh, &f.a_address).await;
    for core in [&f.a, &f.b] {
        core.store
            .read(|r| {
                for id in [&b, &c] {
                    assert_eq!(r.get(Table::Members, id)?.unwrap()["role"], "guest");
                }
                Ok(())
            })
            .unwrap();
    }
    let replay = policy_call(&f.a, path, op, args).await;
    assert_eq!(first, replay);
    assert_eq!(entries, f.ah.profile().entries().unwrap());
    f.stop().await;
}

#[tokio::test]
async fn sync_agent_membership_uses_its_owners_authority_and_replays() {
    let f = Enrolled::new().await;
    let who = call(&f.b, "query", "users:me", json!({})).await;
    let user = who["value"]["_id"].as_str().unwrap();
    let b = f.a.store.read(|r| Ok(peer_member(r, &f.workspace, user)?)).unwrap();
    let credential = call(&f.a, "mutation", "keys:create", json!({"workspaceId":f.workspace,"label":"Decider"})).await;
    let key = credential["value"]["key"].as_str().unwrap();
    let agent = "policy@decider";
    assert_eq!(agent_tool(&f.a, key, agent, "checkin", json!({})).await.0, 200);
    let alias = "policy@decider-alias";
    let alias_key = call(&f.a, "mutation", "keys:create", json!({"workspaceId":f.workspace,"label":"Alias"})).await;
    let (status, answer) =
        agent_tool(&f.a, alias_key["value"]["key"].as_str().unwrap(), alias, "checkin", json!({})).await;
    assert_eq!(status, 200, "{answer}");
    let alias =
        f.a.store
            .read(|r| r.first(Table::Members, &[("workspaceId", json!(f.workspace)), ("name", json!(alias))]))
            .unwrap()
            .unwrap();
    let alias_to = if alias["role"] == "guest" { "member" } else { "guest" };
    let id = &alias["_id"];
    let refused = agent_tool(
        &f.a,
        key,
        agent,
        "member_role",
        json!({"member":id, "role":alias_to, "operationId":"policy-agent-unsigned-01"}),
    )
    .await
    .1;
    assert_eq!(refused["error"]["code"], "unavailable", "{refused}");
    let bulk = policy_call(
        &f.a,
        "members:setRoleMany",
        "policy-bulk-unsigned-01",
        json!({"workspaceId":f.workspace,"memberIds":[id],"role":alias_to}),
    )
    .await;
    assert_eq!(bulk["value"], json!({"done":0,"skipped":[{"id":id,"reason":"This member has no signed principal"}]}));

    let role = json!({"member":b["_id"],"role":"guest","operationId":"policy-agent-role-0001"});
    let first = agent_tool(&f.a, key, agent, "member_role", role.clone()).await;
    assert_eq!(first.0, 200, "{}", first.1);
    assert_eq!(first.1["result"]["role"], "guest");
    let entries = f.ah.profile().entries().unwrap().len();
    let mut different = role.clone();
    different["role"] = json!("admin");
    let refusal = agent_tool(&f.a, key, agent, "member_role", different).await;
    assert_eq!(refusal.0, 400, "{}", refusal.1);
    assert_eq!(agent_tool(&f.a, key, agent, "member_role", role).await, first);
    assert_eq!(f.ah.profile().entries().unwrap().len(), entries);

    let access =
        json!({"member":b["_id"],"project":f.project,"perms":{"docs":"view"},"operationId":"policy-agent-access-0001"});
    let first = agent_tool(&f.a, key, agent, "member_access", access.clone()).await;
    assert_eq!(first.0, 200, "{}", first.1);
    assert_eq!(first.1["result"]["grant"]["docs"], "view");
    let entries = f.ah.profile().entries().unwrap().len();
    assert_eq!(agent_tool(&f.a, key, agent, "member_access", access).await, first);
    assert_eq!(f.ah.profile().entries().unwrap().len(), entries);
    pull(&f.bh, &f.a_address).await;
    f.b.store
        .read(|r| {
            let member = peer_member(r, &f.workspace, user)?;
            assert_eq!(member["role"], "guest");
            assert_eq!(crate::access::granted_perms(r, &member, Some(&f.project))?.docs, crate::access::Level::View);
            Ok(())
        })
        .unwrap();
    call(&f.a, "mutation", ROLE_PATH, json!({"memberId":b["_id"],"role":"admin"})).await;
    pull(&f.bh, &f.a_address).await;
    let replica =
        call(&f.b, "mutation", "keys:create", json!({"workspaceId":f.workspace,"label":"Replica Decider"})).await;
    let key = replica["value"]["key"].as_str().unwrap();
    let agent = "policy@replica";
    assert_eq!(agent_tool(&f.b, key, agent, "checkin", json!({})).await.0, 200);
    let (_, refused) = agent_tool(
        &f.b,
        key,
        agent,
        "member_access",
        json!({"member": "Host Test", "perms": {"docs":"view"}, "operationId":"policy-agent-replica-01"}),
    )
    .await;
    assert_eq!(refused["error"]["code"], "unavailable", "{refused}");
    assert!(refused["error"]["message"].as_str().unwrap().contains("authority device"));
    f.stop().await;
}

#[tokio::test]
async fn sync_account_deletion_waits_for_the_authority_and_erases_the_same_member_on_both_cores() {
    use crate::functions::account_deletion::tests::{authenticate_app, OsSuccess};

    let (a, workspace, project) = source(true).await;
    let mut b = app(true);
    let local = Arc::get_mut(&mut b).unwrap();
    local.port.set(12345).unwrap();
    local.install_native_verifier(OsSuccess);
    let f = Enrolled::from_pair(a, b, workspace, project).await;
    f.stop().await;
    let address = f.ah.start_local_admission(Net::loopback()).await.unwrap();
    f.bh.start_local_admission(Net::loopback()).await.unwrap();
    pull(&f.bh, &address).await;

    let who = call(&f.b, "query", "users:me", json!({})).await;
    let user = who["value"]["_id"].as_str().unwrap();
    let member = f.a.store.read(|r| Ok(peer_member(r, &f.workspace, user)?)).unwrap();
    let member_id = member["_id"].as_str().unwrap();
    let confirm = include_str!("../../../../../../hub/src/pages/localProfileConfirm.txt").trim();
    let args = json!({"confirm":confirm});
    let schedule = "accountDeletion:schedule";
    let op = "shared-account-schedule-0001";
    let denied = policy_call(&f.b, schedule, op, args.clone()).await;
    assert_eq!(denied["errorData"]["code"], "reauth", "{denied}");
    authenticate_app(&f.b).await;
    let first = policy_call(&f.b, schedule, op, args.clone()).await;
    assert_eq!(first["status"], "success", "{first}");
    assert_eq!(policy_call(&f.b, schedule, op, args.clone()).await, first);
    let name = crate::sync_host::SHARED_ACCOUNT_JOB;
    let jobs = [("name", json!(name))];
    assert_eq!(f.a.store.read(|r| r.count(Table::ScheduledFunctions, &jobs)).unwrap(), 1);
    assert_eq!(f.b.store.read(|r| r.count(Table::ScheduledFunctions, &jobs)).unwrap(), 0);
    let cancel = policy_call(&f.b, "accountDeletion:cancel", "shared-account-cancel-0001", json!({})).await;
    assert_eq!(cancel["status"], "success", "{cancel}");
    authenticate_app(&f.b).await;
    assert_eq!(policy_call(&f.b, schedule, op, args.clone()).await, first);
    assert!(f
        .b
        .store
        .read(|r| Ok(r.get(Table::Users, user)?.unwrap().get("deletion").is_none_or(Value::is_null)))
        .unwrap());
    assert_eq!(f.a.store.read(|r| r.count(Table::ScheduledFunctions, &jobs)).unwrap(), 1);
    let again = policy_call(&f.b, schedule, "shared-account-schedule-0002", args).await;
    assert_eq!(again["status"], "success", "{again}");

    // Advance only the isolated fixture's scheduled dates for the two schedulers.
    let past = crate::functions::now_ms() - 100_000.0;
    f.a.store
        .write(|w| {
            const BOOK: &str = "sync:account-deletion/1";
            let raw: String = w.conn().query_row("select value from meta where key=?1", [BOOK], |r| r.get(0))?;
            let mut book: Value = serde_json::from_str(&raw)?;
            book[0]["at"] = json!(past);
            w.conn().execute("update meta set value=?1 where key=?2", (book.to_string(), BOOK))?;
            let job = book[0]["job"].as_str().unwrap();
            w.patch(Table::ScheduledFunctions, job, crate::functions::fields(json!({"scheduledTime":past})))?;
            Ok(())
        })
        .unwrap();
    f.b.store
        .write(|w| {
            let row = w.get(Table::Users, user)?.unwrap();
            let mut deletion = row["deletion"].clone();
            deletion["at"] = json!(past);
            w.patch(Table::Users, user, crate::functions::fields(json!({"deletion":deletion})))?;
            Ok(())
        })
        .unwrap();
    let authority = f.a.clone();
    tokio::task::spawn_blocking(move || {
        let pass = crate::scheduler::run_due(&authority, crate::functions::now_ms()).unwrap();
        assert_eq!(pass.actions.len(), 1);
        for action in pass.actions {
            action.join().unwrap();
        }
    })
    .await
    .unwrap();
    pull(&f.bh, &address).await;
    for core in [&f.a, &f.b] {
        let retired = core.store.read(|r| r.get(Table::Members, member_id)).unwrap().unwrap();
        assert_eq!(retired["removed"], true);
        assert_eq!(retired["name"], "Deleted user");
        assert!(retired.get("userId").is_none_or(Value::is_null));
    }
    let before = f.ah.profile().entries().unwrap().len();
    assert!(crate::scheduler::run_due(&f.a, crate::functions::now_ms()).unwrap().actions.is_empty());
    assert_eq!(f.ah.profile().entries().unwrap().len(), before);
    f.stop().await;
}

#[tokio::test]
async fn sync_agent_name_merge_is_signed_once_and_projects_late_rows() {
    use crate::functions::{find, job, Job};
    use crate::rpc::ActionCtx;

    let f = Enrolled::new().await;
    let credential =
        call(&f.a, "mutation", "keys:create", json!({"workspaceId":f.workspace,"label":"Merge agents"})).await;
    let key = credential["value"]["key"].as_str().unwrap();
    let from = "claude-code@merge";
    let into = "codex@merge";
    for agent in [from, into] {
        let (status, result) = agent_tool(&f.a, key, agent, "checkin", json!({})).await;
        assert_eq!(status, 200, "{result}");
    }
    let lookup = |name| {
        f.a.store
            .read(|r| r.first(Table::Members, &[("workspaceId", json!(f.workspace)), ("name", json!(name))]))
            .unwrap()
            .unwrap()["_id"]
            .as_str()
            .unwrap()
            .to_owned()
    };
    let from_id = lookup(from);
    let into_id = lookup(into);
    let issue = call(
        &f.a,
        "mutation",
        "issues:create",
        json!({"projectId":f.project,"title":"Follow the live agent","assigneeId":from_id}),
    )
    .await["value"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let named = call(
        &f.a,
        "mutation",
        "agents:createAgent",
        json!({"workspaceId":f.workspace,"name":"Merge follower","hostId":from_id}),
    )
    .await["value"]
        .as_str()
        .unwrap()
        .to_owned();
    // The v2 data matrix keeps agent and key definitions device-local. Seed the
    // same previously known member IDs on the replica, with no API keys there.
    let known =
        f.a.store
            .read(|r| {
                [&from_id, &into_id, &named]
                    .into_iter()
                    .map(|id| Ok((id.to_owned(), r.get(Table::Members, id)?.unwrap())))
                    .collect::<Result<Vec<_>>>()
            })
            .unwrap();
    f.b.store
        .write(|w| {
            w.project_locally(|w| {
                for (id, mut member) in known {
                    let created = member.remove("_creationTime").unwrap().as_f64().unwrap();
                    member.remove("_id");
                    w.insert_moved(Table::Members, &id, created, member)?;
                }
                Ok(())
            })
        })
        .unwrap();
    seal(&f.ah);

    let job_name = crate::sync_host::AGENT_MERGE_JOB;
    assert!(find(job_name, "action").is_none());
    let Some(Job::Action(merge)) = job(job_name) else { panic!("agent merge must be available as an internal job") };
    let args = json!({"workspaceId":f.workspace,"into":into,"from":[from],"operationId":"signed-agent-alias-0001"});
    let ctx = ActionCtx::new(&f.a, None);
    let first = merge(&ctx, args.clone()).unwrap();
    assert_eq!(first, json!([{"name":from,"merged":true,"issues":1,"named":1}]));
    let head = f.ah.profile().state().unwrap().controls.head;
    let entries = f.ah.profile().entries().unwrap().len();
    assert_eq!(merge(&ctx, args.clone()).unwrap(), first);
    let mut different = args;
    different["from"] = json!([]);
    assert!(merge(&ctx, different).is_err());
    assert_eq!(f.ah.profile().state().unwrap().controls.head, head);
    assert_eq!(f.ah.profile().entries().unwrap().len(), entries);

    pull(&f.bh, &f.a_address).await;
    for core in [&f.a, &f.b] {
        core.store
            .read(|r| {
                let old = r.get(Table::Members, &from_id)?.unwrap();
                assert_eq!(old["mergedInto"], into_id);
                assert_eq!(old["removed"], true);
                assert_eq!(r.get(Table::Issues, &issue)?.unwrap()["assigneeId"], into_id);
                assert_eq!(r.get(Table::Members, &named)?.unwrap()["agent"]["hostId"], into_id);
                Ok(())
            })
            .unwrap();
    }
    let resumed = agent_tool(&f.a, key, from, "checkin", json!({})).await;
    assert_eq!(resumed.0, 200, "{}", resumed.1);
    f.stop().await;
}
