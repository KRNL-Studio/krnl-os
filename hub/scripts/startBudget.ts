/* What someone signed in downloads before their first page can show: the app, the sidebar and their styles. A build that sends more, or
   sends it in many small files again, stops here. Pages, windows and the fonts come after, so they are not in it. */
import { gzipSync } from 'node:zlib';
import type { Plugin, Rolldown } from 'vite';
import { startingScripts } from './homePage.ts';

/** Bytes as they travel, compressed. */
export const START = { bytes: 354_000, files: 14 };

/** The same for someone who opens the Inbox directly. */
export const INBOX = { bytes: 431_000, files: 49 };

/** The script in the page's head, before all of that: nothing is drawn while it is on its way. */
export const HEAD = { bytes: 16_500, file: /^assets\/theme-init-[^/]+\.js$/ };

const STARTS = ['/index.html', '/src/boot.tsx', '/src/shell/Shell.tsx'];
const PAGE = '/src/inbox/Inbox.tsx';
/** What nothing may start with. One import from a file they share is enough to bring a part like these along unseen. */
const LATER = [
  // A page has its words before its print.
  ['the code that draws a print', /\/src\/print\/app\/(?:press|still|field)\.ts$/],
  ["a page header's filters and pickers", /\/src\/components\/ui\/(?:toolbar|command)\.tsx$/],
] as const;

export function startSize(bundle: Rolldown.OutputBundle, page?: string) {
  const scripts = new Set(
    [...STARTS, ...(page ? [page] : [])].flatMap((start) => {
      const found = startingScripts(bundle, start);
      // A start that moved would make everything look small.
      if (!found.length) throw new Error(`startBudget: ${start} is not in the build`);
      return found;
    }),
  );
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
      const found = [...scripts].flatMap((chunk) => chunk.moduleIds).filter((id) => part.test(id));
      return found.length ? [`${what}: ${found.join(', ')}`] : [];
    }),
  };
}

export const startBudget = (): Plugin => ({
  name: 'krnl-start-budget',
  apply: 'build',
  enforce: 'post',
  generateBundle(_, bundle) {
    const head = Object.values(bundle).find(({ fileName }) => HEAD.file.test(fileName));
    if (head?.type !== 'asset') return this.error(`startBudget: ${HEAD.file} is not in the build`);
    const first = gzipSync(head.source).length;
    if (first > HEAD.bytes)
      this.error(`The script in the page's head is ${first} bytes. The most is ${HEAD.bytes} (scripts/startBudget.ts)`);
    this.info(`The page's head waits for ${(first / 1000).toFixed(1)} kB`);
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
  },
});
