import { gzipSync } from 'node:zlib';
import { expect, test } from 'vitest';
import { INBOX, startBudget, startSize, START } from '../scripts/startBudget';

type Part = { imports?: string[]; css?: string[]; code?: string; start?: string; modules?: string[] };
const bundleOf = (parts: Record<string, Part>, styles: Record<string, string> = {}) =>
  Object.fromEntries([
    ...Object.entries(parts).map(([fileName, { imports = [], css = [], code = fileName, start, modules = [] }]) => [
      fileName,
      {
        type: 'chunk',
        fileName,
        imports,
        code,
        viteMetadata: { importedCss: new Set(css) },
        isDynamicEntry: !!start,
        facadeModuleId: start,
        moduleIds: modules,
      },
    ]),
    ...Object.entries(styles).map(([fileName, source]) => [fileName, { type: 'asset', fileName, source }]),
  ]) as never;

const app = {
  'main.js': { start: '/hub/index.html', css: ['main.css'] },
  'boot.js': { start: '/hub/src/boot.tsx', imports: ['libraries.js'] },
  'Shell.js': {
    start: '/hub/src/shell/Shell.tsx',
    imports: ['libraries.js', 'boot.js'],
    css: ['main.css', 'shell.css'],
  },
  'libraries.js': {},
  'Inbox.js': { start: '/hub/src/inbox/Inbox.tsx', imports: ['Shell.js', 'rows.js'] },
  'rows.js': {},
  // A page, opened later.
  'Docs.js': { start: '/hub/src/docs/DocsPage.tsx', css: ['docs.css'] },
  'Project.js': { start: '/hub/src/pages/Project.tsx' },
  'DocEditor.js': { start: '/hub/src/docs/DocEditor.tsx', imports: ['blocks.js'] },
  'BlockNoteRender.js': { start: '/hub/src/docs/BlockNoteRender.tsx', imports: ['blocks.js'] },
  'blocks.js': {},
};
const styles = { 'main.css': 'a{}', 'shell.css': 'b{}', 'docs.css': 'c{}' };

/** Numbers in a row do not compress away. */
const numbers = (length: number) => Array.from({ length }, (_, i) => i.toString(36)).join('');

const build = (bundle: never) => {
  const said: string[] = [];
  const tell = {
    error: (text: string) => {
      throw new Error(text);
    },
    info: (text: string) => said.push(text),
  };
  const { generateBundle } = startBudget() as unknown as {
    generateBundle: (this: typeof tell, options: unknown, bundle: never) => void;
  };
  generateBundle.call(tell, {}, bundle);
  return said;
};

test('the start is the app, the sidebar and their styles, each counted once', () => {
  const { files, bytes } = startSize(bundleOf(app, styles));
  expect(files.map(([name]) => name).sort()).toEqual([
    'Shell.js',
    'boot.js',
    'libraries.js',
    'main.css',
    'main.js',
    'shell.css',
  ]);
  const size = (text: string) => gzipSync(text).length;
  expect(bytes).toBe(
    ['Shell.js', 'boot.js', 'libraries.js', 'main.js', 'a{}', 'b{}'].reduce((sum, text) => sum + size(text), 0),
  );
  const said = build(bundleOf(app, styles));
  expect(said[0]).toMatch('in 6 files');
  expect(said[1]).toMatch(/^The Inbox .* in 8 files$/);
});

test('the Inbox has a limit of its own, and never waits for the code that draws a print', () => {
  const heavy = numbers(INBOX.bytes / 1.5);
  expect(gzipSync(heavy).length).toBeGreaterThan(INBOX.bytes);
  expect(() => build(bundleOf({ ...app, 'rows.js': { code: heavy } }, styles))).toThrow('The Inbox starts with');
  const print = { modules: ['/hub/src/print/app/press.ts'] };
  expect(() => build(bundleOf({ ...app, 'rows.js': print }, styles))).toThrow(
    'The Inbox waits for the code that draws a print: /hub/src/print/app/press.ts',
  );
  expect(build(bundleOf({ ...app, 'print.js': print }, styles))).toHaveLength(2);
});

test('the app never starts with the filters and pickers of a page header', () => {
  const toolbar = { modules: ['/hub/src/components/ui/toolbar.tsx'] };
  expect(() => build(bundleOf({ ...app, 'libraries.js': toolbar }, styles))).toThrow(
    "The app waits for a page header's filters and pickers: /hub/src/components/ui/toolbar.tsx",
  );
  expect(build(bundleOf({ ...app, 'Docs.js': { ...app['Docs.js'], ...toolbar } }, styles))).toHaveLength(2);
});

test('the app never starts with the import of a workspace export', () => {
  const importer = { modules: ['/hub/src/export/importer.ts'] };
  expect(() => build(bundleOf({ ...app, 'libraries.js': importer }, styles))).toThrow(
    'The app waits for the import of a workspace export: /hub/src/export/importer.ts',
  );
  expect(build(bundleOf({ ...app, 'FirstRun.js': importer }, styles))).toHaveLength(2);
});

test('a page never brings along what it can open without', () => {
  const [chat, database] = [{ modules: ['/hub/src/chat/ChatPage.tsx'] }, { modules: ['/hub/src/databases/DatabasePage.tsx'] }];
  expect(() => build(bundleOf({ ...app, 'Project.js': { ...app['Project.js'], ...chat } }, styles))).toThrow(
    '/src/pages/Project.tsx waits for the pages inside a project: /hub/src/chat/ChatPage.tsx',
  );
  expect(() => build(bundleOf({ ...app, 'blocks.js': database }, styles))).toThrow(
    '/src/docs/DocEditor.tsx waits for databases and apps: /hub/src/databases/DatabasePage.tsx',
  );
  expect(() => build(bundleOf({ ...app, 'rows.js': { modules: ['/hub/src/today/ApprovalDialog.tsx'] } }, styles))).toThrow(
    '/src/inbox/Inbox.tsx waits for the dialog Today asks in: /hub/src/today/ApprovalDialog.tsx',
  );
  expect(build(bundleOf({ ...app, 'Docs.js': { ...app['Docs.js'], ...database } }, styles))).toHaveLength(2);
});

test('the app never starts with the whole of tailwind-merge', () => {
  const file = '/hub/node_modules/tailwind-merge/dist/bundle-mjs.mjs';
  expect(() => build(bundleOf({ ...app, 'libraries.js': { modules: [file] } }, styles))).toThrow('The app waits for the whole of tailwind-merge');
  expect(build(bundleOf({ ...app, 'libraries.js': { modules: [`\0class-merge:${file}`] } }, styles))).toHaveLength(2);
});

test('a start that grew, or fell into small files again, stops the build', () => {
  const heavy = numbers(START.bytes / 3.5);
  expect(gzipSync(heavy).length).toBeGreaterThan(START.bytes / 2);
  expect(() =>
    build(bundleOf({ ...app, 'libraries.js': { code: heavy }, 'boot.js': { ...app['boot.js'], code: heavy } }, styles)),
  ).toThrow('The app starts with');
  const small = Object.fromEntries(Array.from({ length: START.files }, (_, i) => [`${i}.js`, {}]));
  expect(() => build(bundleOf({ ...app, ...small, 'libraries.js': { imports: Object.keys(small) } }, styles))).toThrow(
    `The most is ${START.bytes} in ${START.files}`,
  );
});

test('a start that moved stops the build', () => {
  const { 'Shell.js': _, ...moved } = app;
  expect(() => build(bundleOf(moved, styles))).toThrow('/src/shell/Shell.tsx is not in the build');
});
