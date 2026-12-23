//! A tool call from a connection to all of a person's spaces: find the space it is about, then make it
//! there as that space's own connection (docs/spaces.md).

use krnl_mcp::Space;

use super::*;
use crate::functions::spaces::{self, cloud, Entry, Mine};
use crate::functions::{permissions, str_of};
use crate::rpc::app_error;

/// Who a token of such a connection is.
pub(super) fn principal(all: &krnl_store::Doc) -> Option<Principal> {
    Some(Principal::Everywhere {
        connection_id: str_of(all, "_id").to_owned(),
        scope: scope_of(all)?,
        client_id: str_of(all, "clientId").to_owned(),
        permissions: permissions::stored(all),
    })
}

fn scope_of(grant: &krnl_store::Doc) -> Option<krnl_mcp::Scope> {
    match str_of(grant, "scope") {
        "read" => Some(krnl_mcp::Scope::Read),
        "write" => Some(krnl_mcp::Scope::Write),
        _ => None,
    }
}

/// Who a call is in one space.
pub(super) fn person(entry: Entry) -> Option<Principal> {
    let Entry { grant, member, pass } = entry;
    Some(Principal::OAuth {
        grant_id: str_of(&grant, "_id").to_owned(),
        scope: scope_of(&grant)?,
        member_id: str_of(&member, "_id").to_owned(),
        workspace_id: str_of(&member, "workspaceId").to_owned(),
        token_hash: pass,
        client_id: str_of(&grant, "clientId").to_owned(),
        person: str_of(&member, "name").to_owned(),
        permissions: permissions::stored(&grant),
    })
}

fn ended() -> CallError {
    krnl_mcp::says("This connection has ended. The person can connect it again in KRNL OS.")
}

impl Connections {
    pub(super) async fn everywhere(
        &self,
        connection_id: &str,
        action: &str,
        args: Map<String, Value>,
    ) -> Result<Value, CallError> {
        let mine = Arc::new(self.mine(connection_id).await?);
        let spaces: Vec<Space> = mine.iter().map(|m| m.space.clone()).collect();
        krnl_mcp::call_across(&spaces, &Here { to: self, connection_id, mine }, action, args).await
    }

    async fn mine(&self, connection_id: &str) -> Result<Vec<Mine>, CallError> {
        let id = connection_id.to_owned();
        let origin = self.resource.trim_end_matches("/api/mcp").to_owned();
        let found = self.blocking(move |app| {
            read(app, |r| match r.get(krnl_core::Table::McpGrants, &id)?.filter(|c| !c.contains_key("revokedAt")) {
                Some(connection) => spaces::of_connection(r, &connection, &origin).map(Some),
                None => Ok(None),
            })
        });
        found.await?.ok_or_else(ended)
    }
}

/// The spaces of one connection on this core.
struct Here<'a> {
    to: &'a Connections,
    connection_id: &'a str,
    mine: Arc<Vec<Mine>>,
}

impl krnl_mcp::Reach for Here<'_> {
    const APART: bool = false;

    async fn at(&self, space: &Space, action: &str, args: Map<String, Value>) -> Result<Value, CallError> {
        let there = self.mine.iter().find(|m| m.space.id == space.id).ok_or_else(ended)?;
        let (id, workspace, member) = (self.connection_id.to_owned(), space.id.clone(), there.member.clone());
        let entry = self.to.blocking(move |app| {
            if let Some(entry) = read(app, |r| spaces::enter(r, &id, &workspace, &member))? {
                return Ok(entry);
            }
            let entered = app.store.write_tracked(|w| Ok(spaces::enter_first(w, &id, &workspace)?));
            let (entry, writes) = entered.map_err(app_error)?;
            crate::scheduler::announce(app, &writes);
            Ok(entry)
        });
        let who = person(entry.await?).ok_or_else(ended)?;
        self.to.in_space(&who, action, args).await
    }

    async fn holding(&self, ids: &[String]) -> Result<Vec<String>, CallError> {
        let (mine, ids) = (self.mine.clone(), ids.to_vec());
        self.to.blocking(move |app| holding(app, &mine, &ids)).await
    }
}

/// A person and their AI, as KRNL Cloud's control plane states them (hosted/provisioning/spaces.rs).
pub(crate) struct Stated {
    pub identity: Identity,
    pub workspace: uuid::Uuid,
    pub revision: i64,
    pub ai: cloud::Ai,
}

/// One call of such an AI in this core's workspace, with the workspace's name. Which space it is about was
/// settled by the control plane. All it may do is settled here.
pub(crate) async fn stated_call(
    app: Arc<App>,
    who: Stated,
    action: &str,
    args: Map<String, Value>,
) -> (Option<String>, Result<Value, CallError>) {
    let resource = match super::super::mcp_oauth::mcp_resource(&app) {
        Ok(resource) => resource,
        Err(e) => return (None, Err(person_error(e))),
    };
    let there = Connections { agents: Agents { app }, resource: resource.clone(), client_ip: None };
    let entered = there.blocking(move |app| {
        let ctx = Ctx::new(app, &who.identity);
        let (mine, entry) = read(app, |r| {
            let mine = cloud::mine(&ctx, r, who.workspace, who.revision)?;
            let entry = if mine.space.closed.is_none() { cloud::enter(r, &mine, &who.ai)? } else { None };
            Ok((mine, entry))
        })?;
        let name = mine.space.name;
        if let Some(why) = mine.space.closed {
            return Ok((name, Err(krnl_mcp::says(format!("{why} Nothing has run.")))));
        }
        if let Some(entry) = entry {
            return Ok((name, Ok(entry)));
        }
        // Everything is read again, as this writes.
        let entered = app.store.write_tracked(|w| {
            let mine = cloud::mine(&ctx, w, who.workspace, who.revision)?;
            Ok(cloud::enter_first(w, &mine, &who.ai, who.revision, &resource)?)
        });
        let (entry, writes) = entered.map_err(app_error)?;
        crate::scheduler::announce(app, &writes);
        Ok((name, Ok(entry)))
    });
    let (name, entry) = match entered.await {
        Ok((name, entry)) => (Some(name), entry),
        Err(e) => return (None, Err(e)),
    };
    let answer = match entry.and_then(|entry| person(entry).ok_or_else(ended)) {
        Ok(who) => there.in_space(&who, action, args).await,
        Err(e) => Err(e),
    };
    (name, answer)
}

/// The spaces that hold one of these things, as far as the person may see.
fn holding(app: &App, mine: &[Mine], ids: &[String]) -> AppResult<Vec<String>> {
    let nobody = nobody();
    let ctx = Ctx::new(app, &nobody);
    read(app, |r| {
        let mut out = vec![];
        for m in mine.iter().filter(|m| m.space.closed.is_none()) {
            for id in ids {
                if spaces::holds(&ctx, r, &m.member, id)? {
                    out.push(m.space.id.clone());
                    break;
                }
            }
        }
        Ok(out)
    })
}
