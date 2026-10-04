import { webkit, chromium } from '@playwright/test';
import { mkdir, writeFile } from 'node:fs/promises';
import { screens, openScreen } from './screens.mjs';
const phase = process.argv[2] || 'before';
const engine = process.env.ENGINE || 'webkit';
const heights = {390:844,375:667,430:932,360:780,844:390,667:375,932:430,780:360,1024:900,1440:900};
const widths = (process.env.WIDTHS || '390,1024,1440').split(',').map(Number);
const selected = process.env.SCREENS?.split(',');
const dir = `/mnt/rog-data/Media/atlas-mobile/${phase}`;
await mkdir(dir,{recursive:true});
const browser = await ({webkit,chromium}[engine]).launch();
const results=[];
try {
 for (const width of widths) for (const theme of ['light','dark']) {
  const context=await browser.newContext({viewport:{width,height:heights[width]||900},isMobile:width<768||heights[width]<500,hasTouch:width<768||heights[width]<500,colorScheme:theme,baseURL:'http://localhost:3058',reducedMotion:'reduce'});
  await context.addInitScript(theme=>{localStorage.setItem('atlas.theme',theme);localStorage.setItem('atlas.issues.view','list')},theme);
  const page=await context.newPage(); page.setDefaultTimeout(15000);
  for (const screen of screens.filter(s=>!selected||selected.includes(s[0]))) {
   if(width>=768&&['navigation','project-new','search'].includes(screen[0]))continue;
   try {
    await openScreen(page,screen);
    const measure=await page.evaluate(()=>({width:innerWidth,scroll:document.documentElement.scrollWidth}));
    await page.screenshot({path:`${dir}/${screen[0]}-${theme}-${width}-${engine}.png`});
    results.push({name:screen[0],theme,width,...measure});console.log(screen[0],theme,width,measure.scroll);
   }catch(e){results.push({name:screen[0],theme,width,error:e.message});console.log('ERROR',screen[0],e.message.slice(0,180));}
  }
  await context.close();
 }
}finally{await browser.close()}
await writeFile(`${dir}/measurements-${engine}-${widths.join('-')}${selected ? '-selected' : ''}.json`,JSON.stringify(results,null,2));
