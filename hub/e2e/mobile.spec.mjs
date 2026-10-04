import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { screens, openScreen } from './screens.mjs';
test.beforeEach(async ({page},testInfo)=>{
 await page.addInitScript(theme=>{localStorage.setItem('atlas.theme',theme);localStorage.setItem('atlas.issues.view','list')},testInfo.project.use.colorScheme);
});
for(const screen of screens){
 test(`${screen[0]} fits, is touchable and accessible`,async({page})=>{
  await openScreen(page,screen);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(await page.evaluate(()=>innerWidth));
  const problems=await page.evaluate(()=>{
   const visible=el=>{const r=el.getBoundingClientRect();return r.width>0&&r.height>0&&r.bottom>0&&r.top<innerHeight&&getComputedStyle(el).visibility!=='hidden'&&!el.closest('[inert],[aria-hidden="true"]')};
   const scope=document.querySelector('[role="dialog"]')||document;
   const controls=[...scope.querySelectorAll('button,[role="tab"],[role="menuitem"],[role="option"],nav a,[data-slot="button"]')].filter(visible);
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
  await page.goto(url);const area=page.getByRole('textbox',{name:url.includes('?')?'Reply in thread':'Message #general'});await area.fill('Reviewing this on my phone.');await area.focus();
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
 await page.goto('/w/ws1/inbox');const trigger=page.getByRole('button',{name:'Open navigation'});await trigger.click();
 await expect(page.getByRole('dialog')).toBeVisible();await page.keyboard.press('Escape');await expect(trigger).toBeFocused();
 await trigger.click();await page.getByRole('link',{name:'My issues',exact:true}).click();await expect(page).toHaveURL(/my-issues/);await expect(page.getByRole('dialog')).toHaveCount(0);
});
