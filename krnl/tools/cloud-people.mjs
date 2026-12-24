// Run by the ignored team_browser test through the verify skill. The browser sees
// separate HTTPS origins. The only upstreams are the two loopback test listeners.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { once } from 'node:events';

const dashboard = 'https://app.krnlcloud.test';
const tenant = 'https://alpha.krnlcloud.test';
const host = '127.0.0.1';

function port(address) {
  assert.match(address, /^127\.0\.0\.1:\d+$/);
  return Number(address.split(':')[1]);
}

export async function proxy({ dashboardOnly = false } = {}) {
  const gateway = port(process.env.TEST_GATEWAY);
  const provider = dashboardOnly ? null : port(process.env.TEST_AUTH);
  const pem = execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=*.krnlcloud.test',
      '-keyout',
      '-',
      '-out',
      '-',
    ],
    { stdio: ['ignore', 'pipe', 'ignore'] },
  );
  const server = https.createServer({ key: pem, cert: pem }, async (req, res) => {
    const url = new URL(req.url, 'https://' + req.headers.host);
    if (dashboardOnly && url.origin !== dashboard) return res.writeHead(404).end();
    if (url.host === 'api.workos.com') {
      res.writeHead(302, { location: 'https://fixture.authkit.app/sign-in' + url.search }).end();
    } else if (url.host === 'fixture.authkit.app') {
      if (!url.searchParams.has('user')) {
        const params = ['state', 'code_challenge']
          .map((k) => {
            const v = url.searchParams.get(k);
            assert.match(v, /^[A-Za-z0-9_-]+$/);
            return `<input type="hidden" name="${k}" value="${v}">`;
          })
          .join('');
        res
          .writeHead(200, { 'content-type': 'text/html' })
          .end(`<form>${params}<label>Email <input name="user" type="email"></label><button>Sign in</button></form>`);
      } else {
        const name = url.searchParams.get('user').split('@')[0];
        assert.match(name, /^(alice|member|guest|rae)$/);
        const answer = await fetch(`http://${host}:${provider}/authorize/user_${name}${url.search}`);
        const location = await answer.text();
        assert.ok(location.startsWith(dashboard + '/auth/callback?'));
        res.writeHead(302, { location }).end();
      }
    } else if ([dashboard, tenant].includes(url.origin)) {
      const upstream = http.request(
        { hostname: host, port: gateway, method: req.method, path: req.url, headers: req.headers },
        (reply) => {
          res.writeHead(reply.statusCode, reply.headers);
          reply.pipe(res);
        },
      );
      upstream.on('error', () => res.destroy());
      res.on('close', () => upstream.destroy());
      req.pipe(upstream);
    } else res.writeHead(404).end();
  });
  server.on('upgrade', (req, socket, head) => {
    if (dashboardOnly || req.headers.host !== 'alpha.krnlcloud.test') return socket.destroy();
    const upstream = net.connect(gateway, host, () => {
      upstream.write(
        `GET ${req.url} HTTP/1.1\r\n` +
          Object.entries(req.headers)
            .map(([k, v]) => `${k}: ${v}\r\n`)
            .join('') +
          '\r\n',
      );
      upstream.write(head);
      socket.pipe(upstream).pipe(socket);
    });
    // A page that closes must not leave its live connection open, or the walk never ends.
    socket.on('error', () => {}).on('close', () => upstream.destroy());
    upstream.on('error', () => socket.destroy());
  });
  const tunnel = http.createServer((_, res) => res.writeHead(404).end());
  tunnel.on('connect', (req, socket) => {
    if (
      !['api.workos.com:443', 'fixture.authkit.app:443', 'app.krnlcloud.test:443', 'alpha.krnlcloud.test:443'].includes(
        req.url,
      )
    )
      return socket.destroy();
    socket.write('HTTP/1.1 200 OK\r\n\r\n');
    server.emit('connection', socket);
  });
  tunnel.listen(0, host);
  await once(tunnel, 'listening');
  return tunnel;
}

