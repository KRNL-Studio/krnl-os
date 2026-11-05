//! Carrying the catch-up protocol over iroh. A device dials another by its endpoint id (an Ed25519
//! public key, derived from the device root); QUIC with TLS 1.3 authenticates both ends and
//! encrypts the stream, and a relay, when one is needed, forwards packets it cannot read. On top of
//! that, everything that matters is sealed and signed already (`seal`, `log`), so a relay, or a
//! member device passing things on, can delay or drop but never read or forge.
//!
//! Two protocols: `krnl/join/1` lets a device that is not a member yet present an invite, and
//! `krnl/sync/1` is catch-up between member devices: each says what it has (`Hello`), each sends
//! what the other lacks (`Pack`).

use std::sync::Arc;

use anyhow::{anyhow, Context, Result};
use iroh::endpoint::{presets, Connection, RecvStream, SendStream};
use iroh::protocol::{AcceptError, ProtocolHandler, Router};
use iroh::{Endpoint, EndpointAddr, EndpointId, RelayMode};
use serde::{de::DeserializeOwned, Serialize};

use crate::invite::InviteLink;
use crate::keys::RecoveryWords;
use crate::log::Join;
use crate::profile::{Hello, Pack, Profile, Report, Welcome};

pub const SYNC_ALPN: &[u8] = b"krnl/sync/1";
pub const JOIN_ALPN: &[u8] = b"krnl/join/1";
const MAX_MESSAGE: usize = 64 << 20;

/// Which network a node uses.
#[derive(Clone, Copy, Debug)]
pub enum Net {
    /// Loopback only, no relays, no address lookup: tests, dialling by full address.
    Loopback,
    /// n0's public relays and address lookup: dial by endpoint id from anywhere.
    Public,
    /// As `Public`, but every packet goes through a relay (no direct paths), to prove the relay
    /// path carries only what it cannot read.
    RelayOnly,
}

pub struct Node {
    pub profile: Arc<Profile>,
    router: Router,
}

impl Node {
    pub async fn start(profile: Arc<Profile>, net: Net) -> Result<Node> {
        let secret = profile.device.iroh_secret();
        let builder = match net {
            Net::Loopback => {
                Endpoint::builder(presets::Minimal).relay_mode(RelayMode::Disabled).bind_addr("127.0.0.1:0")?
            }
            Net::Public => Endpoint::builder(presets::N0),
            Net::RelayOnly => Endpoint::builder(presets::N0).clear_ip_transports(),
        };
        let endpoint = builder.secret_key(secret).alpns(vec![SYNC_ALPN.to_vec(), JOIN_ALPN.to_vec()]).bind().await?;
        let router = Router::builder(endpoint)
            .accept(SYNC_ALPN, SyncHandler { profile: profile.clone() })
            .accept(JOIN_ALPN, JoinHandler { profile: profile.clone() })
            .spawn();
        Ok(Node { profile, router })
    }

    pub fn endpoint(&self) -> &Endpoint {
        self.router.endpoint()
    }

    pub fn addr(&self) -> EndpointAddr {
        self.endpoint().addr()
    }

    /// Wait until the node has a relay or a direct address others can reach.
    pub async fn online(&self) {
        self.endpoint().online().await
    }

    /// One catch-up round with `peer`, which must be a member device in this device's log.
    pub async fn sync_with(&self, peer: impl Into<EndpointAddr>) -> Result<(Report, Report)> {
        let peer = peer.into();
        let state = self.profile.state()?;
        if state.device_by_endpoint(peer.id.as_bytes()).is_none() {
            return Err(anyhow!("that endpoint is not a device in this workspace"));
        }
        let conn = self.endpoint().connect(peer, SYNC_ALPN).await.context("connecting")?;
        let (mut send, mut recv) = conn.open_bi().await?;
        self.profile.seal_new()?;
        write(&mut send, &self.profile.hello()?).await?;
        let (theirs, pack): (Hello, Pack) = read(&mut recv).await?;
        let got = self.profile.receive(&pack)?;
        let mine = self.profile.pack_for(&theirs)?;
        let sent = Report {
            entries: mine.entries.len(),
            keys: mine.keys.len(),
            batches: mine.batches.len(),
            ..Default::default()
        };
        write(&mut send, &mine).await?;
        send.finish()?;
        // The peer closes once it has taken our pack in, so returning means it has.
        conn.closed().await;
        Ok((got, sent))
    }

    /// One catch-up round with every other member device this device knows, by endpoint id.
    pub async fn sync_all(&self) -> Vec<(String, Result<(Report, Report)>)> {
        let mut out = Vec::new();
        for peer in self.profile.peers().unwrap_or_default() {
            let Ok(id) = EndpointId::from_bytes(&peer.endpoint) else { continue };
            let r = tokio::time::timeout(std::time::Duration::from_secs(10), self.sync_with(id))
                .await
                .unwrap_or_else(|_| Err(anyhow!("timed out")));
            out.push((peer.name, r));
        }
        out
    }

