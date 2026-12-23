/* What every screen test gets: the running instance (its address, seeded ids and routes), its /api as Verify Owner
   or as a second person, and a page that fails the test on any console or page error. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test as base, expect, type Page, type TestInfo } from '@playwright/test';

const here = path.dirname(fileURLToPath(import.meta.url));
const hub = path.resolve(here, '../..');
const stateFile = path.resolve(hub, '../.verify/state.json');

type Ids = {
  workspaceId: string;
  projectId: string;
  channelId: string;
  issueId: string;
  issueKey: string;
  docId: string;
  boardId: string;
};
type Routes = Record<
  | 'inbox'
  | 'project'
  | 'issues'
  | 'chat'
  | 'knowledge'
  | 'doc'
  | 'boards'
  | 'board'
  | 'agents'
  | 'history'
  | 'settings',
  string
>;
type Rpc = (kind: 'query' | 'mutation' | 'action', fn: string, args?: Record<string, unknown>) => Promise<any>;

export type App = {
  url: (route: string) => string;
  ids: Ids;
  routes: Routes;
  /** /api as Verify Owner, the person the browser is signed in as. */
  rpc: Rpc;
  /** A second person (`dev:<name>`), past the Terms and a member of the seeded workspace, with their own /api. */
  person: (name: string) => Promise<{ rpc: Rpc; memberId: string }>;
  /** Someone nobody has let in anywhere, past the Terms: their address, their own /api, and a browser of their own.
   *  With `known: false` the server has not met them either, so they have no account and have agreed to nothing. */
  newcomer: (who?: { known?: boolean }) => Promise<{ email: string; rpc: Rpc; page: Page }>;
  /** A short mark that makes what a test writes its own, so the suite runs again on the same instance. */
  stamp: string;
};

function termsVersion() {
  const m = fs.readFileSync(path.join(hub, 'shared/legal.ts'), 'utf8').match(/TERMS_VERSION = (\d+)/);
  if (!m) throw new Error('TERMS_VERSION not found in hub/shared/legal.ts');
  return Number(m[1]);
}

function caller(base: string, token: string): Rpc {
  return async (kind, fn, args = {}) => {
    const res = await fetch(`${base}/api/rpc`, {
      method: 'POST',
      // A fresh connection each time, as atlas-verify.mjs does: a reused socket the server closed fails the call.
      headers: { 'content-type': 'application/json', 'authorization': `Bearer ${token}`, 'connection': 'close' },
      body: JSON.stringify({ calls: [{ kind, path: fn, args }] }),
    });
    if (!res.ok) throw new Error(`${fn}: HTTP ${res.status}`);
    const [r] = (await res.json()).results;
    if (r.status !== 'success') throw new Error(`${fn}: ${r.errorMessage}`);
    return r.value;
  };
}

/** Waits for the app to settle after a navigation: no network for a moment, and no "Loading…" or "Opening…". */
export async function settle(page: Page) {
  await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => {});
  await page
    .getByText(/^(Loading|Opening)\b.*…$/)
    .first()
    .waitFor({ state: 'hidden', timeout: 15_000 });
}

/** A screenshot on the test's report, and in SCREENS_SHOTS (a folder) when that is set. */
export async function shot(page: Page, testInfo: TestInfo, name: string) {
  const body = await page.screenshot();
  await testInfo.attach(name, { body, contentType: 'image/png' });
  const dir = process.env.SCREENS_SHOTS;
  if (dir) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${name}.png`), body);
  }
}

/** Console and page errors, as the verify skill's dogfood journey counts them. */
function watch(page: Page, errors: string[]) {
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => {
    // What Chromium says of each request while a test has taken the network away.
    if (m.type() === 'error' && !m.text().includes('ERR_INTERNET_DISCONNECTED')) errors.push(m.text());
  });
  return page;
}
const NO_ERRORS = 'the browser reported console or page errors';

export const test = base.extend<{ app: App }>({
  app: async ({ browser }, use) => {
    if (!fs.existsSync(stateFile)) throw new Error('no verify instance: run the suite with npm run test:screens');
    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    const rpc = caller(state.url, 'dev');
    const known = async (name: string) => {
      if (!/^[a-z]{1,20}$/.test(name)) throw new Error('person(name): lower case letters only');
      const theirs = caller(state.url, `dev:${name}`);
      await theirs('mutation', 'users:ensure', { name: name[0].toUpperCase() + name.slice(1) });
      await theirs('mutation', 'users:acceptTerms', { version: termsVersion() });
      return theirs;
    };
    const errors: string[] = [];
    const theirPages: Page[] = [];
    const newcomer = async ({ known: met = true } = {}) => {
      const name = Array.from({ length: 12 }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join('');
      const theirs = met ? await known(name) : caller(state.url, `dev:${name}`);
      const context = await browser.newContext();
      // Who this browser is signed in as (hub/verify/authkit.tsx).
      await context.addInitScript((as) => sessionStorage.setItem('atlas.verify.as', as), name);
      const page = watch(await context.newPage(), errors);
      theirPages.push(page);
      return { email: `${name}@atlas.test`, rpc: theirs, page };
    };
    const person = async (name: string) => {
      const theirs = await known(name);
      const { workspaceId } = state.ids as Ids;
      const named = (await rpc('query', 'members:list', { workspaceId })) as {
        member: { _id: string; userId?: string; name: string };
      }[];
      const me = await theirs('query', 'users:me');
      let member = named.find((m) => m.member.userId === me?._id);
      if (!member) {
        const { display } = await rpc('mutation', 'rooms:createCode', { workspaceId });
        await theirs('mutation', 'rooms:enter', { code: display });
        member = ((await rpc('query', 'members:list', { workspaceId })) as typeof named).find(
          (m) => m.member.userId === me?._id,
        );
      }
      if (!member) throw new Error(`${name} did not join the workspace`);
      return { rpc: theirs, memberId: member.member._id };
    };
    await use({
      url: (route) => new URL(route, state.url).href,
      ids: state.ids,
      routes: state.routes,
      rpc,
      person,
      newcomer,
      stamp: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`,
    });
    await Promise.all(theirPages.map((page) => page.context().close()));
    expect(errors, NO_ERRORS).toEqual([]);
  },
  page: async ({ page }, use) => {
    const errors: string[] = [];
    await use(watch(page, errors));
    expect(errors, NO_ERRORS).toEqual([]);
  },
});

export { expect };
