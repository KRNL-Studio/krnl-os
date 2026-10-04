import { defineConfig } from '@playwright/test';
export default defineConfig({
 testDir:'./e2e', testMatch:'mobile.spec.mjs', timeout:45000, expect:{timeout:7000}, fullyParallel:true, workers:2,
 reporter:[['list'],['html',{outputFolder:'/mnt/rog-data/Media/atlas-mobile/test-report',open:'never'}]],
 outputDir:'/mnt/rog-data/Media/atlas-mobile/test-results',
 use:{baseURL:'http://localhost:3058',hasTouch:true,isMobile:true,reducedMotion:'reduce',trace:'retain-on-failure',screenshot:'only-on-failure'},
 projects:['webkit','chromium'].flatMap(browserName=>[390,375].flatMap(width=>['light','dark'].map(colorScheme=>({name:`${browserName}-${width}-${colorScheme}`,use:{browserName,viewport:{width,height:width===375?667:844},colorScheme}})))),
 webServer:{command:'npm run preview:design -- --port 3058 --strictPort',url:'http://localhost:3058',reuseExistingServer:true,timeout:120000},
});
