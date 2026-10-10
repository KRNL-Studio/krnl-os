import { webkit } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
const b=await webkit.launch();const c=await b.newContext({viewport:{width:390,height:844},isMobile:true,hasTouch:true});const p=await c.newPage();
for(const route of ['chat/c_general','p/p_vale/issues','p/p_vale/docs/d1','agents','settings/members']){
 await p.goto(`http://localhost:3058/w/ws1/${route}`); await p.locator('h1').waitFor(); if(route.includes('docs/d1')) { await p.getByRole('textbox',{name:'Document content'}).click(); await p.getByRole('toolbar',{name:'Document tools'}).waitFor(); }await p.waitForTimeout(500);
 const a=await new AxeBuilder({page:p}).analyze(); console.log(route,JSON.stringify(a.violations.filter(v=>['serious','critical'].includes(v.impact)).map(v=>({id:v.id,nodes:v.nodes.map(n=>({target:n.target,summary:n.failureSummary}))}))));
}await b.close();
