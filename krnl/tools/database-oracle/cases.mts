import { writeFileSync, readFileSync } from 'node:fs';
import * as shared from '../../../hub/shared/databases';
import * as formula from '../../../hub/shared/databaseFormula';
import * as values from '../../../hub/convex/lib/databaseValues';

// The hub server uses UTC for datetimes without an offset.
process.env.TZ = 'UTC';
const cases: any[] = [];
// Values used by many cases are written once, under "fixtures", and named by {"$fixture": name}.
const fixtures = new Map<any, string>();
// A long string that repeats a short piece is written as {"$repeat": piece, "times": n} (with an optional
// "head" before the run and "tail" after it), and a long array of one value as {"$fill": value, "times": n},
// so the file keeps the long-text cases without their bulk.
const pack = (s: string): any => {
  if (s.length < 64) return s;
  for (let start = 0; start <= 8; start++) for (let size = 1; size <= 8; size++) {
    const head = s.slice(0, start);
    const piece = s.slice(start, start + size);
    let times = 0;
    while (s.startsWith(piece, start + times * size)) times++;
    const tail = s.slice(start + times * size);
    if (times * size >= 64 && tail.length < size && piece.startsWith(tail))
      return { $repeat: piece, times, ...(head ? { head } : {}), ...(tail ? { tail } : {}) };
  }
  return s;
};
const fill = (a: any[], each: (v: any) => any): any => a.length >= 16 && a.every((x) => JSON.stringify(x) === JSON.stringify(a[0]))
  ? { $fill: each(a[0]), times: a.length } : a.map(each);
const packAll = (v: any): any => typeof v === 'string' ? pack(v) : Array.isArray(v) ? fill(v, packAll)
  : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, packAll(x)])) : v;
const encode = (v: any): any => fixtures.has(v) ? { $fixture: fixtures.get(v) }
  : v === undefined ? { $undefined: true }
  : typeof v === 'string' ? pack(v)
  : typeof v === 'number' && (!Number.isFinite(v) || Object.is(v, -0)) ? { $number: String(Object.is(v, -0) ? '-0' : v) }
  : Array.isArray(v) ? fill(v, encode)
  : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, encode(x)])) : v;
const add = async (fn: string, args: any[], run: () => any) => {
  const c: any = { fn, args: encode(args) };
  try { c.ok = packAll((await run()) ?? null); } catch (e) { c.error = pack(e instanceof Error ? e.message : String(e)); }
  cases.push(c);
};
const s = async (fn: string, ...args: any[]) => add(fn, args, () => (shared as any)[fn](...args));
const v = async (fn: string, ...args: any[]) => add(fn, args, () => (values as any)[fn](...args));
const f = async (fn: string, ...args: any[]) => add(fn, args, () => typeof (formula as any)[fn] === 'function' ? (formula as any)[fn](...args) : (formula as any)[fn]);
const option = (id = 'o0', name = 'Red') => ({ id, name, color: 'gray' });
const prop = (type: string, settings?: any, id = type, name = type) => ({ id, name, type, ...(settings === undefined ? {} : { settings }) });
const opts = [option(), option('o1', 'Red, green'), option('o2', 'Blue'), option('o3', 'o2')];
const title = prop('title', undefined, 'title', 'Title');
const schema = [title, ...shared.propertyTypes.filter(x => x !== 'title').map(type =>
  prop(type, type === 'formula' ? { formula: { expression: '1', resultType: 'text' } }
    : type === 'rollup' ? { rollup: { relationId: 'relation', operation: 'sum' } }
    : type === 'relation' ? { relation: { databaseId: 'db' } } : { options: opts }))];
fixtures.set(schema, 'schema');
for (const name of ['propertyTypes', 'rollupOperations', 'filterOps', 'dayFilterOps', 'valuelessFilterOps', 'DATABASE_NAME_MAX', 'DATABASE_DESCRIPTION_MAX', 'ICON_MAX', 'groupLimit', 'groupTextLimit', 'JOIN_MAX'])
  await add(name, [], () => (shared as any)[name]);
