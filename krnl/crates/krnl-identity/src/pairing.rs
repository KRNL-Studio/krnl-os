//! Adding your own device by a short code approved on a device you already have, and recovery by
//! the 24 words. Nothing here touches the network: the app carries the offer (a QR code or a link
//! the existing device shows), the request, the challenge, the answer and the approval however it
//! likes.
//!
//! 1. The existing device makes an offer: a random secret, who you are, its own device id, and when
//!    the offer ends. It shows the offer.
//! 2. The new device reads the offer, makes its keys and its signed card, and picks a random nonce
//!    it keeps to itself for now. It sends a request: the card, a commitment to the nonce, and a tag
//!    only someone holding the offer's secret can make.
//! 3. The existing device picks a random challenge and sends it back. Only then does the new device
//!    send its nonce, and it answers one challenge only. The existing device checks the nonce is the
//!    one the request committed to. Both devices show a 6-digit code made from the secret, the
//!    existing device, the new device's card, the challenge and the nonce. The person checks the
//!    two codes match and approves on the existing device.
//!
//!    Each side's random part is fixed before it sees the other's: the nonce before the challenge,
//!    the challenge before the nonce. So someone who read the offer and sits between the devices,
//!    sending their own card one way, cannot search for a challenge or a nonce that makes the two
//!    codes match: for them each code is a fresh one-in-a-million guess. (Without the nonce, they
//!    could take the challenge for their own card and try challenges for the person's new device
//!    offline until its code matched: the Terra review of PR 279.)
//! 4. The existing device signs the new device's enrol entry with its own device key, in each of the
//!    person's workspaces. It signs only the card the code was made from, once, and not after the
//!    offer ends, and it signs the approval for this exchange's commitment, so the new device takes
//!    no approval made for another. No key moves between devices: scope keys reach the new device
//!    sealed to its own key, as they reach every device.
//! 5. The new device fetches each workspace's log and says it joined only once its card is live
//!    there (`Asking::joined`): a device that was removed never comes back, so an approval to add it
//!    again changes nothing.
//!
//! The QR code and the link hold the offer's secret, so they are secret while the offer is open:
//! shown to the person's own eyes, never logged, sent or kept. `PairingOffer::encode` is the only
//! way to write an offer out, into a fixed-size array wiped when dropped; the app wipes what it
//! reads one into. The keyed hashes over the secret wipe their hasher when done, and sha2's
//! `zeroize` wipes HKDF's hash state. What stays in memory until something overwrites it: the
//! copies the compression functions make on the stack while they run; the key HKDF extracts and
//! the HMAC key pads, which hkdf 0.13 keeps in ordinary arrays; and the last block blake3's
//! `finalize` copies out, which can hold the new device's nonce. Each matters only to someone who
//! can already read this process's memory while the offer is open (KOB-345: wipe them too).
//!
//! An offer takes one request: the first with a correct tag uses it up, approved or not, so someone
//! who saw the offer gets one try, at one-in-a-million odds of a matching code, and the person must
//! still approve it.
//!
//! The app keeps two promises this module cannot. The new device asks once per offer it reads: each
//! `Asking` answers one challenge, and a second `Asking` from the same offer would give a relay
//! holding the existing device's challenge another guess, so to try again the person makes a new
//! offer. And `Pending::approve` trusts the time it is given, so the app passes its own clock.
//!
//! Recovery needs no other device of the person's: the words make the user key
//! (`UserKeys::from_words`), and the new device signs its own enrol entry with it (`recover`), on the
//! log a member's device passed it. `recover` checks first that the words make a current member, so
//! a mistyped word that still passes the words' checksum says so, instead of making an entry every
//! device would refuse. A removed person's words make an entry every device refuses. Like every
//! other act, recovery waits while the log holds an entry this version must understand and cannot.

use anyhow::{anyhow, Result};
use serde::{Deserialize, Serialize};
use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};

use crate::crypto::{derive, random32, Domain, Hash32, Sig, SignPub};
use crate::device::{DeviceId, DeviceKeys};
use crate::log::{Body, SignedCard, SignedEntry, Signer, State, WorkspaceId};
use crate::user::{UserId, UserKeys};

/// What the existing device shows. It holds the secret, so only the person's own eyes should see
/// it. It is written out only by `encode`.
#[derive(Clone, Zeroize, ZeroizeOnDrop)]
pub struct PairingOffer {
    secret: [u8; 32],
    #[zeroize(skip)]
    pub user: UserId,
    #[zeroize(skip)]
    pub device: DeviceId,
    pub expires_ms: u64,
}

impl std::fmt::Debug for PairingOffer {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "PairingOffer({:?} on {:?}, until {})", self.user, self.device, self.expires_ms)
    }
}

/// How long an encoded offer is: the secret, the person, the device and when it ends. A later
/// version may only append.
pub const OFFER_LEN: usize = 32 + 32 + 32 + 8;

