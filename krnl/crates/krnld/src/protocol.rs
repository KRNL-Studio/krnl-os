//! The terminal protocol, version 1: the frames and messages a viewer and `krnld` exchange. The
//! KRNL OS doc "krnld terminal protocol, version 1 (KOB-184)" is the spec; this module is its
//! only implementation, used by the daemon, the CLI client and the desktop core's relay.

use std::io;

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

pub const VERSION: u32 = 1;

/// The largest frame either side sends or accepts.
pub const MAX_FRAME: usize = 1 << 20;

const JSON: u8 = 0x00;
const OUTPUT: u8 = 0x01;
const INPUT: u8 = 0x02;
const SCREEN: u8 = 0x03;

/// One frame. On a websocket, `Json` is a text message and the others are binary messages whose
/// first byte is the kind; on a byte stream every frame is a length and a payload.
#[derive(Debug, Clone, PartialEq)]
pub enum Frame {
    Json(Value),
    /// Bytes the terminal printed, starting at `offset` in the session's output.
    Output {
        stream: u32,
        offset: u64,
        data: Vec<u8>,
    },
    /// Bytes a viewer typed.
    Input {
        stream: u32,
        data: Vec<u8>,
    },
    /// Reset the terminal and write `data`: the screen as it was at `offset`.
    Screen {
        stream: u32,
        offset: u64,
        data: Vec<u8>,
    },
}

#[derive(Debug, thiserror::Error)]
pub enum FrameError {
    #[error("empty frame")]
    Empty,
    #[error("frame of kind {0:#04x} is not one this protocol knows")]
    Kind(u8),
    #[error("frame too short for its kind")]
    Short,
    #[error("frame is not JSON: {0}")]
    Json(#[from] serde_json::Error),
}

impl Frame {
    /// The payload as it travels on a byte stream (after the length).
    pub fn encode(&self) -> Vec<u8> {
        match self {
            Frame::Json(v) => {
                let mut out = vec![JSON];
                serde_json::to_writer(&mut out, v).expect("a Value always serialises");
                out
            }
            Frame::Output { stream, offset, data } => with_offset(OUTPUT, *stream, *offset, data),
            Frame::Screen { stream, offset, data } => with_offset(SCREEN, *stream, *offset, data),
            Frame::Input { stream, data } => {
                let mut out = Vec::with_capacity(5 + data.len());
                out.push(INPUT);
                out.extend_from_slice(&stream.to_be_bytes());
                out.extend_from_slice(data);
                out
            }
        }
    }

    pub fn decode(payload: &[u8]) -> Result<Frame, FrameError> {
        let (&kind, rest) = payload.split_first().ok_or(FrameError::Empty)?;
        match kind {
            JSON => Ok(Frame::Json(serde_json::from_slice(rest)?)),
            OUTPUT | SCREEN => {
                if rest.len() < 12 {
                    return Err(FrameError::Short);
                }
                let stream = u32::from_be_bytes(rest[..4].try_into().unwrap());
                let offset = u64::from_be_bytes(rest[4..12].try_into().unwrap());
                let data = rest[12..].to_vec();
                Ok(if kind == OUTPUT {
                    Frame::Output { stream, offset, data }
                } else {
                    Frame::Screen { stream, offset, data }
                })
            }
            INPUT => {
                if rest.len() < 4 {
                    return Err(FrameError::Short);
                }
                let stream = u32::from_be_bytes(rest[..4].try_into().unwrap());
                Ok(Frame::Input { stream, data: rest[4..].to_vec() })
            }
            other => Err(FrameError::Kind(other)),
        }
    }
}

fn with_offset(kind: u8, stream: u32, offset: u64, data: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(13 + data.len());
    out.push(kind);
    out.extend_from_slice(&stream.to_be_bytes());
    out.extend_from_slice(&offset.to_be_bytes());
    out.extend_from_slice(data);
    out
}

#[derive(Debug, thiserror::Error)]
pub enum ReadError {
    /// The stream broke, or a length no frame may have arrived: nothing after it can be trusted.
    #[error(transparent)]
    Io(#[from] io::Error),
    /// A whole frame arrived that could not be read. The next one still can.
    #[error("{0}")]
    Garbled(FrameError),
}

/// The next frame on a byte stream, or `None` when the other side closed it cleanly.
pub async fn read_frame<R: AsyncRead + Unpin>(r: &mut R) -> Result<Option<Frame>, ReadError> {
    let mut len = [0u8; 4];
    match r.read_exact(&mut len).await {
        Ok(_) => {}
        Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(e) => return Err(e.into()),
    }
    let len = u32::from_be_bytes(len) as usize;
    if len == 0 || len > MAX_FRAME {
        return Err(io::Error::new(io::ErrorKind::InvalidData, format!("frame of {len} bytes")).into());
    }
    let mut payload = vec![0u8; len];
    r.read_exact(&mut payload).await?;
    Frame::decode(&payload).map(Some).map_err(ReadError::Garbled)
}

pub async fn write_frame<W: AsyncWrite + Unpin>(w: &mut W, frame: &Frame) -> io::Result<()> {
    let payload = frame.encode();
    if payload.len() > MAX_FRAME {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, format!("frame of {} bytes", payload.len())));
    }
    w.write_all(&(payload.len() as u32).to_be_bytes()).await?;
    w.write_all(&payload).await?;
    w.flush().await
}

