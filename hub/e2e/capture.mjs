import { webkit, chromium } from '@playwright/test';
import { mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { screens, openScreen } from './screens.mjs';
import { writeBoxes } from '../scripts/hue-budget.mjs';
const phase = process.argv[2] || 'before';
const engine = process.env.ENGINE || 'webkit';
const heights = {390:844,375:667,430:932,360:780,844:390,667:375,932:430,780:360,1024:900,1440:900};
const widths = (process.env.WIDTHS || '390,1024,1440').split(',').map(Number);
const themes = (process.env.THEMES || 'light,dark').split(',');
const selected = process.env.SCREENS?.split(',');
const dir = process.env.OUT || `${process.env.ATLAS_MOBILE_DIR || path.join(os.tmpdir(), 'atlas-mobile')}/${phase}`;
const baseURL = process.env.BASE_URL || 'http://localhost:3058';
await mkdir(dir,{recursive:true});
// Greyscale text edges: LCD smoothing paints orange and blue fringes on black text, which the colour budget would count.
const browser = await ({webkit,chromium}[engine]).launch(engine==='chromium'?{args:['--disable-lcd-text']}:{});
const results=[];
const measurements = `${dir}/measurements-${engine}-${widths.join('-')}${selected ? '-selected' : ''}.json`;
const saveMeasurements = () => writeFile(measurements, JSON.stringify(results, null, 2));
try {
 for (const width of widths) for (const theme of themes) {
  const context=await browser.newContext({viewport:{width,height:heights[width]||900},isMobile:width<768||heights[width]<500,hasTouch:width<768||heights[width]<500,colorScheme:theme,baseURL,reducedMotion:'reduce'});
  await context.addInitScript(theme=>{localStorage.setItem('atlas.theme',theme);localStorage.setItem('atlas.issues.view','list')},theme);
  const page=await context.newPage(); page.setDefaultTimeout(15000);
  for (const screen of screens.filter(s=>!selected||selected.includes(s[0]))) {
   if(width>=768&&['navigation','project-new','search'].includes(screen[0]))continue;
   try {
    await openScreen(page,screen);
    const measure=await page.evaluate(()=>({width:innerWidth,scroll:document.documentElement.scrollWidth}));
    const shot=`${dir}/${screen[0]}-${theme}-${width}-${engine}.png`;
    await page.screenshot({path:shot});
    // What the colour budget leaves out (npm run hue-budget): the mark, avatars and user content.
    await writeBoxes(page,shot);
    results.push({name:screen[0],theme,width,...measure});console.log(screen[0],theme,width,measure.scroll);
   }catch(e){results.push({name:screen[0],theme,width,error:e.message});console.log('ERROR',screen[0],e.message.slice(0,180));if(!browser.isConnected())throw e;}
   await saveMeasurements();
  }
  await context.close();
 }
}finally{await saveMeasurements();await browser.close()}