    /// Join the workspace `link` names through the first of its member devices that answers, then
    /// catch up from that device.
    pub async fn join(
        &self,
        link: &InviteLink,
        person: &str,
        device_name: &str,
        admit_by: Option<EndpointAddr>,
    ) -> Result<Option<RecoveryWords>> {
        let (join, words) = self.profile.join_request(link, person, device_name)?;
        let candidates: Vec<EndpointAddr> = match admit_by {
            Some(a) => vec![a],
            None => {
                link.admit_by.iter().filter_map(|b| EndpointId::from_bytes(b).ok()).map(EndpointAddr::from).collect()
            }
        };
        let mut last = anyhow!("no device to join through");
        for addr in candidates {
            match self.ask_to_join(addr.clone(), &join).await {
                Ok(welcome) => {
                    self.profile.accept_welcome(link, &welcome)?;
                    self.sync_with(addr).await?;
                    return Ok(words);
                }
                Err(e) => last = e,
            }
        }
        Err(last)
    }

    async fn ask_to_join(&self, addr: EndpointAddr, join: &Join) -> Result<Welcome> {
        let conn = self.endpoint().connect(addr, JOIN_ALPN).await.context("connecting to a member device")?;
        let (mut send, mut recv) = conn.open_bi().await?;
        write(&mut send, join).await?;
        send.finish()?;
        let answer: Result<Welcome, String> = read(&mut recv).await?;
        conn.close(0u32.into(), b"joined");
        answer.map_err(|why| anyhow!("the member device said no: {why}"))
    }

    pub async fn shutdown(self) -> Result<()> {
        self.router.shutdown().await.map_err(|e| anyhow!("{e}"))
    }
}

#[derive(Debug, Clone)]
struct SyncHandler {
    profile: Arc<Profile>,
}

impl SyncHandler {
    async fn serve(&self, conn: &Connection) -> Result<()> {
        let state = self.profile.state()?;
        if state.device_by_endpoint(conn.remote_id().as_bytes()).filter(|d| state.member(&d.user).is_some()).is_none() {
            return Err(anyhow!("a device that is not in this workspace"));
        }
        let (mut send, mut recv) = conn.accept_bi().await?;
        let theirs: Hello = read(&mut recv).await?;
        self.profile.seal_new()?;
        let pack = self.profile.pack_for(&theirs)?;
        write(&mut send, &(self.profile.hello()?, pack)).await?;
        send.finish()?;
        let back: Pack = read(&mut recv).await?;
        self.profile.receive(&back)?;
        Ok(())
    }
}

impl ProtocolHandler for SyncHandler {
    async fn accept(&self, conn: Connection) -> Result<(), AcceptError> {
        let result = self.serve(&conn).await;
        if let Err(e) = &result {
            tracing::warn!("sync with {} failed: {e:#}", conn.remote_id().fmt_short());
        }
        conn.close(0u32.into(), b"done");
        Ok(())
    }
}

#[derive(Debug, Clone)]
struct JoinHandler {
    profile: Arc<Profile>,
}

impl ProtocolHandler for JoinHandler {
    async fn accept(&self, conn: Connection) -> Result<(), AcceptError> {
        let run = async {
            let (mut send, mut recv) = conn.accept_bi().await?;
            let join: Join = read(&mut recv).await?;
            let answer = self.profile.admit(&join).map_err(|e| e.to_string());
            write(&mut send, &answer).await?;
            send.finish()?;
            conn.closed().await;
            anyhow::Ok(())
        };
        if let Err(e) = run.await {
            tracing::warn!("a join from {} failed: {e:#}", conn.remote_id().fmt_short());
        }
        Ok(())
    }
}

impl std::fmt::Debug for Profile {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Profile({})", self.dir.display())
    }
}

async fn write<T: Serialize>(send: &mut SendStream, msg: &T) -> Result<()> {
    let bytes = postcard::to_stdvec(msg)?;
    send.write_all(&(bytes.len() as u32).to_be_bytes()).await?;
    send.write_all(&bytes).await?;
    Ok(())
}

async fn read<T: DeserializeOwned>(recv: &mut RecvStream) -> Result<T> {
    let mut len = [0u8; 4];
    recv.read_exact(&mut len).await?;
    let len = u32::from_be_bytes(len) as usize;
    if len > MAX_MESSAGE {
        return Err(anyhow!("a message larger than {MAX_MESSAGE} bytes"));
    }
    let mut buf = vec![0u8; len];
    recv.read_exact(&mut buf).await?;
    Ok(postcard::from_bytes(&buf)?)
}
