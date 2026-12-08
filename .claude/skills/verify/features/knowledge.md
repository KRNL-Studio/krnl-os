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
- `page-mention` @ in the body offers the people and agents who can read the page (People, then Agents);
  each one a change names gets one inbox item linking to the block. Naming an agent starts no run.

## How to get to it (user POV)

- Sidebar "Knowledge" for the whole workspace, or the project's "Knowledge" for its pages.
- A page opens at `/w/<ws>/p/<project>/docs/<id>`.

## Driving it with atlas-verify

Preconditions: `doctor` is healthy; routes `knowledge` and `doc`.

- **List.** `page.goto(url(state.routes.knowledge))`, `settle()`. Heading "All knowledge",
  search box `Search all knowledge`, region `Pages and databases` with a link starting
  "Launch plan".
- **Open a page.** `page.goto(url(state.routes.doc))`, `settle()`. Textbox `Title` holds
  "Launch plan". The `Properties` disclosure starts closed while nothing is set; click it to show
  group `Page properties` with buttons `Note` (type) and `Draft` (status).
- **Edit the body.** Click `getByRole('textbox', { name: 'Document content' })` and
  `page.keyboard.type('…')`. Wait about 2.5 s for the save.
- **Confirm.** `rpc('query', 'docs:get', { docId: state.ids.docId })`: `doc` includes the
  text and its `revision` went up.
- **Proof.** `shot('doc-edited')` and the read-back.
- **Mentions.** `run ../.claude/skills/verify/journeys/doc-mentions.mjs` (and with `--phone`). Verify
  Partner and a disposable device agent stand in; it types `@` in a 40-paragraph page, picks each from
  `#bn-suggestion-menu`, and checks the mention nodes in `docs:get`, the Markdown
  (`[@Name](mention:<memberId>)`), one inbox item for the partner with its `blockId`, the agent's
  `checkin`, no run, nothing more after another edit, and that Verify Owner's inbox row opens the page
  scrolled to the block. Screenshots `doc-mentions-people`, `doc-mentions-agents` and
  `doc-mentions-opened-at-block`.

## Gotchas

- The body editor is contenteditable: use `keyboard.type`, not `fill`.
- Saves are debounced. Read back after a pause, or reload and look again. The title saves about
  600 ms after the last keystroke, and at once on blur, Enter, route change and `pagehide`.
- Editing the body of an Approved page shows a toast ("Editing makes this page a draft again…")
  the first time the caret goes in it; renaming does not unapprove.
- "Edited … by Verify Owner" is already there from the seed; it is not proof an edit saved.
- `/` in the body opens the command menu; `@` opens the mention menu.
- `Control+End` does not move the caret to the end of the page. To type after the last paragraph, click
  just inside its right edge, then press End and Enter.
- Picking a mention puts a space after it: type the next word straight away.
- `[data-id]` matches a block's outer and inner element; use `.first()`.
- Jumping to a block glides. Wait until its position stops changing before a screenshot or a check that
  it is in view, and on a phone check it clears the `Page tools` bar.
