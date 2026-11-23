//! Carrying the catch-up protocol over iroh. A device dials another by its endpoint id (an Ed25519
//! public key, from the device root); QUIC with TLS 1.3 authenticates both ends and encrypts the
//! stream, and a relay, when one is needed, forwards packets it cannot read. Inside that,
//! everything that matters is sealed and signed already (`seal`, the log), so a relay, or a member
//! device passing things on, can delay or drop but never read or forge.
//!
//! Three protocols:
//!
//! - `krnl/join/1`: a device that is not a member yet presents an invite (`Profile::admit`).
//! - `krnl/pair/1`: a person's new device asks a device of theirs to add it, by the short code
//!   (`krnl_identity::pairing`).
//! - `krnl/sync/1`: catch-up between live member devices: each says what it has (`Hello`), each
//!   sends what the other lacks (`Pack`).
//!
//! Relays (GATE-SYNC question 1): n0's public relays and address lookup by default, or a team's own
//! relay as a setting. No record goes to the Mainline DHT (question 4): n0's preset publishes an
//! endpoint's relay and addresses through n0's DNS only.
//!
//! The profile's steps are blocking (SQLCipher), so each runs on tokio's blocking pool.

use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::{anyhow, ensure, Context, Result};
use iroh::endpoint::{presets, Connection, ConnectionError, RecvStream, SendStream};
use iroh::protocol::{AcceptError, ProtocolHandler, Router};
use iroh::{Endpoint, EndpointAddr, EndpointId, RelayMode, RelayUrl, SecretKey};
use krnl_identity::{Asking, Join, PairAnswer, PairApproval, PairRequest, Pairing, PairingOffer, RecoveryWords};
use serde::{de::DeserializeOwned, Serialize};
use tokio::sync::Semaphore;

use crate::invite::InviteLink;
use crate::profile::{now_ms, Hello, Pack, Profile, Report, Welcome};
use crate::seal::Batch;
use crate::store::SyncDb;

pub mod attachments;
pub mod framing;
use framing::{
    AdmissionKind, Continuation, Handler, PageRequest, RoundKind, RoundSlots, Transport, V2Admission, V2Host,
};

pub const SYNC_ALPN: &[u8] = b"krnl/sync/1";
pub const JOIN_ALPN: &[u8] = b"krnl/join/1";
pub const PAIR_ALPN: &[u8] = b"krnl/pair/1";
pub const SYNC_V2_ALPN: &[u8] = b"krnl/sync/2";
pub const JOIN_V2_ALPN: &[u8] = b"krnl/join/2";
pub const PAIR_V2_ALPN: &[u8] = b"krnl/pair/2";
/// The largest message a member device reads; a larger one ends the exchange.
const MAX_MESSAGE: usize = 64 << 20;
/// The largest message read from a device that is not a member yet (a join or pairing request).
const MAX_ASKING: usize = 64 << 10;
/// What one pack carries of batches at most, in whole chains; the rest follows in the next round.
/// Small enough to cross a slow link within `ROUND`.
const PACK_BUDGET: usize = 8 << 20;
/// How many rounds a join or a pairing runs to catch up, while each brings batches.
const CATCH_UP_ROUNDS: usize = 64;
/// How long a device not let in yet has to send its request.
const ASK_WITHIN: Duration = Duration::from_secs(5);
/// How many join and pairing requests are served at once; more are turned away.
const ASKING_AT_ONCE: usize = 4;
/// The close code a sync handler ends with once it has taken the peer's pack in (each batch then
/// counted, waits or was refused, as `receive` reports on that side).
const TAKEN: u32 = 0;
/// The close code it ends with otherwise.
const NOT_TAKEN: u32 = 1;
/// How long a catch-up round with one peer may take.
pub(crate) const ROUND: Duration = Duration::from_secs(30);
/// Maximum time to establish QUIC to one peer within a v2 round.
const V2_DIAL: Duration = Duration::from_secs(5);
/// Time to let QUIC drain before dropping the stopped v2 endpoint.
const V2_CLOSE_GRACE: Duration = Duration::from_secs(2);
/// How long the person has to compare pairing codes; the offer's own end applies too.
const CONFIRM: Duration = Duration::from_secs(10 * 60);

