//! Scope-checked attachment manifests and bounded chunk reads for S7's blob handler.

use std::{collections::BTreeMap, sync::Arc};

use anyhow::{ensure, Context, Result};
use krnl_core::sync_types::{Feature, ImportOrigin, Scope, TypedRowId};
use krnl_core::Table;
use krnl_identity::crypto::{Domain, Sig};
use krnl_identity::log::replay_at;
use krnl_identity::{DeviceId, DeviceKeys, Entry, Hash32, ScopeRight, State, WorkspaceId};
use serde::{Deserialize, Serialize};

mod imported;

use crate::scope::{v2_address, v2_scope_needs_rotation};

const DOMAIN: &[u8] = b"krnl attachment manifest v2\0";
pub(crate) const MAX_SIZE: u64 = 100 * 1024 * 1024;
pub(crate) const BLOB_MANIFEST_BYTES: usize = 64 * 1024;
pub const BLOB_PART_BYTES: usize = 240 * 1024;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BlobManifest {
    pub format: u16,
    pub workspace: WorkspaceId,
    pub scope: Scope,
    pub storage: TypedRowId,
    /// An independently admitted claim supplies the attachment's actual place and feature.
    pub claim: TypedRowId,
    pub size: u64,
    pub sha256: [u8; 32],
    pub signer: DeviceId,
    pub frontier: Vec<Hash32>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct SignedBlobManifest {
    pub body: BlobManifest,
    pub signature: Sig,
    #[serde(skip_serializing_if = "Option::is_none")]
    import_origin: Option<ImportOrigin>,
}

impl<'de> Deserialize<'de> for SignedBlobManifest {
    fn deserialize<D: serde::Deserializer<'de>>(decoder: D) -> std::result::Result<Self, D::Error> {
        if decoder.is_human_readable() {
            #[derive(Deserialize)]
            #[serde(deny_unknown_fields)]
            struct Fields {
                body: BlobManifest,
                signature: Sig,
                import_origin: Option<ImportOrigin>,
            }
            let Fields { body, signature, import_origin } = Fields::deserialize(decoder)?;
            return Ok(Self { body, signature, import_origin });
        }

        // Postcard's sequences have no end marker. A native V2 record has two fields
        // and the next byte already belongs to the next object in the checkpoint.
        struct BinaryManifest;

        impl<'de> serde::de::Visitor<'de> for BinaryManifest {
            type Value = SignedBlobManifest;

            fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                formatter.write_str("a signed V2 or V3 attachment manifest")
            }

            fn visit_seq<A: serde::de::SeqAccess<'de>>(
                self,
                mut fields: A,
            ) -> std::result::Result<Self::Value, A::Error> {
                use serde::de::Error;

                let body: BlobManifest = fields.next_element()?.ok_or_else(|| A::Error::invalid_length(0, &self))?;
                let signature = fields.next_element()?.ok_or_else(|| A::Error::invalid_length(1, &self))?;
                let import_origin = match body.format {
                    krnl_core::sync_types::FORMAT => None,
                    imported::IMPORTED_FORMAT => Some(
                        fields
                            .next_element::<Option<ImportOrigin>>()?
                            .flatten()
                            .ok_or_else(|| A::Error::custom("missing imported attachment origin"))?,
                    ),
                    _ => return Err(A::Error::custom("unsupported attachment manifest format")),
                };
                Ok(SignedBlobManifest { body, signature, import_origin })
            }
        }

        decoder.deserialize_tuple(3, BinaryManifest)
    }
}

fn signed_bytes(body: &BlobManifest, origin: Option<&ImportOrigin>) -> Result<Vec<u8>> {
    let mut payload = DOMAIN.to_vec();
    let bytes = match origin {
        Some(origin) => serde_json::to_vec(&(body, origin))?,
        None => serde_json::to_vec(body)?,
    };
    payload.extend(bytes);
    Ok(payload)
}

impl BlobManifest {
    fn validate(&self, origin: Option<&ImportOrigin>) -> Result<()> {
        self.scope.validate()?;
        ensure!(
            self.format == imported::format(origin)
                && self.scope.epoch > 0
                && self.storage.table() == Table::Storage
                && self.size <= MAX_SIZE
                && (1..=256).contains(&self.frontier.len())
                && self.frontier.windows(2).all(|pair| pair[0] < pair[1]),
            "invalid attachment manifest"
        );
        let feature = match self.claim.table() {
            Table::DocMedia => Feature::Docs,
            Table::IssueMedia => Feature::Issues,
            Table::BoardMedia => Feature::Boards,
            _ => anyhow::bail!("invalid attachment claim type"),
        };
        ensure!(feature == self.scope.feature, "attachment feature differs from claim");
        Ok(())
    }
}

