# Knowledge and databases

**Knowledge** holds the workspace's documents and databases. The sidebar's **Knowledge** shows
everything you can see; a project's **Knowledge** tab shows that project's.

## Pages

Choose **New → Page**, or press `n`. The editor works in blocks: type `/` for headings, lists,
checklists, tables, code and images. Type `@` to mention someone. Several people can edit a page
at once on a server.

**New → Page from a template** starts a typed page with an outline to fill in:

- **Note**, **Brief**, **Decision**, **Procedure** and **Reference**.

Each page has properties: **Type**, **Status**, **Owner**, **Tags** and **Review by**.

The panel beside a page has its **Outline**, **Backlinks** (the pages that link to it),
**Activity** and **Revisions**. Open a revision to see it, and **Restore this revision** to go
back to it.

The page's menu sets the **Font** (default, sans or serif), opens **Page settings**, copies the page
as Markdown, downloads it as Markdown or JSON, and archives it.

### Review and approval

A page's status goes **Draft**, **In review**, **Approved**, then **Superseded** when a newer page
replaces it.

1. The writer chooses **Request review**.
2. The page shows under **Needs review** in Knowledge's **Collections** view, where an editor can
   **Approve** it.
3. Editing an approved page makes it a draft again. An approved page past its **Review by** date
   shows **Review overdue**.

### Bring pages in

**Import Markdown or JSON** in Knowledge's **⋯** menu makes a page from a file. Agents can import
sources too, with their `knowledge_import` tool.

## Search

Search, at the top of the sidebar (⌘K), covers page titles and text, database rows, chat and
issues, and only ever shows what you are allowed to see. In Knowledge, filter by **Type**,
**Status**, **Project**, **Folder** or text.

## Databases

A database is a table whose rows are pages. Make one with **New → Database**, or start from a
file with **New → Database from a Google Sheet** or **Import CSV**.

- **Properties** have types: text, numbers, dates, selects, people, checkboxes, links, files,
  relations to other databases, formulas and more. Change a column's type and KRNL OS converts
  what is in it.
- **Views**: **Table**, **Board**, **List**, **Gallery**, **Calendar** (by month or week) and
  **Timeline**. Each view keeps its own filters, sorts, groups and totals, and everyone shares it.
- **Rows** open as full pages, with the same editor, comments and attachments as any page. Every
  cell keeps its history.
- **Formulas** show their result as you type. See the [formula reference](../databases/formulas.md).
- **Templates** start a new row with set values and a body. `@today`, `@now` and `@me` fill
  themselves in when the row is made.
- **Forms** collect answers as new rows. A form's public link starts off; someone with edit
  access turns it on. You can cap the answers a day, and watch a form to get each answer in your
  inbox.
- **Copy and paste** ranges to and from a spreadsheet.
- **Import** again from the same CSV or sheet with a key column, and matching rows update instead
  of being added twice.
- **Export** the view you are looking at, or the whole database, as CSV.

To import a Google Sheet, share it as **Anyone with the link → Viewer** and paste the link. No
Google account needs to be connected.

## App pages

An app page is a live page built from your databases: numbers, tables, boards, calendars, charts,
forms and buttons, laid out as a dashboard. Choose **New app page**, then:

- **From a template**;
- **From a database**: KRNL OS lays one out for a database you pick;
- **Ask an agent**: describe what you want, and an agent builds it.

A project's app pages are in its **Apps** tab, and a workspace's in Knowledge. **Pin to the top of
Apps** keeps one first. An app page can also sit inside a document as a block.

App pages follow your databases: rename a column and the page shows the new name; delete one and
the page asks you to repair that part rather than breaking. A custom widget an agent writes runs
in a sandbox with no network access, styled to match the app.
