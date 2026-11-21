// The Product docs page (features/product-docs.md): not linked, Enable docs with the workspace and product
// choices, linked with stale records and docs due, the issue what's true? opened and moved, the empty states,
// what's true? refusing the token, Unlink, and Link with a token. A stand-in what's true? (standin.mjs) runs in this
// process over HTTPS on ATLAS_VERIFY_WHATS_TRUE_ORIGIN, with the what changed? fixture's certificate and key.
// Every result is checked against the API (whatsTrue:status, issues:get, issues:activity) and the stand-in's record.
import https from 'node:https';
import fs from 'node:fs';
import { whatsTrueSecret } from '../../environment.mjs';
import { createDocsStandin } from './standin.mjs';

const ORIGIN = process.env.ATLAS_VERIFY_WHATS_TRUE_ORIGIN;
const key = fs.readFileSync(process.env.ATLAS_VERIFY_FIXTURE_KEY);
const cert = fs.readFileSync(process.env.ATLAS_VERIFY_WHAT_CHANGED_CA);
const HOUR = 3_600_000;
const day = (offset) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

function serve(standin) {
  const server = https.createServer({ key, cert }, (req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      try {
        const request = new Request(`${ORIGIN}${req.url}`, { method: req.method, headers: req.headers, body: req.method === 'GET' ? undefined : Buffer.concat(chunks) });
        const response = await standin.handle(request);
        res.writeHead(response.status, Object.fromEntries(response.headers));
        res.end(await response.text());
      } catch {
        req.socket.destroy();
      }
    });
  });
  return new Promise((resolve) => server.listen(Number(new URL(ORIGIN).port), '127.0.0.1', () => resolve(server)));
}