export default async function journey({ page, shot }) {
  const tunnel = await proxy();
  const browser = page.context().browser();
  const contexts = [];
  const errors = [];
  const people = {};
  const askingForProof = new Set();
  const stable = async (tab) =>
    tab.evaluate(async () => {
      const finite = document.getAnimations().filter((a) => a.effect?.getTiming().iterations !== Infinity);
      await Promise.allSettled(finite.map((a) => a.finished));
    });
  const views = async (name, tab, focus) => {
    const cloud = new URL(tab.url()).origin === dashboard;
    if (cloud) {
      await tab.locator('.brand').waitFor();
      await tab.evaluate(() => document.fonts.ready);
      assert.ok(await tab.evaluate(() => [...document.fonts].some((font) => font.status === 'loaded')), name + ' has its own font');
    }
    for (const width of [390, 1280]) {
      await tab.setViewportSize({ width, height: width === 390 ? 844 : 860 });
      if (name === 'team-people') await tab.getByLabel('Role of member@example.test').waitFor();
      if (focus) await focus.scrollIntoViewIfNeeded();
      await tab.evaluate(() => document.fonts.ready);
      await stable(tab);
      assert.equal(await tab.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, name);
      await shot(name + '-' + width, tab);
    }
  };
  // The projects in the rail, and the only one in it.
  const projects = (tab) => tab.getByRole('navigation', { name: 'Workspace navigation' }).locator('a[href*="/p/"]');
  const onlyProject = async (tab, name) => {
    await projects(tab).filter({ hasText: name }).waitFor();
    assert.equal(await projects(tab).count(), 1);
  };
  const signIn = async (name, url) => {
    const context = await browser.newContext({
      proxy: { server: `http://${host}:${tunnel.address().port}` },
      ignoreHTTPSErrors: true,
      colorScheme: 'dark',
      viewport: { width: 1280, height: 860 },
    });
    contexts.push(context);
    const tab = await context.newPage();
    tab.on('pageerror', () => errors.push('page error'));
    tab.on('console', (m) => {
      if (m.type() !== 'error') return;
      const path = new URL(m.location().url || '/', tenant).pathname;
      if (askingForProof.has(tab) && path === '/api/cloud/people' && /status of 403\b/.test(m.text())) return;
      // A departing person may still send presence with a retired pass.
      if (path === '/realtime/v1/api/broadcast' && /status of (401|503)\b/.test(m.text())) return;
      errors.push([name, path, m.text().split('?')[0].slice(0, 110)]);
    });
    if (name === 'alice') {
      for (const [fragment, heading, description] of [
        ['team-short', 'Team invitation', 'invitation link'],
        ['short', 'KRNL Cloud sign-up', 'sign-up link'],
      ]) {
        const link = await context.newPage();
        await link.goto(dashboard + '/invite#' + fragment);
        assert.equal(await link.locator('h1').innerText(), heading + '.');
        assert.equal(await link.getByRole('status').innerText(), 'Open the full ' + description + ' to continue.');
        assert.equal(link.url(), dashboard + '/invite');
        await views(fragment === 'short' ? 'signup-link' : 'team-link', link);
        await link.close();
      }
    }
    await tab.goto(url);
    if (name === 'alice') {
      await tab.getByRole('link', { name: 'Start with Team' }).click();
    }
    await tab.getByLabel('Email').fill(name + '@example.test');
    await tab.getByRole('button', { name: 'Sign in', exact: true }).click();
    if (name === 'alice' || url === dashboard + '/login') {
      await tab.getByRole('link', { name: 'Open workspace' }).click();
    }
    // Someone let in for the first time agrees to the terms, then is asked their name and about their AIs.
    const agree = tab.getByRole('button', { name: 'I agree' });
    const next = tab.getByRole('button', { name: 'Next', exact: true });
    const inside = next.or(tab.getByRole('navigation', { name: 'Workspace navigation' }));
    await agree.or(inside).waitFor();
    if (await agree.isVisible()) await agree.click();
    await inside.waitFor();
    if (await next.isVisible()) {
      if (name === 'member') await views('first-run', tab);
      await next.click();
      await tab.getByRole('button', { name: 'Do this later' }).click();
    }
    await tab.waitForURL(tenant + '/w/**');
    if (name !== 'rae') {
      await tab.getByRole('button', { name: name + ' Example: account and settings', exact: true }).waitFor();
    }
    const path = new URL(tab.url()).pathname.split('/').slice(0, 3).join('/');
    await tab.goto(tenant + path + '/settings/members');
    return tab;
  };
  try {
    const owner = await signIn('alice', dashboard + '/');
    await owner.getByText(/1 of 2 seats/).waitFor();
    for (const role of ['member', 'guest']) {
      await owner.getByRole('button', { name: 'Invite', exact: true }).click();
      await owner.getByLabel('Email address', { exact: true }).fill(role + '@example.test');
      if (role === 'guest') {
        await owner.getByRole('dialog').getByText('Guest', { exact: true }).click();
        assert.ok(await owner.getByRole('button', { name: 'Send invitation' }).isDisabled());
        await owner.getByText('Invitation sent', { exact: true }).waitFor({ state: 'hidden' });
        await views('invite', owner);
        await owner.getByRole('dialog').getByText('Launch', { exact: true }).click();
      }
      await views('invite-' + role, owner);
      await owner.getByRole('button', { name: 'Send invitation' }).click();
      await owner.getByRole('button', { name: 'Revoke ' + role + '@example.test' }).waitFor();
    }
    await owner.getByRole('dialog').waitFor({ state: 'detached' });
    await views('pending-invitations', owner);
    for (const role of ['member', 'guest']) {
      const response = await fetch(`http://${host}:${port(process.env.TEST_AUTH)}/mail/${role}`);
      const link = await response.text();
      assert.ok(link.startsWith(dashboard + '/invite#team-'));
      const tab = await signIn(role, link);
      await tab.getByText('(you)', { exact: false }).first().waitFor();
      const rights = await tab.evaluate(async () => {
        const auth = await (
          await fetch('/api/auth/token', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{}',
          })
        ).json();
        const workspaceId = location.pathname.split('/')[2];
        const answer = await (
          await fetch('/api/rpc', {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: 'Bearer ' + auth.accessToken },
            body: JSON.stringify({ calls: [{ kind: 'query', path: 'workspaces:get', args: { workspaceId } }] }),
          })
        ).json();
        const { me, perms, projects } = answer.results[0].value;
        const edit = await (
          await fetch('/api/rpc', {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: 'Bearer ' + auth.accessToken },
            body: JSON.stringify({
              calls: [{ kind: 'mutation', path: 'projects:create', args: { workspaceId, name: 'Planning' } }],
            }),
          })
        ).json();
        return {
          role: me.role,
          projects: projects.map(({ project, perms }) => [project.name, perms.docs]),
          levels: Object.values(perms),
          created: edit.results[0].status === 'success',
          refused: JSON.stringify(edit.results[0]).includes('Guests cannot create projects'),
        };
      });
      assert.equal(rights.role, role);
      assert.equal(rights.created, role === 'member');
      assert.equal(rights.refused, role === 'guest');
      assert.deepEqual([...new Set(rights.levels)], [role === 'guest' ? 'none' : 'edit']);
      await views('joined-' + role, tab);
      people[role] = tab;
      if (role === 'guest') {
        assert.deepEqual(rights.projects, [['Launch', 'view']]);
        await projects(tab).and(tab.getByRole('link', { name: 'Launch', exact: true })).click();
        await tab.waitForURL(tenant + '/w/*/p/*');
        await tab.getByRole('heading', { level: 1, name: 'Launch' }).waitFor();
        await views('guest', tab);
        await tab.close();
        await owner.reload();
        const edit = owner.getByRole('button', { name: 'Projects for guest@example.test' });
        await edit.waitFor();
        await views('people', owner);
        await edit.click();
        const picker = owner.getByRole('dialog');
        await picker.getByText('Launch', { exact: true }).click();
        assert.ok(await picker.getByRole('button', { name: 'Save projects' }).isDisabled());
        await picker.getByText('Research', { exact: true }).click();
        await views('change-projects', owner);
        await picker.getByRole('button', { name: 'Save projects' }).click();
        await picker.waitFor({ state: 'detached' });
        await owner
          .locator('[data-slot="settings-row"]')
          .filter({ hasText: 'guest@example.test' })
          .getByText('Research (View)', { exact: true })
          .waitFor();
        const again = await signIn('guest', dashboard + '/login');
        people.guest = again;
        await onlyProject(again, 'Research');
        await views('guest-after-change', again);
      }
    }
    await owner.reload();
    await owner.getByLabel('Role of guest@example.test').waitFor();
    await owner.getByLabel('Email address for Rae').fill('rae@example.test');
    await owner.getByRole('button', { name: 'Invite back' }).click();
    const confirm = owner.getByRole('button', { name: 'Invite back' }).last();
    await owner.getByText('Invite Rae back?').waitFor();
    await views('invite-back', owner);
    await confirm.click();
    await owner.getByRole('button', { name: 'Revoke rae@example.test' }).waitFor();
    const mail = await fetch(`http://${host}:${port(process.env.TEST_AUTH)}/mail/rae`);
    const returning = await signIn('rae', await mail.text());
    await returning.getByText('Rae (you)').waitFor();
    await onlyProject(returning, 'Research');
    const roster = await owner.evaluate(async () => (await fetch('/api/cloud/people')).json());
    const rae = roster.people.find((p) => p.email === 'rae@example.test');
    assert.equal(rae.member, process.env.TEST_FORMER);
    assert.equal(rae.role, 'guest');
    assert.equal(rae.state, 'active');
    assert.equal(roster.used, 2);
    await owner.reload();
    await owner.getByLabel('Role of rae@example.test').waitFor();
    // Back with the access they had, not with less.
    await owner
      .locator('[data-slot="settings-row"]')
      .filter({ hasText: 'rae@example.test' })
      .getByText('Research (Edit)', { exact: true })
      .waitFor();
    await views('team-people', owner);
    const account = (tab) => tab.goto(tab.url().replace('/settings/members', '/settings/data'));
    await account(owner);
    await owner.getByText(/You own this workspace/).waitFor();
    assert.equal(await owner.getByRole('button', { name: /^(Leave|Delete account|Delete workspace)$/ }).count(), 0);
    const { member, guest } = people;
    const button = (tab, name) => tab.getByRole('button', { name, exact: true });
    await views('owner', owner, owner.getByText(/Use Export or delete/));
    for (const tab of [guest, member]) {
      await account(tab);
      const ask = button(tab, 'Delete account');
      await ask.waitFor();
      await views(tab === member ? 'settings' : 'guest-settings', tab, ask);
      await ask.click();
      const dialog = tab.getByRole('dialog');
      await dialog.getByRole('textbox').fill((tab === guest ? 'guest' : 'member') + '@example.test');
      if (tab === guest) await views('delete', tab, dialog);
      askingForProof.add(tab);
      const [refused] = await Promise.all([
        tab.waitForResponse((res) => res.url() === tenant + '/api/cloud/people' && res.request().method() === 'POST'),
        button(dialog, 'Delete account').click(),
      ]);
      assert.equal(refused.status(), 403);
      const signIn = dialog.getByRole('link', { name: 'Sign in again' });
      await signIn.waitFor();
      askingForProof.delete(tab);
      if (tab === member) await views('reauth', tab, dialog);
      const [proof] = await Promise.all([tab.context().waitForEvent('page'), signIn.click()]);
      await proof.getByRole('heading', { name: 'Sign in again for Studio' }).waitFor();
      if (tab === member) await views('confirm-sign-in', proof);
      await button(proof, 'Sign in again').click();
      await proof.getByLabel('Email').fill((tab === guest ? 'guest' : 'member') + '@example.test');
      await button(proof, 'Sign in').click();
      await proof.getByRole('heading', { name: 'Sign-in confirmed' }).waitFor();
      if (tab === member) await views('sign-in-confirmed', proof);
      await proof.close();
      await button(dialog, 'Delete account').click();
      const keep = button(tab, 'Keep my account');
      await keep.waitFor();
      await tab.reload();
      await keep.waitFor();
      if (tab === guest) {
        await views('cancel', tab, keep);
        await keep.click();
      } else {
        const home = await tab.context().newPage();
        await home.goto(dashboard + '/');
        const cancel = button(home, 'Keep my account in Studio');
        await cancel.waitFor();
        const warning = home.locator('.account-deletion');
        await warning.getByRole('heading', { name: 'Account deletion scheduled in Studio' }).waitFor();
        assert.match(await warning.locator('time').innerText(), /at [0-9]{2}:[0-9]{2} UTC$/);
        assert.equal(await home.locator('.account-deletion ~ .workspaces').count(), 1);
        await views('dashboard-cancel', home);
        await cancel.click();
        await cancel.waitFor({ state: 'detached' });
        await home.close();
        await tab.reload();
      }
      await ask.waitFor();
      if (tab === guest) {
        await onlyProject(tab, 'Research');
      }
      await button(tab, 'Leave').click();
      const leave = tab.getByRole('alertdialog');
      if (tab === member) await views('leave', tab, leave);
      await button(leave, 'Leave').click();
      await tab.waitForURL(dashboard + '/');
      assert.equal(await tab.getByRole('link', { name: 'Open workspace' }).count(), 0);
      const remaining = await owner.evaluate(async () => (await fetch('/api/cloud/people')).json());
      assert.equal(remaining.used, tab === guest ? 2 : 1);
      assert.ok(!remaining.people.some((p) => p.email === (tab === guest ? 'guest' : 'member') + '@example.test'));
    }
    const archive = await owner.evaluate(async () => {
      const auth = await (
        await fetch('/api/auth/token', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
      ).json();
      const rpc = async (kind, path, args) => {
        const response = await fetch('/api/rpc', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: 'Bearer ' + auth.accessToken },
          body: JSON.stringify({ calls: [{ kind, path, args }] }),
        });
        return (await response.json()).results[0];
      };
      const workspaceId = location.pathname.split('/')[2];
      const { value } = await rpc('query', 'workspaces:get', { workspaceId });
      const projectId = value.projects.find(({ project }) => project.name === 'Research').project._id;
      return (await rpc('mutation', 'projects:update', { projectId, status: 'archived' })).status;
    });
    assert.equal(archive, 'success');
    await returning.goto(returning.url().replace('/settings/members', '/inbox'));
    await returning.getByText('No projects are shared with you. Ask an owner or admin for access.').waitFor();
    assert.equal(await projects(returning).count(), 0);
    await views('guest-no-projects', returning);
    assert.deepEqual(errors, []);
  } catch (e) {
    const tab = contexts.at(-1)?.pages()[0];
    if (tab) {
      console.error('Stopped at', new URL(tab.url()).pathname, errors);
      await shot('team-stop', tab);
    }
    // Playwright errors may contain a full invitation or callback URL.
    throw new Error(
      String(e)
        .split('\n')[0]
        .replace(/[?#].*$/, ''),
    );
  } finally {
    await Promise.all(contexts.map((c) => c.close()));
    tunnel.close();
  }
}
