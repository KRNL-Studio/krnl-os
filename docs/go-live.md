# Running os.krnl.studio

Production runs the Rust core on Fly.io. `fly.prod.toml` describes the service and
`krnl/Dockerfile.serve` builds the signed agent kit, React UI and `krnl-serve` together.
Use the production config explicitly. The examples using `fly.toml` target a separate pilot.

- [Deploy, back up and restore](fly.md). Use a fresh volume for a restore drill.
- [Release checks](release-runbook.md). Check the running commit, kit signature and files.
- [Device trust and updates](agent-api.md). Keep the signing key in Vault OS.
- [GitHub](github.md) and [remote MCP](remote-mcp.md) use the same public origin.

## Integrations

### Enabling releases from KRNL OS (KOB-8)

The settings `WHAT_CHANGED_ORIGIN` and `WHAT_CHANGED_SECRET` turn on **Enable releases** on a
project's Releases page. An owner or admin chooses a changelog address, or an existing product, and KRNL OS makes
or finds the product in what changed? and links it, with no token to paste. Nothing else is set up by hand.

KRNL OS signs a short assertion (HS256, `typ` `krnl-provision+jwt`, 60 seconds) for the person pressing the button
and sends it to `<WHAT_CHANGED_ORIGIN>/api/integration/krnl/provision`. what changed? acts as that person, and only
workspace owners there can enable or revoke. Three more settings matter, and each must be right on its own:

| Setting | Why |
|---|---|
| `ATLAS_PUBLIC_URL` (KRNL OS) | It is the `iss` of every assertion. It must equal `KRNL_OS_ORIGIN` on what changed?, or every call is refused as an invalid assertion. |
| `WORKOS_API_KEY` (KRNL OS) | The person's email and whether WorkOS has verified it are read from WorkOS in the same request, never taken from the browser. An unverified email gets a message and no call. |
| `WHAT_CHANGED_ENCRYPTION_KEY` (KRNL OS) | Seals the token what changed? returns, as for a hand-made link. Enable refuses, before any call, when it is unset. |

On what changed? the matching settings are `KRNL_OS_ORIGIN` (this app's `ATLAS_PUBLIC_URL`), `KRNL_OS_SECRET` (the
same value as `WHAT_CHANGED_SECRET`) and `PUBLIC_ORIGIN`. When `WHAT_CHANGED_ORIGIN` (approved as above),
`WHAT_CHANGED_SECRET`, `ATLAS_PUBLIC_URL`, `WORKOS_API_KEY` or `WORKOS_CLIENT_ID` is unset or unusable, the page
offers only the manual form and the server refuses to enable. The log names the setting, never its value. Secret
rotation is as above: `new,old` on both sides, then drop the old one.

- A person can enable or revoke 30 times in 10 minutes. After that: "Too many attempts".
- what changed?'s own error words are never shown. Each failure has a KRNL OS sentence, and the logs hold only the
  command, the status and the code, never an assertion, a token, an address or an email.
- Unlinking revokes the token in what changed? first and then drops the link. If the revoke fails, the link is still
  dropped and the person is told to revoke the token under Agents in what changed?.
- To move a hand-made link to Enable: open **Manage link**, choose **Use an existing product** (or make a new one).

### what's true? (WST-5)

what's true? (`https://true.krnl.studio`) keeps a project's product docs true ([whats-true.md](whats-true.md)). Four
variables, as for what changed?, and the same rules for each:

| Variable | Value |
|---|---|
| `WHATS_TRUE_ORIGIN` | `https://true.krnl.studio`, approved by default; `WHATS_TRUE_ORIGINS` (comma separated) adds self-hosted ones. |
| `WHATS_TRUE_SECRET` | 32 random bytes or more (`openssl rand -hex 32`), in Vault OS project Atlas. The same value is `KRNL_OS_SECRET` on what's true?. It signs sign-in ID tokens for client `whats-true`, the Enable docs assertion (audience `<WHATS_TRUE_ORIGIN>/api/integration/krnl/provision`), and what's true?'s events. Rotate it as `new,old` on both sides. |
| `WHATS_TRUE_ENCRYPTION_KEY` | 32 bytes in base64 (`openssl rand -base64 32`). Seals each project's product token. |

On what's true? the matching settings are `KRNL_OS_ORIGIN` (this app's `ATLAS_PUBLIC_URL`), `KRNL_OS_SECRET` and
`PUBLIC_ORIGIN`. Enable docs also needs `ATLAS_PUBLIC_URL`, `WORKOS_API_KEY` and `WORKOS_CLIENT_ID`, as Enable releases
does. Revoke the token with **Unlink** before deleting a project.

### Public forms (Turnstile is optional)

Set both `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY` on the core to use Turnstile on
public forms. Configure the widget for the public host. Keep the secret in Vault OS.

## Public pages

### Privacy, Terms, Refunds, DPA, Security, Pricing and Contact (KOB-16)

The legal pages are in `hub/src/pages/legal/*.md` and render at `/privacy`, `/terms`, `/refunds`,
`/dpa`, `/security`, `/pricing` and `/contact`. They describe selling through Dodo Payments as merchant
of record. Dodo's verification reviews the live site: a visitor with no account must be able to reach
Pricing, Terms, Privacy, Refunds and Contact from the footer. Production hides these routes and links
while `LEGAL_LIVE` in `hub/shared/legal.ts` is `false`, and with them the KRNL Cloud guides (`/docs`,
`/docs/billing`, `/docs/export`), the download page (`/download`) and the pricing section of the landing
page, which are drafts too. While hidden, `/download` and the three guides say they are not published yet
(the download page still points at the releases on GitHub), so a link to them is no dead end. It is `false`
until Rohit turns it on. Local development and the verify
skill's dev server show the pages with a draft note; `up --built` shows production's view.

Complete the lawyer review first, then set `LEGAL_LIVE = true` to publish the pages (and change the
test in `hub/tests/pricing.test.ts` that holds it off). Anyone signed in who has yet to accept the current
`TERMS_VERSION` then sees "Before you go on", on os.krnl.studio and on any remote home. The desktop app's own
Local home never asks: it is no service, and has no account to accept them for. `users.acceptTerms` records the version and time
on their account. Raise `TERMS_VERSION` when the Terms change in a way people must accept again.

## Agent kit updates

The image build signs the kit when `KRNL_SIGN_KIT=1`. Pass `ATLAS_KIT_SIGNING_KEY` as
a BuildKit secret. Check the deployed kit before asking a device to update.

**Rotating the signing key.** Devices trust only the key their installed `atlas-kit.mjs` pins, so a
new key has to arrive inside a kit signed by the old one:
Prepare a transition kit with the new public key pinned in the kit and setup scripts.
Sign the transition with the old key using `hub/scripts/kit-sign.mjs --rotate`. The normal
image build checks the pinned key and cannot make this transition. Verify the transition
kit with the old public key. Keep it available until every device has updated. Only then
switch the production signing key in Vault OS. A device that missed the transition needs
a manual update.
