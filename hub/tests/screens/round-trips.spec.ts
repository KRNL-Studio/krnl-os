import type { Locator, Page, Request, Route } from '@playwright/test';
import { expect, test, type App } from './app';

/* How many answers a person waits for, one after another. Far from the server each is a third of a second, so this number is how fast
   the app feels there. The page gets as many answers as the test allows and everything else it asks for is held, so a page that now asks
   for something only when something else has been answered never shows its words here. Ask for it with the rest, in src/lib/opens.ts.
   Nothing here counts seconds, which only say how busy the runner is. */

/** Puts the server far away: from `hold` to `letGo` nothing under `what` is answered but what `shows` allows. */
async function far(page: Page, what = '/api/') {
  let holding = true;
  let held: Route[] = [];
  /** What is on its way: all but what is held. */
  const busy = new Set<Request>();
  const start = (request: Request) => {
    // Nobody waits any more for what the page before asked for.
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) busy.clear();
    busy.add(request);
  };
  const end = (request: Request) => void busy.delete(request);
  page.on('request', start).on('requestfinished', end).on('requestfailed', end);
  await page.route(
    (url) => url.pathname.startsWith(what),
    (route) => {
      // A page still on its way can be asked nothing, so the page itself is never held.
      if (!holding || route.request().isNavigationRequest()) return route.continue();
      busy.delete(route.request());
      held.push(route);
    },
  );
  const answer = async () => {
    const now = held;
    held = [];
    await Promise.all(now.map((route) => (busy.add(route.request()), route.continue())));
  };
  /** The page has had a moment three times over, and has asked for nothing more. */
  const calm = async () => {
    for (let quiet = 0, before = -1; quiet < 3; quiet = before === held.length && !busy.size ? quiet + 1 : 0) {
      before = held.length;
      await page.evaluate(
        () =>
          new Promise<unknown>((done) => {
            // No moment comes while the page waits for the script in its head.
            if (document.readyState === 'loading') setTimeout(done);
            else requestIdleCallback(done);
          }),
      );
    }
  };
  /** The words show after this many answers at most. All it can ask for without one goes in the first, and so on. */
  const shows = async (words: Locator, waits: number) => {
    for (let n = 0; n < waits; n++) {
      await expect.poll(async () => (await calm(), held.length > 0 || (await words.isVisible())), 'the page asks for something').toBe(true);
      await answer();
    }
    const left = () => held.map((r) => r.request().postData() ?? r.request().url()).join('\n');
    await expect(words, `shown after ${waits} answers`).toBeVisible().catch((e: Error) => {
      throw new Error(`${e.message}\n\nIt still waits for:\n${left()}`);
    });
  };
  return {
    shows,
    hold: () => void (holding = true),
    letGo: async () => {
      holding = false;
      await answer();
    },
  };
}

const main = (page: Page) => page.getByRole('main');
const heading = (page: Page, name: RegExp | string) => main(page).getByRole('heading', { level: 1, name });
const open = async (page: Page, app: App, route: string) => {
  // By way of a file, so that nothing the page before asks for last is taken for this one's.
  await page.goto(app.url('/favicon.svg'));
  await page.goto(app.url(route), { waitUntil: 'commit' });
};

/** Someone with a workspace of their own: what other tests make changes what a list shows first. */
async function fair(app: App) {
  const { rpc, page } = await app.newcomer();
  const workspaceId = await rpc('mutation', 'workspaces:create', { name: 'Fair' });
  const projectId = await rpc('mutation', 'projects:create', { workspaceId, name: 'Stands' });
  const { me } = await rpc('query', 'workspaces:get', { workspaceId });
  const issue = await rpc('mutation', 'issues:create', {
    projectId,
    title: 'Call the printer',
    description: '## Done when\n\n- The proofs are here',
    assigneeId: me._id,
  });
  await rpc('mutation', 'issues:comment', { issueId: issue.id, body: 'They open at nine.' });
  const doc = await rpc('mutation', 'docs:create', { workspaceId, projectId, title: 'Price list' });
  const board = await rpc('mutation', 'boards:create', { workspaceId, projectId, name: 'Hall' });
  const channel = await rpc('mutation', 'channels:create', { workspaceId, projectId, name: 'gate' });
  await rpc('mutation', 'messages:send', { channelId: channel, body: 'The gate opens at nine.' });
  const base = `/w/${workspaceId}`;
  return { page, base, project: `${base}/p/${projectId}`, issue: issue.id as string, doc, board, channel };
}
type Fair = Awaited<ReturnType<typeof fair>>;

