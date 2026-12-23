# Error reports

When a page cannot render, the error boundary shows "This page could not load." and the browser
sends the error to `POST /api/client-error`. The server also records an RPC call that fails with a
server error. Both are rows in `clientErrors`.

Check the browser console and the network response to the report. The core tests
cover storage and redaction. Never inspect production reports for a local check.

## Checking recovery on a built instance

- In `journeys/chunk-recovery.mjs`, open Sign in from the home page to identify the boot script.
  Fail that file twice. Check the single automatic reload and the Reload button. On desktop hover
  "Your AIs" to warm the stylesheet. On a phone open Projects and wait for the idle request.
  Opening Your AIs must fetch the stylesheet again and apply its rules.
- In `journeys/module-failures.mjs`, the link to "launch" opens the channel on a phone too, so look for the composer at once.