impl SignedBlobManifest {
    pub fn sign(body: BlobManifest, signer: &DeviceKeys) -> Result<Self> {
        Self::sign_with_origin(body, None, signer)
    }

    /// Attest archive provenance only when present in the verified local import inventory.
    pub fn sign_for_storage(
        mut body: BlobManifest,
        signer: &DeviceKeys,
        read: &krnl_store::Read<'_>,
        state: &State,
    ) -> Result<Self> {
        let origin = imported::origin(read, state, &body.storage)?;
        body.format = imported::format(origin.as_ref());
        Self::sign_with_origin(body, origin, signer)
    }

    fn sign_with_origin(
        mut body: BlobManifest,
        import_origin: Option<ImportOrigin>,
        signer: &DeviceKeys,
    ) -> Result<Self> {
        body.frontier.sort_unstable();
        body.frontier.dedup();
        body.validate(import_origin.as_ref())?;
        ensure!(body.signer == signer.id(), "attachment signer does not match device");
        let signature = signer.sign(Domain::Batch, &signed_bytes(&body, import_origin.as_ref())?);
        Ok(Self { body, signature, import_origin })
    }

    pub fn id(&self) -> Result<Hash32> {
        Ok(Hash32::of(&postcard::to_stdvec(&(
            signed_bytes(&self.body, self.import_origin.as_ref())?,
            &self.signature,
        ))?))
    }

    pub fn import_origin(&self) -> Option<&ImportOrigin> {
        self.import_origin.as_ref()
    }

    /// Both peers must be current readers. The author proves edit rights at the signed
    /// frontier and the host independently checks the admitted attachment claim in this
    /// same policy snapshot. The host reopens the permit before every resumable operation.
    pub fn authorize<'a>(
        &'a self,
        state: &State,
        log: &BTreeMap<Hash32, Entry>,
        sending: DeviceId,
        receiving: DeviceId,
        admitted_scope: impl FnOnce(&TypedRowId, &TypedRowId) -> Result<Option<Scope>>,
    ) -> Result<VerifiedBlob<'a>> {
        let verified = self.verify_readers(state, log, sending, receiving)?;
        let body = verified.manifest();
        ensure!(
            admitted_scope(&body.storage, &body.claim)?.as_ref() == Some(&body.scope),
            "attachment claim is not in the signed scope"
        );
        Ok(verified)
    }

    /// Validate candidate scope evidence before the corresponding claim row can be received.
    /// The range transfer separately requires the actual independently admitted claim.
    pub(crate) fn verify_readers<'a>(
        &'a self,
        state: &State,
        log: &BTreeMap<Hash32, Entry>,
        sending: DeviceId,
        receiving: DeviceId,
    ) -> Result<VerifiedBlob<'a>> {
        self.verify_readers_at(state, log, sending, receiving, || {
            replay_at(&state.workspace, log, &self.body.frontier)?
                .map(Arc::new)
                .context("attachment policy frontier is missing")
        })
    }

    pub(crate) fn verify_readers_at<'a>(
        &'a self,
        state: &State,
        log: &BTreeMap<Hash32, Entry>,
        sending: DeviceId,
        receiving: DeviceId,
        past: impl FnOnce() -> Result<Arc<State>>,
    ) -> Result<VerifiedBlob<'a>> {
        let body = &self.body;
        body.validate(self.import_origin.as_ref())?;
        ensure!(body.workspace == state.workspace, "attachment belongs to a different workspace");
        let pin = state
            .shared_controls()
            .and_then(|controls| controls.bootstrap.as_ref())
            .context("signed workspace policy is unavailable")?;
        ensure!(pin.workspace_row == body.scope.workspace.id(), "attachment names a different workspace row");
        body.signer.0.verify(Domain::Batch, &signed_bytes(body, self.import_origin.as_ref())?, &self.signature)?;
        let past = past()?;
        imported::verify(self, pin, &past)?;
        let address = v2_address(&body.scope);
        ensure!(
            past.scope_right(&body.signer, &address, body.scope.epoch) == Some(ScopeRight::Edit),
            "attachment author lacked an edit grant"
        );
        for peer in [sending, receiving] {
            ensure!(state.scope_right(&peer, &address, body.scope.epoch).is_some(), "attachment scope denied");
        }
        ensure!(!v2_scope_needs_rotation(state, log, &body.scope)?, "attachment scope needs rotation");
        Ok(VerifiedBlob { manifest: self })
    }
}

