//! Resolve native v2 mutations using independently admitted rows and signed policy.

use std::collections::BTreeSet;

use anyhow::Result;
use krnl_core::parents::{sync_relations, SyncDependency};
use krnl_core::sync_types::{Change, Feature, Field, Place, RowMutation, Scope, TypedRowId};
use krnl_core::Table;
use krnl_store::Doc;
use serde_json::Value;

use crate::scope::{v2_export_operation, v2_table, V2Routing};

const MAX_DEPTH: usize = 32;

pub enum RowState {
    Missing,
    Tombstoned,
    Live(Doc),
}

/// These reads use the authorizing policy frontier and already admitted row history, including
/// any parent from this transaction that independently passed admission.
pub trait AdmissionView {
    fn workspace(&self) -> &TypedRowId;
    fn row(&self, id: &TypedRowId) -> Result<RowState>;
    fn epoch(&self, place: &Place, feature: Feature) -> Option<u64>;
    fn restricted_folder(&self, folder: &TypedRowId) -> bool;
    fn is_bound_user(&self, user: &TypedRowId) -> bool;
    /// True if every reader of `source` can also read `target` at this frontier.
    fn audience_can_read(&self, source: &Scope, target: &Scope) -> bool;
    /// The scope of an admitted attachment manifest. The v2 data stream never routes _storage rows.
    fn attachment_scope(&self, id: &TypedRowId) -> Option<Scope>;
    /// Computed cells are device-local projections. The database schema decides which keys they use.
    fn computed_cell(&self, candidate: &Doc, key: &str) -> Result<bool>;
    /// Proof of an optional target's audience, even if its body is unavailable on this replica.
    fn optional_target_scope(&self, _id: &TypedRowId) -> Option<Scope> {
        None
    }
}

