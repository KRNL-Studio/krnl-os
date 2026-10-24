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