for (const type of [...shared.propertyTypes, 'other', '', 3, null]) {
  await s('computed', type); await s('automatic', type); await s('resultType', { type });
}
for (const operation of [...shared.rollupOperations, 'bad', null]) await s('resultType', prop('rollup', { rollup: { operation } }));
for (const resultType of ['number', 'text', 'date', 'checkbox', '', null, 7]) await s('resultType', prop('formula', { formula: { resultType } }));
for (const x of [undefined, null, false, 0, '', 'x'.repeat(201), '😀'.repeat(201), ['😀'.repeat(201), 'small'], { start: '2026-10-09' }]) await s('groupKey', x);
for (const x of [undefined, null, true, false, 0, -0, 0.1 + 0.2, 1e21, 1e-7, '', 'o0', ['o0', 'missing'], { start: '2026-10-09' }, { start: 'a', end: 'b' }, {}]) {
  await s('displayValue', x); await s('displayValue', x, prop('select', { options: opts }));
}
for (const format of ['plain', 'comma', 'currency', 'percent']) for (const currency of format === 'currency' ? ['₹', '$'] : [undefined])
  for (const n of [0, -0, 0.29, 0.1 + 0.2, -0.0001, -0.0005, 0.0005, 1.2345, -1.2345, 1.005, 2.675, 999.9995, 125000.5, -1234567.8912, 1e21, 1e30, 1e-30, Number.MAX_VALUE, Number.MIN_VALUE, NaN, Infinity, -Infinity])
    await s('displayValue', n, prop('number', { format, currency }));
const dates = ['2026-10-09', '0000-01-01', '0099-12-31', '2000-02-29', '1900-02-29', '2026-02-30', '2026-04-31', '2026-00-01', '2026-13-01', '2026-01-00', '2026-01-32', '2026-10-09T12:34', '2026-10-09T12:34:56', '2026-10-09T12:34:56.123456Z', '2026-10-09T12:34+05:30', '2026-10-09T12:34-23:59', '2026-10-09T24:00Z', '2026-10-09T24:00:00.0001Z', '2026-10-09T24:01Z', '2026-10-09T23:60Z', '2026-10-09T23:59:60Z', '2026-10-09T12:34+24:00', '2026-10-09T12:34+05:60', '2026-10-09t12:34z', '+010000-01-01', '-000001-12-31', 'bad', '', null, 9];
for (const d of dates) await s('validDate', d);
for (const d of dates.filter(x => typeof x === 'string')) {
  await add('dateParse', [d], () => Date.parse(d));
  if (/^(?:\d{4}|[+-]\d{6})-/.test(d) || ['bad', ''].includes(d)) await s('instantMs', d);
}
for (const ms of [0, -1, 0.9, -0.9, Date.parse('0000-01-01'), Date.parse('+010000-01-01'), Date.parse('-000001-01-01'), 8640000000000000, -8640000000000000, 8640000000000001, NaN, Infinity])
  await add('toIsoString', [ms], () => new Date(ms).toISOString());
for (const type of shared.propertyTypes) for (const text of ['', '  ', 'Red', 'o2', 'Red, green, Blue', ',, a ,,b,']) await s('parseCell', text, prop(type, type === 'formula' ? { formula: { resultType: 'text' } } : { options: opts }));
for (const text of ['0', '-0', '+₹1.5', '$1,25,000.50', '7 000', '1,5', '1e21', '.5', '1.', '1e309', '%', '$', '0x10', '0b10', '0o10', '-0x10', '0Xff', 'Infinity', 'NaN', ' 10% ', '29%', '1\u00852', '1\ufeff2', '😀'.repeat(30)]) for (const strict of [true, false]) await s('parseCell', text, prop('number'), { strict });
for (const text of ['true', 'FALSE', 'yes', 'No', '1', '0', 'checked', 'UNCHECKED', ' yes ', 'maybe']) await s('parseCell', text, prop('checkbox'));
for (const text of [' a → b → c ', 'a→', '→b', '2026-10-09 → 2026-10-10', 'x']) await s('parseCell', text, prop('date'));
for (const [pieces, known, separator] of [[['Red', ' green', ' Blue'], ['Red, green'], ','], [['a', 'b', 'c'], ['a,b', 'a,b,c'], ','], [['', ' ', 'a', ''], [], ','], [['a', 'b', 'c', 'd', 'e', 'f'], ['a,b,c,d,e,f'], ','], [[' a', 'b ', 'c'], ['a|b'], '|'] ] as any[])
  await add('joinKnown', [pieces, known, separator], () => shared.joinKnown(pieces, x => known.includes(x), separator));
