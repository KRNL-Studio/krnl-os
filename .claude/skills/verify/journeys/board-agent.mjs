/* An agent maps out a plan on a board through the device kit's MCP server (the path Claude Code and
   Codex use), a person watches it in the canvas, and the agent then edits and deletes parts of it. */
import { spawn } from 'node:child_process';
import path from 'node:path';

const expect = (ok, what, detail) => {
  if (!ok) throw new Error(`${what}${detail === undefined ? '' : ': ' + JSON.stringify(detail).slice(0, 600)}`);
  console.log('ok -', what);
};

/** The kit's MCP server over stdio, as an MCP client runs it. */
function kit(env) {
  const server = path.resolve(process.cwd(), 'hub/public/agent/atlas-mcp.mjs');
  const child = spawn(process.execPath, [server], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'inherit'] });
  let buffer = '';
  const waiting = new Map();
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    for (let i = buffer.indexOf('\n'); i >= 0; i = buffer.indexOf('\n')) {
      const line = buffer.slice(0, i);
      buffer = buffer.slice(i + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      waiting.get(msg.id)?.(msg);
      waiting.delete(msg.id);
    }
  });
  let id = 0;
  const request = (method, params = {}) => new Promise((resolve) => {
    const n = ++id;
    waiting.set(n, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + '\n');
  });
  const call = async (name, args) => {
    const reply = await request('tools/call', { name, arguments: args });
    const text = reply.result?.content?.[0]?.text ?? '';
    if (reply.result?.isError) throw new Error(`${name}: ${text}`);
    return JSON.parse(text);
  };
  const refused = async (name, args) => {
    const reply = await request('tools/call', { name, arguments: args });
    return reply.result?.isError ? reply.result.content[0].text : null;
  };
  return { request, call, refused, close: () => child.kill() };
}

