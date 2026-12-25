import { expect, test } from 'vitest';
import { lightChunk, startChunk } from '../scripts/startChunks';
import web from '../vite.config';
import desktop from '../vite.desktop.config';

/** Who imports what straight away. `later` is only ever asked for with import(), so nothing lists it. */
const IMPORTS: Record<string, string[]> = {
  '/hub/src/home.tsx': ['/hub/src/print/loop.ts', '/hub/src/pages/Landing.tsx', '/hub/node_modules/react/index.js'],
  '/hub/src/main.tsx': ['/hub/src/print/loop.ts', '/hub/src/lib/chunkReload.ts'],
  '/hub/src/boot.tsx': ['/hub/src/app/App.tsx', '/hub/node_modules/react/index.js', '/hub/src/lib/chunkReload.ts'],
  '/hub/src/app/App.tsx': ['/hub/node_modules/react-router/index.js'],
  '/hub/src/shell/Shell.tsx': ['/hub/src/shell/Rail.tsx', '/hub/src/app/App.tsx'],
  // Two files that import each other.
  '/hub/src/shell/Rail.tsx': ['/hub/src/shell/places.ts', '/hub/node_modules/sonner/index.js'],
  '/hub/src/shell/places.ts': ['/hub/src/shell/Rail.tsx'],
  // What pages opened later share.
  '/hub/src/lib/signed.ts': ['/hub/src/shell/places.ts'],
  '/hub/src/lib/openFile.ts': ['/hub/src/lib/signed.ts'],
};
const ALL = new Set([...Object.keys(IMPORTS), ...Object.values(IMPORTS).flat()]);
const graph = { getModuleInfo: (id: string) => (ALL.has(id) ? { importedIds: IMPORTS[id] ?? [] } : null) };
const place = (file: string) => startChunk('/hub')(`/hub/${file}`, graph);

test('what a start needs goes into one file for everyone who needs it', () => {
  expect(place('src/print/loop.ts')).toBe('common');
  expect(place('node_modules/react/index.js')).toBe('common-libraries');
  expect(place('src/app/App.tsx')).toBe('boot');
  expect(place('node_modules/react-router/index.js')).toBe('boot-libraries');
  expect(place('src/shell/Rail.tsx')).toBe('shell');
  expect(place('src/shell/places.ts')).toBe('shell');
  expect(place('node_modules/sonner/index.js')).toBe('shell-libraries');
});

test('nobody downloads what they do not need', () => {
  // Only the home page draws its landing page, and a page opened later is not part of the start.
  expect(place('src/pages/Landing.tsx')).toBeNull();
  expect(place('src/docs/DocsPage.tsx')).toBeNull();
  // The reload helper runs before anything else has arrived, so it cannot wait for the app's file.
  expect(place('src/lib/chunkReload.ts')).toBeNull();
  // The starts themselves are asked for by name.
  for (const root of ['src/home.tsx', 'src/main.tsx', 'src/boot.tsx', 'src/shell/Shell.tsx'])
    expect(place(root)).toBeNull();
});

test('small modules share a file only when that brings no other file along', () => {
  const light = (file: string) => lightChunk('/hub')(`/hub/${file}`, graph);
  expect(light('src/lib/signed.ts')).toBe('light');
  expect(light('src/lib/openFile.ts')).toBeNull();
  // The home page starts without the app, whose files the shared one stands on.
  expect(light('src/pages/Landing.tsx')).toBeNull();
  expect(light('node_modules/sonner/index.js')).toBeNull();
});

test('a folder written the Windows way finds the same files', () => {
  const windows = { getModuleInfo: (id: string) => graph.getModuleInfo(id.replace('C:/krnl/hub', '/hub')) };
  const imports = {
    getModuleInfo: (id: string) => ({
      importedIds: (windows.getModuleInfo(id)?.importedIds ?? []).map((next) => next.replace('/hub', 'C:/krnl/hub')),
    }),
  };
  expect(startChunk('C:\\krnl\\hub')('C:/krnl/hub/src/shell/Rail.tsx', imports)).toBe('shell');
});

test('a start that moved stops the build', () => {
  const moved = { getModuleInfo: (id: string) => (id.endsWith('Shell.tsx') ? null : graph.getModuleInfo(id)) };
  expect(() => startChunk('/hub')('/hub/src/app/App.tsx', moved)).toThrow(
    '/hub/src/shell/Shell.tsx is not in the build',
  );
});

test('the build the desktop and the core serve is the one we check, in a folder of its own', () => {
  const env = { command: 'build', mode: 'production' } as const;
  // It used to replace every build setting, so people got the app in 140 files after all.
  const settings = (build: object) => JSON.parse(JSON.stringify(build));
  expect(settings(web(env).build)).toHaveProperty('rolldownOptions.output.codeSplitting.groups.0');
  expect(settings(desktop(env).build!)).toEqual({
    ...settings(web(env).build),
    outDir: 'dist-desktop',
    emptyOutDir: true,
  });
});