const baseRow = { _id: 'r😀', order: 2, values: { text: 'Alpha', date: { start: '2026-10-09T12:00+05:30' }, number: 4, nil: null } };
for (const nested of [false, true]) for (const sorts of [undefined, [], [{ propertyId: 'text' }], [{ propertyId: 'date' }, { propertyId: 'nil' }, { propertyId: 'missing' }]])
  for (const extra of [{}, { hierarchyOrder: [1, 2] }, { nestedKeys: ['n'], sortKeys: ['s'] }, { nestedKeys: [], sortKeys: [] }]) await s('rowKeys', { ...baseRow, ...extra }, { nested, sorts });
// compareCell is private in the original file; execute its unchanged source, supplying its one dependency.
const source = readFileSync(new URL('../../../hub/shared/databases.ts', import.meta.url), 'utf8');
const body = source.slice(source.indexOf('function compareCell('), source.indexOf('export function compareKeys('))
  .replace('a: CellValue, b: CellValue): number', 'a, b)').replace(/codePointAt\(([ij])\)!/g, 'codePointAt($1)');
const compareCell = new Function('stableSerialize', `${body}; return compareCell;`)(shared.stableSerialize);
for (const [a, b] of [[null, null], [1, 4], [true, false], ['😀', '\ue000'], ['a😀', 'a😀x'], [[5], [1, 2]], [[1, 'b'], [1, 'a']], [{ b: 1, a: 2 }, { a: 2, b: 1 }], [1, '1'], [[], {}], [null, false], [['😀'], ['x']]]) {
  await add('compareCell', [a, b], () => compareCell(a, b));
  for (const request of [{}, { sorts: [{ direction: 'desc' }] }]) await s('compareKeys', [a], [b], request);
}
for (const [a, b] of [[[1, 2], [1, 2, 0]], [[2], [1, 99]], [[1, 2], [1, 1]], [[1], [1]]]) await s('compareKeys', [a, 'r1'], [b, 'r2'], { nested: true, sorts: [{ direction: 'desc' }] });
for (const x of [null, 0.1 + 0.2, 1e21, 1e-7, { b: 1, a: 2, 10: 'x', 9: 'y', '01': 3, '4294967294': 4, '4294967295': 5 }, { '😀': 1, '\ue000': 2, a: { z: [1, { b: 2, a: 1 }] } }, { missing: undefined, n: null, arr: [undefined, NaN, Infinity] }]) {
  await s('stableSerialize', x);
  // The store keeps object keys in byte order (serde_json without preserve_order), and real cursor keys hold no
  // objects, so the cursor cases use byte-ordered keys. Integer-like keys would jump ahead in JS, so they are left out.
  const ordered = (v: unknown): unknown => Array.isArray(v) ? v.map(ordered) : v && typeof v === 'object'
    ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b))).map(([k, w]) => [k, ordered(w)]))
    : v;
  if (!(x && typeof x === 'object' && Object.keys(x).some((k) => /^(0|[1-9][0-9]*)$/.test(k)))) await s('encodeCursor', 'fp😀', [ordered(x)]);
}