export default async ({ page, url, state, settle, shot, rpc }) => {
  const { projectId } = state.ids;
  const phone = (page.viewportSize()?.width ?? 1365) < 500;
  const name = (n) => `${phone ? 'phone-' : ''}product-docs-${n}`;
  const look = async (n) => { await page.waitForTimeout(400); return shot(name(n)); };
  const check = (ok, message) => { if (!ok) throw new Error(message); };
  const status = () => rpc('query', 'whatsTrue:status', { projectId });
  const main = page.getByRole('main');
  const dialog = page.getByRole('dialog');
  const route = `${state.routes.project}/product-docs`;
  const noOverflow = async (label) => {
    const wide = await page.evaluate(() => {
      const d = document.querySelector('[role="dialog"]');
      return { page: document.documentElement.scrollWidth - innerWidth, dialog: d ? d.scrollWidth - d.clientWidth : 0 };
    });
    check(wide.page <= 0 && wide.dialog <= 0, `${label}: sideways overflow ${JSON.stringify(wide)}`);
  };
  /** The whole page in one picture: a tall window for the moment, as the shell scrolls inside it. */
  const tall = async (n) => {
    const size = page.viewportSize();
    const height = await page.evaluate(() => Math.max(document.documentElement.scrollHeight, ...[...document.querySelectorAll('main, main *')].map((e) => e.scrollHeight)));
    await page.setViewportSize({ width: size.width, height: Math.min(Math.max(height + 80, size.height), 4000) });
    const file = await look(n);
    await page.setViewportSize(size);
    return file;
  };

  const sub = state.user.split('|')[1];
  const krnlOrigin = new URL(state.url).origin;
  const standin = createDocsStandin({ origin: ORIGIN, krnlOrigin, secret: whatsTrueSecret(ORIGIN) });
  standin.addWorkspace('ws_verify', 'Verify docs', [sub]);
  standin.addWorkspace('ws_studio', 'Studio', [sub]);
  standin.addProduct('ws_verify', 'Help centre', 'help-centre');
  const taken = standin.addProduct('ws_verify', 'Marketing site', 'marketing-site', { krnlProject: { id: 'another_project', name: 'Elsewhere', url: `${krnlOrigin}/x` } });
  standin.addToken(taken.id);
  standin.docs = [
    { docId: 'refund-policy', title: 'Refund policy', tier: 'legal', status: 'published', due: day(-3) },
    { docId: 'terms', title: 'Terms of service', tier: 'legal', status: 'published', due: day(12) },
    { docId: 'privacy', title: 'Privacy policy', tier: 'legal', status: 'published', due: day(80) },
    { docId: 'returns', title: 'Refunds and returns', tier: 'support', status: 'published', due: null },
    { docId: 'getting-started', title: 'Getting started', tier: 'support', status: 'published', due: day(20) },
    { docId: 'billing-faq', title: 'Billing FAQ', tier: 'support', status: 'draft', due: null },
    { docId: 'october', title: 'October release notes', tier: 'changelog', status: 'published', due: null },
  ];
  const refund = {
    id: 'stale_refund',
    docId: 'refund-policy',
    docTitle: 'Refund policy',
    tier: 'legal',
    status: 'open',
    openedAt: Date.now() - 2 * HOUR,
    reasons: [
      { kind: 'paths', pr: 12, title: 'Change refund window', files: ['app/billing.ts', 'app/refunds/policy.ts'] },
      { kind: 'fact', key: 'refund_window_days', was: { value: '30' }, now: { value: '14', status: 'active' }, pr: 12 },
    ],
    krnlIssue: null,
  };
  standin.records = [
    refund,
    { id: 'stale_returns', docId: 'returns', docTitle: 'Refunds and returns', tier: 'support', status: 'in_progress', openedAt: Date.now() - 74 * HOUR, reasons: [{ kind: 'features', pr: 14, title: 'New returns flow', labels: ['returns'] }], krnlIssue: null },
    { id: 'stale_start', docId: 'getting-started', docTitle: 'Getting started', tier: 'support', status: 'in_review', openedAt: Date.now() - 9 * 24 * HOUR, reasons: [{ kind: 'age', due: day(-9) }], krnlIssue: null },
  ];

  const server = await serve(standin);
  try {
    // A clean start: nothing linked from an earlier run.
    if ((await status()).product) await rpc('action', 'whatsTrue:unlink', { projectId });
    const before = await status();
    check(!before.product && before.canManage && before.provisioning === ORIGIN, `status before: ${JSON.stringify(before)}`);

    // 1. Not linked, as the owner: what linking does, Enable docs and Link with a token.
    await page.goto(url(route));
    await settle();
    await main.getByText('Keep your product docs true').waitFor();
    await main.getByText(/finds docs that may no longer be true after a merge/).waitFor();
    check(await main.getByRole('button', { name: 'Enable docs' }).isVisible(), 'no Enable docs');
    check(await main.getByRole('button', { name: 'Link with a token' }).isVisible(), 'no Link with a token');
    if (!phone) check(await page.getByRole('link', { name: 'Product docs' }).first().isVisible(), 'no Product docs in the project navigation');
    await noOverflow('not linked');
    await look('not-linked');

    // 2. Enable docs: the person's workspaces, a product another project holds shown as taken, a bad address.
    await main.getByRole('button', { name: 'Enable docs' }).click();
    await dialog.getByText(/Checking your what's true\? workspaces/).waitFor({ state: 'hidden' });
    check(await dialog.getByRole('combobox', { name: "what's true? workspace" }).isVisible(), 'no workspace picker');
    await dialog.getByRole('tab', { name: 'Existing product' }).click();
    await dialog.getByText('Taken: linked to another KRNL OS project').waitFor();
    check(await dialog.getByRole('radio').nth(1).isDisabled(), 'the taken product can be chosen');
    check(await dialog.getByRole('button', { name: 'Use this product' }).isDisabled(), 'Use this product is on with nothing chosen');
    await noOverflow('enable, existing');
    await look('enable-existing');
    await dialog.getByRole('tab', { name: 'New product' }).click();
    check((await dialog.getByLabel('Product name').inputValue()) === 'Launch', 'the name is not the project name');
    await dialog.getByLabel('Address (optional)').fill('Launch docs!');
    await dialog.getByText(/Use 2 to 60 lowercase letters/).waitFor();
    check(await dialog.getByRole('button', { name: 'Enable docs' }).isDisabled(), 'Enable docs is on with a bad address');
    await dialog.getByLabel('Address (optional)').fill('launch-docs');
    await noOverflow('enable, new');
    await look('enable-new');
    await dialog.getByRole('button', { name: 'Enable docs' }).click();
    await dialog.waitFor({ state: 'hidden' });
    const enabled = await status();
    check(enabled.product?.name === 'Launch' && enabled.product.slug === 'launch-docs' && enabled.product.provisioned, `status after enable: ${JSON.stringify(enabled)}`);
    const product = standin.products.find((p) => p.slug === 'launch-docs');
    check(product?.krnlProject?.id === projectId, 'the stand-in did not record the KRNL OS project');
    Object.assign(product, { repo: 'acme/launch-site', enforced: true, indexedAt: Date.now() - 25 * 60_000 });

    // 3. what's true? finds the refund policy stale and opens a docs issue here; its record keeps the issue.
    const opened = await standin.send('stale.opened', {
      projectId,
      productId: product.id,
      record: { id: refund.id, url: `${ORIGIN}/app/p/launch-docs/stale/${refund.id}`, title: 'Refund policy may no longer be true', body: 'PR 12 changed the refund window from 30 to 14 days.', tier: 'legal', approvers: [] },
    });
    check(opened.status === 200 && /^LAU-\d+$/.test(opened.body?.data?.issue?.key ?? ''), `stale.opened: ${JSON.stringify(opened)}`);
    refund.krnlIssue = { key: opened.body.data.issue.key, url: opened.body.data.issue.url };

    // 4. Linked: the product, protection, health by tier, the stale records and the docs due.
    await page.goto(url(route));
    await settle();
    await main.getByRole('region', { name: 'May no longer be true' }).getByText('Refund policy', { exact: true }).waitFor();
    for (const text of ['acme/launch-site', "Branch protection requires the what's true? check", 'Health by tier', 'PR 12, "Change refund window", changed app/billing.ts, app/refunds/policy.ts', 'refund_window_days changed from "30" to "14" in PR 12', 'PR 14, "New returns flow", is labelled returns', 'Being fixed', 'Fix in review', 'Terms of service', 'Approving fixes and answering legal questions happen only in what\'s true? itself.'])
      check(await main.getByText(text, { exact: false }).first().isVisible(), `not shown: ${text}`);
    check(!(await main.getByText('Privacy policy').count()), 'a doc due in 80 days is listed as due');
    const issueLink = main.getByRole('link', { name: refund.krnlIssue.key });
    check((await issueLink.getAttribute('href'))?.endsWith(`/issues/${opened.body.data.issue.url.split('/').pop()}`), 'the issue key does not link to the issue');
    check((await main.getByRole('link', { name: "Review Refund policy in what's true?" }).getAttribute('href')) === `${ORIGIN}/app/p/launch-docs/stale/${refund.id}`, 'the record does not link to what\'s true?');
    check((await main.getByRole('link', { name: "Review in what's true?", exact: true }).getAttribute('href')) === `${ORIGIN}/app/p/launch-docs`, 'the product does not link to what\'s true?');
    await noOverflow('linked');
    await look('linked');
    await tall('linked-full');

    // 5. The issue it opened shows what's true? on its activity, linked to the record. Clearing it moves it to Done.
    await issueLink.click();
    await settle();
    const issueId = opened.body.data.issue.url.split('/').pop();
    const activity = main.getByRole('region', { name: 'Activity' });
    await activity.getByText('opened it: a legal doc may need an answer').waitFor();
    check((await activity.getByRole('link', { name: "what's true?" }).first().getAttribute('href')) === `${ORIGIN}/app/p/launch-docs/stale/${refund.id}`, 'the activity line does not link to the record');
    const cleared = await standin.send('stale.cleared', { projectId, productId: product.id, record: { id: refund.id, url: `${ORIGIN}/app/p/launch-docs/stale/${refund.id}` } });
    check(cleared.status === 200 && cleared.body?.data?.moved === true, `stale.cleared: ${JSON.stringify(cleared)}`);
    await page.reload();
    await settle();
    await activity.getByText(/moved it from Todo to Done: the doc is true again/).waitFor();
    const issue = await rpc('query', 'issues:get', { issueId });
    check(issue.issue.status === 'done', `issue status: ${issue.issue.status}`);
    const lines = await rpc('query', 'issues:activity', { issueId, paginationOpts: { numItems: 20, cursor: null } });
    check(lines.page.filter((l) => l.entry.source?.name === "what's true?").length === 2, 'the activity does not carry the source twice');
    await activity.scrollIntoViewIfNeeded();
    await look('issue-activity');

    // 6. The empty states: nothing stale, nothing due. Protection not required, and a doc what's true? could not read.
    refund.status = 'cleared';
    standin.records = [];
    standin.docs = standin.docs.map((d) => ({ ...d, due: null }));
    Object.assign(product, { enforced: false, indexError: 'docs/legal/terms.md: the front matter has no tier' });
    await page.goto(url(route));
    await settle();
    await main.getByText('No doc is stale.', { exact: false }).waitFor();
    await main.getByText('Nothing is due for review in the next 30 days.').waitFor();
    await main.getByText("Branch protection does not require the what's true? check yet", { exact: false }).waitFor();
    await main.getByText("what's true? could not read the docs: docs/legal/terms.md", { exact: false }).waitFor();
    await noOverflow('empty');
    await look('empty');

    // 7. what's true? no longer accepts the token: the page says so and offers to try again.
    standin.refuseCommands = { status: 401, code: 'unauthorized', message: 'Invalid or revoked token.' };
    await page.goto(url(route));
    await settle();
    await main.getByText("what's true? did not answer").waitFor();
    await main.getByText("what's true? no longer accepts this project's token. An admin can enable docs again.").waitFor();
    await noOverflow('error');
    await look('error');
    standin.refuseCommands = null;
    await main.getByRole('button', { name: 'Try again' }).click();
    await main.getByText('Health by tier').waitFor();

    // 8. Unlink, on an alert dialog with Cancel focused first. The token is revoked in what's true? and the page
    // is back to not linked.
    const alert = page.getByRole('alertdialog');
    await main.getByRole('button', { name: 'Unlink docs' }).click();
    await alert.getByText('Unlink Launch?').waitFor();
    check(await alert.getByRole('button', { name: 'Cancel' }).evaluate((b) => b === document.activeElement), 'Cancel is not focused first');
    await look('unlink-confirm');
    await alert.getByRole('button', { name: 'Unlink docs' }).click();
    await main.getByText('Keep your product docs true').waitFor();
    check(!(await status()).product, 'still linked after unlink');
    check(!standin.live().some((t) => t.productId === product.id), 'the token was not revoked');

    // 9. Link with a token, for a self-hosted what's true?: a token it does not know, then a real one.
    const selfHosted = standin.addProduct('ws_studio', 'Self-hosted docs', 'self-hosted-docs', { repo: 'acme/handbook', indexedAt: Date.now() - 3 * HOUR });
    const token = standin.addToken(selfHosted.id);
    standin.docs = [{ docId: 'handbook', title: 'Handbook', tier: 'internal', status: 'published', due: day(5) }];
    await main.getByRole('button', { name: 'Link with a token' }).click();
    await dialog.getByLabel("what's true? address").fill(ORIGIN);
    await dialog.getByLabel('Product token').fill(`wt_${'0'.repeat(64)}`);
    await dialog.getByRole('button', { name: 'Link docs' }).click();
    await dialog.getByText("what's true? did not accept this token.", { exact: false }).waitFor();
    await noOverflow('token rejected');
    await look('token-rejected');
    await dialog.getByLabel('Product token').fill(token);
    await dialog.getByRole('button', { name: 'Link docs' }).click();
    await dialog.waitFor({ state: 'hidden' });
    await main.getByText('Self-hosted docs').first().waitFor();
    await main.getByText('Handbook', { exact: true }).waitFor();
    const manual = await status();
    check(manual.product?.slug === 'self-hosted-docs' && !manual.product.provisioned, `status after manual link: ${JSON.stringify(manual)}`);
    await look('linked-by-token');

    // Leave nothing linked.
    await rpc('action', 'whatsTrue:unlink', { projectId });
    check(!standin.live().some((t) => t.productId === selfHosted.id), 'the pasted token was not revoked on unlink');
    console.error(JSON.stringify({ calls: standin.calls.map((c) => `${c.command ?? c.path} ${c.status}`) }));
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
};
