# Docs: the library and a page

Pages, tables, canvases, apps and files are kinds of one thing in one list, "Docs", newest first: a project's, a
folder's or the whole workspace's. The apps have a list of their own as well, "Apps". A page opens as paper to write on.

## Sub-features

- `library` a grid of cards, each with a small picture of what is in it. A project shows its folders first, then what
  is in none of them. The workspace shows everything, each card with its project.
- `library-new` "New" (N makes a page): Page, Table, Canvas, App, then a template, a decision, a file, a Google Sheet, a folder.
- `library-find` "Filter" holds Find, Kind, Type, Status (with Archived), Project or Folder, and Order by. All of it is in the address.
- `library-apps` a project's Apps tab, or `/w/<ws>/apps` for all of them (Find has it, and the sidebar when someone asks for it):
  every app in whatever folder, pinned first, each with its cover and what it has to say today. A project can have many.
  "New app" (N) opens the window that makes one: say what it should do and an AI makes it, or press a poster to try that
  template with made-up rows, or make one from a table that is there. "Make this app" makes it.
- `app` an app: a cover with its name, its headline and its tabs, and its blocks under it. ⋯ on the cover pins, renames and
  deletes it, and "Ask for a change" is beside it when an AI is connected. Its tabs have number keys. "+" beside a list's title
  adds to it, an app with nothing in it has a button for its first row, and a button on a row ("Paid", "Watered") sets what it
  says in one press, with "Undo" in the note about it.
- `page-edit` edits the title and body.
- `page-properties` the line under the title opens Type, Status, Owner and Tags.
- `page-panel` "Panel" shows the outline, backlinks, activity and history; ⋯ has the rest, "Request review" with it.
- `page-mention` @ in the body offers the people and agents who can read the page (People, then Agents);
  each one a change names gets one inbox item linking to the block. Naming an agent starts no run.

## How to get to it (user POV)

- "Docs" in the sidebar for the whole workspace, or a project's "Docs" tab.
- A page opens at `/w/<ws>/p/<project>/docs/<id>`. In the workspace's Docs it opens beside the list, at `/w/<ws>/docs/<id>`.

## Driving it with atlas-verify

Preconditions: `doctor` is healthy; routes `knowledge` and `doc`.

- **List.** `page.goto(url(state.routes.knowledge))`, `settle()`. In `main`, heading "Docs" and a link "Launch plan".
- **Make one.** `main`'s button "New", then `menuitem` starting "Page", "Table", "Canvas" or "App".
- **Delete a table.** Its "More actions for <name>", then `menuitem` "Delete forever", and its name typed in the
  `alertdialog`. A table has no archive. The one open beside the list has no such entry there: use its page's own menu.
- **Open a page.** `page.goto(url(state.routes.doc))`, `settle()`. Textbox `Title` holds "Launch plan". The line under
  it is a closed button; click it to show group `Page properties` with buttons `Note` (type) and `Draft` (status).
- **Edit the body.** Click `getByRole('textbox', { name: 'Document content' })` and
  `page.keyboard.type('…')`. Wait for the save request to finish.
- **Confirm.** `rpc('query', 'docs:revisions', { docId: state.ids.docId })`: the first one includes the
  text and its `revision` went up.
- **Proof.** `shot('doc-edited')` and the read-back.
- **Mentions.** `run .claude/skills/verify/journeys/doc-mentions.mjs` (and with `--phone`). Verify
  Partner and a disposable device agent stand in; it types `@` in a 40-paragraph page, picks each from
  `#bn-suggestion-menu`, and checks the mention nodes in `docs:revisions`, the Markdown
  (`[@Name](mention:<memberId>)`), one inbox item for the partner with its `blockId`, the agent's
  `checkin`, no run, nothing more after another edit, and that Verify Owner's inbox row opens the page
  scrolled to the block. Screenshots `doc-mentions-people`, `doc-mentions-agents` and
  `doc-mentions-opened-at-block`.
- **An app an AI made.** `run .claude/skills/verify/journeys/ai-made-apps.mjs` (and with `--phone`). A local client
  makes a database and an app over MCP, by names alone. The walk opens the `url` it was given, presses "Seen" on a row and
  then "Undo", presses "Add a film",
  fills the row in the panel (dialog `Row page`: textbox `Row name`, `Edit <property>`, `Close`), opens another row from
  the page, and checks the figures (`[data-ui-block="kpi_card"] [data-kpi-value]`), `db_query` and a reload.
- **Links to an old address.** `run .claude/skills/verify/journeys/moved-links.mjs` (and with `--phone`). A link that
  names the address a workspace moved from opens the same page here, from chat, an issue and a page.

## Gotchas

- The body editor is contenteditable: use `keyboard.type`, not `fill`.
- Only the cards near the screen are in the page. Scroll to one, or find it by its words.
- A card's picture is drawn once the machine is idle, so wait for it before a screenshot that needs it.
- To look at every template with its made-up rows and no core: `npx vite --config preview/templates/vite.config.ts` in `hub/`,
  then `/preview/templates/index.html#t=health&theme=dark` (`&phone`, `&empty`).
- Saves are debounced. Read back after the save, or reload and look again. The title saves about
  600 ms after the last keystroke, and at once on blur, Enter, route change and `pagehide`.
- Editing the body of an Approved page shows a toast ("Editing makes this page a draft again…")
  the first time the caret goes in it; renaming does not unapprove.
- "Edited … by Verify Owner" is already there from the seed; it is not proof an edit saved.
- `/` in the body opens the command menu; `@` opens the mention menu.
- `Control+End` puts the caret at the end of the page (`hub/src/docs/typingSpot.ts`), once the caret is in it.
- Picking a mention puts a space after it: type the next word straight away.
- `[data-id]` matches a block's outer and inner element; use `.first()`.
- Past its first 40 blocks a page is drawn as it comes near (`content-visibility` in `hub/src/docs/page.css`): the
  words are there, but an undrawn block has no true size yet.
- Jumping to a block near by glides, and further off is at once. Wait until its position stops changing before a
  screenshot or a check that it is in view, and check it clears the bar.