/// Which relays a node uses.
#[derive(Clone, Debug, Default)]
pub enum Relays {
    /// n0's public relays and address lookup: dial by endpoint id from anywhere. The default.
    #[default]
    Public,
    /// The team's own relay, a setting; addresses are still looked up through n0's DNS.
    Own(RelayUrl),
    /// No relay and no lookup, on loopback only: tests, dialling by full address.
    Loopback,
}

/// How a node reaches others.
///
/// Launch an opted-in profile with `KRNL_SYNC_RELAY_ONLY=1` to disable direct
/// IP transports for v2 sync. Leave it unset for normal path selection. This
/// setting is read on endpoint start and is incompatible with loopback mode.
/// Set `RUST_LOG=krnl_sync::net::framing=debug` to see the selected path at the
/// end of each completed or bounded partial pull.
#[derive(Clone, Debug, Default)]
pub struct Net {
    pub relays: Relays,
    /// Every packet through the relay, no direct path: to prove the relay path carries only what
    /// it cannot read. Ignored on loopback.
    pub relay_only: bool,
}

impl Net {
    pub fn loopback() -> Net {
        Net { relays: Relays::Loopback, relay_only: false }
    }

    fn with_forced_relay(mut self, force: bool) -> Result<Self> {
        if force {
            ensure!(!matches!(self.relays, Relays::Loopback), "relay-only sync cannot use loopback");
            self.relay_only = true;
        }
        Ok(self)
    }
}

fn endpoint_builder(net: &Net) -> Result<iroh::endpoint::Builder> {
    let builder = match &net.relays {
        Relays::Loopback => {
            // Both families on loopback: iroh binds `[::]` too unless told otherwise.
            Endpoint::builder(presets::Minimal)
                .relay_mode(RelayMode::Disabled)
                .bind_addr("127.0.0.1:0")?
                .bind_addr("[::1]:0")?
        }
        Relays::Public => Endpoint::builder(presets::N0),
        Relays::Own(url) => Endpoint::builder(presets::N0).relay_mode(RelayMode::custom([url.clone()])),
    };
    let builder = match (&net.relays, net.relay_only) {
        (Relays::Loopback, _) | (_, false) => builder,
        (_, true) => builder.clear_ip_transports(),
    };
    Ok(builder)
}

#[cfg(test)]
mod relay_tests {
    use super::*;

    #[test]
    fn v2_relay_only_is_explicit_and_refuses_loopback() {
        assert!(!Net::default().with_forced_relay(false).unwrap().relay_only);
        assert!(Net::default().with_forced_relay(true).unwrap().relay_only);
        assert!(Net::loopback().with_forced_relay(true).is_err());
    }
}

/// Makes the app's `users` row for a joiner and returns its id.
pub type UserRow = Box<dyn Fn(&Join) -> Result<String> + Send + Sync>;
/// Shows the person a pairing code and the new device's name, and answers whether they confirmed.
pub type Confirm = Box<dyn Fn(&str, &str) -> Pin<Box<dyn Future<Output = bool> + Send>> + Send + Sync>;

/// The app's part in letting someone in. Each runs on the device the request came to.
pub struct Hooks {
    /// Make the app's `users` row for a joiner the log is about to admit, and return its id. Asked
    /// once per person: a retry gets the row kept the first time.
    pub user_row: UserRow,
    /// Show the person the pairing code and the new device's name, and say whether they confirmed
    /// that the new device shows the same code. Nothing is added without a yes.
    pub confirm: Confirm,
}

pub struct Node {
    pub profile: Arc<Profile>,
    router: Router,
    /// The pairing offer this device shows, if any: it takes one request.
    pairing: Arc<Mutex<Option<Pairing>>>,
}

