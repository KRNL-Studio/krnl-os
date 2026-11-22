//! Release-send observations for feature-gated, launch-token fixture cores.

use std::fs::{File, OpenOptions};
use std::io::Write as _;
use std::path::PathBuf;
use std::sync::{Arc, Condvar, Mutex, Weak};
use std::time::Duration;

use anyhow::{ensure, Context, Result};
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response as HttpResponse};
use axum::{routing::post, Json, Router};
use krnl_core::Table;
use krnl_store::rusqlite::OptionalExtension;
use serde::Deserialize;
use serde_json::{json, Value};

use super::{Failure, Request, Response, ResponseFailure};
use crate::functions::{fields, job, Job};
use crate::App;

const CAPTURE_URL: &str = "https://changes.h4.test/api/integration/krnl";

struct Provider {
    path: PathBuf,
    released: Mutex<bool>,
    gate: Condvar,
}

type Armed = (Weak<App>, Arc<Provider>);
static ARMED: Mutex<Option<Armed>> = Mutex::new(None);

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
enum Command {
    LoseCaptureReply,
    DropReply,
    ProviderLedger,
    Snapshot { project: String },
    QueueWaiting { feed: String },
    Sweep,
}

pub(crate) fn router() -> Router<Arc<App>> {
    Router::new().route("/api/test/h4-release-fixture", post(handle))
}

