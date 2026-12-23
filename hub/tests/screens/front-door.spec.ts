import { expect, settle, shot, test } from './app';
import type { Page } from '@playwright/test';

const asks = (page: Page, question: string) =>
  expect(page.getByRole('heading', { level: 1, name: question })).toBeVisible();

/** The project's name on its cover. */
const launch = (page: Page) => page.getByRole('banner').getByRole('heading', { level: 1, name: 'Launch' });

/** The name of a page with one large field, typed over whatever is in it. */
async function answer(page: Page, question: string, words: string) {
  await asks(page, question);
  await expect(page.getByLabel(question)).toBeFocused();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type(words);
  await page.keyboard.press('Enter');
}

test('first run is three questions by keyboard, comes back to the same one, and opens what was made', async ({
  app,
}, testInfo) => {
  const { page, rpc } = await app.newcomer();
  await page.goto(app.url('/signin'));
  await answer(page, 'What should we call you?', 'Maya');
  await asks(page, 'What are you working on?');
  // The tab closes and opens again.
  await page.goto(app.url('/signin'));
  await asks(page, 'What are you working on?');
  await shot(page, testInfo, 'first-run');
  await answer(page, 'What are you working on?', 'Harbour');

  await asks(page, 'Bring your AIs.');
  // None has signed in, so none is said to be here.
  await expect(page.getByText('Connect', { exact: true }).first()).toBeVisible();
  await expect(page.getByText('Here', { exact: true })).toHaveCount(0);
  await shot(page, testInfo, 'first-run-ais');
  await page.getByRole('button', { name: 'Do this later' }).press('Enter');

  await expect(page).toHaveURL(/\/w\/[^/]+\/today$/);
  await expect(page.getByRole('list', { name: 'To start with' })).toBeVisible();
  await shot(page, testInfo, 'first-day');
  expect((await rpc('query', 'users:me')).name).toBe('Maya');
  const [only, ...more] = await rpc('query', 'workspaces:mine');
  expect(more).toEqual([]);
  const { projects } = await rpc('query', 'workspaces:get', { workspaceId: only._id });
  expect(projects.map((p: { project: { name: string } }) => p.project.name)).toEqual(['Harbour']);
});

test('someone the server has never met gets in, though the app asks who they are before their account is made', async ({
  app,
}) => {
  const { page } = await app.newcomer({ known: false });
  // The server's cookie, or whoever used this browser before, says there is a session.
  await page.addInitScript(() => localStorage.setItem('atlas.session', '1'));
  let answered = () => {};
  const asked = new Promise<void>((done) => (answered = done));
  await page.route('**/api/rpc', async (route) => {
    const body = route.request().postData() ?? '';
    if (body.includes('users:ensure')) await asked;
    await route.fulfill({ response: await route.fetch() });
    if (body.includes('users:me')) answered();
  });
  await page.goto(app.url('/signin'));
  await asks(page, 'What should we call you?');
});

test('the first day sends you to About me, and that goes from the list once a line is written', async ({
  app,
}, testInfo) => {
  const { page, rpc } = await app.newcomer();
  const workspaceId = await rpc('mutation', 'workspaces:create', { name: 'Harbour' });
  await rpc('mutation', 'projects:create', { workspaceId, name: 'Harbour' });
  await page.goto(app.url(`/w/${workspaceId}/today`));
  const list = page.getByRole('list', { name: 'To start with' });
  await list.getByRole('group', { name: 'Tell your AIs about you' }).getByText('Write it').click();
  await expect(page).toHaveURL(new RegExp(`/w/${workspaceId}/about$`));
  await expect(page.getByLabel('A new line')).toBeFocused();
  for (const line of ['I run a small bakery', 'I work mornings']) {
    await page.keyboard.type(line);
    await page.keyboard.press('Enter');
  }
  await expect(page.getByLabel('Line 2', { exact: true })).toHaveValue('I work mornings');
  await shot(page, testInfo, 'about-you');
  await page.goBack();
  await expect(list).toBeVisible();
  await expect(list.getByText('Tell your AIs about you')).toBeHidden();
  const { lines } = await rpc('query', 'aboutMe:get');
  expect(lines.map((line: { text: string }) => line.text)).toEqual(['I run a small bakery', 'I work mornings']);
});

