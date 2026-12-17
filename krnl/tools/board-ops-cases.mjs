/* The TS board operations, including malformed inputs and inverse key order, for board_ops/tests.rs.
   node tools/board-ops-cases.mjs > crates/krnl-api/src/functions/board_ops/cases.json */
import fs from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
function load(file, globals = {}) {
  const source = fs.readFileSync(new URL(`../../hub/convex/lib/${file}.ts`, import.meta.url), 'utf8').replace(/^import .*;\n/gm, '');
  const code = stripTypeScriptTypes(source).replace(/export /g, '');
  const names = file === 'textMerge' ? ['mergeText'] : ['applyBoardOp','BOARD_OP_TYPES'];
  return new Function(...Object.keys(globals), code + `;return {${names.join(',')}}`)(...Object.values(globals));
}
const { mergeText } = load('textMerge');
const { applyBoardOp, BOARD_OP_TYPES } = load('boardOps', { mergeText, fail: (_code, message) => { throw new Error(message); } });
const fresh = () => ({ id: 'b1', name: 'Board', cards: [{id:'c1',x:1,y:2,chrome:{colour:'red'},width:{value:380},height:{value:180},components:[{id:'p1',text:'Original apples'},{id:'toggle',children:[{id:'p2',title:'Nested'}]}],children:[{id:'c2',x:3,y:4,components:[]}]}], arrows:[{id:'a1',from:{cardId:'c1'},to:{cardId:'c2'}}] });
const cases=[];
const add=(board,op)=>{board=structuredClone(board);op=structuredClone(op);const start=JSON.stringify(board);let inv=null,error=null;try{inv=applyBoardOp(board,op);}catch(e){error=e.message;}cases.push([start,JSON.stringify(op),JSON.stringify(board),inv===null?null:JSON.stringify(inv),error]);};
for(const type of BOARD_OP_TYPES) {
  for(const patch of [{colour:'blue',text:'Original bananas',newKey:3},{'__proto__':null},null,[1,2],'ab']) {
    add(fresh(),{type,cardId:'c1',cmpId:'p1',parentCmpId:'toggle',index:0,to:0,x:7,y:8,width:{value:500},height:{value:250},moves:[{cardId:'c1',x:9,y:10},{cardId:'gone',x:0,y:0}],patch,base:{text:'Original'},unset:['colour','absent'],component:{id:'p3',text:'Third'},card:{id:'c3',components:[]},parentId:null,arrow:{id:'a2'},arrowId:'a1',theme:'dark',frameId:'f1',frame:{name:'Frame'}});
  }
  for(const cardId of ['missing',null,'c2']) add(fresh(),{type,cardId});
}
for(const type of BOARD_OP_TYPES) for(const index of [-2,1.8,'1',null])add(fresh(),{type,cardId:'c1',cmpId:'p1',index,to:index,component:{id:'p3'},card:{id:'new'},arrow:{id:'new'},frameId:'f',frame:{}});
// The examples above have no arrow ends. Check insertion order with a complete arrow too.
const arrow = { id: 'a2', from: { cardId: 'c2' }, to: { cardId: 'c1' } };
for (const index of [-2, 1.8, '1', null]) add(fresh(), { type: 'createArrow', index, arrow });
for (const card of [{}, { id: '' }, { id: 7 }]) add(fresh(), { type: 'createCard', card });
add({ cards: [] }, { type: 'createArrow', arrow: { ...arrow, to: { cardId: 7 } } });
// Undo can restore arrows with their original positions or as bare arrows in older history.
add(fresh(), {
  type: 'createCard',
  card: { id: 'c3' },
  arrows: [
    { index: 0, arrow: { ...arrow, to: { cardId: 'c3' } } },
    { index: 1, arrow: { id: 'broken' } },
    { ...arrow, id: 'a3', from: { cardId: 'c3' } },
    { id: 'missing', from: { cardId: 'c3' } },
  ],
});
add(fresh(),{type:'notSupported'});
add(fresh(),{type:'setBoard',patch:JSON.parse('{"__proto__":{"x":1},"z":2,"a":1}')});
const noCardId = fresh(); delete noCardId.cards[0].id;
add(noCardId,{type:'deleteCard',cardId:'c2'});
const noToggleId = fresh(); delete noToggleId.cards[0].components[1].id;
add(noToggleId,{type:'removeComponent',cardId:'c1',cmpId:'p2'});
add(noToggleId,{type:'placeComponent',cardId:'c1',cmpId:'p2',index:0});
process.stdout.write(JSON.stringify(cases)+'\n');
