# Atlas Databases: spec

8 Oct 2026. The product spec for databases. [PERFORMANCE.md](PERFORMANCE.md) has the measured results and [formulas.md](formulas.md) the formula reference.

## Summary and goals

Atlas gets Notion-style databases: typed columns, rows that open as full pages, and many saved views of the same rows, built so a 10,000-row leads table feels instant and agents can work it as easily as people.

The first uses are a leads CRM, imported sheet data, and content and project trackers, with existing Notion databases brought over.

**Goals**

- **Feature rich:** the property types, views, filters, relations, formulas, templates and forms people rely on in Notion.
- **Fast:** concrete performance budgets (next section) that every phase must meet before it ships.
- **Agent native:** every database is readable and writable by agents through Atlas's agent tools, with bulk changes logged and undoable.
- **One place:** databases live beside docs in the Knowledge library, share its permissions, search and live updates, and can be embedded inside docs.

**Not in scope:** spreadsheet-style cell formulas across arbitrary cells, pivot tables and real-time co-presence cursors inside the grid. Formulas are per row, as in Notion.

## Performance standards

Every phase ships only when these hold on a 10,000-row database with 25 properties, measured in production from India on a mid-range laptop. "Warm" means the app is already open; "cold" means a fresh page load.

| Action | Budget (p95) | How it is met |
| --- | --- | --- |
| Open a view, first rows visible (warm) | 400 ms | First 100 rows fetched in one batch with the view, rest streamed |
| Open a view (cold page load) | 1.5 s | Code and data load during sign-in, as docs now do |
| Scroll the table | 60 fps, no blank rows | Virtualized rows and columns; only visible cells in the page |
| Edit a cell | Instant on screen; saved in 300 ms | Optimistic edit, one small write per cell |
| Change a filter, sort or group | 300 ms | Runs in Postgres on indexed row values, not in the browser |
| Another person's or agent's edit appears | 1 s | Live update of the changed row only, never a refetch of the view |
| Search inside a database | 300 ms | Full-text index on title and text properties |
| Import 10,000 CSV rows | 15 s, with progress | Batched writes of 500 rows |
| Drag a card on a 1,000-card board | 60 fps | Virtualized columns, optimistic move |
| Agent query of 500 rows | 500 ms | Same query path, compact row format |

## Data model

Five records carry everything: a database holds its schema, rows hold values keyed by property id, and views are saved ways of looking at the rows. Renaming a property never touches rows, because values are keyed by a stable id, not the name.

| Record | Holds | Notes |
| --- | --- | --- |
| Database | Name, icon, description, project and folder, the list of properties (id, name, type, settings), row count | Lives in the Knowledge library beside docs; can be embedded in docs |
| Row | Values by property id, manual order, created and edited by and time, archived flag | One record per row; the title property is required |
| Row page | The row's page body, same editor as docs | Created on first open, so rows without notes cost nothing |
| View | Type, filters (nested and/or groups), sorts, grouping, visible properties and widths, type-specific settings | Shared by default; personal views later |
| Change | Row, property, value before and after, who (person or agent), when, batch id | Powers row history and undo of a whole bulk edit |

Relations store the linked row ids on both sides, so a lead shows its company and the company lists its leads. Rollups and formulas are computed, not stored, except where a view sorts or filters on them (Engine section).

## Property types

Notion's full set, with Indian and US formats built in. Changing a property's type converts existing values where it can (text to number, select to multi-select) and keeps the old value in history where it cannot.

| Type | Behaviour | Phase |
| --- | --- | --- |
| Title | The row's name; opens the row page | 1 |
| Text | Rich inline text, links and mentions | 1 |
| Number | Plain, comma style, ₹ or $ currency, percent; min and max | 1 |
| Select | One option, coloured | 1 |
| Multi-select | Several options, coloured | 1 |
| Status | Options in To do, In progress and Done groups; drives board columns | 1 |
| Date | Date or range, optional time and time zone, relative display | 1 |
| Person | Workspace members, people and agents | 1 |
| Checkbox | Yes or no | 1 |
| URL, Email, Phone | Validated; click to open, mail or call | 1 |
| Files and media | Uploads through the existing private attachment store | 1 |
| Created time and by, Last edited time and by | Automatic | 1 |
| Unique ID | Auto number with a prefix, like LEAD-128 | 1 |
| Relation | Links to rows in another or the same database, two-way | 2 |
| Rollup | Count, sum, average, min, max, earliest, latest or percent of a related property | 2 |
| Formula | Per-row expression in a safe built-in language (math, text, dates, if, related values) | 2 |
| Button | Runs actions: set values, add a row, start an agent | 3 |

