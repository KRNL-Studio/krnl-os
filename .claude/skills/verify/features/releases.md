# what changed? releases

The project sidebar's **what changed?** link opens `/w/<workspace>/p/<project>/releases`.
An owner or admin uses **Link product** to connect an existing product. The HTTPS service origin must
be in `WHAT_CHANGED_ORIGINS`; set server-only `WHAT_CHANGED_ENCRYPTION_KEY` before linking.
Use a product-scoped what changed? token with the permissions the team should receive.

The real-engine test `convex/whatChanged.test.ts` verifies encrypted storage, owner-only linking,
viewer/editor/publisher ceilings, live membership removal and blocked administration.
`tests/what-changed-policy.test.ts` checks exact message source/origin and project binding.

Browser journey:

1. Open the route and **Link product**. Enter the allowed origin, product ID and scoped credential.
2. Check the full workspace opens and the same records appear in standalone.
3. Use **Capture completed issues**, then **Capture privately** on a completed issue. Refresh the
   embedded workspace. Confirm the source reference survives and recapturing does not duplicate it.
   The server reads saved issue content at capture time and refuses unfinished, foreign and hidden
   issues. Check the returned entry through `whatChanged:command` with `workspace.get`.
4. Capture, draft, preview, approve and publish to the hosted feed. Read the same release through the
   standalone feed/API. Editing must invalidate approval; viewer/editor ceilings must still hold.
5. Check removed members, revoked credentials, unavailable services, forged origin/window messages
   and the timeout. Check saved state before retrying ambiguous publishing outcomes.
6. Check 390px width and keyboard use. The existing **GitHub changelog** remains available.

The local verification origin needs explicit permission in the service's `KRNL_OS_ORIGINS`. Remove
that temporary test origin from production after testing. Keep credentials out of screenshots,
URLs and client storage. Always run `atlas-verify.mjs down` after the journey.

The complete cross-product procedure is in `docs/release-journey.md`. Use the synthetic runner in
the private what changed? repository for Studio/Payload persistence proof; never use a live
Studio key or production destination as a development check.
