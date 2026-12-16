// The sidebar's folders group what is filed once for the whole tree. Each folder used to filter every filed item on
// every route change, so a project with many folders and items did folders times items work per click.
import { describe, expect, test } from 'vitest';
import type { Id } from '../convex/_generated/dataModel';
import { fileByFolder, type Filed } from '../src/folders/filing';

const f = (id: string) => id as Id<'folders'>;
const items: Filed[] = [
  { kind: 'doc', id: 'd1', folderId: f('f1'), title: 'Plan' },
  { kind: 'issue', id: 'i1', folderId: f('f2'), title: 'Bug', key: 'VAL-1' },
  { kind: 'doc', id: 'd2', folderId: f('f1'), title: 'Notes' },
  { kind: 'board', id: 'b1', folderId: f('f3'), title: 'Map' },
];
const root = '/w/w1/p/p1';

describe('fileByFolder', () => {
  test('groups the filed items by folder, in their order', () => {
    const { byFolder } = fileByFolder(items, root, root);
    expect(byFolder.get('f1')?.map((i) => i.id)).toEqual(['d1', 'd2']);
    expect(byFolder.get('f2')?.map((i) => i.id)).toEqual(['i1']);
    expect(byFolder.get('nope')).toBeUndefined();
  });

  test('names the folder holding the page you are on, and none elsewhere', () => {
    expect([...fileByFolder(items, root, `${root}/issues/i1`).holding]).toEqual(['f2']);
    expect([...fileByFolder(items, root, `${root}/boards/b1/present`).holding]).toEqual(['f3']);
    expect([...fileByFolder(items, root, `${root}/docs/d9`).holding]).toEqual([]);
  });
});
