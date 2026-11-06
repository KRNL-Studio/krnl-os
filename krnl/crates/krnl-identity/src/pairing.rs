//! Adding your own device by a short code approved on a device you already have, and recovery by
//! the 24 words. Nothing here touches the network: the app carries the offer (a QR code or a link
//! the existing device shows), the request, the challenge and the approval however it likes.
//!
//! 1. The existing device makes an offer: a random secret, who you are, its own device id, and when
//!    the offer ends. It shows the offer.
//! 2. The new device reads the offer, makes its keys and its signed card, and sends a request: the
//!    card, with a tag only someone holding the offer's secret can make.
//! 3. The existing device picks a random challenge and sends it back. Both devices show a 6-digit
//!    code made from the secret, the existing device, the new device's card and the challenge. The
//!    person checks the two codes match and approves on the existing device. Someone who read the
//!    offer and sent their own card instead makes the existing device show a different code from
//!    the one on the person's new device, so the person does not approve. The challenge is picked
//!    only once a card has arrived, so they cannot try keys offline until a card of theirs gives the
//!    same code as the person's.
//! 4. The existing device signs the new device's enrol entry with its own device key, in each of the
//!    person's workspaces. No key moves between devices: scope keys reach the new device sealed to
//!    its own key, as they reach every device.
//!
//! An offer takes one request: the first with a correct tag uses it up, approved or not, so someone
//! who saw the offer gets one try, at one-in-a-million odds of a matching code, and the person must
//! still approve it.
//!
//! Recovery needs no other device of the person's: the words make the user key
//! (`UserKeys::from_words`), and the new device signs its own enrol entry with it (`recover`), on the
//! log a member's device passed it. `recover` checks first that the words make a current member, so
//! a mistyped word that still passes the words' checksum says so, instead of making an entry every
//! device would refuse. A removed person's words make an entry every device refuses.

use anyhow::{anyhow, Result};
use serde::{Deserialize, Serialize};
use zeroize::{Zeroize, ZeroizeOnDrop};

use crate::crypto::{derive, random32};
use crate::device::{DeviceId, DeviceKeys};
use crate::log::{Body, SignedCard, SignedEntry, Signer, State, WorkspaceId};
use crate::user::{UserId, UserKeys};

/// What the existing device shows. It holds the secret, so only the person's own eyes should see it.
#[derive(Clone, Serialize, Deserialize, Zeroize, ZeroizeOnDrop)]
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

impl PairingOffer {
    fn keyed(&self, label: &str, msg: &[u8]) -> blake3::Hash {
        blake3::keyed_hash(&derive(&self.secret, label), msg)
    }

    fn placed(&self, card: &SignedCard) -> Vec<u8> {
        postcard::to_stdvec(&(self.user, self.device, card)).expect("serialises")
    }

    /// The 6 digits both devices show for `card` and the existing device's `challenge`.
    pub fn code(&self, card: &SignedCard, challenge: &[u8; 32]) -> String {
        let mut placed = self.placed(card);
        placed.extend_from_slice(challenge);
        let h = self.keyed("krnl pairing code v1", &placed);
        let n = u64::from_le_bytes(h.as_bytes()[..8].try_into().expect("8 bytes"));
        format!("{:06}", n % 1_000_000)
    }
}

/// What the new device sends.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, Debug)]
pub struct PairRequest {
    pub card: SignedCard,
    tag: [u8; 32],
}