await f('formulaLimits'); await f('formulaFunctions');
const context = { props: { Amount: 12, Name: 'Acme', Paid: true, Date: { start: '2026-10-09' }, Invoices: null }, related: [2, null, 4], now: Date.parse('2026-10-09T12:00:00Z') };
fixtures.set(context, 'context');
const evaluate = async (expr: any, ctx: any = context) => add('evaluateFormula', [expr, ctx], () => formula.evaluateFormula(typeof expr === 'string' ? formula.parseFormula(expr) : expr, { prop: name => ctx.props?.[name] ?? null, related: async () => ctx.related ?? [], now: ctx.now, steps: ctx.steps }));
const good = ['2 + 3 * 4', '-(2 + 3)', '2 ^ 3 ^ 2', '.5e2 + 1.', '+2', '!false', 'not false', 'true && false || true', 'prop("Amount") / 2', 'if(prop("Paid"), "Yes", 1 / 0)', 'false and (1 / 0 > 0)', 'true or (1 / 0 > 0)', 'and(true, not(false))', 'or(false, true)', 'empty(prop("Missing"))', 'empty(false)', 'length(prop("Name"))', 'contains(prop("Name"), "cm")', 'format(prop("Amount"))', 'concat(lower("A"), upper("b"), trim(" c "))', 'replace("abcabc", "ab", "X")', 'substring("abc", 1, 2)', 'abs(-3) + floor(1.8) + ceil(1.2) + round(1.234, 2) + sqrt(4) + pow(2, 3)', 'sum(prop("Invoices").prop("Amount"))', 'average(prop("Invoices").prop("Amount"))', 'min(4, 2)', 'max(4, 2)', 'dateBetween(date("2026-10-10"), prop("Date"), "days")', 'dateAdd(date("2026-01-31"), 1, "months")', 'now()', '"a\\n\\r\\t\\\\\\\""', "'\\u0041\\\''", 'length("😀")', 'substring("😀a", 0, 2)', 'substring("abcdef", -3, -1)', 'substring("abcdef", 3.9)', 'substring("abc", 2, 1)', 'round(-1.5)', 'round(-0.5)', '0.1 + 0.2', 'format(1e21)', 'format(1e-7)', 'sum(null)', 'average(null)', 'min(null)', 'max(null)', 'true = true', '"😀" < "\ue000"', 'empty("")', 'empty(0)', 'not(true)', '1 >= 1', '2 <= 1', '1 != 2', 'and(true,true)', 'or(false,false)'];
for (const expr of good) { await f('parseFormula', expr); await evaluate(expr); await add('formulaDependencies', [expr], () => formula.formulaDependencies(formula.parseFormula(expr))); }
const badParse = ['', 'process.exit()', 'globalThis', 'prop("Name").constructor', 'new Date()', 'Function("return 1")()', 'eval("1")', 'prop("Name")[0]', 'while(true){}', 'prop("Name").prop("X").prop("Y")', '1'.repeat(4001), '('.repeat(40) + '1' + ')'.repeat(40), Array(300).fill('1').join('+'), Array(1100).fill('1').join('+'), '"\\x"', '"\\u00zz"', '"abc', '1e999', 'unknown()', '1 2', '(1', 'sum(1,)', 'prop(1).prop("X")', 'prop("R").prop(1)', '2.prop("x")', 'sum 1', '@', '"😀" + @'];
for (const expr of badParse) await f('parseFormula', expr);
for (const expr of ['prop(1)', 'prop()', 'prop("Name" + "x")', 'prop("Amount") + sum(prop("Invoices").prop("Amount"))', 'sum(prop("Invoices").prop("Amount"),prop("Invoices").prop("Amount"))']) await add('formulaDependencies', [expr], () => formula.formulaDependencies(formula.parseFormula(expr)));
for (const expr of ['1 / 0', 'sqrt(-1)', 'pow(10,1000)', '1+true', 'round(1,100)', 'round(1,1.5)', 'date("bad")', 'date("2026-02-30")', 'now(1)', 'contains(1,2)', 'prop()', 'replace("x","","y")', 'length(1)', '1 < "2"', 'true < false', 'not(1)', 'concat(1)', 'substring("a","b")', 'dateAdd(date("2026-01-01"),0.5,"months")', 'dateAdd(date("2026-01-01"),1,"fortnights")', 'dateBetween(date("2026-01-01"),date("2026-01-01"),"bad")', 'dateAdd(date("2026-01-01"),1e20,"days")', 'format(true)', 'format(null)', 'if(false,1/0,2)', 'and(false,1/0)', 'or(true,1/0)']) await evaluate(expr);
for (const name of formula.formulaFunctions.map(x => x[0])) { await evaluate(`${name}()`); await evaluate(`${name}(1,2,3,4)`); }
for (const expr of ['prop("Amount") * 0.18', '0.18 * prop("Amount")', 'prop("Amount") + 1', 'prop("Amount") - prop("Score")', 'prop("Score") / (prop("Amount") - prop("Amount"))', 'prop("Amount") % 7', 'prop("Amount") ^ 2', '-prop("Amount")', '+prop("Amount")', 'abs(prop("Amount"))', 'round(prop("Amount"),2)', 'floor(prop("Amount"))', 'ceil(prop("Amount"))', 'sqrt(prop("Amount"))', 'pow(prop("Amount"),2)', 'pow(2,prop("Amount"))', 'sum(prop("Amount"),5)', 'prop("Amount")+true']) await evaluate(expr, { ...context, props: { Amount: null, Score: null } });
await evaluate('1+2', { ...context, steps: 1 });
await evaluate('format(prop("X"))', { ...context, props: { X: ['a', null, true, { start: '2026-01-01' }] } });
await evaluate('length(prop("X"))', { ...context, props: { X: [] } });
for (const unit of ['seconds', 'minutes', 'hours', 'days', 'weeks', 'months', 'years', 'MONTHS', 'Days']) for (const amount of [1, -1, 0.5]) {
  await evaluate(`dateAdd(date("2024-02-29T12:34:56.789Z"),${amount},"${unit}")`);
  await evaluate(`dateBetween(date("2026-01-01"),date("2024-02-29"),"${unit}")`);
}
for (const raw of [{ kind: 'call', name: 'unknown', args: [] }, { kind: 'unary', op: '-', arg: { kind: 'literal', value: true } }]) await evaluate(raw);
await evaluate('prop("X")', { ...context, props: { X: 'a'.repeat(100001) } });
await evaluate('prop("R").prop("X")', { ...context, related: Array(100001).fill(null) });
for (const expr of ['prop("X") + prop("X")', 'concat(prop("X"),prop("X"))', 'replace(prop("X"),"a","aa")']) await evaluate(expr, { ...context, props: { X: 'a'.repeat(50001) } });
for (const type of ['select', 'status', 'multi_select', 'number']) for (const x of [undefined, null, 'o0', 'o1', 'o2', 'missing', ['o0', 'o2', 'missing'], 4]) await f('formulaInput', prop(type, { options: opts }), x);
for (const type of ['number', 'text', 'date', 'checkbox']) for (const x of [null, 4, '4', true, { start: '2026-10-09' }, ['a'], formula.formulaInput(prop('select', { options: opts }), 'o0')]) await f('formulaResult', x, type);
const choices = { Status: formula.formulaInput(prop('status', { options: opts }), 'o0'), Other: formula.formulaInput(prop('select', { options: opts }), 'o2'), Tags: formula.formulaInput(prop('multi_select', { options: opts }), ['o0','o2']), Ambiguous: formula.formulaInput(prop('select', { options: opts }), 'o3') };
fixtures.set(choices, 'choices');
for (const expr of ['prop("Status") == "o0"', 'prop("Status") == "Red"', 'prop("Status") == "red"', '"Red" == prop("Status")', 'prop("Status") != "Blue"', 'prop("Other") == prop("Status")', 'prop("Status") == prop("Status")', 'prop("Ambiguous") == "o2"', 'contains(prop("Tags"),"Red")', 'contains(prop("Tags"),"o2")', 'contains(prop("Tags"),"blue")', 'contains(prop("Status"),"Re")', 'contains(prop("Status"),"o0")', 'format(prop("Tags"))', 'length(prop("Status"))', 'length(prop("Tags"))', 'upper(prop("Status"))', 'prop("Status") + "!"', 'prop("Status") < "o1"', 'prop("Tags") == prop("Tags")', 'prop("Tags") == prop("Status")']) await evaluate(expr, { ...context, props: choices });

