use super::*;
use crate::functions::agent_api::tests::World;
use crate::functions::agent_dispatch::Reply;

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
