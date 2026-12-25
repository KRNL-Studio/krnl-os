/* What someone signed in downloads before their first page can show: the app, the sidebar and their styles. A build that sends more, or
   sends it in many small files again, stops here. Pages, windows and the fonts come after, so they are not in it. */
import { gzipSync } from 'node:zlib';
import type { Plugin, Rolldown } from 'vite';
import { startingScripts } from './homePage.ts';

/** Bytes as they travel, compressed. */
export const START = { bytes: 328_000, files: 14 };

/** The same for someone who opens the Inbox directly. */
export const INBOX = { bytes: 407_500, files: 42 };

const STARTS = ['/index.html', '/src/boot.tsx', '/src/shell/Shell.tsx'];
const PAGE = '/src/inbox/Inbox.tsx';
/** What nothing may start with. One import from a file they share is enough to bring a part like these along unseen. */
const LATER = [
  // A page has its words before its print.
  ['the code that draws a print', /\/src\/print\/app\/(?:press|still|field)\.ts$/],
  ["a page header's filters and pickers", /\/src\/components\/ui\/(?:toolbar|command)\.tsx$/],
  ['the library behind live changes', /\/node_modules\/@supabase\//],
  // Few visits import a workspace. Whether one holds the welcome screen is in welcomeHold.ts.
  ['the import of a workspace export', /\/src\/export\/importer\.ts$/],
  // Its answers are worked out by the build (scripts/classMerge.ts).
  ['the whole of tailwind-merge', /^[^\0].*\/node_modules\/tailwind-merge\//],
] as const;

/** What a page opens without. It came along once, and all of it ran on every visit and stayed in memory. */
const WITHOUT = [
  ['/src/inbox/Inbox.tsx', 'the dialog Today asks in', /\/src\/today\/ApprovalDialog\.tsx$/],
  ['/src/pages/Project.tsx', 'the pages inside a project', /\/src\/(?:chat\/ChatPage|docs\/DocsPage|folders\/FolderPage|pages\/ProjectSettings)\.tsx$/],
  ['/src/docs/DocEditor.tsx', 'databases and apps', /\/src\/(?:databases\/DatabasePage|appPages\/AppPageBody)\.tsx$/],
  ['/src/docs/BlockNoteRender.tsx', 'databases and apps', /\/src\/(?:databases\/DatabasePage|appPages\/AppPageBody)\.tsx$/],
] as const;

/** The parts of these files that match. */
const among = (chunks: Iterable<Rolldown.OutputChunk>, part: RegExp) => [...chunks].flatMap((chunk) => chunk.moduleIds).filter((id) => part.test(id));

/** The files a page starts with. One that moved would make everything look small. */
function startsWith(bundle: Rolldown.OutputBundle, page: string) {
  const found = startingScripts(bundle, page);
  if (!found.length) throw new Error(`startBudget: ${page} is not in the build`);
  return found;
}

export function startSize(bundle: Rolldown.OutputBundle, page?: string) {
  const scripts = new Set([...STARTS, ...(page ? [page] : [])].flatMap((start) => startsWith(bundle, start)));
  const styles = new Set([...scripts].flatMap((chunk) => [...(chunk.viteMetadata?.importedCss ?? [])]));
  const files = [
    ...[...scripts].map((chunk) => [chunk.fileName, gzipSync(chunk.code).length] as const),
    ...[...styles].map((name) => {
      const file = bundle[name];
      return [name, file?.type === 'asset' ? gzipSync(file.source).length : 0] as const;
    }),
  ];
  return {
    files,
    bytes: files.reduce((sum, [, size]) => sum + size, 0),
    late: LATER.flatMap(([what, part]) => {
      const found = among(scripts, part);
      return found.length ? [`${what}: ${found.join(', ')}`] : [];
    }),
  };
}

export const startBudget = (): Plugin => ({
  name: 'krnl-start-budget',
  apply: 'build',
  enforce: 'post',
  generateBundle(_, bundle) {
    for (const [what, most, page] of [
      ['The app', START],
      ['The Inbox', INBOX, PAGE],
    ] as const) {
      const { files, bytes, late } = startSize(bundle, page);
      const list = files.toSorted((a, b) => b[1] - a[1]).map(([name, size]) => `${size} ${name}`);
      if (late.length) this.error(`${what} waits for ${late.join('; ')}`);
      if (bytes > most.bytes || files.length > most.files)
        this.error(
          `${what} starts with ${bytes} bytes in ${files.length} files. The most is ${most.bytes} in ${most.files} (scripts/startBudget.ts)\n${list.slice(0, 20).join('\n')}`,
        );
      this.info(`${what} starts with ${(bytes / 1000).toFixed(1)} kB in ${files.length} files`);
    }
    for (const [page, what, part] of WITHOUT) {
      const found = among(startsWith(bundle, page), part);
      if (found.length) this.error(`${page} waits for ${what}: ${found.join(', ')}`);
    }
  },
});