/// Who is watching, as they said in `hello`. It names them to other viewers; it is not a
/// credential (the socket's owner check and SSH are).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Viewer {
    pub name: String,
    #[serde(default)]
    pub device: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Mode {
    Watch,
    Control,
}

/// Where an attachment starts.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum AttachFrom {
    Named(Named),
    Offset { offset: u64 },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Named {
    Screen,
    Start,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Signal {
    Interrupt,
    Terminate,
    Kill,
}

/// What a session runs.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    Claude,
    Codex,
    Shell,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Spawn {
    pub kind: Kind,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub title: Option<String>,
    /// Makes the spawn safe to send again: a spawn whose key a session already has starts
    /// nothing and answers with that session.
    #[serde(default)]
    pub key: Option<String>,
    pub cols: u16,
    pub rows: u16,
}

/// A request a viewer sends. Its `id` is read separately, so a request whose body does not parse
/// still gets an error reply.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(tag = "t", rename_all = "snake_case")]
pub enum Request {
    Hello {
        v: u32,
        #[serde(default)]
        client: String,
        viewer: Viewer,
    },
    Sessions {
        #[serde(default)]
        watch: bool,
    },
    Agents {
        #[serde(default)]
        watch: bool,
    },
    Spawn(Spawn),
    Attach {
        session: String,
        mode: Mode,
        from: AttachFrom,
    },
    Resize {
        stream: u32,
        cols: u16,
        rows: u16,
    },
    Signal {
        stream: u32,
        signal: Signal,
    },
    Detach {
        stream: u32,
    },
    End {
        session: String,
    },
    /// Stops this krnld starting sessions for as long as the asking connection stays open, so it
    /// can be replaced without ending a session that started after it was checked. Refused with
    /// `Busy` while it runs sessions, unless `force`. The reply says how many it runs.
    Retire {
        #[serde(default)]
        force: bool,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Code {
    BadRequest,
    NotFound,
    Forbidden,
    Gone,
    Unsupported,
    /// The session cannot take this now (its terminal is not reading input); try again later.
    Busy,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, thiserror::Error)]
#[error("{code:?}: {message}")]
pub struct ProtoError {
    pub code: Code,
    pub message: String,
}

impl ProtoError {
    pub fn new(code: Code, message: impl Into<String>) -> Self {
        ProtoError { code, message: message.into() }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum State {
    Running,
    Ended,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Exit {
    pub code: Option<u32>,
    pub signal: Option<String>,
    #[serde(default, rename = "signalNumber", skip_serializing_if = "Option::is_none")]
    pub signal_number: Option<i32>,
}

/// The run a session is doing, when a run started it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RunRef {
    pub id: String,
    pub hub: String,
}

/// A session as viewers see it, and as it is kept on disk.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionView {
    pub id: String,
    pub title: String,
    pub kind: Kind,
    pub run: Option<RunRef>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key: Option<String>,
    pub cwd: String,
    pub pid: Option<u32>,
    pub state: State,
    pub exit: Option<Exit>,
    pub cols: u16,
    pub rows: u16,
    pub started_at: i64,
    pub ended_at: Option<i64>,
    /// The offset after the last byte printed so far.
    pub end: u64,
    pub viewers: usize,
}

/// What comes first after an attach.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Begin {
    Screen(u64),
    Bytes(u64),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Seen {
    pub name: String,
    pub device: String,
    pub mode: Mode,
}

/// An agent process on the machine, whoever started it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Agent {
    pub pid: u32,
    /// `claude`, `codex`, `cursor`, `gemini`, `opencode` or `aider`.
    pub kind: String,
    pub label: String,
    pub cwd: String,
    pub started_at: i64,
    /// Resident memory of the agent and every process under it, in bytes.
    pub memory: u64,
    pub processes: usize,
    pub belongs_to: BelongsTo,
    pub origin: Origin,
}

/// What an agent belongs to, as far as `krnld` can tell.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct BelongsTo {
    pub session: Option<String>,
    pub run: Option<String>,
    pub app: Option<String>,
    pub via: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Origin {
    /// A session of this `krnld` that is still running.
    Krnld,
    /// Started by a `krnld` session that has ended, and still running.
    Leftover,
    /// Started some other way: by a person, an app or today's runner.
    Other,
}

/// The machine `krnld` runs on, as `hello` reports it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Machine {
    pub id: String,
    pub name: String,
    pub os: String,
    pub arch: String,
}

pub fn reply(id: u64, fields: Value) -> Frame {
    let mut m = Map::new();
    m.insert("re".into(), json!(id));
    m.insert("ok".into(), json!(true));
    if let Value::Object(f) = fields {
        m.extend(f);
    }
    Frame::Json(Value::Object(m))
}

pub fn refusal(id: Option<u64>, e: &ProtoError) -> Frame {
    match id {
        Some(id) => Frame::Json(json!({ "re": id, "error": e })),
        None => Frame::Json(json!({ "t": "error", "error": e })),
    }
}

pub fn event(t: &str, fields: Value) -> Frame {
    let mut m = Map::new();
    m.insert("t".into(), json!(t));
    if let Value::Object(f) = fields {
        m.extend(f);
    }
    Frame::Json(Value::Object(m))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_frame_kind_round_trips() {
        let frames = [
            Frame::Json(json!({"t": "hello", "v": 1})),
            Frame::Output { stream: 7, offset: 1 << 40, data: b"\x1b[31mred".to_vec() },
            Frame::Input { stream: 7, data: vec![3] },
            Frame::Screen { stream: 1, offset: 0, data: vec![] },
        ];
        for f in frames {
            assert_eq!(Frame::decode(&f.encode()).unwrap(), f);
        }
    }

    #[test]
    fn unknown_and_short_frames_are_refused() {
        assert!(matches!(Frame::decode(&[0x09, 1]), Err(FrameError::Kind(9))));
        assert!(matches!(Frame::decode(&[OUTPUT, 0, 0, 0, 1]), Err(FrameError::Short)));
        assert!(matches!(Frame::decode(&[]), Err(FrameError::Empty)));
    }

    #[tokio::test]
    async fn a_byte_stream_carries_frames_and_ends_cleanly() {
        let (mut a, mut b) = tokio::io::duplex(1 << 16);
        let f = Frame::Output { stream: 2, offset: 5, data: b"hi".to_vec() };
        write_frame(&mut a, &f).await.unwrap();
        drop(a);
        assert_eq!(read_frame(&mut b).await.unwrap(), Some(f));
        assert_eq!(read_frame(&mut b).await.unwrap(), None);
    }

    #[tokio::test]
    async fn an_oversized_length_is_refused_before_reading_it() {
        let (mut a, mut b) = tokio::io::duplex(64);
        a.write_all(&((MAX_FRAME as u32) + 1).to_be_bytes()).await.unwrap();
        assert!(matches!(read_frame(&mut b).await, Err(ReadError::Io(e)) if e.kind() == io::ErrorKind::InvalidData));
    }

    #[test]
    fn requests_parse_as_the_spec_writes_them() {
        let r: Request = serde_json::from_value(
            json!({"t": "attach", "id": 4, "session": "s_1", "mode": "watch", "from": "screen"}),
        )
        .unwrap();
        assert_eq!(
            r,
            Request::Attach { session: "s_1".into(), mode: Mode::Watch, from: AttachFrom::Named(Named::Screen) }
        );
        let r: Request =
            serde_json::from_value(json!({"t": "attach", "session": "s_1", "mode": "control", "from": {"offset": 9}}))
                .unwrap();
        assert!(matches!(r, Request::Attach { from: AttachFrom::Offset { offset: 9 }, .. }));
        let r: Request =
            serde_json::from_value(json!({"t": "spawn", "kind": "shell", "cols": 80, "rows": 24})).unwrap();
        assert!(matches!(r, Request::Spawn(Spawn { kind: Kind::Shell, cols: 80, .. })));
    }
}