#[derive(Debug)]
pub enum AdmissionError {
    MissingRow(TypedRowId),
    MissingPolicy(Place, Feature),
    Refused(&'static str),
    CrossAudience,
    Store(anyhow::Error),
}

#[derive(Debug)]
pub struct AdmittedRoute {
    pub scope: Scope,
    /// Optional targets that may be shown only as unavailable until they arrive locally.
    pub unavailable: Vec<&'static str>,
}

type Decision<T> = std::result::Result<T, AdmissionError>;

#[derive(Clone)]
struct Route {
    project: Option<TypedRowId>,
    place: Place,
    feature: Feature,
}

impl Route {
    fn scope(&self, view: &impl AdmissionView) -> Decision<Scope> {
        let epoch = view
            .epoch(&self.place, self.feature)
            .ok_or_else(|| AdmissionError::MissingPolicy(self.place.clone(), self.feature))?;
        Ok(Scope { workspace: view.workspace().clone(), place: self.place.clone(), feature: self.feature, epoch })
    }
}

fn typed(field: &Value, table: Table) -> Decision<TypedRowId> {
    let id = field.as_str().ok_or(AdmissionError::Refused("invalid typed parent value"))?;
    TypedRowId::new(table, id.to_owned()).map_err(|_| AdmissionError::Refused("parent ID belongs to another table"))
}

fn link(doc: &Doc, field: &str, table: Table) -> Decision<Option<TypedRowId>> {
    doc.get(field).filter(|value| !value.is_null()).map(|value| typed(value, table)).transpose()
}

fn required(doc: &Doc, field: &str, table: Table) -> Decision<TypedRowId> {
    link(doc, field, table)?.ok_or(AdmissionError::Refused("required parent field absent"))
}

fn read(view: &impl AdmissionView, row: &TypedRowId) -> Decision<Doc> {
    match view.row(row).map_err(AdmissionError::Store)? {
        RowState::Missing => Err(AdmissionError::MissingRow(row.clone())),
        RowState::Tombstoned => Err(AdmissionError::Refused("required parent was deleted")),
        RowState::Live(doc) => Ok(doc),
    }
}

fn workspace_ok(view: &impl AdmissionView, row: &TypedRowId, doc: &Doc) -> Decision<()> {
    if doc.get("_id").is_some_and(|id| id.as_str() != Some(row.id())) {
        return Err(AdmissionError::Refused("incorrect row identity"));
    }
    if let Some(id) = doc.get("workspaceId") {
        if id.as_str() != Some(view.workspace().id()) {
            return Err(AdmissionError::Refused("row belongs to another workspace"));
        }
    } else if row.table().in_workspace() {
        return Err(AdmissionError::Refused("workspace field absent"));
    }
    Ok(())
}

fn folder_place(
    view: &impl AdmissionView,
    mut folder: Option<TypedRowId>,
    project: &Option<TypedRowId>,
    candidate: Option<(&TypedRowId, &Doc)>,
) -> Decision<Option<Place>> {
    let mut nearest = None;
    for _ in 0..MAX_DEPTH {
        let Some(id) = folder else { return Ok(nearest) };
        let stored;
        let doc = match candidate {
            Some((row, doc)) if row == &id => doc,
            _ => {
                stored = read(view, &id)?;
                &stored
            }
        };
        workspace_ok(view, &id, doc)?;
        if link(doc, "projectId", Table::Projects)? != *project || project.is_none() {
            return Err(AdmissionError::Refused("folder belongs to another project"));
        }
        if nearest.is_none() && (view.restricted_folder(&id) || doc.get("restrictedTo").is_some_and(|v| !v.is_null())) {
            nearest = Some(Place::RestrictedFolder(id));
        }
        folder = link(doc, "parentId", Table::Folders)?;
    }
    if folder.is_none() {
        Ok(nearest)
    } else {
        Err(AdmissionError::Refused("folder ancestry is too deep or cyclic"))
    }
}

fn inherited(
    view: &impl AdmissionView,
    parent: &TypedRowId,
    child: &Doc,
    depth: usize,
    root: &TypedRowId,
) -> Decision<(Route, Doc)> {
    if parent == root {
        return Err(AdmissionError::Refused("candidate would create a parent cycle"));
    }
    let doc = read(view, parent)?;
    let route = resolve_at(view, parent, &doc, depth + 1, root)?;
    if link(child, "projectId", Table::Projects)?.is_some_and(|project| route.project.as_ref() != Some(&project)) {
        return Err(AdmissionError::Refused("row and parent belong to different projects"));
    }
    Ok((route, doc))
}

fn resolve(view: &impl AdmissionView, row: &TypedRowId, doc: &Doc) -> Decision<Route> {
    resolve_at(view, row, doc, 0, row)
}

fn resolve_at(
    view: &impl AdmissionView,
    row: &TypedRowId,
    doc: &Doc,
    depth: usize,
    ancestry_root: &TypedRowId,
) -> Decision<Route> {
    if depth >= MAX_DEPTH {
        return Err(AdmissionError::Refused("row ancestry is too deep or cyclic"));
    }
    let table = v2_table(row.table()).ok_or(AdmissionError::Refused("table is device-local in v2"))?;
    workspace_ok(view, row, doc)?;
    let feature = table.feature;
    let choose_direct = || -> Decision<Route> {
        let project = link(doc, "projectId", Table::Projects)?;
        if matches!(
            row.table(),
            Table::Issues
                | Table::Sites
                | Table::ChangelogEntries
                | Table::GithubRepos
                | Table::GithubStrays
                | Table::ReleaseFeeds
                | Table::ReleaseSends
                | Table::WhatsTrueLinks
                | Table::Folders
        ) && project.is_none()
        {
            return Err(AdmissionError::Refused("project field absent"));
        }
        if let Some(id) = &project {
            workspace_ok(view, id, &read(view, id)?)?;
        }
        let folder =
            if row.table() == Table::Folders { Some(row.clone()) } else { link(doc, "folderId", Table::Folders)? };
        let place = folder_place(view, folder, &project, Some((row, doc)))?
            .unwrap_or_else(|| project.clone().map_or(Place::Workspace, Place::Project));
        Ok(Route { project, place, feature })
    };
    match table.routing {
        V2Routing::Workspace => {
            if row.table() == Table::Workspaces && row != view.workspace() {
                return Err(AdmissionError::Refused("workspace row does not match the pin"));
            }
            Ok(Route { project: None, place: Place::Workspace, feature })
        }
        V2Routing::BoundUser => {
            if !view.is_bound_user(row) {
                return Err(AdmissionError::Refused("user row has no signed principal binding"));
            }
            Ok(Route { project: None, place: Place::Workspace, feature })
        }
        V2Routing::Project => Ok(Route { project: Some(row.clone()), place: Place::Project(row.clone()), feature }),
        V2Routing::Folder | V2Routing::Direct => choose_direct(),
        V2Routing::Inherit(field, parent_table) => {
            let parent = required(doc, field, parent_table)?;
            let (route, parent_doc) = inherited(view, &parent, doc, depth, ancestry_root)?;
            if row.table() == Table::DatabaseComments
                && required(doc, "databaseId", Table::Databases)?
                    != required(&parent_doc, "databaseId", Table::Databases)?
            {
                return Err(AdmissionError::Refused("comment belongs to another database"));
            }
            Ok(Route { feature, ..route })
        }
        V2Routing::InheritWhen(field, parent_table) => match link(doc, field, parent_table)? {
            Some(parent) => {
                // Filed where its parent is, live: a folder of its own would say otherwise.
                if link(doc, "folderId", Table::Folders)?.is_some() {
                    return Err(AdmissionError::Refused("row names a folder and a parent to inherit from"));
                }
                let (route, _) = inherited(view, &parent, doc, depth, ancestry_root)?;
                Ok(Route { feature, ..route })
            }
            None => choose_direct(),
        },
        V2Routing::Doc => {
            let parent = link(doc, "parentId", Table::Docs)?;
            let database_row = link(doc, "databaseRowId", Table::DatabaseRows)?;
            let template = link(doc, "databaseTemplateId", Table::DatabaseTemplates)?;
            if [&parent, &database_row, &template].into_iter().filter(|link| link.is_some()).count() > 1 {
                return Err(AdmissionError::Refused("page has conflicting parents"));
            }
            if let Some(root) = parent.or(database_row).or(template) {
                let (parent_route, parent) = inherited(view, &root, doc, depth, ancestry_root)?;
                if parent_route.project != link(doc, "projectId", Table::Projects)? {
                    return Err(AdmissionError::Refused("page belongs to another project"));
                }
                if root.table() != Table::Docs && link(&parent, "pageId", Table::Docs)?.as_ref() != Some(row) {
                    return Err(AdmissionError::Refused("page is not linked by its holder"));
                }
                Ok(parent_route)
            } else {
                choose_direct()
            }
        }
        V2Routing::Run => {
            if let Some(issue) = link(doc, "issueId", Table::Issues)? {
                return inherited(view, &issue, doc, depth, ancestry_root).map(|(route, _)| route);
            }
            if let Some(channel) = link(doc, "channelId", Table::Channels)? {
                return inherited(view, &channel, doc, depth, ancestry_root).map(|(route, _)| route);
            }
            choose_direct()
        }
    }
}

fn check_parent_chain(
    view: &impl AdmissionView,
    row: &TypedRowId,
    candidate: &Doc,
    first: (&TypedRowId, &Doc),
    same_container: Option<&str>,
) -> Decision<()> {
    let (parent, doc) = first;
    let mut seen = BTreeSet::from([row.clone(), parent.clone()]);
    let mut next = link(doc, "parentId", row.table())?;
    for _ in 1..MAX_DEPTH {
        let Some(id) = next else { return Ok(()) };
        if !seen.insert(id.clone()) {
            return Err(AdmissionError::Refused("candidate would create a parent cycle"));
        }
        let doc = read(view, &id)?;
        workspace_ok(view, &id, &doc)?;
        if same_container.is_some_and(|field| doc.get(field) != candidate.get(field)) {
            return Err(AdmissionError::Refused("ancestor belongs to another container"));
        }
        next = link(&doc, "parentId", row.table())?;
    }
    Err(AdmissionError::Refused("row ancestry is too deep"))
}

fn relations(
    view: &impl AdmissionView,
    row: &TypedRowId,
    doc: &Doc,
    route: &Route,
    scope: &Scope,
) -> Decision<Vec<&'static str>> {
    let mut unavailable = Vec::new();
    for relation in sync_relations(row.table()) {
        let target = link(doc, relation.field, relation.table)?;
        let Some(target) = target else {
            if relation.dependency == SyncDependency::Required {
                return Err(AdmissionError::Refused("required relation field absent"));
            }
            continue;
        };
        if target == *row {
            return Err(AdmissionError::Refused("row is its own parent"));
        }
        let target_scope = if target.table() == Table::Storage {
            view.attachment_scope(&target).ok_or(AdmissionError::MissingRow(target))?
        } else {
            let parent = match view.row(&target).map_err(AdmissionError::Store)? {
                RowState::Live(doc) => doc,
                RowState::Missing | RowState::Tombstoned if relation.dependency == SyncDependency::Placeholder => {
                    let expected = view
                        .optional_target_scope(&target)
                        .ok_or_else(|| AdmissionError::MissingRow(target.clone()))?;
                    if expected.workspace != scope.workspace || !view.audience_can_read(scope, &expected) {
                        return Err(AdmissionError::Refused("optional reference targets a different audience"));
                    }
                    unavailable.push(relation.field);
                    continue;
                }
                RowState::Missing => return Err(AdmissionError::MissingRow(target)),
                RowState::Tombstoned => return Err(AdmissionError::Refused("required relation was deleted")),
            };
            if relation.same_container.is_some_and(|field| doc.get(field) != parent.get(field)) {
                return Err(AdmissionError::Refused("reference belongs to another container"));
            }
            if matches!(row.table(), Table::BoardComments | Table::Messages)
                && relation.field == if row.table() == Table::BoardComments { "threadId" } else { "parentId" }
                && link(&parent, relation.field, relation.table)?.is_some()
            {
                return Err(AdmissionError::Refused("reply references another reply"));
            }
            if matches!(row.table(), Table::DatabaseRows | Table::Issues) && relation.field == "parentId" {
                check_parent_chain(view, row, doc, (&target, &parent), relation.same_container)?;
            }
            if target.table() == Table::Members {
                // This is an admitted projection of a signed principal, with no data-stream scope.
                workspace_ok(view, &target, &parent)?;
                continue;
            }
            let parent = resolve(view, &target, &parent)?;
            if row.table() == Table::Pins && route.project != parent.project {
                return Err(AdmissionError::Refused("pin and site belong to different projects"));
            }
            parent.scope(view)?
        };
        if target_scope.workspace != scope.workspace || !view.audience_can_read(scope, &target_scope) {
            return Err(AdmissionError::Refused("reference targets a different audience"));
        }
    }
    Ok(unavailable)
}

