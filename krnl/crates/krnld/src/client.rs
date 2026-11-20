//! A viewer's side of the protocol: send requests and wait for their replies, send input, and
//! hear events and output. The CLI, the tests and the desktop core's relay all use it.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use tokio::io::{AsyncRead, AsyncWrite, AsyncWriteExt};
use tokio::sync::{mpsc, oneshot};

use crate::protocol::{read_frame, write_frame, Code, Frame, Machine, ProtoError, Viewer, VERSION};

#[derive(Debug, thiserror::Error)]
pub enum ClientError {
    #[error("krnld refused: {0}")]
    Refused(ProtoError),
    #[error("the connection to krnld closed")]
    Closed,
    #[error("krnld sent a reply this client cannot read: {0}")]
    Garbled(String),
}

type Pending = Arc<Mutex<HashMap<u64, oneshot::Sender<Value>>>>;

/// Frames received and not yet taken with `next`. Kept small so a viewer that stops reading backs
/// up to krnld, which then sends one fresh screen instead of every byte it missed.
const INBOX: usize = 64;

pub struct Client {
    out: mpsc::Sender<Frame>,
    pending: Pending,
    next_id: AtomicU64,
    incoming: mpsc::Receiver<Frame>,
    pub machine: Machine,
    pub krnld: String,
    /// What the connection runs over and must outlive it (an SSH session).
    _keep: Mutex<Option<Box<dyn std::any::Any + Send>>>,
}

impl std::fmt::Debug for Client {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Client").field("machine", &self.machine).field("krnld", &self.krnld).finish_non_exhaustive()
    }
}

impl Client {
    /// Says hello over `io` and returns the client once krnld has answered.
    pub async fn over<S>(io: S, viewer: Viewer, client: &str) -> Result<Client, ClientError>
    where
        S: AsyncRead + AsyncWrite + Send + 'static,
    {
        let (mut r, mut w) = tokio::io::split(io);
        let (out, mut outbox) = mpsc::channel::<Frame>(256);
        tokio::spawn(async move {
            while let Some(frame) = outbox.recv().await {
                if write_frame(&mut w, &frame).await.is_err() {
                    break;
                }
            }
            let _ = w.shutdown().await;
        });
        let pending: Pending = Arc::default();
        let (deliver, incoming) = mpsc::channel::<Frame>(INBOX);
        let replies = pending.clone();
        tokio::spawn(async move {
            while let Ok(Some(frame)) = read_frame(&mut r).await {
                if let Frame::Json(v) = &frame {
                    if let Some(re) = v.get("re").and_then(Value::as_u64) {
                        if let Some(tx) = replies.lock().unwrap_or_else(|e| e.into_inner()).remove(&re) {
                            let _ = tx.send(v.clone());
                        }
                        continue;
                    }
                }
                if deliver.send(frame).await.is_err() {
                    break;
                }
            }
            replies.lock().unwrap_or_else(|e| e.into_inner()).clear();
        });
        let mut c = Client {
            out,
            pending,
            next_id: AtomicU64::new(1),
            incoming,
            machine: Machine { id: String::new(), name: String::new(), os: String::new(), arch: String::new() },
            krnld: String::new(),
            _keep: Mutex::new(None),
        };
        let hello = c.request(json!({ "t": "hello", "v": VERSION, "client": client, "viewer": viewer })).await?;
        c.machine =
            serde_json::from_value(hello["machine"].clone()).map_err(|e| ClientError::Garbled(e.to_string()))?;
        c.krnld = hello["krnld"].as_str().unwrap_or_default().to_string();
        Ok(c)
    }

    #[cfg(unix)]
    pub async fn connect(socket: &std::path::Path, viewer: Viewer, client: &str) -> anyhow::Result<Client> {
        Ok(Client::over(connect_local(socket).await?, viewer, client).await?)
    }

    /// Keeps `what` for as long as the client lives: what the connection runs over.
    pub fn keeping(self, what: impl std::any::Any + Send) -> Client {
        *self._keep.lock().unwrap_or_else(|e| e.into_inner()) = Some(Box::new(what));
        self
    }

    /// Sends a request without waiting for its reply, which is dropped.
    pub async fn send(&self, mut msg: Value) -> Result<(), ClientError> {
        msg["id"] = json!(self.next_id.fetch_add(1, Ordering::Relaxed));
        self.out.send(Frame::Json(msg)).await.map_err(|_| ClientError::Closed)
    }

    /// Sends a request (a JSON object with `t`) and waits for its reply. Replies share the
    /// connection with output, so with a stream attached keep taking frames with `next` while
    /// waiting, or use `send`.
    pub async fn request(&self, mut msg: Value) -> Result<Value, ClientError> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        msg["id"] = json!(id);
        let (tx, rx) = oneshot::channel();
        self.pending.lock().unwrap_or_else(|e| e.into_inner()).insert(id, tx);
        self.out.send(Frame::Json(msg)).await.map_err(|_| ClientError::Closed)?;
        let answer = rx.await.map_err(|_| ClientError::Closed)?;
        match answer.get("error") {
            Some(e) => Err(ClientError::Refused(
                serde_json::from_value(e.clone()).unwrap_or_else(|_| ProtoError::new(Code::BadRequest, e.to_string())),
            )),
            None => Ok(answer),
        }
    }

    pub async fn input(&self, stream: u32, data: Vec<u8>) -> Result<(), ClientError> {
        self.out.send(Frame::Input { stream, data }).await.map_err(|_| ClientError::Closed)
    }

    /// The next event or output frame, or `None` once the connection has closed.
    pub async fn next(&mut self) -> Option<Frame> {
        self.incoming.recv().await
    }
}

/// Connects to the krnld socket at `socket`, and checks the process listening there is this
/// user's: a socket someone else put in its place is never sent input.
#[cfg(unix)]
pub async fn connect_local(socket: &std::path::Path) -> anyhow::Result<tokio::net::UnixStream> {
    let io = tokio::net::UnixStream::connect(socket)
        .await
        .map_err(|e| anyhow::anyhow!("could not reach krnld at {}: {e}", socket.display()))?;
    let owner = io.peer_cred().map_err(|e| anyhow::anyhow!("could not tell who runs {}: {e}", socket.display()))?;
    if owner.uid() != crate::paths::uid() {
        anyhow::bail!("the socket at {} belongs to another user", socket.display());
    }
    Ok(io)
}
