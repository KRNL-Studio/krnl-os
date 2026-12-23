import path from 'node:path';
import { expect, test } from 'vitest';
import { startFiles } from '../scripts/vite';

/* On a slow route each file the page only learns of from another is a wait of its own before anything shows. */
type Asset = { fileName: string; source: string };
type Plugin = { configResolved(config: { root: string }): void; generateBundle(this: object, options: unknown, bundle: object): Promise<void> };

async function built(html: string, boot = true) {
  const chunk = (fileName: string, more: object) => ({ type: 'chunk', fileName, imports: [], ...more });
  const page = { type: 'asset', fileName: 'index.html', source: html };
  const bundle = {
    'index.html': page,
    'assets/index.js': chunk('assets/index.js', { isEntry: true, facadeModuleId: '/hub/index.html' }),
    ...(boot && { 'assets/boot.js': chunk('assets/boot.js', { isDynamicEntry: true, facadeModuleId: '/hub/src/boot.tsx', imports: ['assets/common.js', 'assets/libraries.js'], viteMetadata: { importedCss: new Set(['assets/boot.css']) } }) }),
    'assets/common.js': chunk('assets/common.js', {}),
    'assets/libraries.js': chunk('assets/libraries.js', {}),
  };
  const made: Asset[] = [];
  const plugin = startFiles() as unknown as Plugin;
  plugin.configResolved({ root: path.resolve(import.meta.dirname, '..') });
  await plugin.generateBundle.call(
    {
      emitFile: (file: Asset) => made.push(file),
      error: (text: string) => {
        throw new Error(text);
      },
    },
    {},
    bundle,
  );
  return { html: page.source, made };
}

const HEAD = '<head><script src="/theme-init.js"></script><link rel="modulepreload" crossorigin href="/assets/common.js"></head>';

test('the page asks at once for every file the app starts with, each one time', async () => {
  const { html } = await built(HEAD);
  const asked = [...html.matchAll(/<link rel="(\w+)" crossorigin href="([^"]+)">/g)].map(([, rel, href]) => `${rel} ${href}`);
  expect(asked.sort()).toEqual([
    'modulepreload /assets/boot.js',
    'modulepreload /assets/common.js',
    'modulepreload /assets/libraries.js',
    'stylesheet /assets/boot.css',
  ]);
});

test("the theme's script goes by its contents, so a browser keeps it for good", async () => {
  const { html, made } = await built(HEAD);
  expect(made).toHaveLength(1);
  expect(made[0].fileName).toMatch(/^assets\/theme-init-[0-9a-f]{8}\.js$/);
  expect(html).toContain(`<script src="/${made[0].fileName}"></script>`);
  expect(html).not.toContain('"/theme-init.js"');
  expect((await built(HEAD)).made).toEqual(made);
});

test('a build that no longer has them stops', async () => {
  await expect(built(HEAD, false)).rejects.toThrow('the files boot starts with are not in the build');
  await expect(built('<head></head>')).rejects.toThrow('nothing matched');
});
