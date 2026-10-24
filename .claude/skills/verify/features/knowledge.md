# Knowledge pages

Knowledge is the workspace's pages and databases: a tree and collections, search, import, and a
block editor with properties, review requests and revision history.

## Sub-features

- `knowledge-list` shows pages and databases (tabs `Tree` and `Collections`).
- `knowledge-new` creates a page or database ("New").
- `knowledge-import` imports a document ("Import document").
- `page-edit` edits the title and body.
- `page-properties` sets Type, Status, Owner and Tags.
- `page-review` asks for review ("Request review"); `page-history` lists revisions.

## How to get to it (user POV)

- Sidebar "Knowledge" for the whole workspace, or the project's "Knowledge" for its pages.
- A page opens at `/w/<ws>/p/<project>/docs/<id>`.

## Driving it with atlas-verify

Preconditions: `doctor` is healthy; routes `knowledge` and `doc`.

- **List.** `page.goto(url(state.routes.knowledge))`, `settle()`. Heading "All knowledge",
  search box `Search all knowledge`, region `Pages and databases` with a link starting
  "Launch plan".
- **Open a page.** `page.goto(url(state.routes.doc))`, `settle()`. Textbox `Title` holds
  "Launch plan"; group `Page properties` has buttons `Note` (type) and `Draft` (status).
- **Edit the body.** Click `getByRole('textbox', { name: 'Document content' })` and
  `page.keyboard.type('…')`. Wait about 2.5 s for the save.
- **Confirm.** `rpc('query', 'docs:get', { docId: state.ids.docId })`: `doc` includes the
  text and its `revision` went up.
- **Proof.** `shot('doc-edited')` and the read-back.

## Gotchas

- The body editor is contenteditable: use `keyboard.type`, not `fill`.
- Saves are debounced. Read back after a pause, or reload and look again. The title saves about
  600 ms after the last keystroke, and at once on blur, Enter, route change and `pagehide`.
- Editing the body of an Approved page shows a toast ("Editing makes this page a draft again…")
  the first time the caret goes in it; renaming does not unapprove.
- "Edited … by Verify Owner" is already there from the seed; it is not proof an edit saved.
- `/` in the body opens the command menu.
