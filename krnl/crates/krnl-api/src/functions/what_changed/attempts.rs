//! A provider call commits its attempt before I/O, and commits a definite reply
//! separately. A start without a reply must survive restart and authority handoff.

use krnl_core::{AppError, AppResult};
use krnl_store::rusqlite::OptionalExtension;
use krnl_store::sync_authority_store::{Action, Command, Refusal};
use krnl_store::{Read, Write};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::lib::permitted;
use super::{rights, Rights};
use crate::functions::agent_caller::{agent_member, Caller};
use crate::functions::agents::{authority_digest, authority_id};
use crate::functions::database_relations::random_uuid;
use crate::functions::delete_forever::release_authority;
use crate::functions::str_of;
use crate::rpc::{app_error, ActionCtx};

const DOMAIN: &str = "what-changed-command/1";

pub(super) fn read_only(command: &str) -> bool {
    matches!(command, "workspace.get" | "release.revisions" | "import.preview")
}

pub(super) fn unknown() -> AppError {
    AppError::app("outcome_unknown", "The linked product may have acted. Check its saved state before trying again.")
}

fn conflict() -> AppError {
    AppError::app("bad_request", "This operation id was already used for a different change.")
}

pub(super) fn validate_operation_id(id: Option<&str>) -> AppResult<()> {
    if id.is_some_and(|id| {
        !(16..=64).contains(&id.len()) || !id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    }) {
        return Err(AppError::app("bad_request", "Invalid release operation ID"));
    }
    Ok(())
}

pub(super) struct Operation {
    id: String,
    intent: [u8; 32],
}

impl Operation {
    pub(super) fn new(id: Option<String>, parameters: impl Serialize) -> AppResult<Self> {
        let id = id.unwrap_or_else(random_uuid);
        validate_operation_id(Some(&id))?;
        Ok(Self { id, intent: authority_digest(parameters)? })
    }

    pub(super) fn for_agent(parameters: impl Serialize) -> AppResult<Self> {
        let intent = authority_digest(parameters)?;
        Ok(Self { id: hex::encode(intent), intent })
    }

    pub(super) fn begin(
        self,
        ctx: &ActionCtx,
        project: &str,
        command: &str,
        caller: Option<&Caller>,
        expected: &Rights,
    ) -> AppResult<Start> {
        ctx.mutation(|ctx, w| {
            let member = agent_member(ctx, w, caller)?;
            let current = rights(ctx, w, project, member.as_ref())?;
            let member = str_of(current.member.get(), "_id");
            if member != str_of(expected.member.get(), "_id")
                || current.role != expected.role
                || !permitted(command, current.role)
            {
                return Err(AppError::app(
                    "forbidden",
                    "This operation is not available with your current project access",
                ));
            }
            let workspace = str_of(&current.project, "workspaceId");
            let start = authority_id((DOMAIN, member, &self.id, "start"))?;
            let attempt = Attempt {
                workspace: workspace.to_owned(),
                key: format!("{DOMAIN}:{}", hex::encode(start)),
                start,
                finish: authority_id((DOMAIN, member, &self.id, "finish"))?,
                claimant: authority_digest((DOMAIN, member))?,
                intent: self.intent,
            };
            if let Some(pin) = release_authority(w, workspace)? {
                let command = attempt.command(attempt.start);
                let receipt = w.execute_authority(pin, &command, |_, _| Ok(Value::Null)).map_err(attempt_error)?;
                if receipt.replayed {
                    return w
                        .authority_receipt(pin.workspace, &attempt.command(attempt.finish))
                        .map_err(attempt_error)?
                        .map(|receipt| Start::Replay(receipt.reply.result))
                        .ok_or_else(unknown);
                }
            } else if let Some(prior) = attempt.local(w)? {
                if prior.intent != attempt.intent {
                    return Err(conflict());
                }
                return prior.reply.map(Start::Replay).ok_or_else(unknown);
            } else {
                attempt.save(w, None)?;
            }
            Ok(Start::Send(attempt))
        })
    }
}

pub(super) enum Start {
    Send(Attempt),
    Replay(Value),
}

pub(super) struct Attempt {
    workspace: String,
    key: String,
    start: [u8; 16],
    finish: [u8; 16],
    claimant: [u8; 32],
    intent: [u8; 32],
}

#[derive(Deserialize, Serialize)]
struct Local {
    intent: [u8; 32],
    reply: Option<Value>,
}

fn attempt_error(error: anyhow::Error) -> AppError {
    match error.downcast_ref::<Refusal>() {
        Some(Refusal::RequestConflict) => conflict(),
        Some(Refusal::Unavailable) => AppError::app("unavailable", "This change needs the workspace authority"),
        _ => app_error(error),
    }
}

impl Attempt {
    fn command(&self, request: [u8; 16]) -> Command<'_> {
        Command {
            request,
            claimant: self.claimant,
            intent: self.intent,
            resource: self.key.as_bytes(),
            action: Action::Control,
        }
    }

    fn local(&self, r: &Read) -> AppResult<Option<Local>> {
        let value: Option<String> = r
            .conn()
            .query_row("select value from meta where key = ?1", [&self.key], |row| row.get(0))
            .optional()
            .map_err(anyhow::Error::from)?;
        Ok(value.map(|v| serde_json::from_str(&v)).transpose()?)
    }

    fn save(&self, w: &Write, reply: Option<Value>) -> AppResult<()> {
        let value = serde_json::to_string(&Local { intent: self.intent, reply })?;
        w.conn()
            .execute(
                "insert into meta (key,value) values (?1,?2) on conflict(key) do update set value = excluded.value",
                (&self.key, value),
            )
            .map_err(anyhow::Error::from)?;
        Ok(())
    }

    pub(super) fn finish(&self, ctx: &ActionCtx, reply: Value) -> AppResult<Value> {
        ctx.write(|w| {
            if let Some(pin) = release_authority(w, &self.workspace)? {
                if w.authority_receipt(pin.workspace, &self.command(self.start)).map_err(attempt_error)?.is_none() {
                    return Err(unknown());
                }
                return Ok(w
                    .execute_authority(pin, &self.command(self.finish), |_, _| Ok(reply))
                    .map_err(attempt_error)?
                    .reply
                    .result);
            }
            self.save(w, Some(reply.clone()))?;
            Ok(reply)
        })
    }
}
