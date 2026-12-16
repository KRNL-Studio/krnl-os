import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import os from 'node:os';
import path from 'node:path';
import { screens, openScreen, loadPreview } from './screens.mjs';
test.beforeEach(async ({page},testInfo)=>{
 await page.addInitScript(theme=>{localStorage.setItem('atlas.theme',theme);localStorage.setItem('atlas.issues.view','list')},testInfo.project.use.colorScheme);
});
for(const screen of screens){
 test(`${screen[0]} fits, is touchable and accessible`,async({page})=>{
  await openScreen(page,screen);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(await page.evaluate(()=>innerWidth));
  const problems=await page.evaluate(()=>{
   const visible=el=>{const r=el.getBoundingClientRect();return r.width>0&&r.height>0&&r.bottom>0&&r.top<innerHeight&&getComputedStyle(el).visibility!=='hidden'&&!el.closest('[inert],[aria-hidden="true"]')};
   const scope=document.querySelector('[role="menu"]')||document.querySelector('[role="dialog"]')||document;
   const controls=[...scope.querySelectorAll('button,[role="tab"],[role="menuitem"],[role="menuitemradio"],[role="menuitemcheckbox"],[role="option"],nav a,[data-slot="button"],.project-rooms a,.landing a,.auth-frame a')].filter(visible);
   return controls.filter(el=>{const r=el.getBoundingClientRect();return r.width<43.5||r.height<43.5}).map(el=>({label:el.getAttribute('aria-label')||el.textContent?.trim(),width:el.getBoundingClientRect().width,height:el.getBoundingClientRect().height}));
  });
  expect(problems).toEqual([]);
  const smallInputs=await page.locator('input:not([type="checkbox"]):not([type="radio"]),textarea,[contenteditable="true"]').evaluateAll(els=>els.filter(el=>el.getBoundingClientRect().width>0&&parseFloat(getComputedStyle(el).fontSize)<16).map(el=>({name:el.getAttribute('aria-label')||el.id,font:getComputedStyle(el).fontSize})));
  expect(smallInputs).toEqual([]);
  const results=await new AxeBuilder({page}).analyze();
  expect(results.violations.filter(v=>['serious','critical'].includes(v.impact))).toEqual([]);
 });
}
test('chat and thread composer fit the visual viewport on focus',async({page})=>{
 for(const url of ['/w/ws1/chat/c_general','/w/ws1/chat/c_general?m=msg1']){
  await loadPreview(page,url);const area=page.getByRole('textbox',{name:url.includes('?')?'Reply in thread':'Message #general'});await area.fill('Reviewing this on my phone.');await area.focus();
  const assertVisible=async()=>{
   const box=await area.boundingBox();const send=await page.getByRole('button',{name:'Send',exact:true}).last().boundingBox();
   const viewport=await page.evaluate(()=>({top:visualViewport?.offsetTop||0,height:visualViewport?.height||innerHeight}));
   expect(box.y).toBeGreaterThanOrEqual(viewport.top);expect(send.y+send.height).toBeLessThanOrEqual(viewport.top+viewport.height+1);
  };
  await assertVisible();
  // Headless engines do not open a native keyboard. Exercise the resize path too.
  const size=page.viewportSize();await page.setViewportSize({...size,height:380});await assertVisible();await page.setViewportSize(size);
 }
});
test('drawer closes on navigation and restores focus on Escape',async({page})=>{
 await loadPreview(page,'/w/ws1/inbox');const trigger=page.getByRole('button',{name:'Open navigation'});await trigger.click();
 await expect(page.getByRole('dialog')).toBeVisible();await page.keyboard.press('Escape');await expect(trigger).toBeFocused();
 await trigger.click();await page.getByRole('link',{name:'My issues',exact:true}).click();await expect(page).toHaveURL(/my-issues/);await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('phone lists lead with titles and keep rows compact',async({page})=>{
 test.setTimeout(120000);
 for(const [url,selector] of [
  ['/w/ws1/p/p_vale/issues','.phone-issue-row'],
  ['/w/ws1/my-issues','.my-issue-row'],
  ['/w/ws1/inbox','.inbox-row'],
  ['/w/ws1/p/p_vale/docs','.doc-library-row'],
  ['/w/ws1/p/p_vale/boards','.board-library-row'],
  ['/w/ws1/agents','.agent-list-row'],
  ['/w/ws1/agents','.agent-run-row > div:first-child'],
  ['/w/ws1/history','.history-list-row'],
  ['/w/ws1/settings/members','.member-list-row'],
  ['/w/ws1/settings/agents','.device-list-row'],
 ]){
  await loadPreview(page,url);const rows=page.locator(selector);await rows.first().waitFor();
  const heights=await rows.evaluateAll(els=>els.map(el=>el.getBoundingClientRect().height));
  expect(heights.length).toBeGreaterThan(0);
  expect(heights.every(h=>h>=44&&h<=76),`${selector}: ${heights}`).toBe(true);
 }
 await loadPreview(page,'/w/ws1/p/p_vale/issues');
 if(page.viewportSize().height===844){
  const visible=await page.locator('.phone-issue-row').evaluateAll(els=>els.filter(el=>{const r=el.getBoundingClientRect();return r.top>=0&&r.bottom<=innerHeight}).length);
  expect(visible).toBeGreaterThanOrEqual(9);
 }
 const row=page.locator('.phone-issue-row').first();
 const title=await row.locator('.phone-list-title').boundingBox();const meta=await row.locator('.phone-issue-meta').boundingBox();
 expect(meta.y-title.y-title.height).toBeGreaterThanOrEqual(0);expect(meta.y-title.y-title.height).toBeLessThanOrEqual(3);
 await row.tap();await expect(page).toHaveURL(/issues\/i30/);
 await expect(page.getByRole('button',{name:'Hand to an agent'})).toHaveText('Agent',{useInnerText:true});
 await expect(page.getByRole('button',{name:'Issue properties'})).toHaveText('Details');
});

test('touch sheet focus has no ring and keyboard focus remains visible',async({page})=>{
 test.setTimeout(90000);
 const hasRing=async()=>page.evaluate(()=>{
  const style=getComputedStyle(document.activeElement);
  return (style.outlineStyle!=='none'&&parseFloat(style.outlineWidth)>0)||style.getPropertyValue('--tw-ring-shadow').includes('3px');
 });
 await loadPreview(page,'/w/ws1/chat/c_general?m=msg1');
 const back=page.getByRole('button',{name:'Back to channel'});await expect(back).toBeFocused();
 expect(await hasRing()).toBe(false);
 await page.keyboard.press('Tab');await page.keyboard.press('Shift+Tab');await expect(back).toBeFocused();
 expect(await hasRing()).toBe(true);
 for(const [url,name] of [['/w/ws1/inbox','Open navigation'],['/w/ws1/p/p_vale/issues/i30','Issue properties']]){
  await loadPreview(page,url);const trigger=page.getByRole('button',{name,exact:true});await trigger.tap();
  await expect(page.getByRole('dialog')).toBeVisible();
  await expect.poll(()=>page.evaluate(()=>!!document.activeElement?.closest('[role="dialog"]'))).toBe(true);
  expect(await hasRing()).toBe(false);
  await page.keyboard.press('Escape');await expect(trigger).toBeFocused();
  expect(await hasRing()).toBe(true);
  await trigger.press('Enter');await expect(page.getByRole('dialog')).toBeVisible();
  await expect.poll(()=>page.evaluate(()=>!!document.activeElement?.closest('[role="dialog"]'))).toBe(true);
  expect(await hasRing()).toBe(true);
 }
 await loadPreview(page,`/w/ws1/history/map?s=${'h0x0'.padEnd(32,'0')}`);
 const close=page.getByRole('button',{name:'Close',exact:true});await expect(close).toBeFocused();
 expect(await hasRing()).toBe(false);
 await page.keyboard.press('Tab');await page.keyboard.press('Shift+Tab');await expect(close).toBeFocused();
 expect(await hasRing()).toBe(true);
 await loadPreview(page,'/w/ws1/history');
 await page.getByRole('button',{name:/Import/}).first().tap();
 const file=page.locator('input[type="file"]');await expect(file).toBeFocused();
 const uploadHasRing=()=>file.evaluate(el=>getComputedStyle(el.closest('label')).getPropertyValue('--tw-ring-shadow').includes('3px'));
 expect(await uploadHasRing()).toBe(false);
 await page.keyboard.press('Tab');await page.keyboard.press('Shift+Tab');await expect(file).toBeFocused();
 expect(await uploadHasRing()).toBe(true);
});

test('incoming messages follow the bottom and preserve a reader above it',async({page})=>{
 await loadPreview(page,'/w/ws1/chat/c_general');
 const feed=page.getByRole('log');await feed.waitFor();
 await page.getByRole('textbox',{name:'Message #general'}).fill('A phone review note.');
 await page.getByRole('button',{name:'Send',exact:true}).click();
 await expect(feed.getByText('A phone review note.',{exact:true})).toBeVisible();
 await expect.poll(()=>feed.evaluate(el=>el.scrollHeight-el.clientHeight-el.scrollTop)).toBeLessThan(2);
 await feed.evaluate(el=>{el.scrollTop=200});await expect.poll(()=>feed.evaluate(el=>el.scrollTop)).toBe(200);
 await page.evaluate(()=>window.dispatchEvent(new CustomEvent('atlas-preview-incoming',{detail:{channelId:'c_general',body:'The next review has arrived.'}})));
 await expect(feed.getByText('The next review has arrived.',{exact:true})).toHaveCount(1);
 expect(await feed.evaluate(el=>el.scrollTop)).toBeCloseTo(200,0);
 await feed.evaluate(el=>{el.scrollTop=el.scrollHeight});
 await page.evaluate(()=>window.dispatchEvent(new CustomEvent('atlas-preview-incoming',{detail:{channelId:'c_general',body:'The final review has arrived.'}})));
 await expect.poll(()=>feed.evaluate(el=>el.scrollHeight-el.clientHeight-el.scrollTop)).toBeLessThan(2);
});

test('code and table overflow stays inside a focusable box',async({page})=>{
 await loadPreview(page,'/w/ws1/chat/c_general');const code=page.getByRole('region',{name:'Code block'}).last();await code.waitFor();
 expect(await code.evaluate(el=>el.scrollWidth>el.clientWidth)).toBe(true);
 await code.evaluate(el=>{el.scrollLeft=100});expect(await code.evaluate(el=>el.scrollLeft)).toBeGreaterThan(0);
 await loadPreview(page,'/w/ws1/p/p_vale/docs/d1');const table=page.getByRole('region',{name:/Document table/});await table.waitFor();
 expect(await table.evaluate(el=>el.scrollWidth>el.clientWidth)).toBe(true);
 await table.evaluate(el=>{el.scrollLeft=100});expect(await table.evaluate(el=>el.scrollLeft)).toBeGreaterThan(0);
});

test('board touch gestures pan and pinch without changing cards',async({page})=>{
 await openScreen(page,screens.find(s=>s[0]==='board'));
 const canvas=page.frames().find(f=>f.url().includes('/canvas/'));
 const result=await canvas.evaluate(()=>{
  const stage=document.querySelector('#stage');const view=document.querySelector('#viewport');const before=view.style.transform;const cards=JSON.stringify(window.Atlas.board.cards);
  const send=(type,id,x,y)=>stage.dispatchEvent(new PointerEvent(type,{pointerType:'touch',pointerId:id,clientX:x,clientY:y,bubbles:true,cancelable:true}));
  // Synthetic PointerEvents do not own real pointer capture. Keep the gesture path under test.
  const capture=stage.setPointerCapture;stage.setPointerCapture=()=>{};
  try { send('pointerdown',1,100,200);send('pointermove',1,150,220);send('pointerdown',2,250,220);send('pointermove',2,330,220);send('pointerup',1,150,220);send('pointerup',2,330,220); }
  finally {stage.setPointerCapture=capture}
  return {before,after:view.style.transform,unchanged:JSON.stringify(window.Atlas.board.cards)===cards,readonly:window.READONLY};
 });
 expect(result.readonly).toBe(true);expect(result.after).not.toBe(result.before);expect(result.unchanged).toBe(true);
 await page.getByRole('button',{name:'Present',exact:true}).click();
 await expect(canvas.getByRole('button',{name:'Next card'})).toBeVisible();await canvas.getByRole('button',{name:'Next card'}).click();
 await canvas.getByRole('button',{name:'Stop',exact:true}).click();await expect(page.getByRole('button',{name:'Present',exact:true})).toBeVisible();
});

test('landscape presentation keeps its current card readable',async({page})=>{
 test.setTimeout(90000);
 for(const viewport of [{width:844,height:390},{width:667,height:375}]){
  await page.setViewportSize(viewport);await openScreen(page,screens.find(s=>s[0]==='board-present'));
  const canvas=page.frames().find(f=>f.url().includes('/canvas/'));
  // Boot-time camera fitting previously retried for two seconds on short frames,
  // then replaced the presentation framing with a distant view of all cards.
  await page.waitForTimeout(2200);
  const card=await canvas.locator('.card.lift').boundingBox();
  expect(card.width).toBeGreaterThan(250);expect(card.x).toBeGreaterThanOrEqual(0);
  expect(card.y).toBeGreaterThanOrEqual(0);expect(card.x+card.width).toBeLessThanOrEqual(viewport.width);
  expect(card.y+card.height).toBeLessThanOrEqual(viewport.height-60);
  await canvas.getByRole('button',{name:'Next card'}).click();
  await expect(canvas.getByRole('button',{name:'Stop',exact:true})).toBeVisible();
 }
});

test('sheet swipe dismisses and restores its trigger',async({page})=>{
 await loadPreview(page,'/w/ws1/p/p_vale/issues');
 const trigger=page.getByRole('button',{name:'New issue',exact:true});await trigger.click();
 const dialog=page.getByRole('dialog');const box=await dialog.boundingBox();
 await page.keyboard.press('Tab');expect(await page.evaluate(()=>!!document.activeElement?.closest('[role="dialog"]'))).toBe(true);
 await dialog.dispatchEvent('touchstart',{touches:[{identifier:1,clientX:100,clientY:box.y+20}]});
 await dialog.dispatchEvent('touchend',{changedTouches:[{identifier:1,clientX:100,clientY:box.y+120}]});
 await expect(dialog).toHaveCount(0);await expect(trigger).toBeFocused();
});

test('controlled dialogs and sheets return focus after Escape',async({page})=>{
 test.setTimeout(120000);
 for(const [url,name] of [
  ['/w/ws1/chat/c_general','general: switch channel'],
  ['/w/ws1/p/p_vale/issues','New issue'],
  ['/w/ws1/p/p_vale/issues/i30','Issue properties'],
  ['/w/ws1/p/p_vale/issues/i30','Hand to an agent'],
  ['/w/ws1/agents','New agent'],
  ['/w/ws1/agents','Connect a device'],
  ['/w/ws1/agents','Start a run'],
  ['/w/ws1/history','Import'],
  ['/w/ws1/settings/codes','New code'],
  ['/w/ws1/inbox','Search'],
 ]){
  await loadPreview(page,url);const trigger=page.getByRole('button',{name,exact:true});await trigger.click();
  await expect(page.getByRole('dialog')).toBeVisible();await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);await expect(trigger).toBeFocused();
 }
 // A channel made from the switcher hands focus back to the header control, not to the closed sheet.
 await loadPreview(page,'/w/ws1/chat/c_general');const switcher=page.getByRole('button',{name:'general: switch channel',exact:true});await switcher.click();
 await page.getByRole('button',{name:'New channel',exact:true}).click();await expect(page.getByRole('dialog')).toBeVisible();
 await page.keyboard.press('Escape');await expect(page.getByRole('dialog')).toHaveCount(0);await expect(switcher).toBeFocused();
});

test('editing keeps Save and Cancel visible in a short viewport',async({page})=>{
 await page.setViewportSize({width:667,height:375});
 await openScreen(page,screens.find(s=>s[0]==='chat-edit'));
 const editor=page.locator('.message-editor');await expect(editor.getByRole('textbox',{name:'Edit message'})).toBeFocused();
 for(const height of [375,260]){
  await page.setViewportSize({width:667,height});
  await expect.poll(async()=>{
   const box=await editor.getByRole('button',{name:'Save changes',exact:true}).boundingBox();
   const viewport=await page.evaluate(()=>({height:visualViewport.height,top:visualViewport.offsetTop}));
   return box.y>=viewport.top && box.y+box.height<=viewport.top+viewport.height;
  }).toBe(true);
  await expect(editor.getByRole('button',{name:'Cancel',exact:true})).toBeVisible();
 }
 await editor.getByRole('button',{name:'Cancel',exact:true}).click();await expect(editor).toHaveCount(0);
 await expect(page.getByRole('textbox',{name:'Message #general'})).toBeVisible();
});

test('deleting a message asks first, and Cancel keeps it',async({page})=>{
 await openScreen(page,screens.find(s=>s[0]==='chat-delete'));
 const dialog=page.getByRole('alertdialog',{name:'Delete this message?'});
 await expect(dialog.getByRole('button',{name:'Delete',exact:true})).toBeVisible();
 const before=await page.locator('article').count();
 await dialog.getByRole('button',{name:'Cancel',exact:true}).click();await expect(dialog).toHaveCount(0);
 await expect(page.locator('article')).toHaveCount(before);
});

test('document tables can be edited with touch controls',async({page})=>{
 await openScreen(page,screens.find(s=>s[0]==='doc'));
 const table=page.getByRole('region',{name:/Document table/});const rows=await table.locator('tr').count();
 await table.getByText('Maya Chen',{exact:true}).click();
 await page.getByRole('button',{name:'Add block',exact:true}).click();
 await page.getByRole('menuitem',{name:'Add row below',exact:true}).click();
 await expect(table.locator('tr')).toHaveCount(rows+1);
});

test('incoming content preserves an active message edit',async({page})=>{
 await loadPreview(page,'/w/ws1/chat/c_general');
 await page.evaluate(()=>document.fonts.ready);
 await page.getByRole('textbox',{name:'Message #general'}).fill('The final launch checklist is ready to review.');
 await page.getByRole('button',{name:'Send',exact:true}).click();
 const message=page.locator('article').filter({has:page.getByText('The final launch checklist is ready to review.',{exact:true})});
 await message.getByRole('button',{name:/^More actions/}).click();
 await page.getByRole('menuitem',{name:'Edit',exact:true}).click();
 const editor=page.locator('.message-editor');await expect(editor.getByRole('textbox',{name:'Edit message'})).toBeFocused();
 await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
 const count=await page.getByRole('log').locator('article').count();
 const before=await editor.boundingBox();
 await page.evaluate(()=>window.dispatchEvent(new CustomEvent('atlas-preview-incoming',{detail:{channelId:'c_general',body:'Please check the owners and review dates in the launch checklist. '.repeat(100)}})));
 await expect(page.getByRole('log').locator('article')).toHaveCount(count+1);
 const after=await editor.boundingBox();expect(after.y).toBeCloseTo(before.y,0);
 await expect(editor.getByRole('button',{name:'Save changes'})).toBeInViewport();
});

test('visual viewport keyboard events keep document tools and chat actions visible',async({page},testInfo)=>{
 // This case loads two routes, runs axe and captures the keyboard state.
 test.setTimeout(90000);
 await page.addInitScript(()=>{
  // Headless WebKit exposes zero touch points even with hasTouch enabled.
  if(!navigator.maxTouchPoints) Object.defineProperty(navigator,'maxTouchPoints',{get:()=>5});
  const native=window.visualViewport;const viewport=new EventTarget();let height=null;let top=0;
  Object.defineProperties(viewport,{
   height:{get:()=>height??native?.height??innerHeight},width:{get:()=>native?.width??innerWidth},
   offsetTop:{get:()=>top},offsetLeft:{get:()=>0},pageTop:{get:()=>top},pageLeft:{get:()=>0},scale:{get:()=>1},
  });
  Object.defineProperty(window,'visualViewport',{value:viewport});
  window.setPreviewViewport=(nextHeight,nextTop=0)=>{height=nextHeight;top=nextTop;viewport.dispatchEvent(new Event('resize'));viewport.dispatchEvent(new Event('scroll'));};
 });
 const fits=async locator=>{
  const box=await locator.boundingBox();expect(box).not.toBeNull();
  expect(box.y).toBeGreaterThanOrEqual(23);expect(box.y+box.height).toBeLessThanOrEqual(405);
  expect(box.x).toBeGreaterThanOrEqual(0);expect(box.x+box.width).toBeLessThanOrEqual(page.viewportSize().width+1);
 };
 await loadPreview(page,'/w/ws1/p/p_vale/docs/d1');
 const editor=page.getByRole('textbox',{name:'Document content'});await editor.tap();
 await editor.press('Control+End');
 // Use the touch block control: headless WebKit has no native iOS Return key.
 await page.getByRole('button',{name:'Add block',exact:true}).tap();
 await page.getByRole('menuitem',{name:'Paragraph',exact:true}).tap();
 await page.evaluate(()=>window.setPreviewViewport(380,24));
 const toolbar=page.locator('.bn-mobile-formatting-toolbar');await expect(toolbar).toBeVisible();await fits(toolbar);
 const small=await toolbar.locator('button').evaluateAll(els=>els.filter(el=>{const r=el.getBoundingClientRect();return r.width<44||r.height<44}).map(el=>el.getAttribute('aria-label')));
 expect(small).toEqual([]);
 await page.keyboard.insertText('x');
 await expect.poll(()=>page.evaluate(()=>{
  const selection=document.getSelection();const tools=document.querySelector('.bn-mobile-formatting-toolbar');
  const range=selection?.rangeCount?selection.getRangeAt(0):null;let rect=range?.getBoundingClientRect();
  // Safari sometimes collapses to the paragraph element, giving a zero DOM range.
  if(!rect?.height&&selection?.focusNode){
   const node=selection.focusNode;
   if(node.nodeType===Node.TEXT_NODE&&selection.focusOffset>0){const char=document.createRange();char.setStart(node,selection.focusOffset-1);char.setEnd(node,selection.focusOffset);rect=char.getBoundingClientRect();}
   else if(node.nodeType===Node.ELEMENT_NODE) rect=(node.querySelector('.bn-inline-content')||node).getBoundingClientRect();
  }
  return !!rect?.height&&!!tools&&rect.top>=36&&rect.bottom<=tools.getBoundingClientRect().top-8;
 })).toBe(true);
 await editor.press('Backspace');await expect(editor.locator('.bn-inline-content').last()).toHaveText('');
 await page.keyboard.insertText('/');
 const menu=page.locator('#bn-suggestion-menu');await expect(menu).toBeVisible();await fits(menu);
 const axe=await new AxeBuilder({page}).analyze();expect(axe.violations.filter(v=>['serious','critical'].includes(v.impact))).toEqual([]);
 await expect(editor.locator('.bn-inline-content').last()).toHaveText('/');await expect(menu).toBeVisible();
 const scroll=await page.evaluate(()=>document.documentElement.scrollWidth);expect(scroll).toBeLessThanOrEqual(page.viewportSize().width);
 console.log(`doc-keyboard ${testInfo.project.use.colorScheme} ${page.viewportSize().width} ${scroll} ${testInfo.project.use.browserName}`);
 await page.screenshot({path:`${process.env.ATLAS_MOBILE_DIR || path.join(os.tmpdir(), 'atlas-mobile')}/after/doc-keyboard-${testInfo.project.use.colorScheme}-${page.viewportSize().width}-${testInfo.project.use.browserName}.png`,clip:{x:0,y:24,width:page.viewportSize().width,height:380}});
 await loadPreview(page,'/w/ws1/chat/c_general');
 await page.getByRole('textbox',{name:'Message #general'}).focus();await page.evaluate(()=>window.setPreviewViewport(380,24));
 await expect.poll(()=>page.locator('.chat-composer').evaluate(el=>Math.round(el.getBoundingClientRect().bottom))).toBe(404);
 await fits(page.getByRole('button',{name:'Send',exact:true}));
});
test('a page that fails keeps the rest of the app, and Try again brings it back',async({page})=>{
 await loadPreview(page,'/w/ws1/inbox?fail=inbox:list');
 const alert=page.getByRole('alert');
 await expect(alert).toContainText('This page could not load.');
 expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(await page.evaluate(()=>innerWidth));
 const retry=alert.getByRole('button',{name:'Try again'});
 const box=await retry.boundingBox();expect(box.height).toBeGreaterThanOrEqual(43.5);
 // The rest of the app is still there: the drawer opens and navigates.
 await page.getByRole('button',{name:/toggle sidebar|open navigation|menu/i}).first().click();
 await expect(page.getByRole('link',{name:'My issues'})).toBeVisible();
 await page.keyboard.press('Escape');
 await retry.click();
 await expect(page.getByRole('alert')).toHaveCount(0);
 await expect(page.getByRole('heading',{name:'Inbox'})).toBeVisible();
});