for (const email of ['a@b.co', "O'Reilly+tag@例子.公司", 'é.२@abc.co', 'a..b@c.co', '.a@b.co', 'a@b', 'a@-b.co', 'a@b-.co', 'a b@c.co', '<a@b.co>', 'a,b@c.co', '"a"@b.co', 'a@b..co', 'a@' + 'a'.repeat(64) + '.co', 'a'.repeat(246) + '@b.co', 'a'.repeat(250) + '@b.co', '😀@b.co', 'a\n@b.co']) await v('validEmail', email);
for (const zone of ['UTC','utc','GMT','Asia/Kolkata','Asia/Calcutta','America/New_York','US/Pacific-New','Etc/GMT+5','America/Coyhaique','bad','Etc/Unknown','+05:30','Z','',null,0,true,{},'A'.repeat(65)]) await v('validTimeZone', zone);
await v('validateProperties', schema);
for (const x of [null, 1, {}, [], Array(101).fill(title), [prop('text')], [title,title]]) await v('validateProperties', x);
for (const patch of [{ id:'1bad' },{id:'a'.repeat(65)},{name:''},{name:' '},{name:'😀'.repeat(51)},{type:'other'}]) await v('validateProperties', [{...title,...patch}]);
for (const other of [prop('text',undefined,'title','Other'),prop('text',undefined,'x','TITLE'),prop('text',undefined,'x',' title'),prop('text',undefined,'other','title')]) await v('validateProperties',[title,other]);
await v('validateProperties', [title,prop('text',undefined,'other','title')], [title,prop('text',undefined,'other','title')]);
for (const flag of ['relative','hideWhenEmpty','pinned']) for (const value of [true,false,null,'false',0]) await v('validateProperties',[{...title,settings:{[flag]:value}}]);
for (const settings of [{prefix:5},{prefix:'x'.repeat(31)},{relation:{twoWay:null}},{relation:{pairedPropertyId:3}},{rollup:{propertyId:3}},{formula:{expression:3}},{formula:{expression:'1',bindings:[]}},{formula:{expression:'1',relatedBindings:{X:5}}},{format:'bad'},{currency:'EUR'},{min:'0'},{max:false},{min:4,max:2},{options:{}},{options:Array(201).fill(option())},{options:[option(),option()]},{options:[{...option(),id:'!'}]},{options:[option('a',' ')]},{options:[option('a','x'.repeat(101))]},{options:[{...option(),color:'bad'}]},{options:[{...option(),group:'bad'}]},{options:[option('o0','o1'),option('o1','Other')]}]) await v('validateProperties',[{...title,settings}]);
const old = [{...title,settings:{relative:'false',prefix:4,formula:{expression:5}}}];
await v('validateProperties',old,old);
await v('validateProperties',[{...title,settings:{relative:'false',hideWhenEmpty:null}}],[{...title,settings:{hideWhenEmpty:null,relative:'false'}}]);
await v('validateProperties',[{...title,settings:{relative:'false'}}],[{...title,settings:{relative:false}}]);
for (const settings of [undefined,{}, {formula:{expression:'1',resultType:'bad'}},{formula:{expression:'1',resultType:'number'}},{formula:{expression:'prop("Missing")',resultType:'number'}},{formula:{expression:'prop("Missing")',resultType:'number',bindings:{Missing:'title'}}},{formula:{expression:'prop(1)',resultType:'text'}},{formula:{expression:'@',resultType:'text'}}]) await v('validateProperties',[title,prop('formula',settings)]);
for (const settings of [undefined,{rollup:{}},{rollup:{relationId:'relation',operation:'bad'}},{rollup:{relationId:'title',operation:'sum'}},{rollup:{relationId:'relation',operation:'sum'}}]) await v('validateProperties',[title,prop('relation',{relation:{databaseId:'db'}}),prop('rollup',settings)]);
for (const settings of [undefined,{relation:{}},{relation:{databaseId:3}},{relation:{databaseId:''}}]) await v('validateProperties',[title,prop('relation',settings)]);
const oldOptions=[{...title,settings:{options:[option('o0','o1'),option('o1','Other')]}}];
await v('validateProperties',oldOptions,oldOptions);
for (const type of shared.propertyTypes) for (const value of [null, '', 'hello', 0, false, [], {}, ['o0']]) await v('validateCell', prop(type, type==='formula'?{formula:{resultType:'text'}}:{options:opts}), value);
for (const value of [-1,0,1,2,3,NaN,Infinity]) await v('validateCell',prop('number',{min:0,max:2}),value);
for (const value of [{start:'2026-10-09'},{start:'2026-02-30'},{start:'2026-10-09',end:'2026-10-08'},{start:'2026-10-09',end:'2026-10-10'},{start:'2026-10-09',end:null},{start:'2026-10-09',extra:1},{start:'2026-10-09',timeZone:'UTC'},{start:'2026-10-09',timeZone:'bad'},{start:'2026-10-09',timeZone:['UTC']},{start:'2026-10-09',timeZone:'+05:30'},{start:'2026-10-09',timeZone:''}]) await v('validateCell',prop('date'),value);
for (const value of [['a','a'],Array(201).fill('a'),['a'.repeat(201)],['😀'.repeat(101)],[''],[1]]) await v('validateCell',prop('relation'),value);
for (const type of ['title','text','email','phone','url']) for (const value of ['x'.repeat(type==='text'?100001:2001),'😀'.repeat(1001),'  ','a@b.co','+91 (123) 456-7890','http://example.com','https:example.com','ftp://example.com','http://','http://exa mple.com']) await v('validateCell',prop(type),value);
for (const x of [null,1,[],{}, {title:'a'}, {created_time:'a'}, {missing:'a'}, {title:null}, {number:4,checkbox:false}]) await v('validateValues',schema,x);
for (const x of [{},{title:'Hi',text:'World',email:'a@b.co',url:'https://a.co',phone:'12345',number:5},{title:['x'],text:{start:'a',end:'b'}} ,{text:'a'.repeat(100001)}]) await v('searchText',schema,x);
const leaf = (propertyId='text',op='equals',value:any='hello') => ({propertyId,op,value});
for (const op of shared.filterOps) await v('validateConfig',schema,{filters:leaf(['any_of','none_of'].includes(op)?'select':shared.dayFilterOps.includes(op)?'date':'text',op,['any_of','none_of'].includes(op)?['o0']:shared.dayFilterOps.includes(op)?3:'hello')});
for (const filters of [1,[],{op:'and'}, {op:'or',filters:[]},{op:'and',filters:[leaf(),{op:'or',filters:[leaf('number','gt',1)]}]}, leaf('missing'),leaf('text','bad'),{propertyId:'text',op:'equals'},leaf('number','contains','a'),leaf('text','contains',1),leaf('created_time','equals','a'),leaf('created_by','equals',1)]) await v('validateConfig',schema,{filters});
for (const type of ['select','status','multi_select','person','created_by','edited_by','number']) for (const list of [[],['a'],[''],[1],Array(101).fill('a'),'a']) await v('validateConfig',schema,{filters:leaf(type,'any_of',list)});
for (const type of ['date','created_time','edited_time','text','formula','rollup']) for (const n of [0,1,3650,3651,1.5,'1',null]) await v('validateConfig',schema,{filters:leaf(type,'within_past',n)});
let deep:any=leaf(); for(let i=0;i<10;i++) deep={op:'and',filters:[deep]}; await v('validateConfig',schema,{filters:deep});
await v('validateConfig',schema,{filters:{op:'and',filters:Array(100).fill(leaf())}});
for (const config of [{},null,7,[],{today:'2026-02-30'},{today:'2026-10-09T00:00Z'},{today:'2026-10-09'},{today:null},{timeZone:null},{timeZone:'UTC'},{sorts:{}},{sorts:Array(11).fill({propertyId:'text',direction:'asc'})},{sorts:[{propertyId:'text',direction:'bad'}]},{sorts:[{propertyId:'missing',direction:'asc'}]},{groupBy:'missing'},{visibleProperties:['title','title']},{visibleProperties:['missing']},{widths:{title:59}},{widths:{title:60}},{widths:{title:1000}},{widths:{title:1001}},{widths:{title:'60'}},{frozen:-1},{frozen:0.5},{frozen:22},{frozen:null},{totals:{text:'sum'}},{totals:{number:'sum'}},{totals:{number:'bad'}},{settings:{dateProperty:'text'}},{settings:{dateProperty:'date',endDateProperty:'date'}},{settings:{swimlane:'missing'}}]) await v('validateConfig',schema,config);
for (const [field,valid] of Object.entries({timelineZoom:['day','week','month','quarter'],timelineTable:[true,false],cardSize:['small','medium','large'],calendarMode:['month','week'],showEmptyGroups:[true,false]})) for (const value of [...valid,null,false,'',1,'bad']) await v('validateConfig',schema,{settings:{[field]:value}});
for (const type of ['formula','rollup','created_time','created_by','unique_id']) for (const op of ['contains','equals','empty']) await v('validateConfig',schema,{filters:leaf(type,op,type==='created_time'?3:'x')});
for (const config of [{},{unknown:true,filters:{op:'and',filters:[leaf(),leaf('missing'),leaf('number','contains','a')]},sorts:[{propertyId:'text',direction:'bad'},{propertyId:'missing',direction:'asc'}],groupBy:'missing',visibleProperties:['text','missing'],widths:{text:3,missing:9},totals:{text:'sum',number:'bad',title:'count',missing:'count'},settings:{swimlane:'missing',dateProperty:'text',endDateProperty:'date',coverProperty:'missing',cardSize:'bad'},frozen:99},{filters:leaf('missing'),groupBy:'text',frozen:null},{filters:{op:'or',filters:[]},settings:null},{sorts:[],visibleProperties:[],widths:null,totals:null,frozen:-4}]) await v('cleanConfig',schema,config);


