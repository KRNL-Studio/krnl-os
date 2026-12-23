# Running os.krnl.studio

Production runs the Rust core on Fly.io. `fly.prod.toml` describes the service and
`krnl/Dockerfile.serve` builds the signed agent kit, React UI and `krnl-serve` together.
Use the production config explicitly. The examples using `fly.toml` target a separate pilot.

- [Deploy, back up and restore](fly.md). Use a fresh volume for a restore drill.
- [Release checks](release-runbook.md). Check the running commit, kit signature and files.
- [Device trust and updates](agent-api.md). Keep the signing key in Vault OS.
- [GitHub](github.md) and [remote MCP](remote-mcp.md) use the same public origin.

## Integrations

### Link releases and product docs by hand

The core reports `provisioning: null` for both services. It cannot create a
companion product or issue its token. Create the product in the companion app
and give it a product token with only the permissions the team needs.

| Project page | Service | Additional HTTPS origins | Key to seal product tokens |
|---|---|---|---|
| Releases | `https://changes.krnl.studio` | `WHAT_CHANGED_ORIGINS` | `WHAT_CHANGED_ENCRYPTION_KEY` |
| Product docs | `https://true.krnl.studio` | `WHATS_TRUE_ORIGINS` | `WHATS_TRUE_ENCRYPTION_KEY` |

Set the relevant key on the core before linking. Use 32 random bytes encoded
in base64 and keep the key in VaultOS. For self-hosted services, add trusted
origins to the matching comma-separated list. An owner or admin can then
open the project page, choose the service and enter the existing product
details and token. Check that the intended product opens. Both unlink handlers
return `revoked: false`. Revoke the token manually in the companion service.
It stays valid after you remove the link.

### Public forms (Turnstile is optional)

Set both `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY` on the core to use Turnstile on
public forms. Configure the widget for the public host. Keep the secret in Vault OS.

## Public pages

### Privacy, Terms, Refunds, DPA, Security, Pricing and Contact (KOB-16)

The legal pages are in `hub/src/pages/legal/*.md` and render at `/privacy`, `/terms`, `/refunds`,
`/dpa`, `/security`, `/pricing` and `/contact`. They describe selling through Dodo Payments as merchant
of record. Dodo's verification reviews the live site: a visitor with no account must be able to reach
Pricing, Terms, Privacy, Refunds and Contact from the footer. The seven policies are public in the hub and
on both Cloud domains. The download page and three guides are still held in production.
The download page links to the releases on GitHub.

Cloud records the Terms and Privacy versions at checkout. The separate KRNL OS account
gate (`REQUIRE_TERMS_ACCEPTANCE` in `hub/shared/legal.ts`) stays off. Before enabling it,
match `TERMS_VERSION` and the version stored by `users.acceptTerms` to the published Terms.
The desktop app's Local home never asks for acceptance.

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