/// Apply only placement-affecting column operations to the candidate. The caller supplies the
/// accepted before image for this origin. The field reducer owns app materialization.
pub(crate) fn candidate_row(
    view: &impl AdmissionView,
    mutation: &RowMutation,
    before: Option<&Doc>,
) -> Decision<Option<Doc>> {
    let mut candidate = before.cloned().unwrap_or_default();
    let mut created = false;
    let mut deleted = false;
    let mut columns = BTreeSet::new();
    let mut cells = BTreeSet::new();
    let mut values_present = false;
    for op in &mutation.operations {
        if v2_export_operation(mutation.row.table(), op).as_ref() != Some(op) {
            return Err(AdmissionError::Refused("operation contains device-local data"));
        }
        match &op.change {
            Change::Set { field: Field::Column(field), value } => {
                if !columns.insert(field) {
                    return Err(AdmissionError::Refused("row mutation repeats a column"));
                }
                created |= field == "_creationTime";
                candidate.insert(field.clone(), value.clone());
            }
            Change::Clear { field: Field::Column(field) } => {
                if !columns.insert(field) {
                    return Err(AdmissionError::Refused("row mutation repeats a column"));
                }
                candidate.remove(field);
            }
            Change::Set { field: Field::ValuesPresent, .. } | Change::Clear { field: Field::ValuesPresent } => {
                if std::mem::replace(&mut values_present, true) {
                    return Err(AdmissionError::Refused("row mutation repeats values presence"));
                }
            }
            Change::Delete => {
                if mutation.operations.len() != 1 {
                    return Err(AdmissionError::Refused("a row deletion must be the only operation"));
                }
                deleted = true;
            }
            Change::Set { field: Field::Cell(key), .. } | Change::Clear { field: Field::Cell(key) } => {
                if !cells.insert(key) {
                    return Err(AdmissionError::Refused("row mutation repeats a cell"));
                }
            }
        }
    }
    if before.is_none() && !created {
        return Err(AdmissionError::MissingRow(mutation.row.clone()));
    }
    if before.is_some() && created {
        return Err(AdmissionError::Refused("creation marker on an existing origin"));
    }
    for key in cells {
        if view.computed_cell(&candidate, key).map_err(AdmissionError::Store)? {
            return Err(AdmissionError::Refused("computed cell is device-local"));
        }
    }
    Ok((!deleted).then_some(candidate))
}

