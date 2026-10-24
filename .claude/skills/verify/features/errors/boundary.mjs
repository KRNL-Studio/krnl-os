// Error reports (docs/go-live.md, "Errors the app reports"): a page that cannot render shows its
// boundary, the browser reports it, and the report is one row in clientErrors with no ids in its route and
// the right workspace. Then the server side: a call that fails with a server error is a row too.
// Run: node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/features/errors/boundary.mjs [--phone]
import { createRequire } from 'node:module';
import path from 'node:path';

const check = (ok, what) => {
  if (!ok) throw new Error(what);
};

export default async ({ page, state, url, settle, shot, rpc }) => {
  const postgres = createRequire(path.join(process.cwd(), 'hub/package.json'))('postgres');
  const sql = postgres(process.env.ATLAS_TEST_DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:54329/postgres', {
    max: 1,
    onnotice: () => {},
  });
  const rows = async () =>
    (await sql.unsafe(`select doc from ${state.schema}.documents where tbl = 'clientErrors' order by creation_time`)).map(
      (r) => r.doc,
    );
  const rowWhere = async (find, what) => {
    for (let i = 0; i < 20; i++) {
      const found = (await rows()).find(find);
      if (found) return found;
      await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error(`no row for ${what}`);
  };
  try {
    // Start from none: the disposable instance may still hold rows from an earlier run.
    await sql.unsafe(`delete from ${state.schema}.documents where tbl = 'clientErrors'`);
    const workspace = state.ids.workspaceId;

    // The inbox's list comes back as something that is not a list, as it would after a bad deploy.
    let broken = true;
    await page.route('**/api/rpc', async (route) => {
      const calls = route.request().postDataJSON()?.calls ?? [];
      const at = calls.findIndex((c) => c.path === 'inbox:list');
      if (!broken || at < 0) return route.continue();
      const response = await route.fetch();
      const body = await response.json();
      body.results[at] = { status: 'success', value: {}, deps: body.results[at].deps };
      await route.fulfill({ response, json: body });
    });
    const sent = page.waitForRequest((r) => r.url().endsWith('/api/client-error'));
    await page.goto(url(state.routes.inbox));
    const request = await sent;
    const alert = page.getByRole('alert').filter({ hasText: 'This page could not load.' });
    await alert.waitFor();
    await settle();
    await shot('error-boundary');

    // What the browser sent: the message, the path as it is, and the workspace it was in.
    const body = request.postDataJSON();
    check(/^TypeError: /.test(body.message), `message was ${body.message}`);
    check(body.route === `/w/${workspace}/inbox` && body.workspaceId === workspace, `report was ${JSON.stringify(body)}`);
    check((await request.response()).status() === 204, 'the endpoint did not answer 204');

    // What was kept: one row, the route without the id, the workspace because Verify Owner is in it.
    const row = await rowWhere((d) => d.source === 'browser' && d.route === '/w/:id/inbox', 'the browser report');
    check(row.workspaceId === workspace && row.count === 1, `row was ${JSON.stringify(row)}`);
    check(!row.route.includes(workspace) && !row.message.includes(workspace), 'an id leaked into the row');
    check((await rows()).length === 1, 'more than one row for one error');

    // Try again while the answer is still broken: the client holds the answer it was given, so the page
    // breaks the same way again, and the same error is not reported twice.
    await alert.getByRole('button', { name: 'Try again' }).click();
    await alert.waitFor();
    await new Promise((r) => setTimeout(r, 1000));
    check((await rows()).length === 1 && (await rows())[0].count === 1, 'the same error was reported again');

    // Fixed, then the page is opened again: it works, and nothing more is reported.
    broken = false;
    await page.reload();
    await page.getByText('Nothing needs you').first().waitFor();
    await settle();
    await shot('error-recovered');
    check((await rows()).length === 1, 'the page recovering reported again');

    // The server side: arguments the function does not take are a server error to the client. The server
    // holds repeats of one error for 30 seconds, so each run names an argument no other run used (letters
    // only: digits do not tell errors apart).
    const extra = `surprise${Math.random().toString(36).replace(/[^a-z]/g, '')}`;
    let message = '';
    await rpc('query', 'users:me', { [extra]: 'Ana Rao' }).catch((e) => (message = e.message));
    check(/Server Error/.test(message), `the call said ${message}`);
    const server = await rowWhere((d) => d.source === 'server' && d.route === 'users:me', 'the server error');
    check(
      /ArgumentValidationError/.test(server.message) && !server.message.includes('Ana Rao'),
      `server row was ${JSON.stringify(server)}`,
    );
  } finally {
    await sql.end();
  }
};
