// Atlas's own lint rules (eslint/atlas.js), checked on the shapes of the mistakes they exist for.
import { fileURLToPath } from 'node:url';
import { ESLint, RuleTester } from 'eslint';
import { afterAll, describe, expect, it } from 'vitest';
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

tester.run('atlas/type-scale in styles and SVG', atlas.rules['type-scale'], {
  valid: [
    // The fix: a token, or a size that follows the parent.
    { code: `<span style={{ fontSize: 'var(--text-xs)' }} />`, ...jsx },
    { code: `<code style={{ fontSize: '0.9em' }} />`, ...jsx },
    { code: `<p style={{ fontSize: big ? 'var(--text-lg)' : 'inherit' }} />`, ...jsx },
    // A size worked out at run time is not a literal; the type is checked where it comes from.
    { code: `<span style={{ fontSize: size }} />`, ...jsx },
    // An SVG text in user units, on the scale.
    { code: `<text x={4} y={20} fontSize="20">Plan</text>`, ...jsx },
    { code: `<text fontSize={13}>Plan</text>`, ...jsx },
    // Other style properties are not sizes.
    { code: `<div style={{ width: 22, lineHeight: '18px' }} />`, ...jsx },
  ],
  invalid: [
    // shell/Avatar.tsx before KOB-166 set initials in a pixel size worked out from the avatar.
    { code: `<span style={{ fontSize: 14 }} />`, ...jsx, errors: [{ messageId: 'style', data: { size: '14' } }] },
    { code: `<span style={{ 'font-size': '12.5px' }} />`, ...jsx, errors: [{ messageId: 'style', data: { size: "'12.5px'" } }] },
    { code: `<span style={{ fontSize: wide ? '1.375rem' : 13 }} />`, ...jsx, errors: [{ messageId: 'style', data: { size: "'1.375rem'" } }, { messageId: 'style', data: { size: '13' } }] },
    { code: 'const el = <span style={{ fontSize: `${size}px` }} />;', ...jsx, errors: [{ messageId: 'style' }] },
    { code: `<span style={{ font: '600 13px/18px Geist' }} />`, ...jsx, errors: [{ messageId: 'style' }] },
    // boards/BoardThumbnail.tsx set a card title in the thumbnail at 22.
    { code: `<text x={18} y={36} fill="var(--foreground)" fontSize="22">Plan</text>`, ...jsx, errors: [{ messageId: 'svg', data: { size: '22' } }] },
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

tester.run('atlas/token-colours in styles', atlas.rules['token-colours'], {
  valid: [
    // The fix: a token, or a mix of tokens.
    { code: `<span style={{ color: 'var(--danger-fg)', background: 'color-mix(in oklch, var(--brand) 12%, transparent)' }} />`, ...jsx },
    // An identity hue is a number the .id-tint class turns into a colour per theme.
    { code: `<span className="id-tint" style={{ '--h': hueOf(name) }} />`, ...jsx },
    // A colour from data (a project's colour, a logo) is a value, not a literal in the style.
    { code: `<span style={{ background: project.color }} />`, ...jsx },
    { code: 'const el = <span style={{ color: `oklch(var(--idt-l) var(--id-c) ${hue})` }} />;', ...jsx },
    // Not colours.
    { code: `<div style={{ width: 22, transform: 'rotate(3deg)', gridArea: 'a' }} />`, ...jsx },
  ],
  invalid: [
    // boards/useBoardPresence.ts drew a person with no known colour in '#666'.
    { code: `<span style={{ background: p.colour ?? '#666' }} />`, ...jsx, errors: [{ messageId: 'style' }] },
    { code: `<span style={{ color: '#fff', borderColor: 'rgb(28 28 27 / 0.2)' }} />`, ...jsx, errors: [{ messageId: 'style' }, { messageId: 'style' }] },
    { code: 'const el = <i style={{ backgroundColor: `oklch(0.5 0.15 ${hue})` }} />;', ...jsx, errors: [{ messageId: 'style' }] },
    { code: `<div style={{ boxShadow: '0 1px 2px #0002', '--who': '#6d28d9' }} />`, ...jsx, errors: [{ messageId: 'style' }, { messageId: 'style' }] },
  ],
});

tester.run('atlas/system-select', atlas.rules['system-select'], {
  valid: [
    // The fix: the system Select, through OptionSelect or the primitives.
    { code: `<OptionSelect aria-label="Role" value={role} onChange={setRole} options={roles} />`, ...jsx },
    { code: `<Select value={v}><SelectTrigger><SelectValue /></SelectTrigger></Select>`, ...jsx },
    // A property type called select is data, not a control.
    `const status = properties.find((p) => p.type === 'select');`,
    // Dates: the DateField, and the inputs that are not dates.
    { code: `<DateField value={due} onChange={setDue} placeholder="No due date" aria-label="Due date" />`, ...jsx },
    { code: `<DateField withTime value={when} onChange={setWhen} placeholder="Not scheduled" aria-label="Schedule" />`, ...jsx },
    { code: `<><Input inputMode="numeric" placeholder="09:00" value={time} /><Input type={kind === 'number' ? 'number' : 'text'} /></>`, ...jsx },
    `const type = property.type === 'date' ? 'date' : 'text';`,
  ],
  invalid: [
    // NativeSelect before KOB-166 (88c5dc02): a styled browser menu that took none of the tokens.
    {
      code: `<span><select value={value} onChange={(e) => onChange(e.target.value)} className="h-8 appearance-none">{options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}</select></span>`,
      ...jsx,
      errors: [{ messageId: 'found' }],
    },
    // The same menu made without JSX.
    { code: `const pick = document.createElement('select');`, errors: [{ messageId: 'found' }] },
    // New issue's due date before KOB-166: empty, Safari showed today's date in full ink.
    { code: `<input type="date" value={due} onChange={(e) => setDue(e.target.value)} aria-label="Due date" />`, ...jsx, errors: [{ messageId: 'date', data: { type: 'date' } }] },
    // The database cell's date editor.
    {
      code: `<Input type={withTime ? 'datetime-local' : 'date'} value={start} />`,
      ...jsx,
      errors: [{ messageId: 'date', data: { type: 'datetime-local' } }, { messageId: 'date', data: { type: 'date' } }],
    },
    // The time inside DateField's calendar until the review of KOB-166: '12:00 AM' with the browser's clock icon, under
    // a field that read 00:00.
    { code: `<Input type="time" value={time || '09:00'} disabled={!day} className="h-8 w-28" />`, ...jsx, errors: [{ messageId: 'date', data: { type: 'time' } }] },
  ],
});

tester.run('atlas/system-dialog', atlas.rules['system-dialog'], {
  valid: [
    // The fix: the app's confirm, and the primitives.
    `if (await confirmAction({ title: 'Delete this?', confirmLabel: 'Delete', destructive: true })) remove();`,
    { code: `<ConfirmDialog open={open} onOpenChange={setOpen} title="Delete it?" confirmLabel="Delete" onConfirm={remove} />`, ...jsx },
    { code: `<Dialog open={open}><DialogContent>…</DialogContent></Dialog>`, ...jsx },
    // A local function called confirm (the product docs Unlink dialog) is not the browser's.
    `async function confirm() { await unlink(); } confirm();`,
    `const confirm = () => send(); button.onclick = () => confirm();`,
    // Other roles, and a selector that looks for dialogs.
    { code: `<p role="status">Saved</p>`, ...jsx },
    `el.setAttribute('role', 'status'); const open = document.querySelector('[role="dialog"][data-open]');`,
  ],
  invalid: [
    // Before KOB-166 a knowledge page asked with the browser's confirm, which some embedded views answer false at once.
    { code: `if (!confirm('Delete this page?')) return;`, errors: [{ messageId: 'confirm' }] },
    { code: `if (window.confirm('Remove the key?')) revoke();`, errors: [{ messageId: 'confirm' }] },
    { code: `const ok = globalThis.confirm('Sure?');`, errors: [{ messageId: 'confirm' }] },
    // A box that only says it is a dialog: no focus trap, no Escape, no focus back where it came from.
    { code: `<div role="dialog" aria-modal="true" className="fixed inset-0">…</div>`, ...jsx, errors: [{ messageId: 'role', data: { role: 'dialog' } }] },
    { code: `<section role={'alertdialog'} />`, ...jsx, errors: [{ messageId: 'role', data: { role: 'alertdialog' } }] },
    { code: `panel.setAttribute('role', 'dialog');`, errors: [{ messageId: 'role', data: { role: 'dialog' } }] },
  ],
});

// The overhaul's rules (docs/design/kernel-ui-spec.md 8): on for migrated folders from wave 2.0, everywhere in wave 5.
tester.run('atlas/class-discipline', atlas.rules['class-discipline'], {
  valid: [
    { code: `<div className="transition-colors duration-(--dur-fast) font-medium rounded-md h-9 w-60" />`, ...jsx },
    // A calc with no px in it, a rem or a percentage is not a px size.
    { code: `<div className="max-h-[calc(100dvh-2rem)] w-[calc(100%-1rem)] max-w-[12rem] min-h-16 h-(--h-44)" />`, ...jsx },
    `const tracking = 'tracking-tight';`,
    // The one ring, placed inside a tab; a ring that is not about focus (today in a calendar); white is not text-white-ish.
    { code: `<a className="focus-visible:rounded-md focus-visible:-outline-offset-2 data-today:ring-1 data-today:ring-border text-primary-foreground" />`, ...jsx },
    // A popup that shows on focus keeps its elevation.
    { code: `<nav className="sr-only focus-within:not-sr-only focus-within:shadow-float" />`, ...jsx },
  ],
  invalid: [
    { code: `<div className="transition-all hover:-translate-y-px" />`, ...jsx, errors: [{ messageId: 'found' }] },
    { code: `<p className="text-lg font-bold" />`, ...jsx, errors: [{ messageId: 'found' }] },
    { code: `<span className="size-2.5 rounded-sm" />`, ...jsx, errors: [{ messageId: 'found' }] },
    // The sidebar's project mark and the header crumbs before the overhaul.
    { code: `<span className="rounded-[3px] tracking-[-0.02em]" />`, ...jsx, errors: [{ messageId: 'found' }, { messageId: 'found' }] },
    { code: 'const c = `h-[30px] md:w-[18px] size-[18px]`;', errors: [{ messageId: 'found' }, { messageId: 'found' }, { messageId: 'found' }] },
    // The agent table's group row and the old dark-only button patches (spec 9, item 6).
    { code: `<TableRow className="bg-muted/40 hover:bg-muted/40" />`, ...jsx, errors: [{ messageId: 'found' }] },
    { code: `<div className="bg-black/5 dark:bg-white/10" />`, ...jsx, errors: [{ messageId: 'found' }] },
    // U72: the doc column at 828px, a table at 700px, the mention list at 280px.
    { code: `<article className="mx-auto max-w-[828px]" />`, ...jsx, errors: [{ messageId: 'found', data: { name: 'max-w-[828px]', why: 'is a width or height in pixels; use a step, a PageBody width or calc(var(--spacing) * n) (spec 2.7)' } }] },
    { code: 'const c = `sm:min-w-[700px] max-h-[min(280px,45vh)] min-h-[40px]`;', errors: [{ messageId: 'found' }, { messageId: 'found' }, { messageId: 'found' }] },
    // U30: the box-shadow rings and the hidden ones (ProjectTabs, FormulaEditor, EnableDialog, the doc title).
    { code: `<Link className="focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none" />`, ...jsx, errors: [{ messageId: 'found' }, { messageId: 'found' }, { messageId: 'found' }] },
    { code: `<div className="focus-within:ring-3 focus-within:ring-ring" />`, ...jsx, errors: [{ messageId: 'found' }, { messageId: 'found' }] },
    // The same rings and hidden rings behind a prefixed focus variant, or as a border.
    { code: `<div className="keyboard-focus-within:ring-2 group-focus-visible:outline-hidden focus-visible:border-ring focus:outline-0" />`, ...jsx, errors: [{ messageId: 'found' }, { messageId: 'found' }, { messageId: 'found' }, { messageId: 'found' }] },
    { code: `const field = 'outline-none focus-visible:ring-0';`, errors: [{ messageId: 'found', data: { name: 'focus-visible:ring-0', why: 'draws a second focus ring or hides the one ring; index.css draws it, and a framed field takes data-field-frame (spec 2.10)' } }] },
    // U58: white in both themes, on the Inbox count and the release logos.
    { code: `<span className="data-waiting:bg-primary-fill data-waiting:text-white text-white/80" />`, ...jsx, errors: [{ messageId: 'found' }, { messageId: 'found' }] },
  ],
});

tester.run('atlas/no-primary-fill', atlas.rules['no-primary-fill'], {
  valid: [{ code: `<Button variant="attention">Answer</Button>`, ...jsx }, `const c = 'bg-primary text-primary-foreground';`],
  invalid: [
    { code: `<button className="bg-primary-fill text-white">New issue</button>`, ...jsx, errors: [{ messageId: 'found' }] },
    { code: `const c = cn('hover:bg-primary-fill/90');`, errors: [{ messageId: 'found' }] },
  ],
});

tester.run('atlas/no-interactive-title', atlas.rules['no-interactive-title'], {
  valid: [
    { code: `<Hint label="New issue"><Button aria-label="New issue" /></Hint>`, ...jsx },
    // A title on something that does nothing is a plain label (an abbreviation, a truncated cell).
    { code: `<span title={full}>{short}</span>`, ...jsx },
    { code: `<PageHeader title="Inbox" />`, ...jsx },
  ],
  invalid: [
    { code: `<Button title="New project" aria-label="New project" />`, ...jsx, errors: [{ messageId: 'found', data: { name: 'Button' } }] },
    { code: `<button title="Copy" onClick={copy} />`, ...jsx, errors: [{ messageId: 'found', data: { name: 'button' } }] },
    { code: `<div role="button" title="Open" />`, ...jsx, errors: [{ messageId: 'found', data: { name: 'div' } }] },
    { code: `<span onClick={open} title="Open" />`, ...jsx, errors: [{ messageId: 'found', data: { name: 'span' } }] },
  ],
});

tester.run('atlas/no-raw-controls', atlas.rules['no-raw-controls'], {
  valid: [
    { code: `<><Button variant="ghost">Go</Button><Input value={v} /><Textarea variant="bare" /></>`, ...jsx },
    // A bare element that only says what a primitive renders as: the sidebar's sub-link drawn as a button.
    { code: `<SidebarMenuSubButton render={<button type="button" aria-label="New folder" onClick={add} />}>New folder</SidebarMenuSubButton>`, ...jsx },
  ],
  invalid: [
    { code: `<button type="button" onClick={go}>Go</button>`, ...jsx, errors: [{ messageId: 'found', data: { name: 'button' } }] },
    { code: `<input value={v} />`, ...jsx, errors: [{ messageId: 'found', data: { name: 'input' } }] },
    // U72: five raw text areas had none of the field's frame or ring (the release title, the composer, a formula).
    { code: `<textarea rows={1} value={v} className="w-full resize-none bg-transparent outline-none" />`, ...jsx, errors: [{ messageId: 'found', data: { name: 'textarea' } }] },
    // The workspace switcher before wave 5: a trigger drawn by hand, with its own height, padding and hover.
    {
      code: `<DropdownMenuTrigger render={<button type="button" className="flex h-7 w-full items-center rounded-md px-1.5 hover:bg-fill-hover" />}>{name}</DropdownMenuTrigger>`,
      ...jsx,
      errors: [{ messageId: 'found', data: { name: 'button' } }],
    },
  ],
});

tester.run('atlas/no-loading-text', atlas.rules['no-loading-text'], {
  valid: [
    { code: `<QueryState data={d} skeleton={<ListSkeleton />} empty={<Empty line="No issues" />}>{(d) => <Rows d={d} />}</QueryState>`, ...jsx },
    // Not shown in the page: a log line, and a label a screen reader speaks.
    `console.log('Loading…');`,
    { code: `<Spinner aria-label="Loading…" />`, ...jsx },
  ],
  invalid: [
    { code: `<p className="text-muted-foreground">Loading…</p>`, ...jsx, errors: [{ messageId: 'found' }] },
    { code: `<div>{ready ? children : 'Opening...'}</div>`, ...jsx, errors: [{ messageId: 'found' }] },
  ],
});

tester.run('atlas/attention-variant', atlas.rules['attention-variant'], {
  valid: [{ code: `<Button variant="ghost">New issue</Button>`, ...jsx }],
  invalid: [
    { code: `<Button variant="attention">New issue</Button>`, ...jsx, errors: [{ messageId: 'found' }] },
    { code: `<Button variant={waiting ? 'attention' : 'ghost'} />`, ...jsx, errors: [{ messageId: 'found' }] },
  ],
});

tester.run('atlas/no-old-names', atlas.rules['no-old-names'], {
  valid: [
    { code: `<><Button variant="primary" /><Button variant="danger" /><Avatar size="sm" name={n} /></>`, ...jsx },
    `import { PageHeader, PageBody } from '@/shell/PageHeader';`,
    `import { Empty } from '@/components/ui/empty';`,
    // The named sizes, a floor under a menu that follows its field, and a dialog's own layout classes.
    { code: `<><DialogContent size="lg" className="max-h-[85dvh] overflow-auto" /><DropdownMenuContent width="md" /></>`, ...jsx },
    { code: `<DropdownMenuContent align="start" className="max-h-72 min-w-48 overflow-y-auto" />`, ...jsx },
    { code: `<AlertDialogContent className="max-w-[calc(100%-2rem)]" />`, ...jsx },
    // A popover is not a menu: a filter or a picker sets its own width.
    { code: `<PopoverContent className="w-80 p-0" />`, ...jsx },
  ],
  invalid: [
    { code: `<Button variant="destructive" />`, ...jsx, errors: [{ messageId: 'button', data: { old: 'destructive', now: 'danger' } }] },
    { code: `<Button variant={main ? 'default' : 'outline'} />`, ...jsx, errors: [{ messageId: 'button' }, { messageId: 'button' }] },
    { code: `<Avatar name={n} size={28} />`, ...jsx, errors: [{ messageId: 'avatar' }] },
    { code: `import { PageHeader, Empty } from '@/shell/PageHeader';`, errors: [{ messageId: 'empty' }] },
    { code: `import { LegacyEmpty } from './PageHeader';`, errors: [{ messageId: 'empty' }] },
    { code: `import { LegacyEmpty } from '@/shell/states';`, errors: [{ messageId: 'empty' }] },
    // The delete dialogs and the revision preview before wave 5: 448 and 576 px, neither of the three widths.
    { code: `<AlertDialogContent className="sm:max-w-md" initialFocus={cancel} />`, ...jsx, errors: [{ messageId: 'dialog', data: { name: 'sm:max-w-md' } }] },
    { code: `<DialogContent className={cn('flex flex-col', 'sm:max-w-5xl')} />`, ...jsx, errors: [{ messageId: 'dialog', data: { name: 'sm:max-w-5xl' } }] },
    // The database menus before wave 5: an old width class instead of width="md".
    { code: `<DropdownMenuContent align="end" className="w-60" />`, ...jsx, errors: [{ messageId: 'menu', data: { name: 'w-60' } }] },
    { code: `<DropdownMenuSubContent className="w-56" />`, ...jsx, errors: [{ messageId: 'menu', data: { name: 'w-56' } }] },
  ],
});

// Wave 5 (spec 8): the overhaul's rules hold in every folder of the app, with only the named exceptions.
describe('the overhaul rules hold everywhere', () => {
  const OVERHAUL = ['class-discipline', 'no-primary-fill', 'no-interactive-title', 'no-raw-controls', 'no-loading-text', 'attention-variant', 'no-old-names'];
  const eslint = new ESLint({ cwd: fileURLToPath(new URL('..', import.meta.url)) });
  /** The severity eslint.config.js gives each overhaul rule for a file: 2 is error, 0 off. */
  const levels = async (file: string) => {
    const config = (await eslint.calculateConfigForFile(file)) as { rules?: Record<string, unknown> };
    const level = (v: unknown) => {
      const s = Array.isArray(v) ? v[0] : v;
      return s === 'error' || s === 2 ? 2 : s === 'warn' || s === 1 ? 1 : 0;
    };
    return Object.fromEntries(OVERHAUL.map((r) => [r, level(config.rules?.[`atlas/${r}`])]));
  };
  const all = Object.fromEntries(OVERHAUL.map((r) => [r, 2]));

  it('in folders no wave 3 screen owned, and outside src', async () => {
    const files = [
      'src/shell/Shell.tsx',
      'src/lib/utils.ts',
      'src/homes/HomeSwitcher.tsx',
      'src/app/App.tsx',
      'src/folders/SidebarFolders.tsx',
      'src/devmode/embed/panel.ts',
      'desktop/authkit.tsx',
      'preview/fixtures.ts',
    ];
    for (const file of files) expect(await levels(file), file).toEqual(all);
  });

  it('with the named exceptions only', async () => {
    expect(await levels('src/components/ui/list-row.tsx')).toEqual({ ...all, 'no-raw-controls': 0 });
    expect(await levels('src/components/ui/button.tsx')).toEqual({ ...all, 'no-raw-controls': 0, 'no-primary-fill': 0 });
    expect(await levels('src/inbox/Rows.tsx')).toEqual({ ...all, 'attention-variant': 0 });
    expect(await levels('src/pages/Landing.tsx')).toEqual(Object.fromEntries(OVERHAUL.map((r) => [r, 0])));
  });
});