impl Node {
    pub async fn start(profile: Arc<Profile>, net: Net, hooks: Hooks) -> Result<Node> {
        let secret = SecretKey::from_bytes(&profile.device.endpoint_seed());
        if secret.public().as_bytes() != &profile.endpoint_id() {
            return Err(anyhow!("this device's iroh key is not the one its card names"));
        }
        let endpoint = endpoint_builder(&net)?
            .secret_key(secret)
            .alpns(vec![SYNC_ALPN.to_vec(), JOIN_ALPN.to_vec(), PAIR_ALPN.to_vec()])
            .bind()
            .await?;
        let hooks = Arc::new(hooks);
        let pairing = Arc::new(Mutex::new(None));
        let asking = Arc::new(Semaphore::new(ASKING_AT_ONCE));
        let router = Router::builder(endpoint)
            .accept(SYNC_ALPN, SyncHandler { profile: profile.clone() })
            .accept(
                JOIN_ALPN,
                JoinHandler {
                    profile: profile.clone(),
                    hooks: hooks.clone(),
                    asking: asking.clone(),
                    one_at_a_time: Arc::new(Mutex::new(())),
                },
            )
            .accept(PAIR_ALPN, PairHandler { profile: profile.clone(), hooks, pairing: pairing.clone(), asking })
            .spawn();
        Ok(Node { profile, router, pairing })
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

    /// One catch-up round with `peer`, which must be a live member device in this device's log.
    /// Returns what came in and what went out.
    pub async fn sync_with(&self, peer: impl Into<EndpointAddr>) -> Result<(Report, Report)> {
        tokio::time::timeout(ROUND, self.round(peer.into())).await.unwrap_or_else(|_| Err(anyhow!("timed out")))
    }

    async fn round(&self, peer: EndpointAddr) -> Result<(Report, Report)> {
        let state = blocking(&self.profile, |p| p.state()).await?;
        if live_member(&state, peer.id.as_bytes()).is_none() {
            return Err(anyhow!("that endpoint is not a live device in this workspace"));
        }
        let conn = self.endpoint().connect(peer, SYNC_ALPN).await.context("connecting")?;
        let (mut send, mut recv) = conn.open_bi().await?;
        let hello = blocking(&self.profile, |p| {
            p.seal_new()?;
            p.hello()
        })
        .await?;
        write(&mut send, &hello).await?;
        let (theirs, pack): (Hello, Pack) = read(&mut recv, MAX_MESSAGE).await?;
        let peer_id = *conn.remote_id().as_bytes();
        let (got, mine) = blocking(&self.profile, move |p| {
            let got = p.receive(&pack)?;
            // What came in may say the peer was removed: then it gets nothing (review-334).
            if live_member(&p.state()?, &peer_id).is_none() {
                return Ok((got, None));
            }
            Ok((got, Some(trimmed(p.pack_for(&theirs)?))))
        })
        .await?;
        let Some(mine) = mine else {
            conn.close(NOT_TAKEN.into(), b"removed");
            return Err(anyhow!("that device was removed: it was sent nothing"));
        };
        let sent = Report {
            entries: mine.entries.len(),
            keys: mine.keys.len(),
            batches: mine.batches.len(),
            ..Default::default()
        };
        write(&mut send, &mine).await?;
        send.finish()?;
        // The peer closes with `TAKEN` once it has taken the pack in, and only then.
        match conn.closed().await {
            ConnectionError::ApplicationClosed(c) if c.error_code == TAKEN.into() => Ok((got, sent)),
            other => Err(anyhow!("the peer did not take what was sent: {other}")),
        }
    }

    /// One catch-up round with every other live member device this device knows, by endpoint id.
    pub async fn sync_all(&self) -> Vec<(String, Result<(Report, Report)>)> {
        let mut out = Vec::new();
        let peers = blocking(&self.profile, |p| p.peers()).await.unwrap_or_default();
        for peer in peers {
            let Ok(id) = EndpointId::from_bytes(&peer.endpoint) else { continue };
            out.push((peer.name, self.sync_with(id).await));
        }
        out
    }

    /// Join the workspace `link` names through the device that made the link, then catch up from
    /// it. `admit_by` is that device's full address, if known (loopback); otherwise it is dialled
    /// by the endpoint id the link names. The recovery words come back until the app calls
    /// `Profile::words_shown`, also from a retry after a try that was admitted but did not catch up.
    pub async fn join(
        &self,
        link: &InviteLink,
        person: &str,
        device_name: &str,
        admit_by: Option<EndpointAddr>,
    ) -> Result<Option<RecoveryWords>> {
        let addr = match admit_by {
            Some(a) if a.id.as_bytes() == &link.admit_by => a,
            Some(_) => return Err(anyhow!("that address is not the device the link names")),
            None => EndpointAddr::from(EndpointId::from_bytes(&link.admit_by).context("a damaged device id")?),
        };
        let ws = blocking(&self.profile, |p| p.workspace()).await?;
        if ws == Some(link.workspace) {
            // In already (an earlier try was let in but did not catch up): catch up only.
            self.sync_with(addr).await?;
            return blocking(&self.profile, |p| p.pending_words()).await;
        }
        let (link2, person, device_name) = (link.clone(), person.to_owned(), device_name.to_owned());
        let (join, words) = blocking(&self.profile, move |p| p.join_request(&link2, &person, &device_name)).await?;
        let welcome = self.ask_to_join(addr.clone(), &join).await?;
        let link2 = link.clone();
        blocking(&self.profile, move |p| p.accept_welcome(&link2, &welcome)).await?;
        self.catch_up(addr).await?;
        Ok(Some(words))
    }

    async fn ask_to_join(&self, addr: EndpointAddr, join: &Join) -> Result<Welcome> {
        let ask = async {
            let conn = self.endpoint().connect(addr, JOIN_ALPN).await.context("connecting to a member device")?;
            let (mut send, mut recv) = conn.open_bi().await?;
            write(&mut send, join).await?;
            send.finish()?;
            let answer: Result<Welcome, String> = read(&mut recv, MAX_MESSAGE).await?;
            conn.close(0u32.into(), b"joined");
            answer.map_err(|why| anyhow!("the member device said no: {why}"))
        };
        // A retry after a timeout asks as the same person and gets the same welcome.
        tokio::time::timeout(ROUND, ask).await.unwrap_or_else(|_| Err(anyhow!("timed out")))
    }

    /// On a device of the person's: make a pairing offer, open for `open_ms`, to show the person
    /// (it holds a secret: show it, never log or send it). The new device dials this device's
    /// endpoint id, which goes with the offer. A new offer replaces one not used yet.
    pub async fn offer_pairing(&self, open_ms: u64) -> Result<PairingOffer> {
        let state = blocking(&self.profile, |p| p.state()).await?;
        let me = self.profile.device.id();
        let (_, member) = state.live_device(&me).ok_or_else(|| anyhow!("this device is not live in its workspace"))?;
        let pairing = Pairing::new(member.card.user, me, now_ms(), open_ms);
        let offer = pairing.offer().clone();
        *self.pairing.lock().unwrap() = Some(pairing);
        Ok(offer)
    }

    /// On the new device: pair with the device at `by` that shows `offer`, as `device_name`.
    /// `show` gets the code to show the person, who confirms on the other device that it matches.
    /// Then catch up from that device. Ask once per offer read: to try again, make a new offer.
    pub async fn pair(
        &self,
        offer: PairingOffer,
        by: impl Into<EndpointAddr>,
        device_name: &str,
        show: impl FnOnce(&str),
    ) -> Result<()> {
        let by = by.into();
        let name = device_name.to_owned();
        let user = offer.user;
        let card = blocking(&self.profile, move |p| p.pairing_card(user, &name)).await?;
        let (mut asking, request) = Asking::new(offer, card);
        let exchange = async {
            let conn =
                self.endpoint().connect(by.clone(), PAIR_ALPN).await.context("connecting to the other device")?;
            let (mut send, mut recv) = conn.open_bi().await?;
            write(&mut send, &request).await?;
            let challenge = match read::<Result<[u8; 32], String>>(&mut recv, MAX_ASKING).await? {
                Ok(challenge) => challenge,
                Err(why) => {
                    conn.close(0u32.into(), b"refused");
                    return Err(anyhow!("the other device said no: {why}"));
                }
            };
            let (answer, code) = asking.answer(&challenge)?;
            // Shown before the answer goes, so the code is on screen before the other device can
            // ask the person to compare.
            show(&code);
            write(&mut send, &answer).await?;
            send.finish()?;
            let approved: Result<(PairApproval, Welcome), String> = read(&mut recv, MAX_MESSAGE).await?;
            conn.close(0u32.into(), b"paired");
            approved.map_err(|why| anyhow!("the other device said no: {why}"))
        };
        let (approval, welcome) =
            tokio::time::timeout(CONFIRM + ROUND, exchange).await.unwrap_or_else(|_| Err(anyhow!("timed out")))?;
        blocking(&self.profile, move |p| p.accept_pairing(&asking, &approval, &welcome)).await?;
        self.catch_up(by).await?;
        Ok(())
    }

    /// Rounds with `peer` while each brings batches (a pack carries `PACK_BUDGET` at most), so a
    /// device just let in holds everything once this returns, up to `CATCH_UP_ROUNDS`.
    async fn catch_up(&self, peer: EndpointAddr) -> Result<()> {
        for _ in 0..CATCH_UP_ROUNDS {
            let (got, _) = self.sync_with(peer.clone()).await?;
            if got.batches == 0 {
                return Ok(());
            }
        }
        Ok(())
    }

    pub async fn shutdown(self) -> Result<()> {
        self.router.shutdown().await.map_err(|e| anyhow!("{e}"))
    }
}

/// The live member device whose card names `endpoint`, if any.
fn live_member<'s>(state: &'s krnl_identity::State, endpoint: &[u8; 32]) -> Option<&'s krnl_identity::log::Device> {
    state.device_by_endpoint(endpoint).filter(|d| state.live_device(&d.card.device).is_some())
}