pub(crate) fn page_pair_target(row: &TypedRowId, doc: &Doc) -> Decision<Option<TypedRowId>> {
    match row.table() {
        Table::Docs => Ok(link(doc, "databaseRowId", Table::DatabaseRows)?.or(link(
            doc,
            "databaseTemplateId",
            Table::DatabaseTemplates,
        )?)),
        Table::DatabaseRows | Table::DatabaseTemplates => link(doc, "pageId", Table::Docs),
        _ => Ok(None),
    }
}

pub(crate) fn reciprocal_page(left: (&TypedRowId, &Doc), right: (&TypedRowId, &Doc)) -> bool {
    let ((page, page_doc), (holder, holder_doc)) =
        if left.0.table() == Table::Docs { (left, right) } else { (right, left) };
    let backlink = match holder.table() {
        Table::DatabaseRows => "databaseRowId",
        Table::DatabaseTemplates => "databaseTemplateId",
        _ => return false,
    };
    page.table() == Table::Docs
        && link(page_doc, backlink, holder.table()).ok().flatten().as_ref() == Some(holder)
        && link(holder_doc, "pageId", Table::Docs).ok().flatten().as_ref() == Some(page)
}

/// A Knowledge App Page made or changed inside a doc needs that doc live, as the API does: one archived
/// has no pages that change. Its deletion still goes through (a purge of the doc takes its pages with it).
fn embedded_host_live(view: &impl AdmissionView, row: &TypedRowId, doc: &Doc) -> Decision<()> {
    if row.table() != Table::UiPages {
        return Ok(());
    }
    let Some(host) = link(doc, "embeddedInDocId", Table::Docs)? else { return Ok(()) };
    if read(view, &host)?.get("archived").and_then(Value::as_bool) == Some(true) {
        return Err(AdmissionError::Refused("embedded page names an archived doc"));
    }
    Ok(())
}