impl PairingOffer {
    /// The offer as the QR code or the link carries it, in a fixed-size array wiped when dropped,
    /// so no copy is left behind by its growing. It holds the secret, so the QR code and the link
    /// are secret while the offer is open.
    pub fn encode(&self) -> Zeroizing<[u8; OFFER_LEN]> {
        let mut out = Zeroizing::new([0u8; OFFER_LEN]);
        out[..32].copy_from_slice(&self.secret);
        out[32..64].copy_from_slice(&self.user.0 .0);
        out[64..96].copy_from_slice(&self.device.0 .0);
        out[96..].copy_from_slice(&self.expires_ms.to_le_bytes());
        out
    }

    /// An offer read from a QR code or a link. Bytes a later version appended are skipped.
    pub fn decode(bytes: &[u8]) -> Result<PairingOffer> {
        let b = bytes.get(..OFFER_LEN).ok_or_else(|| anyhow!("not a pairing offer"))?;
        let key = |at: usize| SignPub(b[at..at + 32].try_into().expect("32 bytes"));
        let expires_ms = u64::from_le_bytes(b[96..].try_into().expect("8 bytes"));
        let mut offer = PairingOffer { secret: [0; 32], user: UserId(key(32)), device: DeviceId(key(64)), expires_ms };
        offer.secret.copy_from_slice(&b[..32]);
        Ok(offer)
    }

    /// A keyed hash, under a key the secret makes for `label`, of the person, the offer's device,
    /// `card`, then `extra`. The nonce goes straight into the hasher, never through a buffer
    /// nothing wipes, and the hasher is wiped when done.
    fn keyed(&self, label: &str, card: &SignedCard, extra: &[&[u8; 32]]) -> blake3::Hash {
        let placed = postcard::to_stdvec(&(self.user, self.device, card)).expect("serialises");
        let mut hasher = blake3::Hasher::new_keyed(&derive(&self.secret, label));
        hasher.update(&placed);
        for e in extra {
            hasher.update(&e[..]);
        }
        let hash = hasher.finalize();
        hasher.zeroize();
        hash
    }

    /// The new device's commitment to `nonce`, for `card`.
    fn commitment(&self, card: &SignedCard, nonce: &[u8; 32]) -> blake3::Hash {
        self.keyed("krnl pairing commitment v1", card, &[nonce])
    }

    /// The tag that shows a request was made by someone who read the offer.
    fn tag(&self, card: &SignedCard, commitment: &[u8; 32]) -> blake3::Hash {
        self.keyed("krnl pairing request v2", card, &[commitment])
    }

    /// The 6 digits both devices show.
    fn code(&self, card: &SignedCard, challenge: &[u8; 32], nonce: &[u8; 32]) -> String {
        let h = self.keyed("krnl pairing code v2", card, &[challenge, nonce]);
        let n = u64::from_le_bytes(h.as_bytes()[..8].try_into().expect("8 bytes"));
        format!("{:06}", n % 1_000_000)
    }
}

/// What the new device sends first.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, Debug)]
pub struct PairRequest {
    pub card: SignedCard,
    commitment: [u8; 32],
    tag: [u8; 32],
}

/// What the new device sends once the challenge has come: the nonce its request committed to.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, Debug)]
pub struct PairAnswer {
    nonce: [u8; 32],
}

/// The new device's side while it pairs: the offer it read, its card, and its nonce.
pub struct Asking {
    offer: PairingOffer,
    card: SignedCard,
    nonce: Zeroizing<[u8; 32]>,
    /// Names this exchange: the approval must be signed for it.
    commitment: [u8; 32],
    answered: bool,
}

impl Asking {
    /// The new device's request, from the offer it read and the card its own keys signed.
    pub fn new(offer: PairingOffer, card: SignedCard) -> (Asking, PairRequest) {
        let nonce = random32();
        let commitment = *offer.commitment(&card, &nonce).as_bytes();
        let tag = *offer.tag(&card, &commitment).as_bytes();
        let request = PairRequest { card: card.clone(), commitment, tag };
        (Asking { offer, card, nonce, commitment, answered: false }, request)
    }

    /// The existing device's challenge in: the answer to send back, and the code to show. Once
    /// only, so no one learns this device's code for a second challenge.
    pub fn answer(&mut self, challenge: &[u8; 32]) -> Result<(PairAnswer, String)> {
        if self.answered {
            return Err(anyhow!("this request was already answered: start again"));
        }
        self.answered = true;
        let code = self.offer.code(&self.card, challenge, &self.nonce);
        Ok((PairAnswer { nonce: *self.nonce }, code))
    }

    /// The workspaces whose logs to fetch, if the approval answers this exchange: after this device
    /// answered the challenge, signed for this exchange by the device the offer named, and adding
    /// exactly the card this device sent in each. Whether the device joined is the log's to say
    /// (`joined`), once fetched.
    pub fn check(&self, approval: &PairApproval) -> Result<Vec<WorkspaceId>> {
        if !self.answered {
            return Err(anyhow!("an approval before this device answered the challenge"));
        }
        let signed = approved(&self.commitment, &approval.enrols);
        if self.offer.device.0.verify(Domain::PairApproval, &signed, &approval.sig).is_err() {
            return Err(anyhow!("an approval not made for this exchange by the device that made the offer"));
        }
        let check = |signed: &SignedEntry| {
            let entry = signed.open()?;
            if entry.signer != Signer::Device(self.offer.device) {
                return Err(anyhow!("an approval not from the device that made the offer"));
            }
            match &entry.body {
                Body::EnrolDevice { device: card } if card == &self.card => {}
                _ => return Err(anyhow!("an approval that does not add the card this device sent")),
            }
            entry.workspace.ok_or_else(|| anyhow!("an approval without a workspace"))
        };
        approval.enrols.iter().map(check).collect()
    }