/// Explicitly enabled v2 transport. It advertises only the v2 ALPNs.
pub struct V2Node {
    router: Router,
    transport: Arc<Transport>,
    public_relay: bool,
}

struct CancelPull<'a>(Option<&'a Connection>);

impl Drop for CancelPull<'_> {
    fn drop(&mut self) {
        if let Some(conn) = self.0 {
            conn.close(NOT_TAKEN.into(), b"pull stopped");
        }
    }
}

impl V2Node {
    pub async fn start(
        device: &krnl_identity::DeviceKeys,
        db: Arc<SyncDb>,
        net: Net,
        host: Arc<dyn V2Host>,
        admission: Arc<dyn V2Admission>,
    ) -> Result<Self> {
        let net = net.with_forced_relay(std::env::var_os("KRNL_SYNC_RELAY_ONLY").is_some_and(|value| value == "1"))?;
        let transport = Arc::new(Transport {
            db,
            host,
            local: device.id(),
            slots: Arc::<RoundSlots>::default(),
            staging_gate: std::sync::Mutex::new(()),
        });
        transport.blocking(None, |transport| transport.host.ready()).await?;
        let endpoint = endpoint_builder(&net)?
            .secret_key(SecretKey::from_bytes(&device.endpoint_seed()))
            .alpns(vec![
                SYNC_V2_ALPN.to_vec(),
                JOIN_V2_ALPN.to_vec(),
                PAIR_V2_ALPN.to_vec(),
                attachments::ALPN.to_vec(),
            ])
            .bind()
            .await?;
        let public_relay = matches!(net.relays, Relays::Public);
        let router = Router::builder(endpoint)
            .accept(SYNC_V2_ALPN, Handler { transport: transport.clone(), admission: None })
            .accept(
                attachments::ALPN,
                attachments::Handler { transport: transport.clone(), slots: Arc::new(Semaphore::new(1)), public_relay },
            )
            .accept(
                JOIN_V2_ALPN,
                Handler { transport: transport.clone(), admission: Some((AdmissionKind::Join, admission.clone())) },
            )
            .accept(
                PAIR_V2_ALPN,
                Handler { transport: transport.clone(), admission: Some((AdmissionKind::Pair, admission)) },
            )
            .spawn();
        Ok(Self { router, transport, public_relay })
    }