/// Compare both independently resolved images to the claims and envelope. A cross-audience
/// move has to be represented as a destination creation with a fresh ID and a source deletion.
pub fn admit_row(
    view: &impl AdmissionView,
    mutation: &RowMutation,
    before: Option<&Doc>,
    envelope: &Scope,
) -> Decision<AdmittedRoute> {
    if mutation.operations.is_empty() {
        return Err(AdmissionError::Refused("empty row mutation"));
    }
    let row = &mutation.row;
    if row.table() != Table::Workspaces {
        let workspace = view.workspace();
        workspace_ok(view, workspace, &read(view, workspace)?)?;
    }
    let after = candidate_row(view, mutation, before)?;
    if row.table() == Table::UiPages {
        if let (Some(prev), Some(next_doc)) = (before, after.as_ref()) {
            if prev.get("installKey") != next_doc.get("installKey")
                || prev.get("template").and_then(|t| t.get("installKey"))
                    != next_doc.get("template").and_then(|t| t.get("installKey"))
            {
                return Err(AdmissionError::Refused("installKey is immutable"));
            }
        }
    }
    if row.table() == Table::DatabaseViews
        && before
            .into_iter()
            .chain(after.as_ref())
            .any(|doc| doc.get("visibility").and_then(Value::as_str) == Some("personal"))
    {
        return Err(AdmissionError::Refused("personal view is device-local"));
    }
    let prior = before.map(|doc| resolve(view, row, doc)?.scope(view)).transpose()?;
    let next = after.as_ref().map(|doc| resolve(view, row, doc)).transpose()?;
    if let Some(doc) = &after {
        embedded_host_live(view, row, doc)?;
    }
    let next_scope = next.as_ref().map(|route| route.scope(view)).transpose()?;
    if prior.as_ref().zip(next_scope.as_ref()).is_some_and(|(a, b)| a != b) {
        return Err(AdmissionError::CrossAudience);
    }
    if prior != mutation.placement.before
        || next_scope != mutation.placement.after
        || next_scope.as_ref().or(prior.as_ref()) != Some(envelope)
    {
        return Err(AdmissionError::Refused("row placement does not match its scope claims"));
    }
    let unavailable = match (after, next) {
        (Some(doc), Some(route)) => relations(view, row, &doc, &route, envelope)?,
        _ => Vec::new(),
    };
    Ok(AdmittedRoute { scope: envelope.clone(), unavailable })
}

#[cfg(test)]
mod tests {
    use std::collections::{BTreeMap, BTreeSet};

    use krnl_core::new_id;
    use krnl_core::sync_types::{Operation, Placement, RowOrigin, TransactionId, WriteKind};
    use serde_json::json;

    use super::*;

    struct View {
        workspace: TypedRowId,
        rows: BTreeMap<TypedRowId, Doc>,
        gone: BTreeSet<TypedRowId>,
        restricted: BTreeSet<TypedRowId>,
        known_optional: BTreeMap<TypedRowId, Scope>,
        readable: BTreeSet<(Scope, Scope)>,
    }

    impl View {
        fn new() -> Self {
            let workspace = id(Table::Workspaces);
            let rows = BTreeMap::from([(workspace.clone(), Doc::new())]);
            Self {
                workspace,
                rows,
                gone: BTreeSet::new(),
                restricted: BTreeSet::new(),
                known_optional: BTreeMap::new(),
                readable: BTreeSet::new(),
            }
        }

        fn project(&mut self) -> TypedRowId {
            let project = id(Table::Projects);
            self.rows.insert(project.clone(), doc(json!({"workspaceId": self.workspace.id()})));
            project
        }

        fn scope(&self, place: Place, feature: Feature) -> Scope {
            Scope { workspace: self.workspace.clone(), place, feature, epoch: 1 }
        }
    }

    impl AdmissionView for View {
        fn workspace(&self) -> &TypedRowId {
            &self.workspace
        }
        fn row(&self, id: &TypedRowId) -> Result<RowState> {
            Ok(if self.gone.contains(id) {
                RowState::Tombstoned
            } else {
                self.rows.get(id).cloned().map_or(RowState::Missing, RowState::Live)
            })
        }
        fn epoch(&self, _: &Place, _: Feature) -> Option<u64> {
            Some(1)
        }
        fn restricted_folder(&self, id: &TypedRowId) -> bool {
            self.restricted.contains(id)
        }
        fn is_bound_user(&self, _: &TypedRowId) -> bool {
            false
        }
        fn audience_can_read(&self, source: &Scope, target: &Scope) -> bool {
            source == target || self.readable.contains(&(source.clone(), target.clone()))
        }
        fn attachment_scope(&self, _: &TypedRowId) -> Option<Scope> {
            None
        }
        fn computed_cell(&self, _: &Doc, key: &str) -> Result<bool> {
            Ok(key == "formula")
        }
        fn optional_target_scope(&self, id: &TypedRowId) -> Option<Scope> {
            self.known_optional.get(id).cloned()
        }
    }

    fn id(table: Table) -> TypedRowId {
        TypedRowId::new(table, new_id(table)).unwrap()
    }

    fn doc(value: Value) -> Doc {
        value.as_object().unwrap().clone()
    }

    fn set(column: &str, value: Value) -> Operation {
        Operation {
            kind: WriteKind::User,
            hlc: krnl_core::Hlc { millis: 1, counter: 0, device: 1 },
            change: Change::Set { field: Field::Column(column.into()), value },
        }
    }

    fn create(row: TypedRowId, scope: Scope, columns: Value) -> RowMutation {
        let transaction = TransactionId([1; 16]);
        let operations =
            doc(columns).into_iter().map(|(k, v)| set(&k, v)).chain([set("_creationTime", json!(1))]).collect();
        RowMutation {
            row,
            transaction,
            origin: RowOrigin::Created { device: [1; 32], transaction },
            placement: Placement { before: None, after: Some(scope) },
            operations,
        }
    }