test('New project takes a name and Return, and opens at once', async ({ app }, testInfo) => {
  const { page, rpc } = await app.newcomer();
  const workspaceId = await rpc('mutation', 'workspaces:create', { name: 'Harbour' });
  await page.goto(app.url(`/w/${workspaceId}/projects/new`));
  await expect(page.getByLabel('New project')).toBeFocused();
  await page.keyboard.type('Quarry plan');
  await expect(page.getByLabel('Issue key')).toHaveValue('QP');
  await expect(page.getByText('Everyone in Harbour can see this project.')).toBeVisible();
  await shot(page, testInfo, 'project-new');
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(new RegExp(`/w/${workspaceId}/p/[^/]+$`));
  await expect(page.getByRole('banner').getByRole('heading', { level: 1, name: 'Quarry plan' })).toBeVisible();
  const { projects } = await rpc('query', 'workspaces:get', { workspaceId });
  expect(projects.map((p: { project: { key: string } }) => p.project.key)).toEqual(['QP']);
});

test('every project has its poster, past the ones the first screen has room for', async ({ app }) => {
  const { page, rpc } = await app.newcomer();
  const workspaceId = await rpc('mutation', 'workspaces:create', { name: 'Harbour' });
  const names = Array.from({ length: 20 }, (_, i) => `Pier ${i + 1}`);
  for (const name of names) await rpc('mutation', 'projects:create', { workspaceId, name });
  await page.goto(app.url(`/w/${workspaceId}/projects`));
  const posters = page.getByRole('region', { name: 'Harbour' }).getByRole('listitem');
  await expect(posters).toHaveCount(names.length);
  await posters.last().scrollIntoViewIfNeeded();
  await expect(posters.last().locator('img')).toBeVisible();
});

test('one project is shared with someone new, who lands in it, and leaves it when sharing stops', async ({
  page,
  app,
}, testInfo) => {
  const { projectId, workspaceId } = app.ids;
  const { email, page: theirs, rpc } = await app.newcomer();
  await page.goto(app.url(app.routes.project));
  await settle(page);
  await page.getByRole('button', { name: /^Share/ }).click();
  const share = page.getByRole('dialog', { name: 'Share Launch' });
  await share.getByLabel('Name or email').fill(email);
  await share.getByLabel('Name or email').press('Enter');
  await expect(share.getByText(`Send ${email} this link.`)).toBeVisible();
  await shot(page, testInfo, 'share-invited');
  const { invitations } = await app.rpc('query', 'sharing:project', { projectId });
  const { path } = invitations.find((i: { email?: string }) => i.email === email);

  // They are not asked what they are working on: they were asked in to something.
  const name = `Bea ${app.stamp}`;
  await theirs.goto(app.url(path));
  await answer(theirs, 'What should we call you?', name);
  await asks(theirs, 'Bring your AIs.');
  await expect(theirs.getByText('2 of 2')).toBeVisible();
  await theirs.getByRole('button', { name: 'Do this later' }).click();
  await expect(theirs).toHaveURL(app.url(app.routes.project));
  await expect(launch(theirs)).toBeVisible();
  const inside = await rpc('query', 'workspaces:get', { workspaceId });
  expect(inside.projects.map((p: { project: { _id: string } }) => p.project._id)).toEqual([projectId]);

  // The owner's window has them by now, and says what goes before it goes.
  const person = share.getByRole('listitem').filter({ hasText: 'Guest' }).last();
  const levelOf = async () =>
    (await app.rpc('query', 'sharing:project', { projectId })).people.find((p: { email?: string }) => p.email === email)
      ?.level;
  await person.getByRole('button', { name: /: Can view$/ }).click();
  await page.getByRole('menuitemradio', { name: 'Can edit' }).click();
  await expect.poll(levelOf).toBe('edit');
  await person.getByRole('button', { name: /: Can edit$/ }).click();
  await page.getByRole('menuitem', { name: 'Stop sharing' }).click();
  const ask = page.getByRole('alertdialog');
  await expect(ask).toContainText('They lose this project now.');
  await shot(page, testInfo, 'share-stop');
  await ask.getByRole('button', { name: 'Stop sharing' }).click();
  await expect.poll(levelOf).toBeUndefined();
  await expect(launch(theirs)).toBeHidden();
});

