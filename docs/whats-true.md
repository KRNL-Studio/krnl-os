# what's true? in KRNL OS (WST-5)

what's true? (`https://true.krnl.studio`) keeps a product's own docs true: its legal,
support and changelog pages in its repository. KRNL OS links one what's true? product to a project. Settings are in
[go-live.md](go-live.md#whats-true-wst-5).

## Linking

- **Enable docs**, on the project's Product docs page (`/w/<workspace>/p/<project>/product-docs`), works like Enable
  releases: an owner or admin picks a what's true? workspace they own there and a new or existing product. KRNL OS
  signs a 60-second assertion for that person (`lib/provision.ts`) and what's true? makes the product and a
  read and write token with that person's own rights. The token is sealed to the project (`lib/whatsTrue.ts`) and kept
  in `whatsTrueLinks`, never on the project, so nothing a browser is sent carries it.
- **Link with a token** links a self-hosted what's true? at an origin in `WHATS_TRUE_ORIGINS`, with a product token.
- **Unlink** revokes the token first where KRNL OS can, then drops the link. A project or workspace with docs linked
  is not deleted until they are unlinked.

## What KRNL OS sends with the token

Only the commands in `permitted()` (`lib/whatsTrue.ts`): `workspace.get`, `docs.list`, `docs.get`, `docs.check`,
`docs.report`, `facts.list`, `facts.usage`, `stale.list` and `stale.get`. Approving a fix, answering a legal question
and dismissing a stale record are a person's, in what's true? only, and what's true? refuses them from any token too.

- The Product docs page reads health by tier, open stale records and why, docs due for review in 30 days, and
  whether branch protection requires the check (`whatsTrue.overview`). Every link goes to what's true?.
- Agents get six tools (`public/agent/atlas-tools.mjs`): `docs_list`, `docs_get`, `docs_check`, `stale_list`,
  `facts_get` and `facts_usage`. Each passes on only the arguments it takes (`DOCS_TOOLS`). They are the product's
  docs in its repository, not KRNL OS pages (those are `docs` and `doc_read`).

## Events: stale docs become issues

what's true? posts to `/api/integration/whats-true/events` (`convex/http.ts`), signed with `WHATS_TRUE_SECRET` as
`x-whats-true-signature: sha256=<hex HMAC-SHA256 of "<x-whats-true-timestamp>.<body>">` and good for five minutes.
Each event id is acted on once (`whatsTrueEvents`), and a repeat gets the first answer.

- `stale.opened` files an issue in the project, labelled `docs`, as whoever enabled docs (or an owner or admin, once
  they cannot file issues), with what's true?'s title and description. A legal question is also labelled `legal` and
  assigned to the first person what's true? lists as able to approve legal docs who can see the project's issues.
  It is never assigned to an agent. The answer carries the issue's key and address, which what's true? shows.
- `stale.cleared` moves that issue to Done and `stale.dismissed` to Canceled, as a what's true? line on its
  activity. An issue a person already finished or canceled is left alone.