const theDay = (page: Page) => main(page).getByRole('button', { name: 'The day before' });
const PAGES: [string, (f: Fair) => string, (page: Page) => Locator][] = [
  ['Today', (f) => `${f.base}/today`, theDay],
  ['the Inbox', (f) => `${f.base}/inbox`, (page) => heading(page, /needs? you/)],
  ['a project', (f) => f.project, (page) => main(page).getByText('Price list').first()],
  ['issues', (f) => `${f.project}/issues`, (page) => main(page).getByText('Call the printer')],
  ['an issue', (f) => `${f.project}/issues/${f.issue}`, (page) => page.getByText('They open at nine.')],
  ['a channel', (f) => `${f.project}/chat/${f.channel}`, (page) => main(page).getByText('The gate opens at nine.')],
  ['Docs', (f) => `${f.base}/docs`, (page) => main(page).getByText('Price list').first()],
  ['a doc', (f) => `${f.project}/docs/${f.doc}`, (page) => main(page).locator('.bn-editor')],
  ['a canvas', (f) => `${f.project}/boards/${f.board}`, (page) => page.frameLocator('main iframe').getByRole('button', { name: 'Add a note' })],
  ['Your AIs', (f) => `${f.base}/agents`, (page) => main(page).getByText('No AIs connected yet.')],
  ['Settings', (f) => `${f.base}/settings`, (page) => main(page).getByText('Your name').first()],
];
for (const [name, route, words] of PAGES)
  test(`${name} opens with one wait`, async ({ app }) => {
    const f = await fair(app);
    const server = await far(f.page);
    await open(f.page, app, route(f));
    await server.shows(words(f.page), 1);
    await server.letGo();
  });

test('the first page ever waits for the files it starts with, then for the rest and its answers together', async ({ app }) => {
  test.skip(!process.env.SCREENS_BUILT, 'only a build has its files in one piece');
  const { page, base } = await fair(app);
  const server = await far(page, '/assets/');
  await open(page, app, `${base}/today`);
  await server.shows(theDay(page), 2);
  await server.letGo();
});

test('the places in the sidebar are there at once, and what they lead to is one wait', async ({ app }) => {
  const { page, base } = await fair(app);
  const server = await far(page);
  await server.letGo();
  const warm = page.waitForResponse((r) => !!r.request().postData()?.includes('library:page'));
  await open(page, app, `${base}/today`);
  await (await warm).finished();
  const go = async (act: Locator | (() => Promise<unknown>), words: Locator, waits = 0) => {
    server.hold();
    await (typeof act === 'function' ? act() : act.click());
    await server.shows(words, waits);
    await server.letGo();
  };

  const link = (to: string | RegExp) => page.getByRole('navigation', { name: 'Workspace navigation' }).getByRole('link', { name: to }).first();
  await go(link('Inbox'), heading(page, /needs? you/));
  await go(link('Issues'), main(page).getByText('Call the printer'));
  await go(link('Docs'), main(page).getByText('Price list').first());
  await go(link('Chat'), page.getByRole('textbox', { name: /^Message #/ }));
  await go(link('Your AIs'), main(page).getByText('No AIs connected yet.'));
  await go(link(/^Today/), theDay(page));

  // Opened somewhere else, Today is asked for as the pointer comes near.
  await open(page, app, `${base}/agents`);
  await expect(main(page).getByText('No AIs connected yet.')).toBeVisible();
  await go(link(/^Today/), theDay(page), 1);

  const tab = (to: string) => page.getByRole('navigation', { name: 'Stands pages' }).getByRole('link', { name: to });
  const said = main(page).getByText('The gate opens at nine.');
  await go(link('Stands'), main(page).getByText('Price list').first(), 1);
  await go(tab('Issues'), main(page).getByRole('group', { name: 'Issues', exact: true }).getByText('Call the printer'));
  await go(main(page).getByRole('link', { name: 'Call the printer' }), page.getByText('They open at nine.'), 1);
  await go(tab('Chat'), page.getByRole('textbox', { name: 'Message Stands' }), 1);
  await go(page.getByRole('gridcell', { name: /^gate / }), said, 1);
  await go(() => page.goBack({ waitUntil: 'commit' }), main(page).getByText('No messages yet'));
  await go(() => page.goForward({ waitUntil: 'commit' }), said);
});

test("a person's own change shows before anything has answered", async ({ app }) => {
  const { page, project, issue } = await fair(app);
  const server = await far(page);
  await server.letGo();
  const now = async (press: Locator, words: Locator, key?: string) => {
    await expect(press).toBeVisible();
    await expect(words).toBeHidden();
    server.hold();
    await (key ? press.press(key) : press.click());
    await server.shows(words, 0);
    await server.letGo();
  };

  await open(page, app, `${project}/issues`);
  await main(page).getByRole('button', { name: 'New issue', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'New issue' });
  await dialog.getByPlaceholder('Issue title').fill('Hang the banners');
  await now(dialog.getByRole('button', { name: /^Create issue/ }), main(page).getByText('Hang the banners'));

  await open(page, app, `${project}/issues/${issue}`);
  const sheet = page.getByRole('region', { name: 'Issue', exact: true });
  const tick = { name: 'Done: The proofs are here' };
  await now(sheet.getByRole('checkbox', tick), sheet.getByRole('checkbox', { ...tick, checked: true }));
  await sheet.getByRole('button', { name: /^Status: .*Change status$/ }).click();
  await now(page.getByRole('menuitem', { name: /^In review/ }), sheet.getByRole('button', { name: 'Status: In review. Change status' }));
  const comment = sheet.getByRole('textbox', { name: 'Say something, or ask an AI' });
  await comment.fill('Mind the paint.');
  await now(comment, sheet.getByRole('region', { name: 'Activity' }).getByText('Mind the paint.'), 'Enter');

  await open(page, app, `${project}/chat`);
  const message = page.getByRole('textbox', { name: /^Message / });
  await message.fill('The door is blue.');
  await now(message, main(page).getByRole('article').getByText('The door is blue.'), 'Enter');
});
