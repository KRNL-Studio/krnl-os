# what's true? product docs

The project sidebar's **Product docs** link (shown to anyone who can see the project's knowledge) opens
`/w/<workspace>/p/<project>/product-docs`. It is not the **Knowledge** page (`docs`). A project links one what's
true? product, which keeps the docs in its repository (legal, support, changelog) true. Everything on the page is read
by `whatsTrue.overview` with the project's sealed token; approving a fix and answering a legal question happen only in
what's true?, and the page says so. The backend is `hub/convex/whatsTrue.ts`; the screens are `hub/src/productDocs/`.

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

## Journey

`features/product-docs/journey.mjs` drives all of the above against a stand-in what's true?
(`features/product-docs/standin.mjs`) served over HTTPS in the journey's own process. The stand-in answers the
provisioning route (assertion checked by `hub/tests/helpers/provision-standin.mjs`) and `POST /api/command` for a
`wt_` token (`workspace.get`, `docs.list`, `stale.list`), and sends signed `stale.opened` and `stale.cleared` events
to the instance. It needs the what changed? fixture's certificate (the one in `releases.md`, **Link errors**), whose
name is 127.0.0.1 on any port, plus `ATLAS_VERIFY_WHATS_TRUE_ORIGIN` on a port of its own. `environment.mjs` then
gives the instance `WHATS_TRUE_ORIGIN`, `WHATS_TRUE_ORIGINS`, a synthetic `WHATS_TRUE_SECRET` and
`WHATS_TRUE_ENCRYPTION_KEY`. Nothing real is contacted.

```bash
D=$(mktemp -d)
openssl req -x509 -newkey rsa:2048 -nodes -keyout $D/key.pem -out $D/cert.pem -days 2 -subj /CN=localhost \
  -addext "subjectAltName=IP:127.0.0.1,DNS:localhost"
export ATLAS_VERIFY_WHAT_CHANGED_ORIGIN=https://127.0.0.1:58442 ATLAS_VERIFY_WHAT_CHANGED_CA=$D/cert.pem \
  ATLAS_VERIFY_FIXTURE_KEY=$D/key.pem ATLAS_VERIFY_WHATS_TRUE_ORIGIN=https://127.0.0.1:58452
node .claude/skills/verify/atlas-verify.mjs up
node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/features/product-docs/journey.mjs   # and --phone
node .claude/skills/verify/atlas-verify.mjs down
```

It checks, and screenshots: not linked as the owner; Enable docs with two workspaces, a taken product and a bad
address; enabling a new product (read back from `whatsTrue:status` and the stand-in's record); a signed `stale.opened`
event opening `LAU-n`, whose key the record then carries; the linked page with three stale records, three docs due
(one overdue, and one due in 80 days left out) and the links to what's true?; the issue's two what's true? activity
lines after `stale.cleared` moves it to Done (read back from `issues:get` and `issues:activity`); the empty states with
protection off and an index error; what's true? refusing the token, then **Try again**; Unlink with its confirm (the
token is revoked in the stand-in); a rejected pasted token; and a link with a real pasted token. Every screen is
checked for sideways overflow. It runs again on the same instance: it unlinks first.

Each Enable docs, product list and unlink spends the person's provisioning allowance (30 in 10 minutes,
`whatsTrue.ts`). One run uses about five.

## Not covered

- The page as a member who cannot manage it: the browser is always Verify Owner. `whatsTrue:status` returns
  `canManage: false` for them, and the page then names the owners and admins from `members:ofProject`.
- Enable docs where this server is not set up for it: the page then offers **Link with a token** alone.
