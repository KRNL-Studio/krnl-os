# what's true? product docs

The project sidebar's **Product docs** link (shown to anyone who can see the project's knowledge) opens
`/w/<workspace>/p/<project>/product-docs`. It is not the **Knowledge** page (`docs`). A project links one what's
true? product, which keeps the docs in its repository (legal, support, changelog) true. Everything on the page is read
by `whatsTrue.overview` with the project's sealed token; approving a fix and answering a legal question happen only in
what's true?, and the page says so. The backend is `krnl/crates/krnl-api/src/functions/whats_true.rs`; the screens are `hub/src/productDocs/`.

## Screens and handles

- **Not linked**: one line, `Product docs are not set up`. An owner or admin gets **Set up product docs**: the enable
  dialog when `whatsTrue:status` has `provisioning`, else **Link with a token**. Anyone else reads who can set it up,
  by name. Where this server cannot hold a token, the line has no action.
- **Set up product docs** (dialog): skeleton rows while it checks, then `combobox "Docs workspace"` when there are two
  or more, and the tabs **New product** (`Product name`, prefilled with the project's name, and `Address (optional)`,
  which says what it takes when it is wrong) and **Existing product** (a radio per product; one another KRNL OS
  project holds reads "Taken: linked to another KRNL OS project" and is disabled). **Set up docs** or **Use this
  product**, and **Use a token instead**, which opens the token dialog. A person with no docs workspace gets **Make a
  workspace** and **Check again**.
- **Link with a token** (dialog): `Service address` and `Product token`, then **Link docs**. The server's message
  is shown as it is ("what's true? did not accept this token…", "Use an approved what's true? HTTPS origin…").
- **Linked**: the header has `link "Review docs"` (the product in the docs service) and, for owners and admins, "⋯"
  with **Unlink docs**, which asks first (`alertdialog "Unlink <name>?"`). `region "Linked product"` is one line: the
  repository, **Protected** / **Not protected** / **Protection not checked** (the sentence is its hint), and when the
  docs were last read, with the index error under it when there is one. Then `region "Health by tier"` (a compact row
  per tier: published, stale, overdue), `region "May no longer be true"` (a row per record: status glyph, title,
  reasons, the KRNL OS issue key, tier and when it opened; the row opens the issue, its menu has **Review <doc>**) and
  `region "Due for review"`. Each shows only with items; with neither stale nor due docs the page says "Every doc is
  true and none is due". An unlink that could not revoke the token leaves a bar with **Dismiss**.
- **The docs service refuses or cannot be reached**: `The docs service did not answer` with the server's message and
  **Try again**. A refresh that fails after a good read keeps the figures and says "May be out of date".
- **An issue what's true? opened or moved**: its activity lines read `what's true? opened it: …` and
  `what's true? moved it from Todo to Done: …`, the name linking to the stale record (`entry.source`).

## Local check

Use the disconnected state for layout checks. Provisioning a product needs a
companion service. The local verify instance does not enable it.
