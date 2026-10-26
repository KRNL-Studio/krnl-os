// KOB-44: on a project's Releases page, an owner chooses what each GitHub repository sends to the linked product.
// Needs the certificate setup in features/releases.md (ATLAS_VERIFY_WHAT_CHANGED_ORIGIN, _CA, ATLAS_VERIFY_FIXTURE_KEY).
// GitHub repositories are written straight into this instance's own schema: connecting one needs GitHub itself.
import https from 'node:https';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fixtureSecret } from '../../environment.mjs';
import { createStandin } from '../../../../../hub/tests/helpers/provision-standin.mjs';
import { newId } from '../../../../../hub/server/engine/ids.ts';
const postgres = createRequire(new URL('../../../../../hub/package.json', import.meta.url))('postgres');

const ORIGIN = process.env.ATLAS_VERIFY_WHAT_CHANGED_ORIGIN;
const key = fs.readFileSync(process.env.ATLAS_VERIFY_FIXTURE_KEY);
const cert = fs.readFileSync(process.env.ATLAS_VERIFY_WHAT_CHANGED_CA);
const DB = process.env.ATLAS_TEST_DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:54329/postgres';
// Their table numbers, from hub/server/engine/registry.ts.
const NUMBERS = { githubInstallations: 10180, githubRepos: 10181 };

export default async ({ page, url, state, settle, shot, rpc }) => {
  const { projectId, workspaceId } = state.ids;
  const sub = state.user.split('|')[1];
  const check = (ok, m) => { if (!ok) throw new Error(m); };
  const standin = createStandin({ origin: ORIGIN, krnlOrigin: new URL(state.url).origin, secrets: [fixtureSecret(ORIGIN)] });
  const personal = standin.personalId('verify.owner@example.com');
  standin.addWorkspace(personal, 'Verify workspace', [sub]);
  const server = https.createServer({ key, cert }, (req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const body = Buffer.concat(chunks);
      let command;
      try { command = JSON.parse(body.toString()).command; } catch {}
      const response = await standin.handle(new Request(`${ORIGIN}${req.url}`, { method: req.method, headers: req.headers, body }));
      let text = await response.text();
      // The product lists one of the two repositories, so the other shows the hint.
      if (command === 'workspace.get') { const j = JSON.parse(text); if (j.ok) j.data.products[0].repository = 'krnl/site'; text = JSON.stringify(j); }
      res.writeHead(response.status, { 'content-type': 'application/json' });
      res.end(text);
    });
  });
  await new Promise((r) => server.listen(Number(new URL(ORIGIN).port), '127.0.0.1', r));
  const sql = postgres(DB, { max: 1, onnotice: () => {} });
  try {
    const enabled = await rpc('action', 'whatChanged:enable', { projectId, workspaceId: personal, slug: 'site', name: 'Site' });
    const productId = enabled.productId;
    const releases = url(`${state.routes.project}/releases`);
    const region = () => page.getByRole('region', { name: 'From GitHub' });

    // No repository yet: the panel says how to connect one.
    await page.goto(releases);
    await settle();
    await region().getByRole('button', { name: 'Choose' }).click();
    await region().getByText('No repository is connected to this project.').waitFor();
    const connect = region().getByRole('link', { name: 'Connect GitHub' });
    check((await connect.getAttribute('href')).endsWith('/changelog?github=manage'), 'Connect GitHub goes somewhere else');
    await shot('feeds-empty');

    // Two repositories, as connecting through the GitHub App would leave them.
    const ownerId = (await rpc('query', 'members:list', { workspaceId })).find((m) => m.member.name === 'Verify Owner').member._id;
    const now = Date.now();
    const doc = (tbl, fields) => ({ id: newId(NUMBERS[tbl]), tbl, creation_time: now, doc: fields });
    const rows = [
      doc('githubInstallations', { workspaceId, installationId: 4242, account: 'krnl', accountType: 'Organization', addedBy: ownerId }),
      doc('githubRepos', { workspaceId, projectId, installationId: 4242, repoId: 9001, fullName: 'krnl/site', defaultBranch: 'main', private: true, automation: false, addedBy: ownerId }),
      doc('githubRepos', { workspaceId, projectId, installationId: 4242, repoId: 9002, fullName: 'krnl/tools', defaultBranch: 'trunk', private: false, automation: false, addedBy: ownerId }),
    ];
    for (const r of rows) await sql.unsafe(`insert into ${state.schema}.documents (id, tbl, creation_time, doc) values ($1, $2, $3, $4::text::jsonb)`, [r.id, r.tbl, r.creation_time, JSON.stringify(r.doc)]);

    await page.reload();
    await settle();
    check(await region().getByText('Nothing sent to the log yet').isVisible(), 'the summary should say nothing is sent');
    await region().getByRole('button', { name: 'Choose' }).click();
    const site = region().getByRole('combobox', { name: 'What krnl/site sends' });
    const tools = region().getByRole('combobox', { name: 'What krnl/tools sends' });
    check((await tools.locator('option').allTextContents()).join('|') === 'Nothing|Merged pull requests|Pushes to trunk', 'the choices should name the default branch');
    await site.selectOption('pulls');
    await page.getByText('krnl/site sends merged pull requests to the log.').waitFor();
    await tools.selectOption('pushes');
    await page.getByText('krnl/tools sends pushes to the log.').waitFor();
    await region().getByText('The next merge goes to the log.').waitFor();
    await region().getByText('The next push to trunk goes to the log.').waitFor();
    await region().getByText('Site doesn’t list this repository').waitFor();
    check((await region().getByText('Site doesn’t list this repository').count()) === 1, 'only krnl/tools is unlisted');
    await shot('feeds-chosen');

    // A second view agrees: the server and a reload.
    const listed = await rpc('query', 'releaseFeeds:list', { projectId, productId });
    const modes = Object.fromEntries(listed.repos.map((r) => [r.fullName, r.mode]));
    check(modes['krnl/site'] === 'pulls' && modes['krnl/tools'] === 'pushes' && listed.repos.length === 2, `server says ${JSON.stringify(listed)}`);
    await page.reload();
    await settle();
    await region().getByText('2 of 2 repositories send to the log').waitFor();
    await region().getByRole('button', { name: 'Choose' }).click();
    check((await site.inputValue()) === 'pulls' && (await tools.inputValue()) === 'pushes', 'the choices did not survive a reload');

    await tools.selectOption('off');
    await page.getByText('krnl/tools sends nothing now.').waitFor();
    const after = await rpc('query', 'releaseFeeds:list', { projectId, productId });
    check(after.repos.find((r) => r.fullName === 'krnl/tools').mode === 'off', 'turning a repository off did not save');
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    check(overflow <= 0, `the page scrolls sideways by ${overflow}px`);
    await shot('feeds-one-off');
    console.error('feeds journey ok');
  } finally {
    for (const p of (await rpc('query', 'whatChanged:status', { projectId })).products) await rpc('action', 'whatChanged:unlink', { projectId, productId: p.productId }).catch(() => {});
    await sql.unsafe(`delete from ${state.schema}.documents where tbl in ('githubRepos', 'githubInstallations', 'releaseFeeds')`).catch(() => {});
    await sql.end();
    await new Promise((r) => { server.closeAllConnections?.(); server.close(r); });
  }
};