    /// Whether this device joined the workspace whose log, as this device replays it, is `state`:
    /// it is live there with exactly the card it sent, as the offer's person.
    pub fn joined(&self, state: &State) -> bool {
        state
            .live_device(&self.card.card.device)
            .is_some_and(|(device, member)| device.card == self.card.card && member.card.user == self.offer.user)
    }
}

/// An offer, as the existing device keeps it while it waits.
pub struct Pairing {
    offer: PairingOffer,
    used: bool,
}

impl Pairing {
    /// A new offer from `device`, for the person `user`, open for `open_ms`.
    pub fn new(user: UserId, device: DeviceId, now_ms: u64, open_ms: u64) -> Pairing {
        let offer = PairingOffer { secret: *random32(), user, device, expires_ms: now_ms.saturating_add(open_ms) };
        Pairing { offer, used: false }
    }

    pub fn offer(&self) -> &PairingOffer {
        &self.offer
    }

    /// Takes a request: the challenge to send the new device. The first request with a correct tag
    /// uses the offer up, whatever follows.
    pub fn receive(&mut self, request: &PairRequest, now_ms: u64) -> Result<Challenged> {
        if self.used {
            return Err(anyhow!("this pairing was already used: make a new one"));
        }
        if now_ms > self.offer.expires_ms {
            return Err(anyhow!("this pairing has expired: make a new one"));
        }
        if self.offer.tag(&request.card, &request.commitment) != blake3::Hash::from(request.tag) {
            return Err(anyhow!("this request was not made from the pairing offer"));
        }
        self.used = true;
        request.card.check()?;
        if request.card.card.user != self.offer.user {
            return Err(anyhow!("this request is for someone else"));
        }
        Ok(Challenged {
            offer: self.offer.clone(),
            card: request.card.clone(),
            commitment: request.commitment,
            challenge: *random32(),
        })
    }
}

/// A request the existing device has challenged. `challenge` goes to the new device, whose answer
/// gives the code.
#[derive(Debug)]
pub struct Challenged {
    offer: PairingOffer,
    card: SignedCard,
    commitment: [u8; 32],
    challenge: [u8; 32],
}

impl Challenged {
    pub fn challenge(&self) -> &[u8; 32] {
        &self.challenge
    }

    /// The new device's answer in: the code for the person to compare, if its nonce is the one the
    /// request committed to.
    pub fn reveal(self, answer: &PairAnswer) -> Result<Pending> {
        if self.offer.commitment(&self.card, &answer.nonce) != blake3::Hash::from(self.commitment) {
            return Err(anyhow!("this answer is not the one the request committed to: make a new pairing"));
        }
        Ok(Pending {
            code: self.offer.code(&self.card, &self.challenge, &answer.nonce),
            exchange: self.commitment,
            by: self.offer.device,
            expires_ms: self.offer.expires_ms,
            approved: false,
            card: self.card,
        })
    }
}

/// A request waiting for the person to compare codes. What it holds cannot change: the person
/// approves the card the code was made from.
#[derive(Debug)]
pub struct Pending {
    code: String,
    /// The request's commitment, which names this exchange.
    exchange: [u8; 32],
    card: SignedCard,
    by: DeviceId,
    expires_ms: u64,
    approved: bool,
}

impl Pending {
    /// The code to show the person.
    pub fn code(&self) -> &str {
        &self.code
    }

    /// The card the person approves.
    pub fn card(&self) -> &SignedCard {
        &self.card
    }

    /// After the person saw the same code on both devices: the new device's enrol entry in each
    /// workspace, signed by `device`, the one that made the offer. Each state is a workspace's log
    /// as this device replays it; the entry follows everything in it, after the merge entries that
    /// takes (`State::follow_all`), which the caller keeps in its log before the enrolments. Once,
    /// and not after the offer ends.
    pub fn approve(&mut self, device: &DeviceKeys, workspaces: &[&State], at_ms: u64) -> Result<PairApproval> {
        if self.approved {
            return Err(anyhow!("this pairing was already approved"));
        }
        if at_ms > self.expires_ms {
            return Err(anyhow!("this pairing has expired: make a new one"));
        }
        if device.id() != self.by {
            return Err(anyhow!("only the device that made the offer approves it"));
        }
        let mut merges = Vec::new();
        let mut enrols = Vec::with_capacity(workspaces.len());
        for state in workspaces {
            match state.live_device(&self.by) {
                Some((_, member)) if member.card.user == self.card.card.user => {}
                _ => return Err(anyhow!("this device is not the person's in {}", state.name)),
            }
            if !state.up_to_date() {
                return Err(anyhow!("update the app before adding a device to {}", state.name));
            }
            let body = Body::EnrolDevice { device: self.card.clone() };
            let after = state.follow_all(device, at_ms);
            merges.extend(after.merges);
            enrols.push(SignedEntry::sign(Some(state.workspace), after.parents, at_ms, &body, device));
        }
        self.approved = true;
        let sig = device.sign(Domain::PairApproval, &approved(&self.exchange, &enrols));
        Ok(PairApproval { merges, enrols, sig })
    }
}