## Views

A database has any number of saved views, switched by tabs above the rows. Every view supports filters (nested and/or groups), multi-level sorts, grouping with collapsible groups, hidden properties, search within the database, and a row count with sums or averages per column.

| View | What it does | Phase |
| --- | --- | --- |
| Table | Spreadsheet grid: inline editing, keyboard navigation, multi-cell select, copy and paste ranges to and from Google Sheets, resizable and frozen columns, column totals | 1 |
| Board | Cards in columns by a select, status or person property; drag between columns and within; sub-groups as swimlanes | 1 |
| List | Compact one-line rows with chosen properties on the right | 1 |
| Gallery | Cards with a cover from a files property or the page's first image; small, medium or large | 1 |
| Calendar | Rows placed on a date property by month or week; drag to reschedule; undated rows in a side tray | 1 |
| Timeline | Rows as bars from start to end date by day, week or month; drag edges to change dates; optional dependencies | 2 |
| Linked view in a doc | Any view of any database embedded inside a doc, with its own filters | 2 |
| Chart | Bar, line or donut of a grouped count or sum, for pipeline and dashboards | 3 |

Views are shared by default, so a team sees the same pipeline. Personal views (my leads, my week) arrive with Phase 2.

## Rows as pages, templates and forms

Every row opens as a page: its properties at the top, then a full document body for notes, call logs and files. A lead keeps its whole history in one place.

- **Row page:** opens as a side panel from any view, or full screen. Same editor, comments, revisions and attachments as docs. Created on first open.
- **Templates (Phase 2):** preset values and page body per database, such as "New inbound lead" or "Weekly content brief". One is the default for new rows.
- **Forms (Phase 2):** a public link that adds a row, for lead capture from the website or ads. You pick which properties it asks, mark required ones, and set defaults (Status = New, Source = Website). Spam protection is a rate limit plus an optional hidden field check, and submissions land as normal rows that agents can act on.
- **Sub-items (Phase 2):** a row can have child rows, shown nested in table and list views.

## Engine and architecture

Browser (virtualized views, optimistic edits, a row cache patched row by row) → Atlas API on Vercel (view query: filters and sorts to SQL; row writes: values and change log; agents use the same query and write paths) → Postgres on Supabase (rows with values as JSON, indexed on values and text; change history per cell, undo by batch; Realtime, one topic per database, sending changed rows only within 1 s back to the browser).

The browser never holds the whole database: it asks for a view, Postgres filters and sorts, and only the rows on screen are drawn.

