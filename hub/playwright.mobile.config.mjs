import os from 'node:os';
import path from 'node:path';
import { defineConfig } from '@playwright/test';
// Reports and screenshots go to ATLAS_MOBILE_DIR, or a folder in the system's temporary directory.
const out = process.env.ATLAS_MOBILE_DIR || path.join(os.tmpdir(), 'atlas-mobile');
export default defineConfig({
 testDir:'./e2e', testMatch:'mobile.spec.mjs', timeout:45000, expect:{timeout:7000}, fullyParallel:true, workers:2,
 reporter:[['list'],['html',{outputFolder:`${out}/test-report`,open:'never'}]],
 outputDir:`${out}/test-results`,
 use:{baseURL:'http://localhost:3058',hasTouch:true,isMobile:true,reducedMotion:'reduce',trace:'retain-on-failure',screenshot:'only-on-failure'},
 projects:['webkit','chromium'].flatMap(browserName=>[390,375].flatMap(width=>['light','dark'].map(colorScheme=>({name:`${browserName}-${width}-${colorScheme}`,use:{browserName,viewport:{width,height:width===375?667:844},colorScheme}})))),
 webServer:{command:'npm run preview:design -- --port 3058 --strictPort',url:'http://localhost:3058',reuseExistingServer:true,timeout:120000},
});
