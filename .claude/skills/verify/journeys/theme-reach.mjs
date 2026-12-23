// Run against verify up (Vite). Repeat with --phone. Each route switches in place.
import assert from 'node:assert/strict';

async function history({ rpc, state, url }) {
  const device = await rpc('mutation', 'keys:create', {
    workspaceId: state.ids.workspaceId,
    label: 'Verify map',
  });
  try {
    const at = Date.now();
    const sessions = ['Venue', 'Catering', 'Invitations'].map((title, i) => ({
      title,
      id: 'launch-' + i,
      source: 'claude',
      cwd: '/home/dev/launch',
      startedAt: at,
      from: 0,
      messages: [
        { role: 'user', text: 'Plan ' + title, at },
        { role: 'assistant', text: 'Ready', at },
      ],
    }));
    const written = sessions.map(({ source, id, title }) => ({
      source,
      id,
      count: 2,
      summary: title + ' confirmed',
      topic: title,
      kind: 'feature',
      outcome: 'shipped',
      items: [],
    }));
    for (const body of [{ sessions }, { op: 'written', written }]) {
      const response = await fetch(url('/api/history'), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer ' + device.key,
        },
        body: JSON.stringify(body),
      });
      assert.ok(response.ok && !(await response.json()).error, 'Seed the History map');
    }
  } finally {
    await rpc('mutation', 'keys:revoke', { keyId: device.id });
  }
}

