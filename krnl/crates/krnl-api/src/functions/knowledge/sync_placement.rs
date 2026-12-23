//! Replay admitted same-scope placements as parent/folder pairs. A cross-scope copy and
//! source deletion are separate commands, handled before this reducer.

use std::collections::{BTreeMap, BTreeSet};

use anyhow::{ensure, Result};
use krnl_core::sync_types::{Feature, Place, Scope, TransactionId, TypedRowId};
use krnl_core::Table;
use krnl_docs::knowledge::MAX_DOCUMENT_DEPTH;
use serde::{Deserialize, Serialize};

use super::sync_metadata::{causal_order, intent_id, IntentBase, IntentFormat, IntentId};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct DocumentPlacement {
    #[serde(deserialize_with = "Option::deserialize")]
    pub parent: Option<TypedRowId>,
    #[serde(deserialize_with = "Option::deserialize")]
    pub folder: Option<TypedRowId>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct PlacementIntent {
    pub format: IntentFormat,
    pub transaction: TransactionId,
    pub doc: TypedRowId,
    pub scope: Scope,
    pub base: IntentBase,
    pub destination: DocumentPlacement,
}

impl PlacementIntent {
    pub fn id(&self) -> Result<IntentId> {
        intent_id(b"krnl-doc-placement-v1\0", self)
    }
}

/// All entries belong to the one admitted workspace. The policy resolver supplies each
/// folder's effective place, including restriction inherited from an ancestor folder.
#[derive(Clone)]
pub(super) struct PlacementTree {
    pub workspace: TypedRowId,
    pub documents: BTreeMap<TypedRowId, PlacementNode>,
    pub folders: BTreeMap<TypedRowId, PlacementFolder>,
}

#[derive(Clone)]
pub(super) struct PlacementNode {
    pub project: Option<TypedRowId>,
    pub location: DocumentPlacement,
    pub movable: bool,
}

#[derive(Clone)]
pub(super) struct PlacementFolder {
    pub project: Option<TypedRowId>,
    pub effective_place: Place,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum RejectedMove {
    MissingDocument,
    MissingParent,
    MissingFolder,
    InvalidParent,
    InvalidFolder,
    Cycle,
    Depth,
    Scope,
}

#[derive(Debug, PartialEq, Eq)]
pub(super) struct PlacementReplay {
    pub base: IntentBase,
    pub placements: BTreeMap<TypedRowId, DocumentPlacement>,
    pub rejected: BTreeMap<IntentId, RejectedMove>,
    pub waiting: BTreeSet<IntentId>,
}

impl PlacementTree {
    fn route(&self, doc: &TypedRowId, replacement: Option<&DocumentPlacement>) -> Result<(usize, Place), RejectedMove> {
        let start = self.documents.get(doc).ok_or(RejectedMove::MissingDocument)?;
        let mut next = doc;
        let mut seen = BTreeSet::new();
        loop {
            if !seen.insert(next) {
                return Err(RejectedMove::Cycle);
            }
            let depth = seen.len() - 1;
            if depth >= MAX_DOCUMENT_DEPTH {
                return Err(RejectedMove::Depth);
            }
            let node = self.documents.get(next).ok_or(RejectedMove::MissingParent)?;
            if depth != 0 && (!node.movable || node.project != start.project) {
                return Err(RejectedMove::InvalidParent);
            }
            let location = if depth == 0 { replacement.unwrap_or(&node.location) } else { &node.location };
            if let Some(parent) = &location.parent {
                if parent.table() != Table::Docs || location.folder.is_some() {
                    return Err(RejectedMove::InvalidParent);
                }
                next = parent;
                continue;
            }
            let place = if let Some(folder) = &location.folder {
                if folder.table() != Table::Folders {
                    return Err(RejectedMove::InvalidFolder);
                }
                let folder = self.folders.get(folder).ok_or(RejectedMove::MissingFolder)?;
                if folder.project != start.project {
                    return Err(RejectedMove::InvalidFolder);
                }
                folder.effective_place.clone()
            } else {
                start.project.clone().map_or(Place::Workspace, Place::Project)
            };
            return Ok((depth, place));
        }
    }

    fn check_move(
        &self,
        intent: &PlacementIntent,
        children: &BTreeMap<TypedRowId, BTreeSet<TypedRowId>>,
    ) -> Result<(), RejectedMove> {
        let doc = &intent.doc;
        if !self.documents.get(doc).ok_or(RejectedMove::MissingDocument)?.movable {
            return Err(RejectedMove::InvalidParent);
        }
        let (_, before) = self.route(doc, None)?;
        let (depth, after) = self.route(doc, Some(&intent.destination))?;
        if before != intent.scope.place || after != intent.scope.place {
            return Err(RejectedMove::Scope);
        }
        let mut queue = std::collections::VecDeque::from([(doc, depth)]);
        let mut seen = BTreeSet::new();
        while let Some((parent, depth)) = queue.pop_front() {
            if !seen.insert(parent) {
                return Err(RejectedMove::Cycle);
            }
            if depth >= MAX_DOCUMENT_DEPTH {
                return Err(RejectedMove::Depth);
            }
            for child in children.get(parent).into_iter().flatten() {
                let node = &self.documents[child];
                if node.project != self.documents[doc].project || node.location.folder.is_some() {
                    return Err(RejectedMove::InvalidParent);
                }
                queue.push_back((child, depth + 1));
            }
        }
        Ok(())
    }
}

pub(super) fn replay_placements(
    mut tree: PlacementTree,
    checkpoint: [u8; 32],
    intents: impl IntoIterator<Item = PlacementIntent>,
) -> Result<PlacementReplay> {
    ensure!(tree.workspace.table() == Table::Workspaces, "placements need a workspace");
    let mut journal = BTreeMap::new();
    for intent in intents {
        intent.scope.validate()?;
        ensure!(
            intent.doc.table() == Table::Docs
                && intent.scope.workspace == tree.workspace
                && intent.scope.feature == Feature::Docs
                && intent.base.checkpoint == checkpoint,
            "placement intent names another baseline"
        );
        journal.insert(intent.id()?, intent);
    }
    let (order, mut waiting) = causal_order(journal.iter().map(|(id, entry)| (*id, entry.base.heads.clone())));
    let mut children = BTreeMap::<_, BTreeSet<_>>::new();
    for (id, node) in &tree.documents {
        if let Some(parent) = &node.location.parent {
            children.entry(parent.clone()).or_default().insert(id.clone());
        }
    }
    let mut heads = BTreeSet::new();
    let mut rejected = BTreeMap::new();
    for id in order {
        let entry = &journal[&id];
        if entry.base.heads.iter().any(|parent| waiting.contains(parent)) {
            waiting.insert(id);
            continue;
        }
        let verdict = tree.check_move(entry, &children);
        if matches!(
            verdict,
            Err(RejectedMove::MissingDocument | RejectedMove::MissingParent | RejectedMove::MissingFolder)
        ) {
            waiting.insert(id);
            continue;
        }
        heads.retain(|head| !entry.base.heads.contains(head));
        heads.insert(id);
        if let Err(reason) = verdict {
            rejected.insert(id, reason);
            continue;
        }
        let node = tree.documents.get_mut(&entry.doc).expect("move checked its document");
        if let Some(old) = &node.location.parent {
            children.get_mut(old).expect("indexed parent").remove(&entry.doc);
        }
        if let Some(parent) = &entry.destination.parent {
            children.entry(parent.clone()).or_default().insert(entry.doc.clone());
        }
        node.location = entry.destination.clone();
    }
    let placements = tree.documents.into_iter().map(|(id, node)| (id, node.location)).collect();
    Ok(PlacementReplay { base: IntentBase { checkpoint, heads }, placements, rejected, waiting })
}

#[cfg(test)]
mod tests {
    use krnl_core::new_id;

    use super::super::sync_metadata::tests::through_stores;
    use super::*;

    fn id(table: Table) -> TypedRowId {
        TypedRowId::new(table, new_id(table)).unwrap()
    }

    fn root(folder: Option<TypedRowId>) -> DocumentPlacement {
        DocumentPlacement { parent: None, folder }
    }

    fn under(parent: &TypedRowId) -> DocumentPlacement {
        DocumentPlacement { parent: Some(parent.clone()), folder: None }
    }

    fn tree(count: usize) -> (PlacementTree, Vec<TypedRowId>, TypedRowId) {
        let ids: Vec<_> = (0..count).map(|_| id(Table::Docs)).collect();
        let folder = id(Table::Folders);
        let documents = ids
            .iter()
            .map(|doc| {
                (doc.clone(), PlacementNode { project: None, location: root(Some(folder.clone())), movable: true })
            })
            .collect();
        let folders =
            BTreeMap::from([(folder.clone(), PlacementFolder { project: None, effective_place: Place::Workspace })]);
        (PlacementTree { workspace: id(Table::Workspaces), documents, folders }, ids, folder)
    }

    fn move_to(tree: &PlacementTree, doc: &TypedRowId, nonce: u8, destination: DocumentPlacement) -> PlacementIntent {
        PlacementIntent {
            format: IntentFormat::V1,
            transaction: TransactionId([nonce; 16]),
            doc: doc.clone(),
            scope: Scope {
                workspace: tree.workspace.clone(),
                place: Place::Workspace,
                feature: Feature::Docs,
                epoch: 1,
            },
            base: IntentBase { checkpoint: [9; 32], heads: BTreeSet::new() },
            destination,
        }
    }

    #[test]
    fn cycles_replay_in_causal_order_and_keep_the_last_parent_folder_pair() {
        for count in [2, 3] {
            let (tree, docs, folder) = tree(count);
            let intents: Vec<_> = docs
                .iter()
                .enumerate()
                .map(|(i, doc)| move_to(&tree, doc, i as u8, under(&docs[(i + 1) % count])))
                .collect();
            let [a, b] = through_stores("placement-cycle", &intents);
            let left = replay_placements(tree.clone(), [9; 32], a).unwrap();
            assert_eq!(left, replay_placements(tree, [9; 32], b).unwrap());
            let loser = intents.iter().max_by_key(|entry| entry.id().unwrap()).unwrap();
            assert_eq!(left.rejected, BTreeMap::from([(loser.id().unwrap(), RejectedMove::Cycle)]));
            assert_eq!(left.placements[&loser.doc], root(Some(folder)));
        }
    }

    #[test]
    fn missing_parents_wait_and_block_dependent_moves_until_they_arrive() {
        let (mut tree, docs, folder) = tree(2);
        let parent = id(Table::Docs);
        let first = move_to(&tree, &docs[0], 1, under(&parent));
        let mut follow = move_to(&tree, &docs[1], 2, under(&docs[0]));
        follow.base.heads.insert(first.id().unwrap());
        let input = [follow.clone(), first.clone()];
        let pending = replay_placements(tree.clone(), [9; 32], input.clone()).unwrap();
        assert_eq!(pending.waiting, BTreeSet::from([first.id().unwrap(), follow.id().unwrap()]));
        assert_eq!(pending.placements[&docs[0]], root(Some(folder.clone())));
        tree.documents
            .insert(parent.clone(), PlacementNode { project: None, location: root(Some(folder)), movable: true });
        let replay = replay_placements(tree, [9; 32], input).unwrap();
        assert!(replay.waiting.is_empty());
        assert_eq!(replay.base.heads, BTreeSet::from([follow.id().unwrap()]));
        assert_eq!(replay.placements[&docs[0]], under(&parent));
        assert_eq!(replay.placements[&docs[1]], under(&docs[0]));
    }

    #[test]
    fn subtree_depth_and_cross_scope_moves_leave_the_old_placement_intact() {
        let (mut tree, docs, folder) = tree(MAX_DOCUMENT_DEPTH + 2);
        for pair in docs[..MAX_DOCUMENT_DEPTH].windows(2) {
            tree.documents.get_mut(&pair[1]).unwrap().location = under(&pair[0]);
        }
        let source = &docs[MAX_DOCUMENT_DEPTH];
        let child = &docs[MAX_DOCUMENT_DEPTH + 1];
        tree.documents.get_mut(child).unwrap().location = under(source);
        let depth = move_to(&tree, source, 0, under(&docs[MAX_DOCUMENT_DEPTH - 2]));
        let other = id(Table::Folders);
        tree.folders.insert(
            other.clone(),
            PlacementFolder { project: None, effective_place: Place::RestrictedFolder(other.clone()) },
        );
        let crossed = move_to(&tree, source, 1, root(Some(other)));
        let replay = replay_placements(tree, [9; 32], [depth.clone(), crossed.clone()]).unwrap();
        assert_eq!(replay.placements[source], root(Some(folder)));
        assert_eq!(replay.placements[child], under(source));
        assert_eq!(
            replay.rejected,
            BTreeMap::from([(depth.id().unwrap(), RejectedMove::Depth), (crossed.id().unwrap(), RejectedMove::Scope),])
        );
    }
}