// Deterministic floating-point samples exercise decimal rounding and exponent boundaries. The power of ten is read
// from its decimal, which every engine parses the same way. `10 ** k` is not always correctly rounded, and where it
// misses depends on the machine: Node 22.23 on CI gives 9.999999999999999e-18 for 10 ** -17, on Linux and on a Mac
// alike, while the machine that made the cases before this was off at 10 ** 23 instead (its 1e23 sample).
let seed = 0x187;
const random = () => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return (seed >>> 0) / 4294967296; };
for (let i=0;i<120;i++) {
  const n = (random() - .5) * Number(`1e${Math.floor(random()*50-25)}`);
  for (const format of ['plain','comma','currency','percent']) await s('displayValue',n,prop('number',{format,currency:i%2?'$':'₹'}));
}
for (const n of [1000000000000000100,1e23,9.999999999995,0.09999999999995,999999999999.5,999999999999.25,999999999999.75]) for (const format of ['plain','comma','percent']) await s('displayValue',n,prop('number',{format}));
for (const source of ['lower("ΟΣ")','lower("ΟΣΑ")','lower("İ")','upper("ß")','1 % 0','date("0000-02-29")','dateAdd(date("0099-01-31"),1,"months")','dateAdd(date("2026-01-31"),-2,"months")','dateAdd(date("2026-01-01"),1e20,"years")','dateBetween(date("2026-01-01"),date("2026-01-02"),"hours")']) await evaluate(source);
for (const p of [null,1,{}, {...title,name:3},{...title,name:null},{...title,id:null},{...title,id:undefined},{...title,settings:3},{...title,settings:[]},{...title,settings:{options:[null]}},{...title,settings:{options:[{...option(),name:3}]}}]) await v('validateProperties',[p]);
for (const cfg of [{filters:false},{filters:null},{sorts:false},{sorts:0},{sorts:''},{sorts:[null]},{visibleProperties:'abc'},{visibleProperties:{}},{visibleProperties:true},{visibleProperties:false},{widths:3},{totals:3},{settings:3},{settings:{timelineZoom:'bad',timelineTable:'bad',cardSize:'bad'}},{settings:{timelineTable:'bad',cardSize:'bad'}},{frozen:true}]) await v('validateConfig',schema,cfg);
for (const cfg of [{frozen:'2'},{frozen:'bad'},{settings:3},{filters:{op:'and'}},{sorts:false},{visibleProperties:'abc'}]) await v('cleanConfig',schema,cfg);

