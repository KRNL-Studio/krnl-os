# Docs

Open **Docs** from the sidebar for everything you can see in the workspace. Open it
in a project to see just that project's work. It lists pages, tables, [canvases](boards.md),
apps and files. Open a file to go to the page that holds it.

Use **Filter → Kind** to see just one kind of work. Filter pages by **Type** or **Status**,
or narrow the list by **Project** in the workspace and **Folder** in a project.
Use **Find** (⌘K on a Mac, Ctrl+K elsewhere) to search across the workspace.

## Pages

Choose **New → Page** or press `N`. Type `/` in the editor for headings, lists,
checklists, tables, code and pictures. Type `@` to mention someone. On a server,
several people can edit the same page at once.

- **New → Page from a template** starts a **Brief**, **Procedure** or **Reference**
  with headings to fill in.
- **New → Markdown or JSON file** brings in a page from another app.
- **About me** in the workspace holds [what your AIs should know about you](agents.md#about-me).

The page panel has **Outline**, **Backlinks**, **Activity** and **Revisions**.
To go back to an earlier version, open **History** in the page menu. Preview a revision,
choose **Restore this revision**, compare it with the current page and choose **Restore revision**.

The page menu also has **Page settings**, **Copy as Markdown**, **Download Markdown**,
**Download JSON** and **Archive page**. To find archived work, filter **Docs** by
**Status → Archived**.

## Decisions

When you settle something with an AI, it can record the decision and the reason in
the project. To add one yourself, open the project's **Docs → New → Decision**.
Write what you agreed, add the reason, check **Decided by** and choose **Save**.
For a decision that applies across projects, start in the workspace's **Docs** instead.

Once there is a decision, open **Decisions** in **Docs**. The page is headed **Decided**.
The project's **Now** page also shows recent decisions. Choose **Correct the words**
in a decision's menu to fix a mistake. If the decision itself has changed, choose
**Change**, enter the new decision and choose **Save the change**. The list keeps
the previous decision too.

## Review and approval

1. Set the page's **Owner** and **Review by** date. When a draft is ready, choose
   **Request review** from its menu.
2. In **Docs**, open **In review**. Read the page, then choose **Approve** in the list.
3. Editing an approved page makes it a draft again. **Review overdue** means an approved
   page has passed its review date. If a newer page replaces it, use **Superseded by**
   in **Page settings** to link to the new one.

## Databases

Choose **New → Table**. Each row in the table opens as a page with its own text,
comments and attachments. Use columns for dates, people, numbers, files, links,
checkboxes and other properties. A relation links rows in different tables.

- Switch between **Table**, **Board**, **List**, **Gallery**, **Calendar** and **Timeline**.
  Each view keeps its own filters, sorts, groups and totals.
- Use a formula to calculate a value from other columns. See the
  [formula reference](../databases/formulas.md).
- Use a template to fill in new rows. The values `@today`, `@now` and `@me` are filled
  in when you make the row.
- Use a form to collect answers as new rows. Its public link starts off. An editor can
  turn it on. Watch the form to receive answers in **Inbox**.

### Bring in a spreadsheet

Copy and paste cells, or choose **Import CSV** from the table menu. For a Google Sheet,
choose **New → Google Sheet** in **Docs** or **Import from Google Sheets** in a table.
The sheet must be readable by anyone with its link. Check what it contains before you
share it, then paste the link.

Choose a key column when importing again to update matching rows. **Export** saves
the current view or the whole database as CSV.

## Apps

An app brings live figures, charts, tables, calendars and forms together. Open a project's
**Apps** tab and choose **New app**, then **From a template** or **From a database**.
For one of your own, choose **Ask an agent → Copy prompt**. Give the prompt to a connected
AI with a description of what you want it to build.

A project's apps are all in its **Apps** tab, with the ones you pin first. To see the apps of
every project, press **Find** and type "apps". You can also add **Apps** to the sidebar: open the
menu under your name and choose **Arrange the sidebar**.

If you rename a column, the app uses the new name. If you delete a column it needs, the app
tells you which part to repair.