pub(crate) fn part_hash(manifest: Hash32, offset: u64, bytes: &[u8]) -> Hash32 {
    let mut signed = b"krnl attachment part v2\0".to_vec();
    signed.extend(manifest.0);
    signed.extend(offset.to_le_bytes());
    signed.extend(bytes);
    Hash32::of(&signed)
}

pub struct VerifiedBlob<'a> {
    manifest: &'a SignedBlobManifest,
}

impl<'a> VerifiedBlob<'a> {
    /// Reborrow an exact manifest whose reader proof was checked for this generation.
    pub(crate) fn from_checked(manifest: &'a SignedBlobManifest) -> Self {
        Self { manifest }
    }
}

impl VerifiedBlob<'_> {
    pub fn manifest(&self) -> &BlobManifest {
        &self.manifest.body
    }

    pub fn manifest_id(&self) -> Result<Hash32> {
        self.manifest.id()
    }

    pub fn import_origin(&self) -> Option<&ImportOrigin> {
        self.manifest.import_origin()
    }

    /// Returns one bounded, exact range from the published app storage.
    pub fn page(
        &self,
        offset: u64,
        budget: usize,
        read: impl FnOnce(&TypedRowId, u64, usize) -> Result<Vec<u8>>,
    ) -> Result<Vec<u8>> {
        let body = self.manifest();
        ensure!(offset <= body.size && budget > 0, "invalid attachment page");
        if offset == body.size {
            return Ok(Vec::new());
        }
        let length = (body.size - offset).min(BLOB_PART_BYTES as u64) as usize;
        ensure!(
            offset.is_multiple_of(BLOB_PART_BYTES as u64) && budget >= length,
            "attachment part exceeds the page budget"
        );
        let bytes = read(&body.storage, offset, length)?;
        ensure!(bytes.len() == length, "published attachment is incomplete");
        Ok(bytes)
    }

    /// Dispatch a bounded, in-range part to the encrypted app staging adapter.
    pub fn stage<T>(
        &self,
        offset: u64,
        bytes: &[u8],
        stage: impl FnOnce(&BlobManifest, u64, &[u8]) -> Result<T>,
    ) -> Result<T> {
        let body = self.manifest();
        ensure!(
            offset < body.size
                && offset.is_multiple_of(BLOB_PART_BYTES as u64)
                && bytes.len() as u64 == (body.size - offset).min(BLOB_PART_BYTES as u64),
            "invalid received attachment part"
        );
        stage(body, offset, bytes)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use krnl_core::{
        new_id,
        sync_types::{Place, FORMAT},
    };
    use krnl_identity::log::{
        testkit::{person, Log},
        ImportPin,
    };
    use krnl_identity::{Bootstrap, Control, ControlRecord, Role, ScopePolicy, SignedEntry};
    use sha2::{Digest, Sha256};

    fn typed(table: Table) -> TypedRowId {
        TypedRowId::new(table, new_id(table)).unwrap()
    }

    #[test]
    fn signed_attachment_checks_current_readers_claim_scope_and_exact_ranges() {
        let owner = person("Owner");
        let viewer = person("Viewer");
        let denied = person("Denied");
        let mut log = Log::new(&owner);
        log.admit_after(log.state().heads, 2_000, &owner, &viewer, Role::Guest);
        log.admit_after(log.state().heads, 2_001, &owner, &denied, Role::Guest);
        let workspace = typed(Table::Workspaces);
        let archive = ImportOrigin { archive_sha256: [8; 32], importer_plan: 2 };
        let scope = Scope {
            workspace: workspace.clone(),
            place: Place::Project(typed(Table::Projects)),
            feature: Feature::Docs,
            epoch: 1,
        };
        let mut prior = log.ws.0;
        for change in [
            Control::Bootstrap(Bootstrap {
                workspace_row: workspace.id().into(),
                origin: Some(ImportPin {
                    archive_sha256: archive.archive_sha256,
                    importer_plan: archive.importer_plan,
                }),
                baseline: Hash32([7; 32]),
                authority: owner.device.id(),
                protocol_floor: FORMAT,
            }),
            Control::BindPrincipal { user: owner.keys.id(), user_row: new_id(Table::Users) },
            Control::BindPrincipal { user: viewer.keys.id(), user_row: new_id(Table::Users) },
            Control::SetPolicy {
                policy: ScopePolicy {
                    address: v2_address(&scope),
                    epoch: 1,
                    grants: BTreeMap::from([(owner.keys.id(), ScopeRight::Edit), (viewer.keys.id(), ScopeRight::View)]),
                },
                cuts: vec![],
            },
        ] {
            let record = SignedEntry::sign_control(
                log.ws,
                log.state().heads,
                5_000,
                &ControlRecord { predecessor: prior, change },
                &owner.device,
            );
            prior = record.hash();
            log.entries.push(record);
        }
        let state = log.state();
        let opened = log.entries.iter().map(|entry| (entry.hash(), entry.open().unwrap())).collect();
        let data = b"readable attachment";
        let manifest = SignedBlobManifest::sign(
            BlobManifest {
                format: FORMAT,
                workspace: log.ws,
                scope: scope.clone(),
                storage: typed(Table::Storage),
                claim: typed(Table::DocMedia),
                size: data.len() as u64,
                sha256: Sha256::digest(data).into(),
                signer: owner.device.id(),
                frontier: state.heads.clone(),
            },
            &owner.device,
        )
        .unwrap();
        let claim_scope = |_: &TypedRowId, _: &TypedRowId| Ok(Some(scope.clone()));
        assert!(manifest
            .authorize(&state, &opened, owner.device.id(), denied.device.id(), |_, _| {
                panic!("a denied recipient cannot look up the claim")
            })
            .is_err());
        assert!(manifest.authorize(&state, &opened, owner.device.id(), viewer.device.id(), |_, _| Ok(None)).is_err());
        let permitted =
            manifest.authorize(&state, &opened, owner.device.id(), viewer.device.id(), claim_scope).unwrap();
        assert_eq!(
            permitted
                .page(0, 256, |id, at, len| {
                    assert_eq!(id, &manifest.body.storage);
                    assert_eq!((at, len), (0, data.len()));
                    Ok(data.to_vec())
                })
                .unwrap(),
            data
        );
        assert!(permitted.page(0, data.len() - 1, |_, _, _| unreachable!()).is_err());
        assert!(permitted.page(0, 256, |_, _, _| Ok(vec![1])).is_err());
        assert!(serde_json::to_value(&manifest).unwrap().get("import_origin").is_none());
        let mut imported = manifest.body.clone();
        imported.format = imported::IMPORTED_FORMAT;
        let signed =
            SignedBlobManifest::sign_with_origin(imported.clone(), Some(archive.clone()), &owner.device).unwrap();
        let encoded = serde_json::to_vec(&signed).unwrap();
        let parsed: SignedBlobManifest = serde_json::from_slice(&encoded).unwrap();
        let legacy = postcard::to_stdvec(&(&manifest.body, &manifest.signature)).unwrap();
        assert_eq!(postcard::to_stdvec(&manifest).unwrap(), legacy);
        assert_eq!(postcard::from_bytes::<SignedBlobManifest>(&legacy).unwrap(), manifest);
        let mixed = (vec![manifest.clone(), signed, manifest.clone()], [4u8, 5, 6]);
        assert_eq!(
            postcard::from_bytes::<(Vec<SignedBlobManifest>, [u8; 3])>(&postcard::to_stdvec(&mixed).unwrap()).unwrap(),
            mixed
        );
        assert_eq!(
            parsed
                .authorize(&state, &opened, owner.device.id(), viewer.device.id(), claim_scope)
                .unwrap()
                .import_origin(),
            Some(&archive)
        );
        let bad_plan = ImportOrigin { importer_plan: 3, ..archive };
        let wrong = SignedBlobManifest::sign_with_origin(imported, Some(bad_plan), &owner.device).unwrap();
        assert!(wrong.authorize(&state, &opened, owner.device.id(), viewer.device.id(), claim_scope).is_err());
        let mut changed_claim = parsed;
        changed_claim.body.claim = typed(Table::DocMedia);
        assert!(changed_claim.authorize(&state, &opened, owner.device.id(), viewer.device.id(), claim_scope).is_err());
        let mut forged = manifest;
        forged.body.sha256[0] ^= 1;
        assert!(forged.authorize(&state, &opened, owner.device.id(), viewer.device.id(), claim_scope).is_err());
    }
}
