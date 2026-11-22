//! Resume a bulk membership decision without reconsidering the people it already selected.
use super::*;
use krnl_identity::UserId;

pub(in crate::sync_host) const PATH: &str = "members:removeMany";
const PENDING: &str = "sync:pending-removal-batch/2";

#[derive(Serialize, Deserialize)]
struct Batch {
    owner: String,
    op: Option<String>,
    selected: Selection,
    path: String,
    result: Value,
}

#[derive(Default, Serialize, Deserialize)]
pub(super) struct Selection {
    people: Vec<(UserId, Hash32)>,
    agents: Vec<TypedRowId>,
}

impl Selection {
    pub(super) fn add(&mut self, state: &State, row: &Doc) -> AppResult<()> {
        if row["kind"] == "agent" {
            self.agents.push(TypedRowId::new(Table::Members, crate::functions::str_of(row, "_id").to_owned())?);
        } else {
            let user = row["userId"]
                .as_str()
                .ok_or_else(|| AppError::app("unavailable", "This member has no signed principal"))?;
            let user = signed_user(state, user)?;
            let member = state.members.get(&user).ok_or_else(|| AppError::not_found("Member"))?;
            self.people.push((user, member.admitted_by));
        }
        Ok(())
    }

    pub(super) fn targets(&self, state: &State) -> Result<(Vec<RemovalTarget>, Vec<TypedRowId>)> {
        let people = self
            .people
            .iter()
            .map(|(user, admission)| {
                ensure!(
                    state.members.get(user).is_some_and(|member| member.admitted_by == *admission),
                    "membership removal no longer names the same signed admission"
                );
                Ok(RemovalTarget::Member(*user))
            })
            .collect::<Result<_>>()?;
        Ok((people, self.agents.clone()))
    }

    fn is_empty(&self) -> bool {
        self.people.is_empty() && self.agents.is_empty()
    }
}

pub(super) const AGENT_PATH: &str = "agent:member_remove";

impl SyncHost {
    pub(in crate::sync_host) fn remove_shared_members(
        &self,
        identity: &Identity,
        args: Value,
        op: Option<&str>,
    ) -> AppResult<Value> {
        let app = self.app.upgrade().ok_or_else(authority_unavailable)?;
        let _membership = self.membership.lock().unwrap();
        self.finish_member_change(&app)?;
        let ctx = Ctx::new(&app, identity);
        let owner = &identity.token_identifier;
        let result = self
            .sync
            .with_active_policy(|state| {
                let workspace = self.removal_owner(&ctx, state)?;
                let mut selected = Selection::default();
                let result = app.store.read(|r| {
                    if let Some(op) = op {
                        if member_receipt(r, owner, op, PATH)? {
                            let raw: String = r.conn().query_row(
                                "select result from receipts where owner = ?1 and op_id = ?2",
                                (owner, op),
                                |row| row.get(0),
                            )?;
                            return Ok(Err(serde_json::from_str(&raw)?));
                        }
                    }
                    ensure!(args["workspaceId"] == workspace, AppError::forbidden());
                    let result =
                        crate::functions::validate_removal_batch(&ctx, r, args, |target| selected.add(state, target))?;
                    Ok(Ok(result))
                })?;
                let result = match result {
                    Ok(result) => result,
                    Err(receipt) => return Ok(receipt),
                };
                stage_batch(&app, state, owner, op, PATH, selected, &result)?;
                Ok(result)
            })
            .map_err(crate::rpc::app_error)?;
        self.finish_removal_batch(&app)?;
        Ok(result)
    }

    pub(in crate::sync_host) fn finish_removal_batch(&self, app: &App) -> Result<()> {
        let raw: Option<String> = app.store.read(|r| {
            Ok(r.conn().query_row("select value from meta where key = ?1", [PENDING], |row| row.get(0)).optional()?)
        })?;
        let Some(raw) = raw else { return Ok(()) };
        let batch: Batch = serde_json::from_str(&raw)?;
        if !batch.selected.is_empty() {
            self.sync.author_membership_ends(|state| batch.selected.targets(state))?;
        }
        self.policy.publish(Scopes::default())?;
        app.store.write(|w| {
            if let Some(op) = &batch.op {
                let at = now_ms() as f64;
                w.conn().execute(
                    "insert into receipts (owner, op_id, path, result, writes, at) values (?1, ?2, ?3, ?4, '{}', ?5)",
                    (&batch.owner, op, &batch.path, serde_json::to_string(&batch.result)?, at),
                )?;
                w.conn().execute("delete from receipts where at < ?1", [at - 86_400_000.0])?;
            }
            w.conn().execute("delete from meta where key = ?1", [PENDING])?;
            Ok(())
        })
    }
}

pub(super) fn stage_batch(
    app: &App,
    state: &State,
    owner: &str,
    op: Option<&str>,
    path: &str,
    selected: Selection,
    result: &Value,
) -> Result<()> {
    ensure!(
        selected.is_empty() || state.controls.backup.as_ref().is_none_or(|backup| !backup.enabled()),
        AppError::app("unavailable", "Member retirement is unavailable while hosted backup is active")
    );
    let batch = Batch {
        owner: owner.to_owned(),
        op: op.map(str::to_owned),
        path: path.to_owned(),
        selected,
        result: result.clone(),
    };
    app.store.write(|w| {
        w.conn().execute("insert into meta (key, value) values (?1, ?2)", (PENDING, serde_json::to_string(&batch)?))?;
        Ok(())
    })
}