test.describe('a phone on its side', () => {
  test.use({ hasTouch: true, viewport: { width: 844, height: 390 } });
  test('shows the question, the answer and the way on together, beside the print', async ({ app }) => {
    const { page } = await app.newcomer();
    await page.goto(app.url('/signin'));
    await asks(page, 'What should we call you?');
    for (const part of [
      page.getByRole('heading', { level: 1 }),
      page.getByLabel('What should we call you?'),
      page.getByRole('button', { name: 'Next' }),
      page.getByRole('radio', { name: /Quiet/ }),
    ]) {
      await expect(part).toBeInViewport({ ratio: 1 });
      const box = (await part.boundingBox())!;
      expect(box.x + box.width).toBeLessThanOrEqual(844 * 0.56);
    }
  });
});

test('what an AI asks for is read at one glance: its question is at the size of a form, and the answer is on the first screen', async ({
  app,
  page,
}, testInfo) => {
  const redirect = 'http://127.0.0.1:45678/callback';
  const made = await fetch(app.url('/api/mcp/register'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'Claude', redirect_uris: [redirect] }),
  });
  const { client_id } = await made.json();
  const asked = { client_id, redirect_uri: redirect, resource: app.url('/api/mcp'), code_challenge: 'x'.repeat(43), code_challenge_method: 'S256', response_type: 'code', scope: 'read write' };
  await page.goto(app.url('/connect/mcp?' + new URLSearchParams(asked)));
  const question = page.getByRole('heading', { level: 1, name: /^Give .+ access to/ });
  await settle(page);
  expect(await question.evaluate((h1) => parseFloat(getComputedStyle(h1).fontSize))).toBeLessThanOrEqual(42);
  await expect(page.getByRole('button', { name: /^Allow/ })).toBeInViewport({ ratio: 1 });
  await shot(page, testInfo, 'connect-an-ai');
});

for (const plan of ['solo', 'team']) {
  test.describe(`direct links on KRNL Cloud ${plan}`, () => {
    test.use({ viewport: { width: plan === 'solo' ? 390 : 1440, height: 900 }, hasTouch: plan === 'solo' });
    test('create and join explain where to go before any form or automatic join', async ({ page, app }, testInfo) => {
      const refused: string[] = [];
      await page.route('**/api/rpc', async (route) => {
        const { calls } = route.request().postDataJSON();
        for (const { path } of calls) {
          if (path === 'rooms:enter' || path === 'workspaces:create') refused.push(path);
        }
        const response = await route.fetch();
        const body = await response.json();
        for (const [i, call] of calls.entries()) {
          if (call.path === 'workspaces:get' && body.results[i].value) body.results[i].value.cloudPlan = plan;
        }
        await route.fulfill({ response, json: body });
      });
      // Only KRNL Cloud has the list of a person's spaces, and a Cloud workspace asks for it.
      await page.route('**/api/spaces', (route) => route.fulfill({ json: { spaces: [] } }));
      await page.goto(app.url('/welcome'));
      await expect(page.getByText('Create your next workspace on the KRNL Cloud dashboard.')).toBeVisible();
      await expect(page.locator('form')).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Open KRNL Cloud' })).toBeVisible();
      for (const path of ['/join', '/join/ZZZZ2222']) {
        await page.goto(app.url(path));
        await expect(page.getByText(/Open the link in your invitation/)).toBeVisible();
        await expect(page.getByLabel('Invite code')).toHaveCount(0);
      }
      await shot(page, testInfo, 'cloud-invite-' + plan);
      await page.getByRole('link', { name: /^Back to / }).click();
      await expect(page).toHaveURL(/\/today$/);
      expect(refused).toEqual([]);
      // Leave the page before the stand-in goes, or an answer still on its way fails the test.
      await page.goto('about:blank');
      await page.unrouteAll({ behavior: 'ignoreErrors' });
    });
  });
}
