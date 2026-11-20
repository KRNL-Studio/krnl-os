// Atlas's own lint rules (eslint/atlas.js), checked on the shapes of the mistakes they exist for.
import { RuleTester } from 'eslint';
import { afterAll, describe, it } from 'vitest';
import tseslint from 'typescript-eslint';
import atlas from '../eslint/atlas.js';

RuleTester.describe = describe;
RuleTester.it = it;
RuleTester.afterAll = afterAll;

const tester = new RuleTester({ languageOptions: { parser: tseslint.parser, ecmaVersion: 2022, sourceType: 'module' } });
const found = (kind: 'take' | 'paginate') => ({ messageId: 'found', data: { kind } });

tester.run('atlas/filter-after-limit', atlas.rules['filter-after-limit'], {
  valid: [
    // The fix: filter while walking, so refused rows never count.
    `const found = await takeVisible(ctx.db.query('issues').withIndex('by_projectId', (q) => q.eq('projectId', p)), 200, (i) => ac.can(i));`,
    // Narrowed before the limit (the AG-11 fix).
    `const rows = await ctx.db.query('runs').withIndex('by_device', (q) => q.eq('device', d)).filter((q) => q.eq(q.field('endedAt'), undefined)).take(50);`,
    // Every row is used: mapping is not filtering.
    `const rows = await ctx.db.query('docs').take(20); return rows.map((r) => r.title);`,
    // A loop that stops early does not drop rows from the middle.
    `const rows = await ctx.db.query('docs').take(20); for (const r of rows) { if (done) break; use(r); }`,
    // A cursor walk that reschedules itself (compact): every row is read in turn, so a skipped one hides nothing.
    `const rows = await ctx.db.query('docRevisions').paginate({ numItems: 50, cursor }); for (const row of rows.page) { if (row.protected) continue; await ctx.db.delete(row._id); } await ctx.scheduler.runAfter(0, self, { cursor: rows.continueCursor });`,
    // A cursor walk the client drives to the end (databases undo): the cursor goes back, the rows do not.
    `const page = await ctx.db.query('databaseChanges').paginate({ numItems: 500, cursor }); for (const c of page.page) { if (c.undoneBy) continue; restored++; } return { cursor: page.isDone ? null : page.continueCursor, restored };`,
    // An array's own filter, not a limited read.
    `const ids = list.filter(Boolean);`,
  ],
  invalid: [
    // SEC-13 (38c6782): an assignee's first 500 issues, then narrowed by project.
    {
      code: `let rows = []; rows = await ctx.db.query('issues').withIndex('by_assignee', (q) => q.eq('assigneeId', a)).take(500); if (project) rows = rows.filter((i) => i.projectId === project);`,
      errors: [found('take')],
    },
    // ISSUE-5 (41c936c): a status column's first 1000, then rows in closed folders skipped.
    {
      code: `const issues = await ctx.db.query('issues').withIndex('by_status', (q) => q.eq('status', s)).take(1000); for (const issue of issues) { if (!(await ac.open(issue.folderId))) continue; rows.push(issue); }`,
      errors: [found('take')],
    },
    // The library listing (12e4eb3): a page of documents, then filtered by access.
    {
      code: `const rows = await ctx.db.query('docs').withIndex('by_workspaceId', (q) => q.eq('workspaceId', w)).paginate(opts); const page = rows.page.filter((d) => canSee(d));`,
      errors: [found('paginate')],
    },
    // A page skipped row by row with no cursor follow-up: the rest of the walk never happens.
    {
      code: `const rows = await ctx.db.query('docs').paginate(opts); for (const d of rows.page) { if (!canSee(d)) continue; out.push(d); } return out;`,
      errors: [found('paginate')],
    },
    // The library listing before 12e4eb3: the cursor is returned, but beside a short page the client stops at.
    {
      code: `const rows = await ctx.db.query('docs').paginate(opts); const page = []; for (const doc of rows.page) { if (!canSee(doc)) continue; page.push(doc); } return { page, isDone: rows.isDone, continueCursor: rows.isDone ? '' : encodeCursor(scope, rows.continueCursor) };`,
      errors: [found('paginate')],
    },
    // Inline, with no variable in between.
    { code: `const open = (await ctx.db.query('runs').take(100)).filter((r) => !r.endedAt);`, errors: [found('take')] },
  ],
});

tester.run('atlas/enter-while-composing', atlas.rules['enter-while-composing'], {
  valid: [
    // The fix: Enter is left to the input method while it composes.
    `const f = (e) => { if (e.key === 'Enter' && !composing(e)) send(); };`,
    `const f = (e) => { if (e.nativeEvent.isComposing) return; if (e.key === 'Enter') save(); };`,
    // Page shortcuts check it through pageKey.
    `const f = (e) => { if (!pageKey(e)) return; if (e.key === 'Enter') open(); };`,
    // Other keys are not Enter.
    `const f = (e) => { if (e.key === 'Escape') close(); };`,
  ],
  invalid: [
    // A chat message or a title sent half typed, mid-composition.
    { code: `const f = (e) => { if (e.key === 'Enter') send(); };`, errors: [{ messageId: 'found' }] },
    { code: `<input onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()} />`, errors: [{ messageId: 'found' }], languageOptions: { parserOptions: { ecmaFeatures: { jsx: true } } } },
  ],
});

