# what's true? product docs

The project sidebar's **Product docs** link (shown to anyone who can see the project's knowledge) opens
`/w/<workspace>/p/<project>/product-docs`. It is not the **Knowledge** page (`docs`). A project links one what's
true? product, which keeps the docs in its repository (legal, support, changelog) true. Everything on the page is read
by `whatsTrue.overview` with the project's sealed token; approving a fix and answering a legal question happen only in
what's true?, and the page says so. The backend is `hub/convex/whatsTrue.ts`; the screens are `hub/src/productDocs/`.

## Screens and handles

- **Not linked**: `Keep your product docs true`, with what linking does. An owner or admin gets **Enable docs** (only
  when `whatsTrue:status` has `provisioning`) and **Link with a token**. Anyone else reads who can link it, by name.
- **Enable docs** (dialog): "Checking your what's true? workspaces…", then `combobox "what's true? workspace"` when
  there are two or more, and the tabs **New product** (`Product name`, prefilled with the project's name, and
  `Address (optional)`, which says what it takes when it is wrong) and **Existing product** (a radio per product; one
  another KRNL OS project holds reads "Taken: linked to another KRNL OS project" and is disabled). **Enable docs** or
  **Use this product**. A person with no what's true? workspace gets **Make a workspace** and **Check again**.
- **Link with a token** (dialog): `what's true? address` and `Product token`, then **Link docs**. The server's message
  is shown as it is ("what's true? did not accept this token…", "Use an approved what's true? HTTPS origin…").
- **Linked**: `region "Linked product"` (the name as a heading, the repository, a link **Review in what's true?** to
  the product, whether branch protection requires the check: yes, no or not checked yet, when the docs were last read,
  and the index error in red when there is one); `region "Health by tier"` (published, stale and overdue per tier);
  `region "May no longer be true"` (each record's title, tier, status, a line per reason, when it opened, the KRNL OS
  issue key as a link, and `link "Review <doc> in what's true?"`); `region "Due for review in the next 30 days"`. Both
  lists have an empty state. **Unlink docs** sits at the foot for owners and admins and asks first (`alertdialog "Unlink
  <name>?"`); an unlink that could not revoke the token leaves a warning bar with **Dismiss**.
- **what's true? refuses or cannot be reached**: `what's true? did not answer` with the server's message and **Try
  again**. A refresh that fails after a good read keeps the old figures under "This may be out of date."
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
