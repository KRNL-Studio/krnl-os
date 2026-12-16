const w = '/w/ws1';
const p = `${w}/p/p_vale`;
// The preview's first history session (preview/fixtures.ts): an id of the real shape, or the page says Not found.
const session = 'h0x0'.padEnd(32, '0');
export const screens = [
 ['inbox', `${w}/inbox`], ['my-issues', `${w}/my-issues`], ['chat', `${w}/chat/c_general`], ['chat-thread', `${w}/chat/c_general?m=msg1`],
 ['inbox-actions', `${w}/inbox`, async page => { const actions=page.getByRole('button',{name:/Actions for /}).first();if(await actions.isVisible())await actions.click(); }],
 ['chat-mentions', `${w}/chat/c_general`, async page => { await page.getByRole('textbox', { name: 'Message #general' }).fill('@'); }],
 ['chat-actions', `${w}/chat/c_general`, async page => { const button = page.getByRole('button', { name: /^More actions/, hidden: true }).last(); if (await button.isVisible()) await button.click(); }],
 ['chat-edit', `${w}/chat/c_general`, async page => { const message=page.locator('article').filter({has:page.getByText('Rohit Arora',{exact:true})}).last(); const more=message.getByRole('button',{name:/^More actions/}); if(await more.isVisible()){await more.click();await page.getByRole('menuitem',{name:'Edit',exact:true}).click();}else{await page.getByRole('textbox',{name:'Message #general'}).press('ArrowUp');}await page.getByRole('textbox',{name:'Edit message'}).waitFor(); }],
 ['chat-delete', `${w}/chat/c_general`, async page => { const message=page.locator('article').last(); await message.getByRole('button',{name:/^More actions/}).click(); await page.getByRole('menuitem',{name:'Delete',exact:true}).click(); await page.getByRole('alertdialog',{name:'Delete this message?'}).waitFor(); }],
 ['chat-channels', `${w}/chat/c_general`, async page => { const switcher=page.getByRole('button',{name:/switch channel/});if(await switcher.isVisible())await switcher.click(); }],
 ['chat-channel-dialog', `${w}/chat/c_general`, async page => { const switcher=page.getByRole('button',{name:/switch channel/});if(await switcher.isVisible()){await switcher.click();await page.getByRole('button',{name:'New channel'}).click();}else await page.getByRole('button', { name: 'Channel', exact: true }).click(); }],
 ['project', p], ['project-chat', `${p}/chat/c_vale`], ['long-channel', `${w}/chat/c_design`], ['issues', `${p}/issues`],
 ['issues-board', `${p}/issues`, async page => { const view=page.getByRole('combobox',{name:'Issue view'});if(await view.isVisible()){await view.click();await page.getByRole('option',{name:'Board',exact:true}).click();}else await page.getByRole('button', { name: 'Board', exact: true }).click(); }], ['issue', `${p}/issues/i30`],
 ['issue-new', `${p}/issues`, async page => { await page.getByRole('button', { name: /New issue/ }).click(); }],
 ['issue-agent', `${p}/issues/i30`, async page => { await page.getByRole('button', { name: /Hand to an agent/ }).click(); }],
 ['issue-properties', `${p}/issues/i30`, async page => { const properties=page.getByRole('button', { name: 'Issue properties', exact: true }); if (await properties.isVisible()) await properties.click(); await page.getByRole('button', { name: /Status:/ }).last().click(); }],
 ['issue-sheet', `${p}/issues/i30`, async page => { const button=page.getByRole('button', { name: 'Issue properties', exact: true }); if (await button.isVisible()) await button.click(); }],
 ['issue-description', `${p}/issues/i30`, async page => { await page.getByRole('button',{name:'Edit description',exact:true}).click(); }],
 ['docs', `${p}/docs`], ['doc', `${p}/docs/d1`],
 ['doc-blocks', `${p}/docs/d1`, async page => { const button=page.getByRole('button', { name: 'Add block', exact: true }); if (await button.isVisible()) await button.click(); }],
 ['doc-actions', `${p}/docs/d1`, async page => { await page.getByRole('button', { name: 'Page actions' }).click(); }],
 ['boards', `${p}/boards`], ['board', `${p}/boards/b1`],
 ['board-present', `${p}/boards/b1`, async page => { await page.getByRole('button', { name: 'Present', exact: true }).click(); }],
 ['agents', `${w}/agents`],
 ['agent-run-actions', `${w}/agents`, async page => { const actions=page.getByRole('button',{name:/Run actions:/}).first();if(await actions.isVisible())await actions.click(); }],
 ['agent-output', `${w}/agents`, async page => { const actions=page.getByRole('button',{name:/Run actions:/}).first();if(await actions.isVisible()){await actions.click();await page.getByRole('menuitem',{name:'Show output',exact:true}).click();}else await page.getByRole('button',{name:'Show output',exact:true}).first().click(); }],
 ['agent-new', `${w}/agents`, async page => { await page.getByRole('button', { name: 'New agent' }).click(); }],
 ['agent-connect', `${w}/agents`, async page => { await page.getByRole('button', { name: 'Connect a device' }).click(); }],
 ['agent-run', `${w}/agents`, async page => { await page.getByRole('button', { name: 'Start a run', exact: true }).click(); }],
 ['history', `${w}/history`], ['history-session', `${w}/history/${session}`],
 ['history-import', `${w}/history`, async page => { await page.getByRole('button', { name: /Import/ }).first().click(); }],
 ['history-map', `${w}/history/map`], ['settings', `${w}/settings`], ['settings-members', `${w}/settings/members`],
 ['settings-access', `${w}/settings/members`, async page => { await page.getByRole('button', { name: 'Edit access for Sam Okafor' }).click(); }],
 ['settings-codes', `${w}/settings/codes`], ['invite', `${w}/settings/codes`, async page => { await page.getByRole('button', { name: 'New code' }).click(); }], ['settings-devices', `${w}/settings/agents`],
 ['navigation', `${w}/inbox`, async page => { await page.getByRole('button', { name: 'Open navigation' }).click(); }],
 ['workspace-menu', `${w}/inbox`, async page => { const nav=page.getByRole('button',{name:'Open navigation'});if(await nav.isVisible())await nav.click();await page.getByRole('button',{name:'Workspace: KRNL. Switch workspace'}).last().click(); }],
 ['account-menu', `${w}/inbox`, async page => { const nav=page.getByRole('button',{name:'Open navigation'});if(await nav.isVisible())await nav.click();await page.getByRole('button',{name:/: account and settings$/}).last().click(); }],
 ['project-new', `${w}/inbox`, async page => { await page.getByRole('button', { name: 'Search', exact: true }).click(); await page.getByRole('option', { name: 'New project' }).click(); }],
 ['search', `${w}/inbox`, async page => { await page.getByRole('button', { name: 'Search', exact: true }).click(); }],
 ['search-results', `${w}/inbox`, async page => { const nav=page.getByRole('button',{name:'Open navigation'});if(await nav.isVisible()){await page.getByRole('button',{name:'Search',exact:true}).click();}else{await page.getByRole('button',{name:'Search or jump to…'}).click();}await page.getByRole('combobox').fill('Vale');await page.locator('.search-result').first().waitFor(); }],
 ['invite-ready', `${w}/settings/codes`, async page => { await page.getByRole('button', { name: 'New code' }).click(); await page.getByRole('button', { name: 'Make code' }).click(); await page.getByText('Room code ready').waitFor(); }],
 ['agent-command', `${w}/agents`, async page => { await page.getByRole('button', { name: 'Connect a device' }).click(); await page.getByLabel('Device name').fill('MacBook'); await page.getByRole('button', { name: 'Get setup command' }).click(); await page.getByText('Run this on the device', { exact: true }).waitFor(); }],
 ['doc-slash', `${p}/docs/d1`, async page => { const editor=page.locator('.tiptap'); await editor.press('Control+End'); await editor.press('Enter'); await editor.press('/'); await page.waitForTimeout(400); }],
 ['history-map-panel', `${w}/history/map?s=${session}`, async page => { await page.locator('[data-sheet-handle] h2').first().waitFor(); }],
 ['welcome', '/welcome'], ['join', '/join'], ['signin', '/signin?out'], ['signin-join', '/join?out'], ['landing', '/?out'],
];
export async function loadPreview(page, url) {
 for(let attempt=0;attempt<2;attempt++){
  let networkChanged=false;
  const failed=request=>{
   if(request.url().startsWith('http://localhost:3058/') && request.failure()?.errorText==='net::ERR_NETWORK_CHANGED') networkChanged=true;
  };
  page.on('requestfailed',failed);
  try {
   await page.goto(url);
   // A document page has no h1 (its title is the headless trail's input), so accept its editor too.
   await page.locator('h1, [role="dialog"]').or(page.getByRole('textbox', { name: 'Document content' })).first().waitFor({timeout:15000});
   return;
  } catch(error) {
   if(!networkChanged || attempt) throw error;
   // A shared host can change interfaces while Chromium loads Vite's modules.
   // Retry only this network failure, before any state-changing interaction.
   console.warn(`Retrying preview bootstrap after ERR_NETWORK_CHANGED: ${url}`);
  } finally { page.off('requestfailed',failed); }
 }
}
export async function openScreen(page, [name, url, action]) {
 await loadPreview(page,url);
 if (name === 'chat-thread') await page.getByRole('textbox', { name: 'Reply in thread' }).waitFor();
 if (name.startsWith('doc') && name !== 'docs') await page.getByRole('textbox', { name: 'Document content' }).waitFor();
 if (name.startsWith('board') && name !== 'boards') await page.waitForFunction(() => document.querySelector('button') && [...document.querySelectorAll('button')].some(b => b.textContent.includes('Present') && !b.disabled));
 if (name === 'board' || name === 'board-present') await page.frameLocator('iframe').locator('.card').first().waitFor();
 await page.waitForTimeout(350);
 if (action) await action(page);
 if (['chat-channels','chat-channel-dialog','issue-new','issue-agent','agent-new','agent-connect','agent-run','history-import','settings-access','invite','project-new','search','navigation'].includes(name)) await page.getByRole('dialog').waitFor();
 await page.evaluate(() => document.fonts.ready);
 await page.waitForTimeout(400);
 await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}