tester.run('atlas/no-smooth-scroll', atlas.rules['no-smooth-scroll'], {
  valid: [
    // The fix: the helpers jump when the reader wants less motion.
    `glideIntoView(document.getElementById(id), { block: 'start' });`,
    `glideTo(scroll.current, { left: 0 });`,
    // Instant and automatic scrolls move nothing slowly.
    `link.scrollIntoView({ behavior: 'instant', block: 'nearest' });`,
    `el.scrollTo({ top: 0, behavior: 'auto' });`,
    // A different property that happens to hold the word.
    `const style = { arrows: 'smooth' };`,
  ],
  invalid: [
    // DocEditor, RowPage, Views and Timeline each did this before KOB-41.
    { code: `element?.scrollIntoView({ block: 'start', behavior: 'smooth' });`, errors: [{ messageId: 'found' }] },
    { code: `scroll.current?.scrollTo({ left: i * columnWidth, behavior: 'smooth' });`, errors: [{ messageId: 'found' }] },
    { code: `window.scrollTo({ top: 0, 'behavior': 'smooth' });`, errors: [{ messageId: 'found' }] },
  ],
});

const jsx = { languageOptions: { parserOptions: { ecmaFeatures: { jsx: true } } } };

tester.run('atlas/type-scale', atlas.rules['type-scale'], {
  valid: [
    // The fix: a step of the scale.
    { code: `<p className="text-xs text-muted-foreground" />`, ...jsx },
    `const title = cn('text-2xl font-bold tracking-[-0.03em]', big && 'sm:text-xl');`,
    // em follows the parent's size, as inline code does inside prose.
    `const code = 'font-mono text-[0.9em]';`,
    // Arbitrary values that are not font sizes.
    `const box = 'size-[18px] leading-[1.08] tracking-[0.14em] max-w-[12rem]';`,
  ],
  invalid: [
    // KOB-166: 26 sizes had drifted in, such as these.
    { code: `<span className="text-[11.5px] text-muted-foreground" />`, ...jsx, errors: [{ messageId: 'found', data: { size: '11.5px' } }] },
    { code: `const title = 'font-display text-[1.5rem] font-bold sm:text-[1.75rem]';`, errors: [{ messageId: 'found', data: { size: '1.5rem' } }, { messageId: 'found', data: { size: '1.75rem' } }] },
    { code: 'const pill = `rounded ${on ? "x" : "y"} text-[10px]!`;', errors: [{ messageId: 'found', data: { size: '10px' } }] },
    // In a cva() variant or a lookup table, not only in className; and 14px written as rem (KOB-166 left 0.875rem in the database CSS).
    { code: `const v = cva('', { variants: { size: { sm: 'max-md:text-[0.875rem]', md: 'text-[14px]' } } });`, errors: [{ messageId: 'found', data: { size: '0.875rem' } }, { messageId: 'found', data: { size: '14px' } }] },
  ],
});

tester.run('atlas/token-colours', atlas.rules['token-colours'], {
  valid: [
    // The fix: tokens, which have a dark value and a contrast check.
    { code: `<span className="text-danger-fg bg-success-bg border-accent-500/40 bg-brand" />`, ...jsx },
    // A mix of tokens is still tokens.
    `const hover = 'hover:bg-[color-mix(in_oklch,var(--secondary),var(--foreground)_5%)]';`,
    // White and black are not palette hues: overlays and text on a filled colour.
    `const scrim = 'bg-black/25 text-white';`,
    // A hex value that is data, not a class: a project's colour, a logo's fill.
    `const TONES = ['#5b4bff', '#1f7ae0'];`,
    // Words that only look like colours.
    `const label = 'Ordered from-left to-right, gray area';`,
    // The two shadow tokens: a hairline and the one soft shadow for floating layers.
    `const lift = 'shadow-raised hover:shadow-float';`,
  ],
  invalid: [
    // KOB-166: the releases pages wrote one orange six ways, none of them with a dark value.
    { code: `const stamp = 'border-2 border-orange-500 text-orange-500';`, errors: [{ messageId: 'palette' }, { messageId: 'palette' }] },
    { code: `<span className="text-red-600 dark:text-red-400" />`, ...jsx, errors: [{ messageId: 'palette' }, { messageId: 'palette' }] },
    { code: `const tint = 'bg-emerald-500/12';`, errors: [{ messageId: 'palette' }] },
    // A literal colour in the class.
    { code: `const line = 'bg-[#e8e8ee] text-[rgb(23_20_31/0.6)]';`, errors: [{ messageId: 'literal' }, { messageId: 'literal' }] },
    // Gradient stops, placeholders and shadows take colours too.
    { code: `const glow = 'bg-linear-to-r from-sky-500 to-violet-500/40 placeholder:text-zinc-400 shadow-orange-500/20';`, errors: [{ messageId: 'palette' }, { messageId: 'palette' }, { messageId: 'palette' }, { messageId: 'palette' }] },
  ],
});

tester.run('atlas/system-select', atlas.rules['system-select'], {
  valid: [
    // The fix: the system Select, through OptionSelect or the primitives.
    { code: `<OptionSelect aria-label="Role" value={role} onChange={setRole} options={roles} />`, ...jsx },
    { code: `<Select value={v}><SelectTrigger><SelectValue /></SelectTrigger></Select>`, ...jsx },
    // A property type called select is data, not a control.
    `const status = properties.find((p) => p.type === 'select');`,
  ],
  invalid: [
    // NativeSelect before KOB-166 (88c5dc02): a styled browser menu that took none of the tokens.
    {
      code: `<span><select value={value} onChange={(e) => onChange(e.target.value)} className="h-8 appearance-none">{options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}</select></span>`,
      ...jsx,
      errors: [{ messageId: 'found' }],
    },
  ],
});