async fn handle(State(app): State<Arc<App>>, headers: HeaderMap, Json(command): Json<Command>) -> HttpResponse {
    if !crate::authorized(&app, &headers) || headers.contains_key(crate::PERSON) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    match tokio::task::spawn_blocking(move || execute(&app, command)).await {
        Ok(Ok(value)) => Json(value).into_response(),
        Ok(Err(error)) => (StatusCode::CONFLICT, Json(json!({"error": error.to_string()}))).into_response(),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

fn execute(app: &Arc<App>, command: Command) -> Result<Value> {
    match command {
        Command::LoseCaptureReply => {
            let path = app.store.path().with_extension("h4-provider-ledger.jsonl");
            OpenOptions::new().write(true).create_new(true).open(&path)?.sync_all()?;
            let provider = Arc::new(Provider { path, released: Mutex::new(false), gate: Condvar::new() });
            *ARMED.lock().unwrap() = Some((Arc::downgrade(app), provider.clone()));
            *app.outbound.fetch.write().unwrap() = Arc::new(move |request| provider.capture(request));
            Ok(Value::Null)
        }
        Command::DropReply | Command::ProviderLedger => {
            let provider = ARMED
                .lock()
                .unwrap()
                .as_ref()
                .filter(|(owner, _)| Weak::ptr_eq(owner, &Arc::downgrade(app)))
                .map(|(_, provider)| provider.clone())
                .context("provider ledger is not armed")?;
            let mut released = provider.released.lock().unwrap();
            if matches!(command, Command::DropReply) {
                *released = true;
                provider.gate.notify_all();
            }
            Ok(json!(provider.ledger()?))
        }
        Command::Snapshot { project } => snapshot(app, &project),
        Command::QueueWaiting { feed } => queue_waiting(app, &feed),
        Command::Sweep => {
            let Some(Job::Mutation(sweep)) = job("releaseFeeds:sweep") else {
                anyhow::bail!("release sweep job is not registered");
            };
            app.store.write(|w| Ok(sweep(app, w, Value::Null)?))
        }
    }
}

impl Provider {
    fn ledger(&self) -> Result<Vec<Value>> {
        std::fs::read_to_string(&self.path)?.lines().map(|line| Ok(serde_json::from_str(line)?)).collect()
    }

    fn record(&self, request: &Request) -> Result<bool> {
        ensure!(request.method == "POST" && request.url == CAPTURE_URL, "unexpected fixture destination");
        let body: Value = serde_json::from_slice(request.body.as_deref().context("capture body is absent")?)?;
        ensure!(body["command"] == "github.capture", "unexpected fixture command");
        let product = body["productId"].as_str().context("capture product is absent")?;
        let capture = &body["args"]["capture"];
        let repo = capture["repository"].as_str().context("capture repository is absent")?;
        let number = capture["pull"]["number"].as_u64().context("capture pull number is absent")?;
        let key = json!({"productId":product,"repository":repo,"pull":number});
        let existing = self.ledger()?;
        let accepted = !existing.iter().any(|entry| entry["key"] == key && entry["accepted"] == true);
        let mut entry = serde_json::to_vec(&json!({"key":key,"accepted":accepted}))?;
        entry.push(b'\n');
        let mut file: File = OpenOptions::new().append(true).open(&self.path)?;
        file.write_all(&entry)?;
        file.sync_all()?;
        Ok(accepted)
    }

    fn capture(&self, request: &Request) -> Result<Response, ResponseFailure> {
        let disconnect = |message: &str| ResponseFailure::Request(Failure::Network(message.into()));
        let released = self.released.lock().unwrap();
        let accepted = self.record(request).map_err(|_| disconnect("fixture could not record the capture"))?;
        if !accepted {
            return Ok(Response::of_json(200, &json!({"ok":true,"data":{"id":"duplicate-fixture-capture"}})));
        }
        // The provider has accepted durably. Let the test read the authority's
        // started fence before simulating a closed connection with no reply.
        let _gate = self
            .gate
            .wait_timeout_while(released, request.timeout.min(Duration::from_secs(20)), |released| !*released)
            .unwrap();
        Err(disconnect("fixture closed after accepting the capture"))
    }
}

fn snapshot(app: &App, project: &str) -> Result<Value> {
    app.store.read(|r| {
        let row = r.get(Table::Projects, project)?.context("fixture project is absent")?;
        let links = match row.get("whatChanged") {
            None => &[][..],
            Some(Value::Array(links)) => links.as_slice(),
            Some(link) => std::slice::from_ref(link),
        };
        let product_ids: Vec<_> = links.iter().filter_map(|link| link["productId"].as_str()).collect();
        let conn = r.conn();
        let list = |sql: &str| -> Result<Vec<Value>> {
            let mut query = conn.prepare(sql)?;
            let rows = query.query_map([project], |row| row.get::<_, String>(0))?;
            rows.map(|row| Ok(serde_json::from_str(&row?)?)).collect()
        };
        let feeds = list(
            "select json_object('id',id,'productId',doc ->> '$.productId','last',doc -> '$.last')
               from releaseFeeds where doc ->> '$.projectId' = ?1 order by id",
        )?;
        let queue = list(
            "select json_object('id',id,'feedId',doc ->> '$.feedId',
                                'state',doc ->> '$.state','sendId',doc ->> '$.sendId')
               from releaseFeedQueue where doc ->> '$.projectId' = ?1 order by id",
        )?;
        let credentials = list(
            "select json_object('productId',productId,'present',count(*) > 0)
               from productCredentials where integration = 'releases' and ownerId = ?1
               group by productId order by productId",
        )?;
        let resource = format!("release-project/2/{project}");
        let fence = conn
            .query_row(
                "select json_object('workspace',hex(workspace),'epoch',epoch,'generation',generation,
                                    'claimant',hex(claimant),'phase',phase)
                   from sync_authority_resources_v2 where resource = ?1",
                [resource.as_bytes()],
                |row| row.get::<_, String>(0),
            )
            .optional()?
            .map(|row| serde_json::from_str::<Value>(&row))
            .transpose()?;
        Ok(json!({"links":product_ids,"feeds":feeds,"queue":queue,"credentials":credentials,"fence":fence}))
    })
}

fn queue_waiting(app: &App, feed: &str) -> Result<Value> {
    app.store.write(|w| {
        let row = w.get(Table::ReleaseFeeds, feed)?.context("fixture feed is absent")?;
        let due = krnl_sync::profile::now_ms() + 3_600_000;
        let id = w.project_locally(|w| {
            w.insert(
                Table::ReleaseFeedQueue,
                fields(json!({"workspaceId":row["workspaceId"],"projectId":row["projectId"],"feedId":feed,
                              "capture":{},"state":"waiting","tries":0,"due":due})),
            )
        })?;
        Ok(json!(id))
    })
}
