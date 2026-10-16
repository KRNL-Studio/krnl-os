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
    // Inline, with no variable in between.
    { code: `const open = (await ctx.db.query('runs').take(100)).filter((r) => !r.endedAt);`, errors: [found('take')] },
  ],
});
