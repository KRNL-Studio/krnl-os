//! The issue timeline stores its own change lines. Match only changes written
//! by the core, never comments, prompts or the free text after a decision.
use super::*;
use serde::Serialize;

#[derive(Clone, Serialize)]
pub(super) struct Actor {
    pub kind: &'static str,
    pub id: String,
    pub name: String,
    /// The AI app that did it through this person's connection. The name then reads "Claude via Rohan".
    #[serde(skip_serializing_if = "Option::is_none")]
    pub app: Option<String>,
}

impl Strip<'_> {
    pub(super) fn actor(&mut self, id: &str) -> AppResult<Option<Actor>> {
        if id.is_empty() {
            return Ok(None);
        }
        if let Some(a) = self.actors.get(id) {
            return Ok(a.clone());
        }
        let mut actor = None;
        if let Some(m) = self.r.get(Table::Members, id)? {
            if in_workspace(&self.viewer, &m)
                && !str_of(&m, "name").is_empty()
                && match &self.directory {
                    Some(d) => d.sees(self.ctx, self.r, &m)?,
                    None => true,
                }
            {
                actor = Some(Actor {
                    kind: if str_of(&m, "kind") == "agent" { "agent" } else { "member" },
                    id: id.into(),
                    name: str_of(&m, "name").into(),
                    app: None,
                });
            }
        }
        self.actors.insert(id.into(), actor.clone());
        Ok(actor)
    }

    pub(super) fn issue_actor(&mut self, e: &Doc) -> AppResult<Option<Actor>> {
        let name =
            if e.contains_key("github") { Some("GitHub") } else { e.get("source").and_then(|s| s["name"].as_str()) };
        if let Some(name) = name {
            return Ok(Some(Actor { kind: "system", id: name.into(), name: name.into(), app: None }));
        }
        self.signed(e, "authorId")
    }

    /// Who wrote `row`, naming the app when one did it for them. An app never makes a hidden person visible.
    pub(super) fn signed(&mut self, row: &Doc, by: &str) -> AppResult<Option<Actor>> {
        let Some(mut actor) = self.actor(str_of(row, by))? else { return Ok(None) };
        if let Some(app) = row.get("mcpClient").and_then(Value::as_str) {
            let via = row.get("mcpVia").and_then(Value::as_str).unwrap_or(&actor.name);
            actor.name = format!("{app} via {via}");
            actor.app = Some(app.into());
        }
        Ok(Some(actor))
    }
}

pub(super) fn issue_kind(e: &Doc) -> Option<&'static str> {
    if str_of(e, "kind") != "change" {
        return None;
    }
    let body = str_of(e, "body");
    if let Some(change) = body.strip_prefix("moved it from ") {
        let (_, to) = change.split_once(" to ")?;
        return match to.split(": ").next()? {
            "Done" => Some("issueFinished"),
            "In review" => Some("issueReview"),
            _ => None,
        };
    }
    if body.starts_with("assigned it to ") {
        return Some("issueAssigned");
    }
    if body.starts_with("accepted it into ") || body.starts_with("accepted the result") {
        return Some("issueAccepted");
    }
    if body.starts_with("declined it: ") || body.starts_with("declined it with ") {
        return Some("issueDeclined");
    }
    if body.starts_with("closed it as a duplicate of ") {
        return Some("issueDuplicate");
    }
    if body.starts_with("requested changes") {
        return Some("changesRequested");
    }
    if body.starts_with("recorded review round ") {
        let (_, verdict) = body.rsplit_once(": ")?;
        if verdict.starts_with("approved, ") {
            return Some("issueApproved");
        }
        if verdict.starts_with("changes asked for, ") {
            return Some("changesRequested");
        }
    }
    None
}

pub(super) struct Moment {
    id: String,
    at: i64,
    kind: &'static str,
    project: Option<String>,
    actor: Actor,
    target_type: &'static str,
    target: String,
    subject: String,
    bulk: Option<String>,
    count: usize,
}

impl Moment {
    pub(super) fn new(
        event: &Doc,
        at: i64,
        kind: &'static str,
        actor: Actor,
        target_type: &'static str,
        target: &Doc,
    ) -> Self {
        let subject = match target_type {
            "handoff" => str_of(target, "doing"),
            "run" => "a run",
            _ => str_of(target, "title"),
        };
        Self {
            id: format!("{kind}:{}", str_of(event, "_id")),
            at,
            kind,
            actor,
            target_type,
            project: target.get("projectId").and_then(Value::as_str).map(String::from),
            target: str_of(target, "_id").into(),
            subject: subject.into(),
            bulk: event.get("bulkId").and_then(Value::as_str).map(String::from),
            count: 1,
        }
    }

    fn render(self) -> Value {
        let who = &self.actor.name;
        let subject = if self.count > 1 {
            format!("{} issues", self.count)
        } else if self.subject.trim().is_empty() {
            if self.target_type == "doc" {
                "a document".into()
            } else {
                "an issue".into()
            }
        } else {
            self.subject
        };
        let title = match self.kind {
            "issueFinished" | "runFinished" => format!("{who} finished {subject}"),
            "issueReview" => format!("{who} sent {subject} for review"),
            "issueAssigned" => format!("{who} handed over {subject}"),
            "issueAccepted" => format!("{who} accepted {subject}"),
            "issueDeclined" => format!("{who} declined {subject}"),
            "issueDuplicate" => format!("{who} marked {subject} as a duplicate"),
            "issueApproved" | "docApproved" | "runApproved" => format!("{who} approved {subject}"),
            "changesRequested" => format!("{who} requested changes to {subject}"),
            "docEdited" => format!("{who} edited {subject}"),
            "runFailed" => format!("{who}’s run failed"),
            "handoffSent" => format!("{who} sent a hand-off about {subject}"),
            "handoffClosed" => format!("{who} closed a hand-off about {subject}"),
            "issueCreated" | "docCreated" => format!("{who} created {subject}"),
            _ => unreachable!(),
        };
        json!({"id":self.id,"at":self.at,"kind":self.kind,"projectId":self.project,"actor":self.actor,
            "title":title,"detail":null,"target":{"type":self.target_type,"id":self.target}})
    }
}

pub(super) fn headlines(mut moments: Vec<Moment>) -> (Vec<Value>, bool) {
    moments.sort_unstable_by(|a, b| b.at.cmp(&a.at).then_with(|| a.id.cmp(&b.id)));
    let mut edits = HashMap::new();
    let mut batches = HashMap::new();
    let mut out: Vec<Moment> = vec![];
    for m in moments {
        if m.kind == "docEdited" {
            let key = (m.target.clone(), m.actor.id.clone());
            if edits.get(&key).is_some_and(|last: &i64| *last - m.at < 3_600_000) {
                continue;
            }
            edits.insert(key, m.at);
        }
        if let Some(id) = &m.bulk {
            let key = (id.clone(), m.kind, m.project.clone(), m.actor.id.clone());
            if let Some(&index) = batches.get(&key) {
                let previous: &mut Moment = &mut out[index];
                previous.count += 1;
                continue;
            }
            batches.insert(key, out.len());
        }
        out.push(m);
    }
    let more = out.len() > 60;
    (out.into_iter().take(60).map(Moment::render).collect(), more)
}