/// What the existing device signs to approve: the exchange's commitment and the entries, so an
/// approval answers one exchange and no other.
fn approved(exchange: &[u8; 32], enrols: &[SignedEntry]) -> Vec<u8> {
    let hashes: Vec<Hash32> = enrols.iter().map(SignedEntry::hash).collect();
    postcard::to_stdvec(&(exchange, hashes)).expect("serialises")
}

/// What the existing device sends back once the person approves.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, Debug)]
pub struct PairApproval {
    /// Merge entries the enrolments follow, kept and passed on like any log entry; none unless a
    /// log has more than `MAX_PARENTS` heads.
    pub merges: Vec<SignedEntry>,
    pub enrols: Vec<SignedEntry>,
    /// The offer's device's signature over the exchange's commitment and the entries.
    sig: Sig,
}

/// Recovery: the entry adding `card` to the workspace whose log is `state`, signed with the user key
/// the words make, after everything in the log: the merge entries that takes first, if any, and
/// the enrolment last. Refused here unless the words make a current member, and while the log
/// holds an entry this version must understand and cannot.
pub fn recover(state: &State, keys: &UserKeys, card: SignedCard, at_ms: u64) -> Result<Vec<SignedEntry>> {
    if !state.up_to_date() {
        return Err(anyhow!("update the app before recovering in {}", state.name));
    }
    if state.member(&keys.id()).is_none() {
        return Err(anyhow!("these words are not those of anyone in {}: check each word", state.name));
    }
    if card.card.user != keys.id() {
        return Err(anyhow!("a card for someone else"));
    }
    card.check()?;
    let body = Body::EnrolDevice { device: card };
    let after = state.follow_all(keys, at_ms);
    let mut entries = after.merges;
    entries.push(SignedEntry::sign(Some(state.workspace), after.parents, at_ms, &body, keys));
    Ok(entries)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crypto::SignSecret;
    use crate::log::testkit::{card, new_device, person, removal, Log, Person};
    use crate::log::{genesis, replay, Role, MAX_PARENTS};
    use crate::user::RecoveryWords;

    fn phone_for(user: UserId) -> (DeviceKeys, SignedCard) {
        let keys = new_device();
        let card = SignedCard::new(&keys, user, "phone");
        (keys, card)
    }

    fn offer_from(owner: &Person) -> (Pairing, PairingOffer) {
        let pairing = Pairing::new(owner.keys.id(), owner.device.id(), 0, 600_000);
        let offer = pairing.offer().clone();
        (pairing, offer)
    }

    /// The four messages between the two devices: the existing device's pending approval, and the
    /// code the new device shows.
    fn exchange(pairing: &mut Pairing, asking: &mut Asking, request: &PairRequest, now_ms: u64) -> (Pending, String) {
        let challenged = pairing.receive(request, now_ms).unwrap();
        let (answer, code) = asking.answer(challenged.challenge()).unwrap();
        (challenged.reveal(&answer).unwrap(), code)
    }

    #[test]
    fn a_paired_device_joins_each_workspace_as_the_persons_device_and_no_key_moves() {
        let owner = person("Rohit");
        let mut log = Log::new(&owner);
        let g = genesis("Studio", &owner.keys, owner.name, card(&owner), 0, None, None);
        let mut studio = Log { ws: WorkspaceId(g.hash()), entries: vec![g] };
        let (mut pairing, offer) = offer_from(&owner);
        let (phone, phone_card) = phone_for(offer.user);

        let (mut asking, request) = Asking::new(offer.clone(), phone_card.clone());
        let (mut pending, phone_code) = exchange(&mut pairing, &mut asking, &request, 1_000);
        assert_eq!(pending.code(), phone_code, "the phone shows the same code");
        assert_eq!(phone_code.len(), 6);
        assert_eq!(pending.card(), &phone_card);
        let approval = pending.approve(&owner.device, &[&log.state(), &studio.state()], 2_000).unwrap();
        assert_eq!(asking.check(&approval).unwrap(), vec![log.ws, studio.ws]);

        log.entries.push(approval.enrols[0].clone());
        studio.entries.push(approval.enrols[1].clone());
        for l in [&log, &studio] {
            let s = l.state();
            assert!(s.refused.is_empty(), "{:?}", s.refused);
            let (device, member) = s.live_device(&phone.id()).unwrap();
            assert_eq!((&device.card, member.card.user), (&phone_card.card, owner.keys.id()));
        }
        // The phone acts as Rohit with its own key: it removes the laptop it was paired from.
        let laptop_gone = Body::RemoveDevice { device: owner.device.id(), cuts: vec![] };
        let gone = log.write_with(&phone, log.state().heads, 3_000, laptop_gone);
        let s = log.state();
        assert!(!s.refused.iter().any(|(h, _)| h == &gone));
        assert!(s.live_device(&owner.device.id()).is_none() && s.live_device(&phone.id()).is_some());
    }

    /// Pairing and recovery each merge every head before enrolling a new device.
    #[test]
    fn a_device_paired_or_recovered_after_many_heads_follows_them_all() {
        let owner = person("Rohit");
        let mallory = person("Mallory");
        let (alex_keys, words) = UserKeys::create();
        let alex = Person { keys: alex_keys, device: new_device(), name: "Alex" };
        let mut log = Log::new(&owner);
        log.admit(&owner, &mallory, Role::Admin);
        log.admit(&owner, &alex, Role::Member);
        let before = log.state().heads;
        for i in 0..=MAX_PARENTS {
            let key = SignSecret::from_seed(&random32()).public();
            let body = Body::Invite { key, role: Role::Member, expires_ms: u64::MAX, license: None };
            log.write(&mallory, before.clone(), 1_000 + i as u64, body);
        }
        assert!(log.state().heads.len() > MAX_PARENTS);
        let mut paired = Log { ws: log.ws, entries: log.entries.clone() };
        let mut recovered = Log { ws: log.ws, entries: log.entries.clone() };

        let (mut pairing, offer) = offer_from(&owner);
        let (_, phone_card) = phone_for(owner.keys.id());
        let (mut asking, request) = Asking::new(offer, phone_card);
        let (mut pending, _) = exchange(&mut pairing, &mut asking, &request, 1_000);
        let approval = pending.approve(&owner.device, &[&paired.state()], 3_000).unwrap();
        assert!(!approval.merges.is_empty());
        assert_eq!(asking.check(&approval).unwrap(), vec![log.ws]);
        paired.entries.extend(approval.merges);
        paired.entries.extend(approval.enrols);
        let s = paired.state();
        assert!(s.refused.is_empty(), "{:?}", s.refused);
        assert!(asking.joined(&s));

        let keys = UserKeys::from_words(&RecoveryWords::parse(&words.phrase()).unwrap());
        assert_eq!(keys.id(), alex.keys.id());
        let laptop = new_device();
        let card = SignedCard::new(&laptop, keys.id(), "new laptop");
        let entries = recover(&recovered.state(), &keys, card, 9_000).unwrap();
        assert!(entries.len() > 1);
        let (enrolment, merges) = entries.split_last().unwrap();
        assert!(matches!(enrolment.open().unwrap().body, Body::EnrolDevice { .. }));
        for merge in merges {
            let entry = merge.open().unwrap();
            assert_eq!(entry.signer, Signer::Person(keys.id()));
            assert!(matches!(entry.body, Body::Merge));
        }
        recovered.entries.extend(entries);
        let s = recovered.state();
        assert!(s.refused.is_empty(), "{:?}", s.refused);
        let (device, member) = s.live_device(&laptop.id()).unwrap();
        assert!(device.by_words);
        assert_eq!(member.card.user, alex.keys.id());
    }

    /// A person let in beside more than `MAX_PARENTS` heads they had not seen pairs a device and
    /// recovers: each merge names their admission, so none is refused however the heads fall.
    #[test]
    fn a_device_paired_or_recovered_by_someone_let_in_after_the_heads_follows_them_all() {
        let owner = person("Rohit");
        let mallory = person("Mallory");
        let (alex_keys, words) = UserKeys::create();
        let alex = Person { keys: alex_keys, device: new_device(), name: "Alex" };
        let mut log = Log::new(&owner);
        log.admit(&owner, &mallory, Role::Admin);
        let before = log.state().heads;
        for i in 0..=MAX_PARENTS {
            let key = SignSecret::from_seed(&random32()).public();
            let body = Body::Invite { key, role: Role::Member, expires_ms: u64::MAX, license: None };
            log.write(&mallory, before.clone(), 1_000 + i as u64, body);
        }
        // Alex's admission follows none of those, and sorts after all of them.
        let admitted = log.admit_after(before, 5_000, &owner, &alex, Role::Member);
        let s = log.state();
        assert!(s.heads.len() > MAX_PARENTS);
        assert!(!s.heads[..MAX_PARENTS].contains(&admitted));
        let mut paired = Log { ws: log.ws, entries: log.entries.clone() };
        let mut recovered = Log { ws: log.ws, entries: log.entries.clone() };

        let (mut pairing, offer) = offer_from(&alex);
        let (_, phone_card) = phone_for(alex.keys.id());
        let (mut asking, request) = Asking::new(offer, phone_card);
        let (mut pending, _) = exchange(&mut pairing, &mut asking, &request, 6_000);
        let approval = pending.approve(&alex.device, &[&paired.state()], 7_000).unwrap();
        assert!(!approval.merges.is_empty());
        paired.entries.extend(approval.merges);
        paired.entries.extend(approval.enrols);
        let s = paired.state();
        assert!(s.refused.is_empty(), "{:?}", s.refused);
        assert!(asking.joined(&s));

        let keys = UserKeys::from_words(&RecoveryWords::parse(&words.phrase()).unwrap());
        let laptop = new_device();
        let card = SignedCard::new(&laptop, keys.id(), "new laptop");
        let entries = recover(&recovered.state(), &keys, card, 9_000).unwrap();
        assert!(entries.len() > 1);
        recovered.entries.extend(entries);
        let s = recovered.state();
        assert!(s.refused.is_empty(), "{:?}", s.refused);
        assert!(s.live_device(&laptop.id()).is_some());
    }

    /// Someone who read the offer sends their own card. The existing device shows a code from that
    /// card, which differs from the one on the person's new device, and the offer is used up.
    #[test]
    fn a_swapped_card_shows_a_different_code_and_an_unapproved_request_gets_nothing() {
        let owner = person("Rohit");
        let log = Log::new(&owner);
        let (mut pairing, offer) = offer_from(&owner);
        let (_, phone_card) = phone_for(offer.user);
        let (thief, swapped) = phone_for(offer.user);
        let (mut phone_asks, phone_request) = Asking::new(offer.clone(), phone_card);
        let (mut thief_asks, thief_request) = Asking::new(offer.clone(), swapped.clone());

        let challenged = pairing.receive(&thief_request, 1_000).unwrap();
        let challenge = *challenged.challenge();
        let (_, phone_code) = phone_asks.answer(&challenge).unwrap();
        let (thief_answer, thief_code) = thief_asks.answer(&challenge).unwrap();
        let pending = challenged.reveal(&thief_answer).unwrap();
        assert_eq!(pending.code(), thief_code);
        assert_ne!(pending.code(), phone_code, "the person sees two different codes");
        let (again, _) = offer_from(&owner);
        let elsewhere = again.offer().code(&swapped, &challenge, &thief_answer.nonce);
        assert_ne!(elsewhere, pending.code(), "the code needs the secret");
        drop(pending);
        let honest = pairing.receive(&phone_request, 1_001);
        assert!(honest.unwrap_err().to_string().contains("already used"), "one try only");

        let (mut guessing, offer) = offer_from(&owner);
        let guessed = PairingOffer { secret: [7; 32], ..offer.clone() };
        let (_, phone_card) = phone_for(offer.user);
        let (_, request) = Asking::new(guessed, phone_card);
        assert!(guessing.receive(&request, 1_000).is_err(), "a request needs the secret");

        // Someone holding the secret sends a card for a device that did not sign it.
        let (mut pairing, offer) = offer_from(&owner);
        let mut claimed = SignedCard::new(&thief, offer.user, "phone");
        claimed.card.device = new_device().id();
        let (_, request) = Asking::new(offer, claimed);
        assert!(pairing.receive(&request, 5).is_err());

        // Approved: only the offer's device signs, only in the person's own workspaces, once, and
        // what it sends adds only the card approved.
        let (mut pairing, offer) = offer_from(&owner);
        let (laptop, laptop_card) = phone_for(offer.user);
        let (mut asking, request) = Asking::new(offer, laptop_card);
        let (mut pending, _) = exchange(&mut pairing, &mut asking, &request, 5);
        assert!(pending.approve(&laptop, &[&log.state()], 6).is_err(), "only the device that made the offer");
        assert!(pending.approve(&owner.device, &[&Log::new(&person("Kim")).state()], 6).is_err());
        let approval = pending.approve(&owner.device, &[&log.state()], 6).unwrap();
        assert!(pending.approve(&owner.device, &[&log.state()], 7).is_err(), "approved once");
        let body = Body::EnrolDevice { device: pending.card().clone() };

        let (mut pairing, offer) = offer_from(&owner);
        let (mut thief_asks, request) = Asking::new(offer, SignedCard::new(&thief, owner.keys.id(), "phone"));
        exchange(&mut pairing, &mut thief_asks, &request, 5);
        let enrols = vec![SignedEntry::sign(Some(log.ws), log.state().heads, 7, &body, &owner.device)];
        let wrong_card = PairApproval {
            sig: owner.device.sign(Domain::PairApproval, &approved(&thief_asks.commitment, &enrols)),
            merges: vec![],
            enrols,
        };
        let refused = thief_asks.check(&wrong_card).unwrap_err();
        assert!(refused.to_string().contains("does not add the card"), "it adds only the device approved: {refused}");

        let (mut pairing, offer) = offer_from(&owner);
        let (mut older, request) = Asking::new(offer, SignedCard::new(&laptop, owner.keys.id(), "an older card"));
        exchange(&mut pairing, &mut older, &request, 5);
        let enrols = vec![SignedEntry::sign(Some(log.ws), log.state().heads, 7, &body, &owner.device)];
        let wrong_card = PairApproval {
            sig: owner.device.sign(Domain::PairApproval, &approved(&older.commitment, &enrols)),
            merges: vec![],
            enrols,
        };
        let refused = older.check(&wrong_card).unwrap_err();
        assert!(
            refused.to_string().contains("does not add the card"),
            "nor another card of the same device: {refused}"
        );

        let enrols = vec![SignedEntry::sign(Some(log.ws), log.state().heads, 7, &body, &laptop)];
        let forged = PairApproval {
            sig: owner.device.sign(Domain::PairApproval, &approved(&asking.commitment, &enrols)),
            merges: vec![],
            enrols,
        };
        let refused = asking.check(&forged).unwrap_err();
        assert!(
            refused.to_string().contains("not from the device that made the offer"),
            "an approval signed by another device: {refused}"
        );
        assert_eq!(asking.check(&approval).unwrap(), vec![log.ws]);
    }

    /// review-279 finding 1. A thief who read the offer sits between the two devices and sends their
    /// own card to the existing device. Without the nonce, they could take the challenge for their
    /// card and try challenges for the person's phone offline until its code matched. Now the phone
    /// answers one challenge, and the existing device takes only the nonce the request committed to,
    /// so neither code can be searched for.
    #[test]
    fn a_relay_that_read_the_offer_cannot_steer_the_codes() {
        let owner = person("Rohit");
        let (mut pairing, offer) = offer_from(&owner);
        let (_, phone_card) = phone_for(offer.user);
        let (_, thief_card) = phone_for(offer.user);
        let (mut phone_asks, _) = Asking::new(offer.clone(), phone_card);
        let (_, thief_request) = Asking::new(offer.clone(), thief_card.clone());

        let challenged = pairing.receive(&thief_request, 1_000).unwrap();
        let (relayed, _) = phone_asks.answer(challenged.challenge()).unwrap();
        assert!(phone_asks.answer(&[2; 32]).is_err(), "the phone answers one challenge");
        let refused = challenged.reveal(&relayed).unwrap_err();
        assert!(refused.to_string().contains("committed"), "{refused}");

        let (mut pairing, offer) = offer_from(&owner);
        let (_, thief_request) = Asking::new(offer, thief_card);
        let challenged = pairing.receive(&thief_request, 1_000).unwrap();
        assert!(challenged.reveal(&PairAnswer { nonce: [9; 32] }).is_err(), "only the nonce committed to");
    }

    #[test]
    fn a_pairing_works_once_and_expires() {
        let owner = person("Rohit");
        let log = Log::new(&owner);
        let mut pairing = Pairing::new(owner.keys.id(), owner.device.id(), 1_000, 60_000);
        let offer = pairing.offer().clone();
        let (_, phone_card) = phone_for(offer.user);
        let (_, request) = Asking::new(offer, phone_card.clone());
        let late = pairing.receive(&request, 61_001);
        assert!(late.unwrap_err().to_string().contains("expired"));

        let mut pairing = Pairing::new(owner.keys.id(), owner.device.id(), 1_000, 60_000);
        let offer = pairing.offer().clone();
        let (mut asking, request) = Asking::new(offer, phone_card);
        let challenged = pairing.receive(&request, 61_000).unwrap();
        assert!(pairing.receive(&request, 61_000).is_err());
        // review-279 finding 3: the codes compared in time, but the approval comes after the end.
        let (answer, _) = asking.answer(challenged.challenge()).unwrap();
        let mut pending = challenged.reveal(&answer).unwrap();
        let late = pending.approve(&owner.device, &[&log.state()], 1_000_000).unwrap_err();
        assert!(late.to_string().contains("expired"), "{late}");
    }

    /// Lost every device: the words alone, on a new laptop, make an entry the log takes for a member
    /// and refuses for a person who was removed. Words that are not a member's are caught first, and
    /// a log with an entry this version must understand and cannot stops recovery too.
    #[test]
    fn the_words_alone_enrol_a_new_device_for_a_member_and_not_for_a_removed_person() {
        let owner = person("Rohit");
        let mut log = Log::new(&owner);
        let (alex_keys, alex_words) = UserKeys::create();
        let (sam_keys, sam_words) = UserKeys::create();
        let alex = Person { keys: alex_keys, device: new_device(), name: "Alex" };
        let sam = Person { keys: sam_keys, device: new_device(), name: "Sam" };
        log.admit(&owner, &alex, Role::Member);
        log.admit(&owner, &sam, Role::Member);
        log.add(&owner, removal(&sam));
        let state = log.state();
        let typed = |words: &RecoveryWords| UserKeys::from_words(&RecoveryWords::parse(&words.phrase()).unwrap());

        let keys = typed(&alex_words);
        assert_eq!(keys.id(), alex.keys.id());
        let laptop = new_device();
        let entries = recover(&state, &keys, SignedCard::new(&laptop, keys.id(), "new laptop"), 9_000).unwrap();
        let s = replay(&log.ws, &[log.entries.clone(), entries].concat()).unwrap();
        assert!(s.refused.is_empty(), "{:?}", s.refused);
        assert_eq!(s.live_device(&laptop.id()).map(|(_, m)| m.card.user), Some(alex.keys.id()));

        let keys = typed(&sam_words);
        let laptop = new_device();
        let laptop_card = SignedCard::new(&laptop, keys.id(), "new laptop");
        assert!(recover(&state, &keys, laptop_card.clone(), 9_000).is_err());
        let body = Body::EnrolDevice { device: laptop_card };
        let anyway = SignedEntry::sign(Some(log.ws), state.heads.clone(), 9_000, &body, &keys);
        let s = replay(&log.ws, &[log.entries.clone(), vec![anyway.clone()]].concat()).unwrap();
        assert!(s.live_device(&laptop.id()).is_none() && s.refused.iter().any(|(h, _)| h == &anyway.hash()));

        let (stranger, _) = UserKeys::create();
        let laptop_card = SignedCard::new(&new_device(), stranger.id(), "laptop");
        let wrong = recover(&state, &stranger, laptop_card, 9_000).unwrap_err();
        assert!(wrong.to_string().contains("check each word"), "{wrong}");

        // review-279 finding 4.
        log.add_too_new(&owner.device);
        let keys = typed(&alex_words);
        let card = SignedCard::new(&new_device(), keys.id(), "another laptop");
        let waits = recover(&log.state(), &keys, card, 9_500).unwrap_err();
        assert!(waits.to_string().contains("update the app"), "{waits}");
    }

    /// Lost every device. Where someone else is left, their devices can pass every scope key on to
    /// the new one; where the person was alone, no device is left that could. The words bring the
    /// person back, not the data that lived only on their devices, and the app says so plainly
    /// before it shows the words.
    #[test]
    fn after_losing_every_device_only_other_members_devices_can_pass_keys_on() {
        let (alex_keys, words) = UserKeys::create();
        let alex = Person { keys: alex_keys, device: new_device(), name: "Alex" };
        let rohit = person("Rohit");
        let mut shared = Log::new(&rohit);
        shared.admit(&rohit, &alex, Role::Member);
        let mut alone = Log::new(&alex);
        let keys = UserKeys::from_words(&RecoveryWords::parse(&words.phrase()).unwrap());
        let laptop = new_device();
        for (log, others) in [(&mut shared, 1), (&mut alone, 0)] {
            let card = SignedCard::new(&laptop, keys.id(), "new laptop");
            log.entries.extend(recover(&log.state(), &keys, card, 9_000).unwrap());
            let lost = Body::RemoveDevice { device: alex.device.id(), cuts: vec![] };
            log.write_with(&laptop, log.state().heads, 9_001, lost);
            let s = log.state();
            assert!(s.refused.is_empty(), "{:?}", s.refused);
            assert!(s.live_device(&laptop.id()).is_some() && s.live_device(&alex.device.id()).is_none());
            assert_eq!(s.sealing_to().filter(|(d, _)| **d != laptop.id()).count(), others, "{}", s.name);
        }
    }

    /// An approval belongs to one answered exchange, and only a live card in the log has joined.
    #[test]
    fn an_approval_answers_one_exchange_and_joined_reads_the_log() {
        let owner = person("Rohit");
        let mut log = Log::new(&owner);
        let (phone, phone_card) = phone_for(owner.keys.id());
        let (mut pairing, offer) = offer_from(&owner);
        let (mut asking, request) = Asking::new(offer, phone_card.clone());
        let body = Body::EnrolDevice { device: phone_card.clone() };
        let enrols = vec![SignedEntry::sign(Some(log.ws), log.state().heads, 2_000, &body, &owner.device)];
        let before_answer = PairApproval {
            sig: owner.device.sign(Domain::PairApproval, &approved(&asking.commitment, &enrols)),
            merges: vec![],
            enrols,
        };
        let refused = asking.check(&before_answer).unwrap_err();
        assert!(refused.to_string().contains("before this device answered"), "{refused}");

        let (mut pending, _) = exchange(&mut pairing, &mut asking, &request, 1_000);
        let first_approval = pending.approve(&owner.device, &[&log.state()], 2_000).unwrap();
        assert_eq!(asking.check(&first_approval).unwrap(), vec![log.ws]);
        log.entries.push(first_approval.enrols[0].clone());
        assert!(asking.joined(&log.state()));

        log.add(&owner, Body::RemoveDevice { device: phone.id(), cuts: vec![] });
        assert!(!asking.joined(&log.state()));

        let (mut pairing, offer) = offer_from(&owner);
        let (mut second, request) = Asking::new(offer, phone_card);
        let (mut pending, _) = exchange(&mut pairing, &mut second, &request, 3_000);
        let refused = second.check(&first_approval).unwrap_err();
        assert!(refused.to_string().contains("not made for this exchange"), "{refused}");
        let second_approval = pending.approve(&owner.device, &[&log.state()], 4_000).unwrap();
        assert_eq!(second.check(&second_approval).unwrap(), vec![log.ws]);
        let entry = second_approval.enrols.into_iter().next().unwrap();
        let hash = entry.hash();
        log.entries.push(entry);
        let s = log.state();
        assert!(!second.joined(&s));
        assert!(s.refused.iter().any(|(h, _)| h == &hash), "{:?}", s.refused);
        assert!(!second.joined(&Log::new(&person("Kim")).state()));
    }

    /// An encoded offer keeps its secret and fields, needs every byte, and skips appended fields.
    #[test]
    fn an_offer_reads_back_from_its_encoding_and_only_from_it() {
        let owner = person("Rohit");
        let (mut pairing, offer) = offer_from(&owner);
        let bytes = offer.encode();
        assert_eq!(bytes.len(), 104);
        let decoded = PairingOffer::decode(&bytes[..]).unwrap();
        assert_eq!(decoded.encode(), bytes);
        let (_, phone_card) = phone_for(owner.keys.id());
        let (_, request) = Asking::new(decoded, phone_card);
        assert!(pairing.receive(&request, 1_000).is_ok());

        assert!(PairingOffer::decode(&bytes[..103]).is_err());
        let mut longer = Zeroizing::new([0u8; OFFER_LEN + 3]);
        longer[..OFFER_LEN].copy_from_slice(&bytes[..]);
        longer[OFFER_LEN..].copy_from_slice(&[1, 2, 3]);
        assert_eq!(PairingOffer::decode(&longer[..]).unwrap().encode(), bytes);
    }
}