export default async ({ page, url, state, rpc, shot }) => {
  const { workspaceId, projectId } = state.ids;
  const credential = await rpc('mutation', 'keys:create', { workspaceId, label: 'Board agent journey' });
  const mcp = kit({ ATLAS_URL: url('/').replace(/\/$/, ''), ATLAS_KEY: credential.key, ATLAS_AGENT: `claude-${Date.now().toString(36)}@verify`, ATLAS_CONFIG: '/nonexistent', ATLAS_RUN_TOKEN: '', ATLAS_RUN_ID: '' });
  try {
    await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'journey', version: '1' } });
    const tools = (await mcp.request('tools/list')).result.tools;
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    expect(['board_create', 'board_add', 'board_edit', 'board_read'].every((n) => byName[n]), 'the kit lists board_create, board_add, board_edit and board_read');
    expect(!JSON.stringify(tools).includes('"quiet"') && !byName.board_create.inputSchema.properties.theme, 'theme is not listed, and nothing internal leaks into the listing');
    await mcp.call('checkin', { doing: 'Mapping the launch plan on a board' });

    // 1. The agent maps out a plan: a bare heading, coloured cards in a chain, a checklist, a toggle, a link.
    const made = await mcp.call('board_create', {
      name: 'Launch plan (agent)',
      project: projectId,
      theme: 'marker', // older prompts still send one; it is accepted
      cards: [
        { key: 'head', title: 'Launch plan', bare: true, textSize: 'l' },
        { key: 'goal', headline: 'Goal', text: 'A public beta that people and agents use together.', fill: 'butter' },
        { key: 'build', title: 'Build', checklist: ['Agent board tools', 'Canvas reskin', { text: 'Parity tests', done: true }], fill: 'sky' },
        { key: 'test', title: 'Test', bullets: ['Real agents build boards', 'People edit them'], fill: 'sage' },
        { key: 'tell', title: 'Tell people', fill: 'blush', parts: [
          { kind: 'link', url: 'https://example.com/beta', title: 'Beta notes' },
          { kind: 'toggle', text: 'Channels', parts: [{ kind: 'bullets', items: ['Blog', 'Newsletter'] }] },
        ] },
        { key: 'later', title: 'Later', text: 'Ideas for after the beta', fill: 'paper' },
      ],
      arrows: [{ from: 'goal', to: 'build' }, { from: 'build', to: 'test' }, { from: 'test', to: 'tell' }, { from: 'tell', to: 'later' }],
    });
    expect(Object.keys(made.keys).length === 6 && made.arrows.length === 4, 'board_create returns each key with its id, and the arrows', made);

    const open = async () => {
      await page.goto(url(`/w/${workspaceId}/p/${projectId}/boards/${made.id}`));
      for (let i = 0; i < 300; i++) {
        const f = page.frames().find((x) => x.url().includes('/canvas/'));
        if (f && (await f.evaluate(() => document.querySelectorAll('#viewport [data-c]').length).catch(() => 0)) >= 6) return f;
        await page.waitForTimeout(50);
      }
      throw new Error('the board did not open');
    };
    let f = await open();
    await page.waitForTimeout(900);
    await f.evaluate(() => window.camera?.fit?.());
    await page.waitForTimeout(300);
    await shot('board-agent-1-plan-created');
    const model = () => f.evaluate(() => JSON.parse(JSON.stringify(Atlas.board)));
    const card = (b, id) => b.cards.find((c) => c.id === id);
    let b = await model();
    expect(card(b, made.keys.goal).chrome.fill === 'butter' && card(b, made.keys.head).chrome.background === false, 'the canvas shows the colours and the bare heading');
    expect(b.cards.every((c) => Number.isFinite(c.x) && Number.isFinite(c.y)), 'the canvas placed every card');

    // 2. The agent reads it back, structured.
    const read = await mcp.call('board_read', { id: made.id });
    const parts = (key) => read.cards.find((c) => c.id === made.keys[key]).parts;
    expect(parts('tell')[2].kind === 'toggle' && parts('tell')[2].parts[0].items[1] === 'Newsletter' && parts('tell')[1].url === 'https://example.com/beta', 'board_read gives toggle contents and link addresses');
    expect(read.arrows.every((a) => a.id && a.from && a.to), 'board_read gives each arrow its id');

    // 3. While the person has it open, the agent edits it: ticks, words, colour, a new part, arrows, a deletion.
    const asked = await mcp.call('board_edit', {
      id: made.id,
      edits: [
        { op: 'tick', card: made.keys.build, item: 'Agent board tools' },
        { op: 'text', card: made.keys.goal, part: parts('goal')[1].id, text: 'A public beta, planned by agents, edited by people.' },
        { op: 'style', card: made.keys.test, fill: 'butter', textSize: 'l' },
        { op: 'add_part', card: made.keys.test, kind: 'checklist', items: ['Screenshots saved'] },
        { op: 'disconnect', from: made.keys.tell, to: made.keys.later },
        { op: 'delete', card: made.keys.later },
        { op: 'connect', from: made.keys.head, to: made.keys.goal },
      ],
    });
    // A deletion needs the owner's consent. Check the answer to this call without replaying the edits.
    expect(asked.status === 'waiting' && asked.permission === 'Delete', 'deletion waits for the owner');
    await rpc('action', 'approvals:decide', { requestId: asked.request, decision: 'once' });
    const { result: edited } = await mcp.call('approval', { id: asked.request, seconds: 0 });
    expect(edited.edits.length === 7 && edited.changes >= 7, 'board_edit applies every edit', edited);
    const added = await mcp.call('board_add', { id: made.id, cards: [{ key: 'ship', title: 'Ship', text: 'Open the beta', fill: 'sage' }], arrows: [{ from: made.keys.tell, to: 'ship' }] });
    expect(added.keys.ship && added.arrows[0].from === made.keys.tell, 'board_add joins a new card to an existing one by id in the same call', added);
    const bad = await mcp.refused('board_edit', { id: made.id, edits: [{ op: 'tick', card: made.keys.build, item: 'Nope' }] });
    expect(/edits\[0\]\.item: no item/.test(bad ?? ''), 'a bad edit is refused, naming its field', bad);

    // The local core pushes each call's changes to the open page as they land.
    for (let i = 0; i < 100; i++) {
      b = await model();
      if (b.cards.length === 6 && !card(b, made.keys.later)) break;
      await page.waitForTimeout(100);
    }
    await page.waitForTimeout(800);
    const live = await model();
    const checklist = card(live, made.keys.build).components.find((k) => k.kind === 'checklist');
    expect(!card(live, made.keys.later) && card(live, added.keys.ship), 'the open canvas sees the deletion and the new card arrive');
    expect(checklist.done[0] === true && card(live, made.keys.test).chrome.fill === 'butter', 'the open canvas sees the tick and the new colour', { done: checklist.done, fill: card(live, made.keys.test).chrome.fill });
    expect(card(live, made.keys.goal).components[1].text.startsWith('A public beta, planned'), 'the open canvas sees the new words');
    expect(!live.arrows.some((a) => a.to.cardId === made.keys.later) && live.arrows.some((a) => a.from.cardId === made.keys.head), 'the open canvas sees the arrows change');
    // Each call is one step in the History tab, under the agent's name: seven edits are one step.
    const steps = await f.evaluate(() => Atlas.log.map((s) => ({ label: historyTitle(s.label), by: s.by })));
    const count = (label) => steps.filter((s) => s.label === label).length;
    expect(count('Edit canvas') === 1 && count('Add a card') === 1, 'one call is one history step', steps);
    const notice = await f.evaluate(() => document.getElementById('hint')?.textContent ?? '');
    // Each call arrives on its own, or both together if the page was slow to read them: either way the
    // notice counts calls, never the eight ops in them.
    expect(/^(1 change|2 changes) from claude-/.test(notice), 'the notice counts the calls, not their ops', notice);
    // The agent frames two cards: the open page draws the frame with no reload (KOB-154).
    const framed = await mcp.call('board_edit', { id: made.id, edits: [{ op: 'frame', name: 'Launch week', cards: [made.keys.test, added.keys.ship] }] });
    await f.locator('#frames .framename').filter({ hasText: 'Launch week' }).waitFor({ timeout: 10_000 });
    const frameRead = await mcp.call('board_read', { id: made.id });
    expect(frameRead.frames?.[0]?.id === framed.edits[0].frame && frameRead.frames[0].cards.length === 2, 'board_read shows the frame', frameRead.frames);
    await mcp.call('board_edit', { id: made.id, edits: [{ op: 'remove_frame', frame: 'Launch week' }] });
    await f.locator('#frames .framename').waitFor({ state: 'detached', timeout: 10_000 });
    // A person takes an agent's frame back from History. Undo takes back only the page's own changes (KOB-101).
    await mcp.call('board_edit', { id: made.id, edits: [{ op: 'frame', name: 'Launch week', cards: [made.keys.test, added.keys.ship] }] });
    await f.locator('#frames .framename').filter({ hasText: 'Launch week' }).waitFor({ timeout: 10_000 });
    await f.evaluate(() => Atlas.revertTo(Atlas.log.length - 2));
    await f.locator('#frames .framename').waitFor({ state: 'detached', timeout: 10_000 });
    await page.waitForTimeout(1200);
    expect(!(await mcp.call('board_read', { id: made.id })).frames?.length, 'History takes the frame back, for everyone');
    await f.evaluate(() => window.camera?.fit?.());
    await page.waitForTimeout(300);
    await shot('board-agent-2-edited-live');

    // 4. A reload builds the same board from the server.
    f = await open();
    await page.waitForTimeout(900);
    const again = await model();
    const strip = (x) => JSON.stringify(x.cards.map((c) => ({ id: c.id, fill: c.chrome.fill, parts: c.components.map((k) => [k.kind, k.text, k.items, k.done]) })));
    expect(strip(again) === strip(live), 'after a reload the board is the same');
    await shot('board-agent-3-after-reload');
    // Close up, at 100%, on the cards the agent edited.
    await f.evaluate((id) => {
      const c = Atlas.card(id);
      camera.z = 1; camera.x = 120 - c.x; camera.y = 260 - c.y; camera.apply();
    }, made.keys.goal);
    await page.waitForTimeout(300);
    await shot('board-agent-4-close-up');
    // The agent's view and the person's agree.
    const final = await mcp.call('board_read', { id: made.id });
    expect(final.cards.length === live.cards.length && final.arrows.length === live.arrows.length, 'board_read agrees with the canvas', { agent: [final.cards.length, final.arrows.length], canvas: [live.cards.length, live.arrows.length] });
  } finally {
    mcp.close();
    await rpc('mutation', 'keys:revoke', { keyId: credential.id });
  }
};