    #[test]
    fn restricted_ancestor_routes_by_feature_and_scope_moves_need_separate_rows() {
        let mut view = View::new();
        let project = view.project();
        let parent = id(Table::Folders);
        let folder = id(Table::Folders);
        for (row, parent_id) in [(&parent, None), (&folder, Some(parent.id()))] {
            view.rows.insert(
                row.clone(),
                doc(json!({"workspaceId": view.workspace.id(),
                "projectId": project.id(), "parentId": parent_id})),
            );
        }
        view.restricted.insert(parent.clone());
        let restricted = Place::RestrictedFolder(parent.clone());
        for (table, feature) in [
            (Table::Issues, Feature::Issues),
            (Table::Channels, Feature::Chat),
            (Table::Boards, Feature::Boards),
            (Table::Docs, Feature::Docs),
        ] {
            let route = view.scope(restricted.clone(), feature);
            let row = id(table);
            let before =
                json!({"workspaceId": view.workspace.id(), "projectId": project.id(), "folderId": folder.id()});
            let mut mutation = create(row, route.clone(), before.clone());
            assert_eq!(admit_row(&view, &mutation, None, &route).unwrap().scope, route);
            let mut forged = mutation.clone();
            forged.placement.after.as_mut().unwrap().place = Place::Project(project.clone());
            assert!(matches!(admit_row(&view, &forged, None, &route), Err(AdmissionError::Refused(_))));
            mutation.placement.before = Some(route.clone());
            mutation.operations = vec![set("folderId", json!(parent.id()))];
            assert!(admit_row(&view, &mutation, Some(&doc(before.clone())), &route).is_ok());
            mutation.operations = vec![set("folderId", Value::Null)];
            assert!(matches!(
                admit_row(&view, &mutation, Some(&doc(before)), &route),
                Err(AdmissionError::CrossAudience)
            ));
        }
    }

    #[test]
    fn an_embedded_page_routes_with_its_host_doc_and_a_standalone_page_by_its_own_place() {
        let mut view = View::new();
        let project = view.project();
        let folder = id(Table::Folders);
        view.rows.insert(folder.clone(), doc(json!({"workspaceId": view.workspace.id(), "projectId": project.id()})));
        view.restricted.insert(folder.clone());
        let host = id(Table::Docs);
        view.rows.insert(
            host.clone(),
            doc(json!({"workspaceId": view.workspace.id(), "projectId": project.id(), "folderId": folder.id()})),
        );
        let restricted = view.scope(Place::RestrictedFolder(folder.clone()), Feature::Docs);
        let open = view.scope(Place::Project(project.clone()), Feature::Docs);
        // Inside the doc: wherever the doc is, here a restricted folder, never the project the page might claim.
        let embedded = json!({"workspaceId": view.workspace.id(), "embeddedInDocId": host.id()});
        assert_eq!(
            admit_row(&view, &create(id(Table::UiPages), restricted.clone(), embedded.clone()), None, &restricted)
                .unwrap()
                .scope,
            restricted
        );
        assert!(matches!(
            admit_row(&view, &create(id(Table::UiPages), open.clone(), embedded.clone()), None, &open),
            Err(AdmissionError::Refused(_))
        ));
        // A page names its doc or a folder, not both.
        let mut both = embedded;
        both["folderId"] = json!(folder.id());
        assert!(matches!(
            admit_row(&view, &create(id(Table::UiPages), restricted.clone(), both), None, &restricted),
            Err(AdmissionError::Refused(_))
        ));
        // On its own, a page is where its project says.
        let standalone = json!({"workspaceId": view.workspace.id(), "projectId": project.id()});
        assert_eq!(
            admit_row(&view, &create(id(Table::UiPages), open.clone(), standalone), None, &open).unwrap().scope,
            open
        );
    }

    #[test]
    fn an_embedded_page_cannot_change_inside_an_archived_doc_but_can_go_with_it() {
        let mut view = View::new();
        let project = view.project();
        let host = id(Table::Docs);
        let live = json!({"workspaceId": view.workspace.id(), "projectId": project.id(), "archived": false});
        view.rows.insert(host.clone(), doc(live.clone()));
        let open = view.scope(Place::Project(project.clone()), Feature::Docs);
        let page = json!({"workspaceId": view.workspace.id(), "embeddedInDocId": host.id(), "title": "Notes"});
        assert!(admit_row(&view, &create(id(Table::UiPages), open.clone(), page.clone()), None, &open).is_ok());
        let mut archived = live;
        archived["archived"] = json!(true);
        view.rows.insert(host.clone(), doc(archived));
        assert!(matches!(
            admit_row(&view, &create(id(Table::UiPages), open.clone(), page.clone()), None, &open),
            Err(AdmissionError::Refused("embedded page names an archived doc"))
        ));
        // A change to one already there is refused too; its deletion is not.
        let row = id(Table::UiPages);
        let mut change = create(row.clone(), open.clone(), json!({}));
        change.origin = RowOrigin::Created { device: [2; 32], transaction: TransactionId([2; 16]) };
        change.placement.before = Some(open.clone());
        change.operations = vec![set("title", json!("Renamed"))];
        assert!(matches!(
            admit_row(&view, &change, Some(&doc(page.clone())), &open),
            Err(AdmissionError::Refused("embedded page names an archived doc"))
        ));
        change.placement.after = None;
        change.operations = vec![Operation { change: Change::Delete, ..set("title", Value::Null) }];
        assert!(admit_row(&view, &change, Some(&doc(page)), &open).is_ok());
    }

