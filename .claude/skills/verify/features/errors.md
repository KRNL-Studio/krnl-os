# Error reports

When a page cannot render, the error boundary shows "This page could not load." and the browser
sends the error to `POST /api/client-error`. The server also records an RPC call that fails with a
server error. Both are rows in `clientErrors`.

Check the browser console and the network response to the report. The core tests
cover storage and redaction. Never inspect production reports for a local check.