export default async function journey(ctx) {
  const { state, rpc, page, url, settle, shot } = ctx;
  const { workspaceId, projectId } = state.ids;
  const place = { workspaceId, projectId };
  const width = page.viewportSize().width;
  const views = ['Board', 'List', 'Gallery', 'Calendar', 'Timeline'];
  const { pages, databases } = await rpc('mutation', 'templates:install', {
    ...place,
    template: 'burn-tracker',
  });
  const expenses = databases.find((d) => d.ref === 'db_burn_expenses');
  const options = [
    { id: 'ready', name: 'Ready', color: '#0f7a57' },
    { id: 'plan', name: 'Planned', color: '#1f5fbf' },
  ];
  const databaseId = await rpc('mutation', 'databases:create', {
    ...place,
    name: 'Launch tasks',
    properties: [
      { id: 'title', name: 'Task', type: 'title' },
      { id: 'stage', name: 'Stage', type: 'select', settings: { options } },
      { id: 'due', name: 'Due', type: 'date' },
      { id: 'done', name: 'Done', type: 'checkbox' },
    ],
  });
  const start = new Date().toISOString().slice(0, 10);
  await rpc('mutation', 'databases:rowsAdd', {
    databaseId: expenses.id,
    rows: [
      {
        p_item: 'Hosting',
        p_category: 'cat_infra',
        p_amount: 4600,
        p_date: { start },
      },
      {
        p_item: 'Design',
        p_category: 'cat_software',
        p_amount: 2500,
        p_date: { start },
      },
    ],
  });
  await rpc('mutation', 'databases:rowsAdd', {
    databaseId,
    rows: [
      { title: 'Book the venue', stage: 'ready', due: { start }, done: true },
      { title: 'Send invitations', stage: 'plan', due: { start }, done: false },
    ],
  });
  for (const name of views) {
    await rpc('mutation', 'databases:saveView', {
      databaseId,
      name,
      type: name.toLowerCase(),
      visibility: 'shared',
      config: name === 'Board' ? { groupBy: 'stage' } : {},
    });
  }
  const cards = ['Venue booked', 'Send invitations'].map((text, i) => ({
    id: 'c' + i,
    x: 320 * i,
    y: 0,
    width: { mode: 'fixed', value: 240 },
    height: { mode: 'hug' },
    chrome: {
      background: true,
      border: true,
      fill: i ? 'butter' : 'white',
      ...(!i && { shape: 'ellipse' }),
    },
    children: [],
    components: [{ id: 'k' + i, kind: 'text', text }],
  }));
  const board = {
    id: 'plan',
    name: 'Event plan',
    flow: false,
    links: [],
    cards,
    arrows: [{ id: 'arrow', from: { cardId: 'c0' }, to: { cardId: 'c1' } }],
  };
  const boardId = await rpc('mutation', 'boards:create', {
    ...place,
    name: board.name,
    board: JSON.stringify(board),
  });
  await history(ctx);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const routes = {
    plan: state.routes.boards + '/' + boardId,
    app: '/w/' + workspaceId + '/apps/' + pages[0].id,
    map: state.routes.history + '/map',
    table: state.routes.project + '/databases/' + databaseId,
    ...state.routes,
  };
  async function capture(name) {
    for (const id of ['mixed', 'light', 'dark', 'loud']) {
      const background = await page.evaluate(async (id) => {
        const { reachThemes } = await import('/tests/themeReach.ts');
        const { applyTheme } = await import('/src/theme/resolver.ts');
        applyTheme(reachThemes[id]);
        await document.fonts.ready;
        await Promise.allSettled(
          document
            .getAnimations()
            .filter((a) => a instanceof CSSTransition)
            .map((a) => a.finished),
        );
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        return reachThemes[id].values.page.surfaces.bg;
      }, id);
      if (['app', 'widget', 'plan', 'board'].includes(name)) {
        const frame = ['app', 'widget'].includes(name)
          ? page.frameLocator('iframe[data-widget-slug]').first()
          : page.frameLocator('iframe[title^="Canvas:"]');
        await frame.locator('body').evaluate(async (body, bg) => {
          const matches = () => getComputedStyle(body).getPropertyValue('--background').trim() === bg;
          if (matches()) return;
          await new Promise((resolve) => {
            const observer = new MutationObserver(() => {
              if (matches()) {
                observer.disconnect();
                resolve();
              }
            });
            observer.observe(document.head, { childList: true, subtree: true });
          });
        }, background);
      }
      if (name === 'doc' || name === 'app') {
        const title = page.locator(name === 'doc' ? '#doc-title' : '#app-page-title');
        const sizes = await title.evaluate(
          (field, step) => {
            const sample = document.createElement('span');
            sample.style.fontSize = 'var(--text-' + step + ')';
            field.parentElement.append(sample);
            const result = [getComputedStyle(field).fontSize, getComputedStyle(sample).fontSize, field.offsetHeight];
            sample.remove();
            return result;
          },
          name === 'doc' ? 'doc-title' : 'shell-heading',
        );
        assert.equal(sizes[0], sizes[1], name + ' title has the size of every such title in ' + id);
        if (width < 768) assert.ok(sizes[2] >= 44, 'The title keeps its touch target');
      }
      if (name === 'inbox' && width > 768) {
        const colours = await page
          .locator('.rail-word', { hasText: /^Issues$/ })
          .evaluate((label) => {
            const sample = document.createElement('span');
            sample.style.color = 'var(--foreground)';
            label.append(sample);
            const result = [getComputedStyle(label).color, getComputedStyle(sample).color];
            sample.remove();
            return result;
          });
        assert.equal(colours[0], colours[1], 'The sidebar has the text colour of ' + id);
      }
      if (name === 'table' && width > 768) {
        const pixel = await page.locator('.db-grid-canvas').evaluate((canvas) => {
          const [r, g, b] = canvas.getContext('2d').getImageData(8, 8, 1, 1).data;
          return '#' + [r, g, b].map((c) => c.toString(16).padStart(2, '0')).join('');
        });
        assert.equal(pixel, background, 'Database row follows ' + id);
      }
      await shot(`reach-${width}-${name}-${id}`);
    }
  }
  for (const [name, path] of Object.entries(routes)) {
    console.log(name);
    await page.goto(url(path));
    await settle();
    if (name === 'map') await page.locator('canvas[aria-label^="Map of"]').waitFor();
    if (name === 'plan') {
      const board = page.frameLocator('iframe[title^="Canvas:"]');
      await board.getByText('Venue booked').first().waitFor();
      const overview = board.getByRole('button', { name: 'Overview map' });
      if (await overview.isVisible()) await overview.click();
      await board.getByText('Send invitations').first().click();
    }
    if (name === 'app')
      await page.frameLocator('iframe[data-widget-slug]').first().getByText('Spent this month').waitFor();
    if (name === 'doc') {
      const editor = page.getByRole('textbox', { name: 'Document content' });
      await editor.click();
      await editor.evaluate((el) => {
        const data = new DataTransfer();
        data.setData(
          'text/html',
          '<p>Doors open at <code>09:00</code>.</p><pre><code>const venue = "Launch";</code></pre>',
        );
        el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
      });
      await editor.getByText('Doors open at', { exact: false }).first().waitFor();
    }
    await capture(name);
    if (name === 'app' && width < 768) {
      await page
        .locator('iframe[data-widget-slug]')
        .first()
        .evaluate((el) => el.scrollIntoView({ block: 'center' }));
      await capture('widget');
    }
    if (name === 'table') {
      for (const view of views) {
        await page.getByRole('tab', { name: view, exact: true }).click();
        await settle();
        await capture('db-' + view.toLowerCase());
      }
      await page.getByRole('button', { name: 'Add view' }).click();
      await page.getByRole('button', { name: 'Form Public intake form' }).click();
      await page.getByRole('button', { name: 'Create', exact: true }).click();
      await page.getByLabel('Form name').waitFor();
      await capture('db-form');
    }
  }
}