    pub fn endpoint(&self) -> &Endpoint {
        self.router.endpoint()
    }

    pub fn addr(&self) -> EndpointAddr {
        self.endpoint().addr()
    }

    pub async fn pull(&self, peer: EndpointAddr, request: PageRequest) -> Result<Continuation> {
        self.pull_until(peer, request, tokio::time::Instant::now() + ROUND).await
    }

    pub(crate) async fn pull_until(
        &self,
        peer: EndpointAddr,
        request: PageRequest,
        deadline: tokio::time::Instant,
    ) -> Result<Continuation> {
        let lease = self.transport.slots.start(peer.id, RoundKind::Pull)?;
        let conn = tokio::time::timeout_at(deadline, async {
            let remote = peer.id;
            self.transport
                .blocking(Some(&lease), move |t| {
                    t.host.ready()?;
                    t.host.member(remote)?;
                    Ok(())
                })
                .await?;
            let dial = tokio::time::timeout(V2_DIAL, self.endpoint().connect(peer, SYNC_V2_ALPN));
            Ok::<_, anyhow::Error>(dial.await??)
        })
        .await??;
        let mut cancel = CancelPull(Some(&conn));
        let result = self.transport.pull(&conn, &lease, request, deadline).await;
        if result.is_ok() {
            cancel.0 = None;
        }
        result
    }