- **Storage:** rows live in Atlas's existing Postgres table, values as JSON keyed by property id. No new database or service.
- **Query path:** Atlas's current engine only filters on indexes fixed in code, so databases get their own path. A view's filters and sorts become one parameterized SQL query, with a JSON index for equals and contains, a text index for search, and pages of 100 rows. Group counts and column sums come back in the same round trip.
- **Computed values:** rollups and formulas are calculated per page in the API. When a view sorts or filters on one, its value is stored on the row and refreshed when its inputs change.
- **Grid:** a virtualized table (TanStack Table and Virtual, matching Atlas's components), keeping 60 fps with 10,000 rows. If it misses the scroll budget, a canvas grid replaces it before Phase 1 ships.
- **Live updates:** a change announces just the row id on the database's topic; open views fetch that one row. Today Atlas refetches whole queries on a change, which would not scale to a 10,000-row table.

## Import and sync

All three sources land as normal databases. Re-importing updates matching rows instead of duplicating them, using a key column you choose (email for leads).

| Source | How it works | Phase |
| --- | --- | --- |
| CSV | Drop a file; Atlas guesses each column's type (number, date, select, email); you confirm or change the mapping; the server checks every row, then adds them in batches with progress, as one batch that Undo reverts; a file with a bad row writes nothing and lists each row to fix; a key column turns repeats into updates | 1 |
| Paste from Sheets | Paste a copied range into a table view; it fills cells and adds rows | 1 |
| Google Sheets, one-time | Paste a public Sheet link (Anyone with the link → Viewer); Atlas fetches its CSV export, lets you select a tab and imports through the CSV mapping flow. No Google credentials required | 2 |
| Google Sheets, live sync | A database stays in step with a Sheet both ways, every few minutes | 3 |
| Notion | Connect with a Notion integration token; pick databases; properties map to the matching types, relations are rebuilt between imported databases, and row pages bring their content | 2 |
| Export | CSV of any view; full JSON archive of a database with row pages | 1 |

## Agents

Agents get databases through the same tools on every connection (device kit, invited agents, cloud connectors), with the database's permissions. Every agent change is logged with its batch, so "undo what the agent just did" is one click.

| Tool | Does |
| --- | --- |
| db_list | Databases you can see, with row counts |
| db_schema | A database's properties, types and options |
| db_query | Rows matching filters and sorts, compact, paged; property names instead of ids |
| db_rows_add | Up to 500 rows at once; optional key property turns repeats into updates |
| db_import_sheet | Import a public Sheet tab in 500-row pages; map headers, upsert by key, and confirm above 50 changed rows |
| db_rows_update | Change values on rows by id or by filter, with a dry-run count first above 50 rows |
| db_row_page | Read or write a row's page body, as docs do |
| db_create, db_property_add | Make a database or add a property |

**Workflows this unlocks**

1. An inbound email or form submission becomes a lead row; an agent enriches company, size and LinkedIn.
2. A daily sweep moves leads with no reply in 7 days to Follow-up and drafts the follow-up in the row page.
3. "Summarise this week's pipeline" reads the board and posts the summary in chat.
4. A content tracker row moved to Ready assigns the writing agent, which writes the draft into the row page.

## Permissions, history, search and live editing

- **Permissions:** a database follows its project and folder, exactly like docs: view, comment or edit. A private folder keeps its databases private, and agents and invited agents get only what their key or grant allows.
- **History:** each row shows who changed which value and when, person or agent. A bulk change (an import, an agent sweep) can be undone as one batch.
- **Search:** row titles and text properties appear in Atlas knowledge search, so "what did we quote Acme" finds the lead row and its page.
- **Live editing:** edits by people and agents appear for everyone within a second. Two people editing different cells never conflict; the same cell keeps the last write and shows it in history.
- **Limits:** 10,000 rows per database is the design target, with headroom to 50,000; 100 properties; 50 views; files up to 100 MB each.

## Phases

- **Phase 1, Core (a working CRM and tracker):** databases in Knowledge; 18 property types; table, board, list, gallery and calendar views; filters, sorts and groups; rows open as pages; CSV import and export; paste ranges from Sheets; agent database tools; history, undo and live edits.
- **Phase 2, Notion depth:** relations and rollups; formulas; timeline view; views embedded in docs; templates and sub-items; public forms for leads; Notion import; Google Sheets import; personal views.
- **Phase 3, Beyond Notion:** automations on changes; buttons that start agents; charts and dashboards; Sheets two-way sync; webhooks and API; reminders on dates.
- **Gate between phases:** every performance budget passes at 10,000 rows.

## Open questions

- [ ] Should databases sit inside Knowledge, or get their own sidebar item beside Knowledge and Boards?
- [ ] Is reusing the Docs access level for databases enough, or do you want a separate Databases permission per room?
- [ ] Which Notion workspace and roughly how many databases come over first? This needs a Notion integration token in the vault.
- [ ] Is a one-time Google Sheets import enough at first, or is live two-way sync needed early?
- [ ] May forms be public with no sign-in for lead capture, behind a rate limit?
- [ ] Default currency for new number columns: ₹, $ or per database?