    #[test]
    fn pin_waits_for_parent_then_refuses_foreign_wrong_table_or_deleted_parents() {
        let mut view = View::new();
        let project = view.project();
        let issue = id(Table::Issues);
        let site = id(Table::Sites);
        let pin = id(Table::Pins);
        let scope = view.scope(Place::Project(project.clone()), Feature::Issues);
        let issue_data = doc(json!({"workspaceId": view.workspace.id(), "projectId": project.id()}));
        view.rows.insert(issue.clone(), issue_data.clone());
        let changes = json!({"workspaceId": view.workspace.id(), "projectId": project.id(),
            "siteId": site.id(), "issueId": issue.id()});
        let mutation = create(pin.clone(), scope.clone(), changes.clone());
        assert!(matches!(admit_row(&view, &mutation, None, &scope), Err(AdmissionError::MissingRow(id)) if id == site));
        let mut foreign = issue_data.clone();
        foreign.insert("workspaceId".into(), json!(id(Table::Workspaces).id()));
        view.rows.insert(site.clone(), foreign);
        assert!(matches!(admit_row(&view, &mutation, None, &scope), Err(AdmissionError::Refused(_))));
        view.rows.insert(site.clone(), issue_data);
        assert!(admit_row(&view, &mutation, None, &scope).is_ok());
        view.gone.insert(site.clone());
        assert!(matches!(admit_row(&view, &mutation, None, &scope), Err(AdmissionError::Refused(_))));
        let mut wrong_type = changes;
        wrong_type["siteId"] = json!(issue.id());
        assert!(matches!(
            admit_row(&view, &create(pin, scope.clone(), wrong_type), None, &scope),
            Err(AdmissionError::Refused(_))
        ));
    }

    #[test]
    fn a_required_parent_can_arrive_from_another_readable_scope() {
        let mut view = View::new();
        let project = view.project();
        let folder = id(Table::Folders);
        let issue = id(Table::Issues);
        let site = id(Table::Sites);
        let project_row = json!({"workspaceId": view.workspace.id(), "projectId": project.id()});
        view.rows.insert(folder.clone(), doc(project_row.clone()));
        view.rows.insert(issue.clone(), doc(project_row.clone()));
        view.restricted.insert(folder.clone());
        let scope = view.scope(Place::Project(project.clone()), Feature::Issues);
        let nested = view.scope(Place::RestrictedFolder(folder.clone()), Feature::Issues);
        let pin = create(
            id(Table::Pins),
            scope.clone(),
            json!({
                "workspaceId": view.workspace.id(), "projectId": project.id(), "siteId": site.id(), "issueId": issue.id()
            }),
        );
        assert!(matches!(admit_row(&view, &pin, None, &scope), Err(AdmissionError::MissingRow(id)) if id == site));
        let mut record = doc(project_row);
        record.insert("folderId".into(), json!(folder.id()));
        view.rows.insert(site, record);
        assert!(matches!(admit_row(&view, &pin, None, &scope), Err(AdmissionError::Refused(_))));
        view.readable.insert((scope.clone(), nested));
        assert!(admit_row(&view, &pin, None, &scope).is_ok());
    }

    #[test]
    fn foreign_project_is_refused_even_when_scope_and_row_workspace_agree() {
        let mut view = View::new();
        let foreign = id(Table::Projects);
        view.rows.insert(foreign.clone(), doc(json!({"workspaceId": id(Table::Workspaces).id()})));
        let scope = view.scope(Place::Project(foreign.clone()), Feature::Issues);
        let site = create(
            id(Table::Sites),
            scope.clone(),
            json!({"workspaceId": view.workspace.id(), "projectId": foreign.id()}),
        );
        assert!(matches!(admit_row(&view, &site, None, &scope), Err(AdmissionError::Refused(_))));
    }

    #[test]
    fn missing_optional_target_requires_audience_proof_then_uses_a_placeholder() {
        let mut view = View::new();
        let project = view.project();
        let scope = view.scope(Place::Project(project.clone()), Feature::Docs);
        let target = id(Table::Docs);
        let mutation = create(
            id(Table::Docs),
            scope.clone(),
            json!({
                "workspaceId": view.workspace.id(), "projectId": project.id(), "supersededBy": target.id()
            }),
        );
        assert!(matches!(admit_row(&view, &mutation, None, &scope),
            Err(AdmissionError::MissingRow(id)) if id == target));
        let other = view.scope(Place::RestrictedFolder(id(Table::Folders)), Feature::Docs);
        view.known_optional.insert(target.clone(), other);
        assert!(matches!(admit_row(&view, &mutation, None, &scope), Err(AdmissionError::Refused(_))));
        view.known_optional.insert(target, scope.clone());
        assert_eq!(admit_row(&view, &mutation, None, &scope).unwrap().unavailable, ["supersededBy"]);
    }

