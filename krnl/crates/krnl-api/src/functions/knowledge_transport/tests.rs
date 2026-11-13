use super::*;
use crate::functions::agent_api::tests::World;
use crate::functions::agent_dispatch::Reply;

// Baseline for hub/convex/knowledgeTransport.test.ts:62. The bounded transport port cannot
// proceed until the final device caller helper outside this unit is implemented.
#[test]
fn device_rich_write_public_baseline_is_unported_with_read_and_archive_controls() {
    let w = World::new("rich-write-baseline");
    let s = w.studio("Atlas");
    let (_, key) = w.key(&s, "Writes baseline");
    let restored = match w.dispatch(
        &key,
        "writes@rog",
        "knowledge_restore",
        json!({ "document": { "_id": "source", "title": "Existing", "markdown": "Original body" },
                "mode": "copy", "phase": "content" }),
    ) {
        Reply::Result(v) => v,
        other => panic!("archive restore control: {other:?}"),
    };
    for (action, args) in [
        (
            "doc_write",
            json!({ "id": restored["documentId"], "markdown": "Replacement", "expectedRevision": restored["revision"] }),
        ),
        (
            "doc_restore",
            json!({ "id": restored["documentId"], "revision": restored["revision"], "expectedRevision": restored["revision"] }),
        ),
    ] {
        assert!(
            matches!(w.dispatch(&key, "writes@rog", action, args), Reply::Refused { code, status: 501, .. } if code == "unported"),
            "{action} baseline must expose the unported public action"
        );
    }
    let read = match w.dispatch(&key, "writes@rog", "doc_read", json!({ "id": restored["documentId"] })) {
        Reply::Result(v) => v,
        other => panic!("document read control: {other:?}"),
    };
    assert_eq!(read["markdown"], "Original body\n");
    assert_eq!(read["revision"], restored["revision"]);
    assert_eq!(read["baseVersion"], restored["baseVersion"]);
}

#[test]
fn device_rich_write_final_helper_baseline_stops_at_recording_device_caller() {
    let w = World::new("rich-write-final-helper");
    let s = w.studio("Atlas");
    let (_, key) = w.key(&s, "Final helper baseline");
    let restored = match w.dispatch(
        &key,
        "writes@rog",
        "knowledge_restore",
        json!({ "document": { "_id": "source", "title": "Existing", "markdown": "Original body" },
                "mode": "copy", "phase": "content" }),
    ) {
        Reply::Result(v) => v,
        other => panic!("{other:?}"),
    };
    let nobody = super::super::prosemirror::nobody();
    let ctx = ActionCtx::new(&w.app, Some(&nobody));
    let read_args = json!({ "docId": restored["documentId"], "tokenHash": key, "agent": "writes@rog" });
    let before = read_document(&ctx, read_args.clone()).unwrap();
    let reached = std::rc::Rc::new(std::cell::Cell::new(0));
    let observed = reached.clone();
    super::super::docs_node::BEFORE_COMMIT.with(|hook| {
        *hook.borrow_mut() = Some(Box::new(move |_| observed.set(observed.get() + 1)));
    });
    let result = super::super::docs_node::write_document(
        &ctx,
        json!({ "docId": restored["documentId"], "tokenHash": key, "agent": "writes@rog",
                "markdown": "Replacement", "expectedRevision": before["revision"], "baseVersion": before["baseVersion"] }),
    );
    super::super::docs_node::BEFORE_COMMIT.with(|hook| *hook.borrow_mut() = None);
    assert_eq!(reached.get(), 1, "authorisation, preparation and the live read reached the final commit");
    assert!(matches!(result, Err(AppError::Unported("documentAccess for an agent key that records its action"))));
    assert_eq!(read_document(&ctx, read_args).unwrap(), before);
}

#[test]
fn knowledge_restore_public_dispatch_uses_restore_context_and_keeps_doc_read() {
    let w = World::new("restore-dispatch");
    let s = w.studio("Atlas");
    let project = w.project(&s, "Recovery");
    let (_, key) = w.key(&s, "Restore");
    let source = json!({ "_id": "archive", "title": "Recovered", "markdown": "Rich body" });
    let a = json!({ "document": source, "mode": "copy", "phase": "content", "workspaceId": s.ws, "project": project });
    let restored = match w.dispatch(&key, "recovery@rog", "knowledge_restore", a) {
        Reply::Result(v) => v,
        other => panic!("{other:?}"),
    };
    assert_eq!(restored.as_object().unwrap().len(), 3);
    let read = match w.dispatch(&key, "recovery@rog", "doc_read", json!({ "id": restored["documentId"] })) {
        Reply::Result(v) => v,
        other => panic!("{other:?}"),
    };
    assert_eq!(read["markdown"], "Rich body\n");
    assert_eq!(read["revision"], restored["revision"]);
    let nobody = super::super::prosemirror::nobody();
    let ctx = ActionCtx::new(&w.app, Some(&nobody));
    for (args, message) in [
        (json!({ "workspaceId": "other" }), "No such workspace"),
        (json!({ "project": 3 }), "Invalid project"),
        (json!([]), "args must be an object"),
    ] {
        let req = Request {
            token_hash: &key,
            agent: "recovery@rog",
            action: "knowledge_restore",
            args: &args,
            grant_token_hash: None,
        };
        assert_eq!(call(&ctx, &req).unwrap_err().to_string(), message);
    }
    let args = json!({});
    let req = Request {
        token_hash: &key,
        agent: "recovery@rog",
        action: "knowledge_restore",
        args: &args,
        grant_token_hash: Some("revoked"),
    };
    assert_eq!(call(&ctx, &req).unwrap_err().to_string(), REVOKED_CONNECTION);
}