impl PairRequest {
    /// The new device's request, from the offer it read and the card its own keys signed.
    pub fn new(offer: &PairingOffer, card: SignedCard) -> PairRequest {
        let tag = *offer.keyed("krnl pairing request v1", &offer.placed(&card)).as_bytes();
        PairRequest { card, tag }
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

    /// Takes the request to the person: the challenge to send the new device, the code to compare,
    /// and the card to approve. The first request with a correct tag uses the offer up, whatever
    /// the person decides.
    pub fn receive(&mut self, request: &PairRequest, now_ms: u64) -> Result<Pending> {
        if self.used {
            return Err(anyhow!("this pairing was already used: make a new one"));
        }
        if now_ms > self.offer.expires_ms {
            return Err(anyhow!("this pairing has expired: make a new one"));
        }
        let expected = self.offer.keyed("krnl pairing request v1", &self.offer.placed(&request.card));
        if expected != blake3::Hash::from(request.tag) {
            return Err(anyhow!("this request was not made from the pairing offer"));
        }
        self.used = true;
        request.card.check()?;
        if request.card.card.user != self.offer.user {
            return Err(anyhow!("this request is for someone else"));
        }
        let challenge = *random32();
        Ok(Pending {
            code: self.offer.code(&request.card, &challenge),
            challenge,
            card: request.card.clone(),
            by: self.offer.device,
        })
    }
}

/// A request waiting for the person to compare codes. `challenge` goes to the new device, which
/// shows `offer.code(card, challenge)`.
#[derive(Debug)]
pub struct Pending {
    pub code: String,
    pub challenge: [u8; 32],
    pub card: SignedCard,
    by: DeviceId,
}

impl Pending {
    /// After the person saw the same code on both devices: the new device's enrol entry in each
    /// workspace, signed by `device`, the one that made the offer. Each state is a workspace's log
    /// as this device replays it; the entry follows its heads.
    pub fn approve(&self, device: &DeviceKeys, workspaces: &[&State], at_ms: u64) -> Result<PairApproval> {
        if device.id() != self.by {
            return Err(anyhow!("only the device that made the offer approves it"));
        }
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
            enrols.push(SignedEntry::sign(Some(state.workspace), state.heads.clone(), at_ms, &body, device));
        }
        Ok(PairApproval { enrols })
    }
}

/// What the existing device sends back once the person approves.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, Debug)]
pub struct PairApproval {
    pub enrols: Vec<SignedEntry>,
}

impl PairApproval {
    /// The new device's side: the workspaces it was added to, if every entry adds this device and
    /// the device the offer named signed it.
    pub fn check(&self, device: &DeviceKeys, offer: &PairingOffer) -> Result<Vec<WorkspaceId>> {
        let check = |signed: &SignedEntry| {
            let entry = signed.open()?;
            if entry.signer != Signer::Device(offer.device) {
                return Err(anyhow!("an approval not from the device that made the offer"));
            }
            match &entry.body {
                Body::EnrolDevice { device: card } if card.card.device == device.id() => {}
                _ => return Err(anyhow!("an approval that does not add this device")),
            }
            entry.workspace.ok_or_else(|| anyhow!("an approval without a workspace"))
        };
        self.enrols.iter().map(check).collect()
    }
}

