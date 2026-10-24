# From an issue to a reviewed release

Choose one KRNL OS project and one what changed? product. An owner or admin presses **Enable releases** on the project's **Releases** page, and KRNL OS makes the changelog in what changed? (or uses a product the person already owns there) and links it, with no token to paste. Where this KRNL OS is not set up for that ([go-live](go-live.md#enabling-releases-from-krnl-os-kob-8)), the button reads **Link a product** and the person pastes a product token from a what changed? they run themselves (**Self-hosted what changed?** in the Enable dialog does the same). The server needs `WHAT_CHANGED_ENCRYPTION_KEY` and `ATLAS_PUBLIC_URL`. `https://changes.krnl.studio` is approved already; `WHAT_CHANGED_ORIGINS` only adds other addresses. The credential, made by what changed? or pasted, stays encrypted on the server. **Unlink** revokes it in what changed? and then removes the link. Linking grants no broader product access than the current project membership allows.

## Capture one completed issue

Complete the issue. It appears on the **Releases** log under **Finished, not in the log yet**; choose **Capture** (or **Capture all**). The server reads the issue again, checks its project and folder access, and records its saved title, description and source link through `entry.create`. An unfinished, foreign or hidden issue is refused. Other commands from the browser can't carry a KRNL OS issue source, so this is the only way one is recorded from KRNL OS. Capturing never creates a release or publishes anything. Capturing the same issue again returns the existing private entry.

An external agent can use its existing KRNL OS MCP to read the selected issue, then use a separately issued what changed? token with `read` and `write` scopes. Start with `workspace.get` to confirm the configured product. Call the what changed? MCP `entry.create` for that product with only the issue that the user selected:

```json
{
  "productId": "the-configured-product",
  "title": "Saved issue title",
  "body": "Private implementation notes",
  "sources": [{
    "type": "krnl",
    "id": "issue:the-issue-id",
    "url": "https://os.krnl.studio/w/workspace/p/project/issues/the-issue-id",
    "label": "APP-17"
  }]
}
```

Use the stable `issue:<id>` reference for both transports. Read back `workspace.get` and retain the returned entry ID. Do not enumerate or capture unrelated repositories. Agents do not receive the human project's encrypted integration credential. Their own what changed? token has its own scope and revocation lifecycle.

## Prepare and review

Use `release.create` with the private `entryIds` and separately written reader-facing `title` and `body`. Source descriptions and source links remain private unless an editor deliberately includes them in release copy. In KRNL OS, choose changes in the log and **Draft a release**: the draft starts as a list of them to rewrite for readers. Read the saved release back through both the native **Releases** screens and standalone what changed?. They are the same record IDs and revisions.

A publisher reviews the exact saved revision, calls `release.approve`, then queues that revision with `release.publish`. The default capture agent needs no `publish` scope. An edit clears approval and requires another review. A KRNL OS editor cannot approve even when the integration credential has publishing scope.

## Studio destination

The Studio release destination is configured in the standalone product by an owner. It uses the existing Payload adapter with collection `releases` and API-key collection `release-publishers`. The API key belongs to a dedicated Studio publisher, not a staff user. The reviewed public release appears at `/releases/<slug>/` after the worker receives a successful Payload response. Private captures and drafts do not appear there.

A saved destination is not proof of a delivery. Inspect its individual delivery result and the actual Studio REST record and website. A timeout becomes `needs_check`; read the destination before reconciling. Do not blindly resend. Corrections are explicit and approval-bound.

## Local proof

`what changed?/scripts/run-release-journey.mjs` exercises this checkout's real API against an isolated Postgres, the real what changed? MCP/native/worker handlers and a loopback Studio Payload server. It uses synthetic identities, an SQLite D1 boundary with checked-in migrations, and a test-only hostname transport. No provider receives a post. See that repository's `docs/release-journey.md` for exact setup and cleanup. Keep screenshots, API results and limitations with the review PRs.
