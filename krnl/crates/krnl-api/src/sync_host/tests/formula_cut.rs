use super::metadata::cut_replica_doc_edits;
use super::*;

async fn view_amounts(app: &Arc<App>, database: &Value, row: &Value) -> (f64, f64) {
    let view = call(app, "query", "databases:view", json!({"databaseId":database,"request":{}})).await;
    let values = &view["value"]["rows"]
        .as_array()
        .unwrap()
        .iter()
        .find(|candidate| &candidate["_id"] == row)
        .expect("view contains the kept row")["values"];
    (values["amount"].as_f64().unwrap(), values["double"].as_f64().unwrap())
}

#[tokio::test]
async fn formula_view_recomputes_the_accepted_value_after_a_signed_cut() {
    let f = Enrolled::new().await;
    let database = call(
        &f.a,
        "mutation",
        "databases:create",
        json!({
            "workspaceId":f.workspace,"projectId":f.project,"name":"Computed after a cut","properties":[
                {"id":"title","name":"Name","type":"title"},
                {"id":"amount","name":"Amount","type":"number"},
                {"id":"double","name":"Double","type":"formula","settings":{"formula":{
                    "expression":"prop(\"Amount\") * 2","resultType":"number",
                }}},
            ],
        }),
    )
    .await["value"]
        .clone();
    let row = call(
        &f.a,
        "mutation",
        "databases:rowsAdd",
        json!({
            "databaseId":database,"rows":[{"title":"Computed cells","amount":3}],
        }),
    )
    .await["value"]["ids"][0]
        .clone();
    f.round().await;
    assert_eq!(view_amounts(&f.b, &database, &row).await, (3.0, 6.0));

    call(
        &f.b,
        "mutation",
        "databases:rowsUpdate",
        json!({
            "databaseId":database,"edits":[{"rowId":row,"values":{"amount":7}}],
        }),
    )
    .await;
    seal(&f.bh);
    pull(&f.ah, &f.b_address).await;
    assert_eq!(view_amounts(&f.a, &database, &row).await, (7.0, 14.0));

    call(
        &f.b,
        "mutation",
        "databases:rowsUpdate",
        json!({
            "databaseId":database,"edits":[{"rowId":row,"values":{"amount":40}}],
        }),
    )
    .await;
    seal(&f.bh);
    assert_eq!(view_amounts(&f.b, &database, &row).await, (40.0, 80.0));

    cut_replica_doc_edits(&f).await;
    for core in [&f.a, &f.b] {
        assert_eq!(view_amounts(core, &database, &row).await, (7.0, 14.0));
        assert!(core.store.read(|r| r.pending_sync_dirty_v2(1)).unwrap().is_empty());
    }
    assert!(f.bh.seal_next().unwrap().is_none());
    f.stop().await;
}