    pub fn attachment_dialler(&self) -> attachments::AttachmentDialler {
        attachments::AttachmentDialler {
            endpoint: self.endpoint().clone(),
            transport: self.transport.clone(),
            public_relay: self.public_relay,
        }
    }

    pub fn command_dialler(&self) -> framing::CommandDialler {
        framing::CommandDialler { endpoint: self.endpoint().clone(), slots: self.transport.slots.clone() }
    }

    pub async fn admit<T>(
        &self,
        peer: EndpointAddr,
        kind: AdmissionKind,
        exchange: impl for<'a> FnOnce(
            &'a mut framing::AdmissionChannel,
        ) -> Pin<Box<dyn Future<Output = Result<T>> + Send + 'a>>,
    ) -> Result<T> {
        framing::admission_round(self.endpoint(), &self.transport.slots, peer, kind, exchange).await
    }

    pub async fn shutdown(self) -> Result<()> {
        match tokio::time::timeout(V2_CLOSE_GRACE, self.router.shutdown()).await {
            Ok(result) => result?,
            Err(_) => tracing::debug!("dropping v2 endpoint after its close grace"),
        }
        Ok(())
    }
}

/// Run a profile step on tokio's blocking pool.
async fn blocking<T: Send + 'static>(
    profile: &Arc<Profile>,
    f: impl FnOnce(&Profile) -> Result<T> + Send + 'static,
) -> Result<T> {
    let profile = profile.clone();
    tokio::task::spawn_blocking(move || f(&profile)).await.map_err(|e| anyhow!("a profile step stopped: {e}"))?
}

/// `pack` with at most `PACK_BUDGET` bytes of batches, the rest left for the next round, so a
/// device far behind still catches up. Whole chains (one author in one scope) only: a removed
/// author's chain is taken only with its cut's head (`Profile::on_cut_chain`). The first chain
/// always goes, however large.
fn trimmed(mut pack: Pack) -> Pack {
    let chain = |b: &Batch| b.peek().map(|h| (h.scope, h.author)).ok();
    let mut used = 0;
    let mut keep = 0;
    let mut i = 0;
    while i < pack.batches.len() {
        let this = chain(&pack.batches[i]);
        let mut end = i;
        let mut size = 0;
        while end < pack.batches.len() && chain(&pack.batches[end]) == this {
            size += pack.batches[end].header.len() + pack.batches[end].ct.len() + 64;
            end += 1;
        }
        if keep > 0 && used + size > PACK_BUDGET {
            break;
        }
        used += size;
        keep = end;
        i = end;
    }
    pack.batches.truncate(keep);
    pack
}

#[derive(Clone)]
struct SyncHandler {
    profile: Arc<Profile>,
}

