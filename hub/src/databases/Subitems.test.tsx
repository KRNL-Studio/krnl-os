// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, test, vi } from 'vitest';
import type { MenuItemSpec } from '@/components/ui/context-menu';
import type { DatabaseRow } from '../../shared/databases';
import { useRowMenuItems } from './Subitems';

const save = vi.hoisted(() => vi.fn(async () => ({})));
vi.mock('convex/react', () => ({ useMutation: () => save }));

test('archiving a row asks about its sub-items only when it has some', () => {
  let menuOf: (row: DatabaseRow) => MenuItemSpec[] = () => [];
  function Probe() {
    menuOf = useRowMenuItems('db1' as never);
    return null;
  }
  const root = createRoot(document.createElement('div'));
  act(() => root.render(<Probe />));
  const archive = (hasChildren?: boolean) =>
    menuOf({ _id: 'r1', hasChildren } as DatabaseRow).find((item) => 'id' in item && item.id === 'archive') as {
      items?: unknown[];
      onSelect?: () => void;
    };
  expect(archive(true).items).toHaveLength(2);
  // An older server does not say.
  expect(archive().items).toHaveLength(2);
  expect(archive(false).items).toBeUndefined();
  archive(false).onSelect!();
  expect(save).toHaveBeenCalledWith({
    databaseId: 'db1',
    edits: [{ rowId: 'r1', values: {}, archived: true, archiveChildren: false }],
  });
  act(() => root.unmount());
});
