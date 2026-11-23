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