impl SyncHandler {
    /// Only a live member device is served: one removed, or never let in, gets nothing. Checked
    /// again once its hello is in, against the log as it is then, so a removal that arrived
    /// meanwhile counts (review-334). Ends with `TAKEN` only once the peer's pack is taken in.
    async fn serve(&self, conn: &Connection) -> Result<()> {
        let peer = *conn.remote_id().as_bytes();
        let state = blocking(&self.profile, |p| p.state()).await?;
        if live_member(&state, &peer).is_none() {
            return Err(anyhow!("a device that is not live in this workspace"));
        }
        let (mut send, mut recv) = conn.accept_bi().await?;
        let theirs: Hello = read(&mut recv, MAX_MESSAGE).await?;
        let answer = blocking(&self.profile, move |p| {
            p.seal_new()?;
            if live_member(&p.state()?, &peer).is_none() {
                return Err(anyhow!("a device removed while it asked"));
            }
            Ok((p.hello()?, trimmed(p.pack_for(&theirs)?)))
        })
        .await?;
        write(&mut send, &answer).await?;
        send.finish()?;
        let back: Pack = read(&mut recv, MAX_MESSAGE).await?;
        blocking(&self.profile, move |p| p.receive(&back)).await?;
        Ok(())
    }
}

impl ProtocolHandler for SyncHandler {
    async fn accept(&self, conn: Connection) -> Result<(), AcceptError> {
        let result = tokio::time::timeout(ROUND, self.serve(&conn)).await.unwrap_or_else(|_| Err(anyhow!("timed out")));
        let code = match &result {
            Ok(()) => TAKEN,
            Err(e) => {
                tracing::warn!("sync with {} failed: {e:#}", conn.remote_id().fmt_short());
                NOT_TAKEN
            }
        };
        conn.close(code.into(), b"done");
        Ok(())
    }
}

#[derive(Clone)]
struct JoinHandler {
    profile: Arc<Profile>,
    hooks: Arc<Hooks>,
    /// Join and pairing requests served at once.
    asking: Arc<Semaphore>,
    /// One request at a time from checking to admitting, so two at once cannot both make a row.
    one_at_a_time: Arc<Mutex<()>>,
}

impl JoinHandler {
    /// The joiner's `users` row: the one kept for this person, or a new one the app makes, only
    /// once the request would be admitted (`Profile::check_join`), so a refused request makes no
    /// row. A request that times out here may still be admitted: the joiner's retry, as the same
    /// person, then gets the same welcome.
    fn admit(&self, profile: &Profile, join: &Join, from: &[u8; 32]) -> Result<Welcome> {
        // Turned away rather than queued, so a stalled request cannot pile up blocked workers.
        let Ok(_one) = self.one_at_a_time.try_lock() else {
            return Err(anyhow!("another device is being let in: try again"));
        };
        let user = match profile.kept_user_row(&join.user.user)? {
            Some(row) => row,
            None => {
                profile.check_join(join, from)?;
                (self.hooks.user_row)(join)?
            }
        };
        profile.admit(join, from, &user)
    }
}

impl ProtocolHandler for JoinHandler {
    async fn accept(&self, conn: Connection) -> Result<(), AcceptError> {
        let Ok(_turn) = self.asking.clone().try_acquire_owned() else {
            conn.close(NOT_TAKEN.into(), b"busy");
            return Ok(());
        };
        let run = async {
            let (mut send, mut recv) = conn.accept_bi().await?;
            let join: Join = tokio::time::timeout(ASK_WITHIN, read(&mut recv, MAX_ASKING))
                .await
                .unwrap_or_else(|_| Err(anyhow!("no request in time")))?;
            let from = *conn.remote_id().as_bytes();
            let me = self.clone();
            let answer =
                blocking(&self.profile, move |p| Ok(me.admit(p, &join, &from))).await?.map_err(|e| format!("{e:#}"));
            write(&mut send, &answer).await?;
            send.finish()?;
            conn.closed().await;
            anyhow::Ok(())
        };
        if let Err(e) = tokio::time::timeout(ROUND, run).await.unwrap_or_else(|_| Err(anyhow!("timed out"))) {
            tracing::warn!("a join from {} failed: {e:#}", conn.remote_id().fmt_short());
        }
        Ok(())
    }
}

#[derive(Clone)]
struct PairHandler {
    profile: Arc<Profile>,
    hooks: Arc<Hooks>,
    pairing: Arc<Mutex<Option<Pairing>>>,
    /// Join and pairing requests served at once.
    asking: Arc<Semaphore>,
}