    #[test]
    fn duplicate_placement_changes_and_computed_cells_are_refused() {
        let mut view = View::new();
        let project = view.project();
        let scope = view.scope(Place::Project(project.clone()), Feature::Docs);
        let db = id(Table::Databases);
        view.rows.insert(db.clone(), doc(json!({"workspaceId": view.workspace.id(), "projectId": project.id()})));
        let mut mutation = create(
            id(Table::DatabaseRows),
            scope.clone(),
            json!({"workspaceId": view.workspace.id(), "databaseId": db.id()}),
        );
        mutation.operations.push(set("databaseId", json!(db.id())));
        assert!(matches!(admit_row(&view, &mutation, None, &scope), Err(AdmissionError::Refused(_))));
        mutation.operations.pop();
        mutation.operations.push(Operation {
            change: Change::Set { field: Field::Cell("formula".into()), value: json!(44) },
            ..mutation.operations[0].clone()
        });
        assert!(matches!(admit_row(&view, &mutation, None, &scope), Err(AdmissionError::Refused(_))));
    }

    #[test]
    fn ui_page_install_key_is_immutable_on_update() {
        let mut view = View::new();
        let project = view.project();
        let scope = view.scope(Place::Project(project.clone()), Feature::Docs);
        let page_id = id(Table::UiPages);
        let before = doc(json!({
            "workspaceId": view.workspace.id(),
            "projectId": project.id(),
            "installKey": "burn-tracker",
            "template": { "id": "burn-tracker@v1", "installKey": "burn-tracker" }
        }));
        view.rows.insert(page_id.clone(), before.clone());
        let placement = Placement { before: Some(scope.clone()), after: Some(scope.clone()) };
        let transaction = TransactionId([1; 16]);
        let origin = RowOrigin::Created { device: [1; 32], transaction };
        let change_top = RowMutation {
            row: page_id.clone(),
            transaction,
            origin: origin.clone(),
            placement: placement.clone(),
            operations: vec![set("installKey", json!("hijacked"))],
        };
        assert!(matches!(admit_row(&view, &change_top, Some(&before), &scope), Err(AdmissionError::Refused(_))));
        let clear_top = RowMutation {
            row: page_id.clone(),
            transaction,
            origin: origin.clone(),
            placement: placement.clone(),
            operations: vec![Operation {
                change: Change::Clear { field: Field::Column("installKey".into()) },
                ..set("installKey", json!(null))
            }],
        };
        assert!(matches!(admit_row(&view, &clear_top, Some(&before), &scope), Err(AdmissionError::Refused(_))));
        let change_nested = RowMutation {
            row: page_id.clone(),
            transaction,
            origin: origin.clone(),
            placement: placement.clone(),
            operations: vec![set("template", json!({ "id": "burn-tracker@v1", "installKey": "other" }))],
        };
        assert!(matches!(admit_row(&view, &change_nested, Some(&before), &scope), Err(AdmissionError::Refused(_))));
        let benign = RowMutation {
            row: page_id,
            transaction,
            origin,
            placement,
            operations: vec![set("title", json!("Renamed"))],
        };
        assert!(admit_row(&view, &benign, Some(&before), &scope).is_ok());

        // Upgrading a pre-002 legacy page whose `before` lacks both `installKey` fields:
        // preserving `None -> None` is admitted on the peer; injecting `template.installKey` is refused.
        let legacy_id = id(Table::UiPages);
        let legacy_before = doc(json!({
            "workspaceId": view.workspace.id(),
            "projectId": project.id(),
            "template": { "id": "burn-tracker@v1" }
        }));
        view.rows.insert(legacy_id.clone(), legacy_before.clone());
        let legacy_placement = Placement { before: Some(scope.clone()), after: Some(scope.clone()) };
        let legacy_origin = RowOrigin::Created { device: [2; 32], transaction };
        let legacy_upgrade_ok = RowMutation {
            row: legacy_id.clone(),
            transaction,
            origin: legacy_origin.clone(),
            placement: legacy_placement.clone(),
            operations: vec![set("template", json!({ "id": "burn-tracker@v2" }))],
        };
        assert!(admit_row(&view, &legacy_upgrade_ok, Some(&legacy_before), &scope).is_ok());
        let legacy_upgrade_inject = RowMutation {
            row: legacy_id,
            transaction,
            origin: legacy_origin,
            placement: legacy_placement,
            operations: vec![set("template", json!({ "id": "burn-tracker@v2", "installKey": "burn-tracker" }))],
        };
        assert!(matches!(
            admit_row(&view, &legacy_upgrade_inject, Some(&legacy_before), &scope),
            Err(AdmissionError::Refused(_))
        ));
    }
}