/// Recovery: the entry adding `card` to the workspace whose log is `state`, signed with the user key
/// the words make, after the log's heads. Refused here unless the words make a current member.
pub fn recover(state: &State, keys: &UserKeys, card: SignedCard, at_ms: u64) -> Result<SignedEntry> {
    if state.member(&keys.id()).is_none() {
        return Err(anyhow!("these words are not those of anyone in {}: check each word", state.name));
    }
    if card.card.user != keys.id() {
        return Err(anyhow!("a card for someone else"));
    }
    card.check()?;
    let body = Body::EnrolDevice { device: card };
    Ok(SignedEntry::sign(Some(state.workspace), state.heads.clone(), at_ms, &body, keys))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::log::testkit::{card, new_device, person, removal, Log, Person};
    use crate::log::{genesis, replay, Role};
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

    #[test]
    fn a_paired_device_joins_each_workspace_as_the_persons_device_and_no_key_moves() {
        let owner = person("Rohit");
        let mut log = Log::new(&owner);
        let g = genesis("Studio", &owner.keys, owner.name, card(&owner), 0, None);
        let mut studio = Log { ws: WorkspaceId(g.hash()), entries: vec![g] };
        let (mut pairing, offer) = offer_from(&owner);
        let (phone, phone_card) = phone_for(offer.user);

        let pending = pairing.receive(&PairRequest::new(&offer, phone_card.clone()), 1_000).unwrap();
        assert_eq!(pending.code, offer.code(&phone_card, &pending.challenge), "the phone shows the same code");
        assert_eq!(pending.code.len(), 6);
        let approval = pending.approve(&owner.device, &[&log.state(), &studio.state()], 2_000).unwrap();
        assert_eq!(approval.check(&phone, &offer).unwrap(), vec![log.ws, studio.ws]);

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

    /// Someone who read the offer sends their own card. The existing device shows a code from that
    /// card, which differs from the one on the person's new device, and the offer is used up.
    #[test]
    fn a_swapped_card_shows_a_different_code_and_an_unapproved_request_gets_nothing() {
        let owner = person("Rohit");
        let log = Log::new(&owner);
        let (mut pairing, offer) = offer_from(&owner);
        let (_, phone_card) = phone_for(offer.user);
        let (thief, swapped) = phone_for(offer.user);

        let pending = pairing.receive(&PairRequest::new(&offer, swapped.clone()), 1_000).unwrap();
        assert_ne!(pending.code, offer.code(&phone_card, &pending.challenge), "the person sees two different codes");
        assert_eq!(pending.code, offer.code(&swapped, &pending.challenge));
        let (again, _) = offer_from(&owner);
        assert_ne!(again.offer().code(&swapped, &pending.challenge), pending.code, "the code needs the secret");
        drop(pending);
        let honest = pairing.receive(&PairRequest::new(&offer, phone_card), 1_001);
        assert!(honest.unwrap_err().to_string().contains("already used"), "one try only");

        let (mut guessing, offer) = offer_from(&owner);
        let guessed = PairingOffer { secret: [7; 32], ..offer.clone() };
        let (_, phone_card) = phone_for(offer.user);
        assert!(
            guessing.receive(&PairRequest::new(&guessed, phone_card), 1_000).is_err(),
            "a request needs the secret"
        );

        // Someone holding the secret sends a card for a device that did not sign it.
        let (mut pairing, offer) = offer_from(&owner);
        let mut claimed = SignedCard::new(&thief, offer.user, "phone");
        claimed.card.device = new_device().id();
        assert!(pairing.receive(&PairRequest::new(&offer, claimed), 5).is_err());

        // Approved: only the offer's device signs, only in the person's own workspaces, and what it
        // sends adds only the device approved.
        let (mut pairing, offer) = offer_from(&owner);
        let (laptop, laptop_card) = phone_for(offer.user);
        let pending = pairing.receive(&PairRequest::new(&offer, laptop_card), 5).unwrap();
        assert!(pending.approve(&laptop, &[&log.state()], 6).is_err(), "only the device that made the offer");
        assert!(pending.approve(&owner.device, &[&Log::new(&person("Kim")).state()], 6).is_err());
        let approval = pending.approve(&owner.device, &[&log.state()], 6).unwrap();
        assert!(approval.check(&thief, &offer).is_err(), "it adds only the device approved");
        assert_eq!(approval.check(&laptop, &offer).unwrap(), vec![log.ws]);
    }

    #[test]
    fn a_pairing_works_once_and_expires() {
        let owner = person("Rohit");
        let mut pairing = Pairing::new(owner.keys.id(), owner.device.id(), 1_000, 60_000);
        let offer = pairing.offer().clone();
        let (_, phone_card) = phone_for(offer.user);
        let late = pairing.receive(&PairRequest::new(&offer, phone_card.clone()), 61_001);
        assert!(late.unwrap_err().to_string().contains("expired"));

        let mut pairing = Pairing::new(owner.keys.id(), owner.device.id(), 1_000, 60_000);
        let offer = pairing.offer().clone();
        assert!(pairing.receive(&PairRequest::new(&offer, phone_card.clone()), 61_000).is_ok());
        assert!(pairing.receive(&PairRequest::new(&offer, phone_card), 61_000).is_err());
    }

    /// Lost every device: the words alone, on a new laptop, make an entry the log takes for a member
    /// and refuses for a person who was removed. Words that are not a member's are caught first.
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
        let entry = recover(&state, &keys, SignedCard::new(&laptop, keys.id(), "new laptop"), 9_000).unwrap();
        let s = replay(&log.ws, &[log.entries.clone(), vec![entry]].concat()).unwrap();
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
            let entry = recover(&log.state(), &keys, card, 9_000).unwrap();
            log.entries.push(entry);
            let lost = Body::RemoveDevice { device: alex.device.id(), cuts: vec![] };
            log.write_with(&laptop, log.state().heads, 9_001, lost);
            let s = log.state();
            assert!(s.refused.is_empty(), "{:?}", s.refused);
            assert!(s.live_device(&laptop.id()).is_some() && s.live_device(&alex.device.id()).is_none());
            assert_eq!(s.sealing_to().filter(|(d, _)| **d != laptop.id()).count(), others, "{}", s.name);
        }
    }
}