impl PairHandler {
    async fn serve(&self, conn: &Connection) -> Result<()> {
        let asked = async {
            let (send, mut recv) = conn.accept_bi().await?;
            let request: PairRequest = read(&mut recv, MAX_ASKING).await?;
            anyhow::Ok((send, recv, request))
        };
        let (mut send, mut recv, request) =
            tokio::time::timeout(ASK_WITHIN, asked).await.unwrap_or_else(|_| Err(anyhow!("no request in time")))?;
        // Only the device the card names may ask, as for a join: iroh authenticated the endpoint.
        let challenged = if &request.card.card.endpoint != conn.remote_id().as_bytes() {
            Err(anyhow!("a pairing request must come from the device it adds"))
        } else {
            // The offer stays: the first request with a right tag uses it up (`Pairing::receive`),
            // so a stranger's request does not end it and no second request gets a challenge.
            // The request is small (`MAX_ASKING`) and few are served at once, so the lock is short.
            match self.pairing.lock().unwrap().as_mut() {
                None => Err(anyhow!("no pairing is open on this device")),
                Some(pairing) => pairing.receive(&request, now_ms()),
            }
        };
        let challenged = match challenged {
            Ok(c) => c,
            Err(e) => {
                write(&mut send, &Err::<[u8; 32], String>(format!("{e:#}"))).await?;
                send.finish()?;
                // The asking device closes once it has read why.
                let _ = tokio::time::timeout(ROUND, conn.closed()).await;
                return Err(e);
            }
        };
        write(&mut send, &Ok::<[u8; 32], String>(*challenged.challenge())).await?;
        let answer: PairAnswer = tokio::time::timeout(ROUND, read(&mut recv, MAX_ASKING))
            .await
            .unwrap_or_else(|_| Err(anyhow!("timed out")))?;
        let mut pending = challenged.reveal(&answer)?;
        let asked = (self.hooks.confirm)(pending.code(), &pending.card().card.name);
        let confirmed = tokio::time::timeout(CONFIRM, asked).await.unwrap_or(false);
        let approved = if confirmed {
            blocking(&self.profile, move |p| Ok(p.approve_pairing(&mut pending).map_err(|e| format!("{e:#}")))).await?
        } else {
            Err("the person did not confirm the code".to_owned())
        };
        write(&mut send, &approved).await?;
        send.finish()?;
        let _ = tokio::time::timeout(ROUND, conn.closed()).await;
        Ok(())
    }
}

impl ProtocolHandler for PairHandler {
    async fn accept(&self, conn: Connection) -> Result<(), AcceptError> {
        let Ok(_turn) = self.asking.clone().try_acquire_owned() else {
            conn.close(NOT_TAKEN.into(), b"busy");
            return Ok(());
        };
        // The request and the answer each within `ROUND`, the person within `CONFIRM`.
        let served = tokio::time::timeout(CONFIRM + 3 * ROUND, self.serve(&conn))
            .await
            .unwrap_or_else(|_| Err(anyhow!("timed out")));
        if let Err(e) = served {
            tracing::warn!("a pairing from {} failed: {e:#}", conn.remote_id().fmt_short());
        }
        Ok(())
    }
}

macro_rules! named_debug {
    ($($t:ty),*) => {$(
        impl std::fmt::Debug for $t {
            fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str(stringify!($t))
            }
        }
    )*};
}
named_debug!(SyncHandler, JoinHandler, PairHandler);

async fn write<T: Serialize>(send: &mut SendStream, msg: &T) -> Result<()> {
    let bytes = postcard::to_stdvec(msg)?;
    if bytes.len() > MAX_MESSAGE {
        return Err(anyhow!("a message larger than {MAX_MESSAGE} bytes"));
    }
    send.write_all(&(bytes.len() as u32).to_be_bytes()).await?;
    send.write_all(&bytes).await?;
    Ok(())
}

/// Read one message of at most `max` bytes.
async fn read<T: DeserializeOwned>(recv: &mut RecvStream, max: usize) -> Result<T> {
    let mut len = [0u8; 4];
    recv.read_exact(&mut len).await?;
    let len = u32::from_be_bytes(len) as usize;
    if len > max {
        return Err(anyhow!("a message larger than {max} bytes"));
    }
    let mut buf = vec![0u8; len];
    recv.read_exact(&mut buf).await?;
    Ok(postcard::from_bytes(&buf)?)
}
