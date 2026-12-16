// What the attach box takes and refuses before anything uploads (src/attachments/files.ts).
import { describe, expect, test } from 'vitest';
import type { Id } from '../convex/_generated/dataModel';
import {
  admit,
  dragsFiles,
  filesIn,
  filesLine,
  formatSize,
  isImage,
  missingFunction,
  named,
  rememberUpload,
  sendingFiles,
  turns,
} from '../src/attachments/files';

const file = (name: string, size: number, type = 'application/pdf') => new File([new Uint8Array(size)], name, { type });
const limits = { maxBytes: 1000, filesAtOnce: 3 };

describe('attaching files', () => {
  test('a file too big, an empty one and one past the count are refused, each with the reason', () => {
    const { take, refused } = admit(
      [file('a.pdf', 10), file('big.pdf', 2000), file('empty.txt', 0), file('b.pdf', 5)],
      1,
      limits,
    );
    expect(take.map((f) => f.name)).toEqual(['a.pdf', 'b.pdf']);
    expect(refused).toEqual(['big.pdf is 2 KB. A file can be 1000 B at most.', 'empty.txt is empty.']);

    const full = admit([file('c.pdf', 5), file('d.pdf', 5)], 2, limits);
    expect(full.take.map((f) => f.name)).toEqual(['c.pdf']);
    expect(full.refused).toEqual(['d.pdf was left out: attach up to 3 files at a time.']);
  });

  test('sizes read as bytes, KB or MB', () => {
    expect(formatSize(512)).toBe('512 B');
    expect(formatSize(1536)).toBe('2 KB');
    expect(formatSize(100 * 1024 * 1024)).toBe('100.0 MB');
  });

  test('pictures a browser draws show inline, an SVG among them; other files are rows to download', () => {
    // As the server reads a type: its parameters left off, in any case.
    for (const t of ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/svg+xml', 'IMAGE/SVG+XML', 'image/svg+xml; charset=utf-8'])
      expect(isImage(t), t).toBe(true);
    for (const t of ['image/svg', 'application/pdf', 'text/html', 'text/xml', 'text/html; image/png', ''])
      expect(isImage(t), t).toBe(false);
  });

  test('a pasted picture gets a name that says when it was pasted, and a named file keeps its own', () => {
    const at = new Date('2026-12-04T09:30:15Z');
    expect(named(file('image.png', 3, 'image/png'), at).name).toBe('Pasted image 2026-12-04 09.30.15.png');
    expect(named(file('', 3, 'image/jpeg'), at).name).toBe('Pasted image 2026-12-04 09.30.15.jpg');
    expect(named(file('Plan.pdf', 3), at).name).toBe('Plan.pdf');
  });

  test('files go up a few at a time and the rest wait their turn, even when one fails', async () => {
    const inTurn = turns(2);
    const started: number[] = [];
    const finish: (() => void)[] = [];
    const runs = [0, 1, 2, 3].map((i) =>
      inTurn(
        () =>
          new Promise<number>((resolve, reject) => {
            finish[i] = () => (i === 0 ? reject(new Error('refused')) : resolve(i));
          }),
        () => started.push(i),
      ).catch(() => -1),
    );
    await Promise.resolve();
    expect(started).toEqual([0, 1]);
    finish[0]();
    await runs[0];
    await Promise.resolve();
    expect(started).toEqual([0, 1, 2]);
    finish[1]();
    finish[2]();
    await Promise.all([runs[1], runs[2]]);
    await Promise.resolve();
    expect(started).toEqual([0, 1, 2, 3]);
    finish[3]();
    expect(await Promise.all(runs)).toEqual([-1, 1, 2, 3]);
  });

  test('a paste or drop of text carries no files; one of files carries them', () => {
    const pdf = file('a.pdf', 3);
    const text = { files: [], items: [{ kind: 'string', getAsFile: () => null }], types: ['text/plain'] };
    const files = { files: [pdf], items: [], types: ['Files'] };
    const items = { files: [], items: [{ kind: 'file', getAsFile: () => pdf }], types: ['Files'] };
    expect(filesIn(text as unknown as DataTransfer)).toEqual([]);
    expect(filesIn(files as unknown as DataTransfer)).toEqual([pdf]);
    expect(filesIn(items as unknown as DataTransfer)).toEqual([pdf]);
    expect(filesIn(null)).toEqual([]);
    expect(dragsFiles(text as unknown as DataTransfer)).toBe(false);
    expect(dragsFiles(files as unknown as DataTransfer)).toBe(true);
  });

  test('a message on its way shows its files by name and size, with nothing to fetch yet', () => {
    const id = 'kg2abc' as Id<'_storage'>;
    rememberUpload(id, 2048, 'image/png');
    expect(sendingFiles([{ storageId: id, name: 'shot.png' }])).toEqual([
      { storageId: id, name: 'shot.png', size: 2048, contentType: 'image/png', sending: true },
    ]);
    const unknown = 'kg2def' as Id<'_storage'>;
    expect(sendingFiles([{ storageId: unknown, name: 'x.bin' }])[0]).toMatchObject({
      size: 0,
      contentType: 'application/octet-stream',
    });
    expect(sendingFiles(undefined)).toEqual([]);
  });

  test('a message of files alone is named by its files', () => {
    expect(filesLine([])).toBe('');
    expect(filesLine([{ name: 'plan.pdf' }])).toBe('a file: plan.pdf');
    expect(filesLine([{ name: 'a.png' }, { name: 'b.png' }])).toBe('2 files: a.png, b.png');
  });

  test('only a backend without the function is taken as not offering attachments for good', () => {
    expect(missingFunction(new Error("Could not find public function for 'attachments:limits'"))).toBe(true);
    expect(missingFunction(new Error('Failed to fetch'))).toBe(false);
    expect(missingFunction('Connection lost')).toBe(false);
  });
});
