# Error reports

When a page cannot render, the error boundary shows "This page could not load." and the browser
sends the error to `POST /api/client-error`. The server also records an RPC call that fails with a
server error. Both are rows in `clientErrors` (`docs/go-live.md`, "Errors the app reports").

```
node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/features/errors/boundary.mjs
node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/features/errors/boundary.mjs --phone
```

- `errors/boundary.mjs`: breaks the inbox's list answer in the browser (a route handler on
  `/api/rpc`), checks the boundary (`getByRole('alert')`, "This page could not load.") and what was
  sent, reads the row back from Postgres (route without ids, workspace kept, count 1), presses
  **Try again** while it is still broken and checks the same error is not reported twice, reloads
  with the page working and checks nothing more is reported, then makes a server error with `rpc`
  and reads that row.

Traps:

- The journey reads Postgres directly (`ATLAS_TEST_DATABASE_URL`, the schema in `state.schema`),
  since nothing in the app lists these rows.
- A route handler that fulfils `/api/rpc` breaks only the calls it names. The client keeps the answer
  it was given, so **Try again** shows the same broken answer; reload to fetch the working one.
- The server holds repeats of one server error for 30 seconds (`server/clientErrors.ts`), so the
  journey names a new extra argument on each run. Two runs close together would otherwise find the
  second one's row missing.