// Review additions: Intl's offset forms and the zone files' non-zone names, ASCII-only case folding, toPrecision's
// ties, Object.prototype's names as date units, and a formula whose result type is itself a formula.
for (const zone of ['+0530', '+05', '-00:00', '+24:00', '+05:30:00', 'Factory', 'posixrules', 'localtime', 'posix/Asia/Kolkata', 'right/UTC', 'ASIA/KOLKATA', 'EST5EDT', 'GMT0']) {
  await v('validTimeZone', zone); await v('validateCell', prop('date'), { start: '2026-10-09', timeZone: zone });
}
for (const text of ['CHEC\u212AED', 'TRUE', 'yEs']) await s('parseCell', text, prop('checkbox'));
for (const n of [100000000000.5, -100000000000.5, 0.000000000012345678901235, 2.5e-300]) await s('displayValue', n, prop('number', { format: 'percent' }));
for (const unit of ['constructor', '__proto__']) {
  await evaluate(`dateBetween(date("2026-01-02"),date("2026-01-01"),"${unit}")`);
  await evaluate(`dateAdd(date("2026-01-01"),1,"${unit}")`);
}
const loop = prop('formula', { formula: { expression: '1', resultType: 'formula' } });
await s('parseCell', '1', loop); await v('validateCell', loop, 1);

const destination = new URL('../../crates/krnl-api/src/functions/database_cases.json', import.meta.url);
// One case per line, so a change to the TS shows as a readable diff.
const fixtureEntries = [...fixtures].map(([value, name]) => `    ${JSON.stringify(name)}: ${JSON.stringify(encode(structuredClone(value)))}`);
writeFileSync(destination, `{\n  "fixtures": {\n${fixtureEntries.join(',\n')}\n  },\n  "cases": [\n${cases.map(c => `    ${JSON.stringify(c)}`).join(',\n')}\n  ]\n}\n`);
const counts = Object.fromEntries(['shared','formula','values'].map(m => [m,cases.filter(c => m==='shared' ? !(c.fn in formula) && !(c.fn in values) && !['evaluateFormula','formulaDependencies'].includes(c.fn) : m==='formula' ? c.fn in formula : c.fn in values).length]));
console.log(JSON.stringify({total:cases.length, counts}));
