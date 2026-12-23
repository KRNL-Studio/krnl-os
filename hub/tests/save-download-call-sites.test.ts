// Every file the page makes is saved through saveDownload (src/lib/saveDownload.ts), so the desktop app saves it and
// says how it went, and a browser still downloads it under the name and type it always had.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';

const { saveDownload } = vi.hoisted(() => ({
  saveDownload: vi.fn(async (_blob: Blob, name: string) => ({ where: 'browser' as const, name })),
}));
vi.mock('../src/lib/saveDownload', () => ({ saveDownload, toastSaved: vi.fn() }));

const { downloadFile } = await import('../src/knowledge/templates');
const { saveBoard } = await import('../src/boards/boardExport');

afterEach(() => saveDownload.mockClear());

/** The file handed to saveDownload by the last call: its name, type and text. */
async function handed() {
  const [blob, name] = saveDownload.mock.calls.at(-1)!;
  return { name, type: blob.type, text: await blob.text() };
}

test('document and database exports keep their names and types', async () => {
  // A document's Markdown and JSON (DocPage.tsx), a database view's CSV and a database's JSON (ImportExport.tsx).
  await downloadFile('Q4 plan: draft!', '# Q4', 'md');
  expect(await handed()).toEqual({ name: 'Q4 plan draft.md', type: 'text/markdown', text: '# Q4' });
  await downloadFile('Q4 plan', '{}', 'json');
  expect(await handed()).toMatchObject({ name: 'Q4 plan.json', type: 'application/json' });
  await downloadFile('Leads view', 'a,b', 'csv');
  expect(await handed()).toMatchObject({ name: 'Leads view.csv', type: 'text/csv;charset=utf-8' });
  await downloadFile('???', 'x', 'md');
  expect((await handed()).name).toBe('document.md');
});

const scene = { x: 0, y: 0, width: 1, height: 1, cards: 1, background: '#fff' };

test('a board is saved as PNG or PDF under its name', async () => {
  const picture = {
    width: 1,
    height: 1,
    toBlob: (done: (blob: Blob) => void, type: string) => done(new Blob(['png'], { type })),
    getContext: () => ({ getImageData: () => ({ data: new Uint8ClampedArray([255, 255, 255, 255]) }) }),
  } as unknown as HTMLCanvasElement;
  await saveBoard(picture, scene, 'png', 'Q4 / plan');
  expect(await handed()).toMatchObject({ name: 'Q4 plan.png', type: 'image/png' });
  await saveBoard(picture, scene, 'pdf', 'Q4 / plan');
  const pdf = await handed();
  expect(pdf).toMatchObject({ name: 'Q4 plan.pdf', type: 'application/pdf' });
  expect(pdf.text.startsWith('%PDF-')).toBe(true);
});

/** Every source file under `dir`. */
function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.tsx?$/.test(entry) && !/\.test\.tsx?$/.test(entry) ? [path] : [];
  });
}

test('no page downloads a file of its own past saveDownload', () => {
  const src = new URL('../src/', import.meta.url).pathname;
  const own = sources(src).filter((path) => /\.download\s*=/.test(readFileSync(path, 'utf8')));
  expect(own.map((path) => path.slice(src.length))).toEqual(['lib/saveDownload.ts']);
  // The callers named in saveDownload.ts reach it.
  const read = (file: string) => readFileSync(join(src, file), 'utf8');
  expect(read('boards/BoardPage.tsx')).toContain('saveBoard(');
  expect(read('docs/DocPage.tsx').match(/await downloadFile\(/g)).toHaveLength(2);
  expect(read('databases/ImportExport.tsx').match(/await downloadFile\(/g)).toHaveLength(2);
  expect(read('docs/DocEditor.tsx')).toContain('saveDownload(');
  expect(read('export/controller.ts')).toContain('saveDownload(');
});
