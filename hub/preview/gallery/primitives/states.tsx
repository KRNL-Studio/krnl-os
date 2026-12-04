import { useEffect, useState } from 'react';
import { ListSkeleton, PageSkeleton, Skeleton } from '@/components/ui/skeleton';
import { Empty } from '@/components/ui/empty';
import { QueryState } from '@/shell/QueryState';
import { List, ListRow } from '@/components/ui/list-row';
import type { GalleryEntry } from '../entry';
import { Specimen } from '../specimen';

function Slow() {
  const [data, setData] = useState<string[] | undefined>(undefined);
  useEffect(() => {
    const t = setTimeout(() => setData(['First result', 'Second result']), 2000);
    return () => clearTimeout(t);
  }, []);
  return (
    <QueryState data={data} skeleton={<ListSkeleton rows={2} />} empty={<Empty line="Nothing here" texture={false} />}>
      {(rows) => (
        <List aria-label="Results" className="-mx-3">
          {rows.map((r) => (
            <ListRow key={r} title={r} />
          ))}
        </List>
      )}
    </QueryState>
  );
}

export const skeleton: GalleryEntry = {
  id: 'skeleton',
  name: 'Skeleton, ListSkeleton, PageSkeleton',
  source: 'components/ui/skeleton.tsx',
  owner: '2c',
  stub: true,
  render: () => (
    <>
      <Specimen label="bar">
        <Skeleton className="h-2.5 w-40" />
      </Specimen>
      <Specimen label="list">
        <ListSkeleton rows={3} className="w-full" />
      </Specimen>
      <Specimen label="two-line">
        <ListSkeleton density="two-line" rows={2} className="w-full" />
      </Specimen>
      <Specimen label="record">
        <PageSkeleton kind="record" className="w-full px-0 pt-0" />
      </Specimen>
    </>
  ),
};

export const queryState: GalleryEntry = {
  id: 'query-state',
  name: 'QueryState',
  source: 'shell/QueryState.tsx',
  owner: '2c',
  render: () => (
    <Specimen label="2 s load" className="block">
      <Slow />
    </Specimen>
  ),
};

export const empty: GalleryEntry = {
  id: 'empty',
  name: 'Empty',
  source: 'components/ui/empty.tsx',
  owner: '2c',
  stub: true,
  render: () => (
    <div className="grid gap-4 md:grid-cols-2">
      <div className="rounded-lg border border-border">
        <Empty line="No issues in this view" hint="Press C to add one" action={{ label: 'New issue' }} texture={false} />
      </div>
      <div className="rounded-lg border border-border">
        <Empty line="Claude is waiting on your answer" action={{ label: 'Answer', variant: 'attention' }} texture={false} />
      </div>
    </div>
  ),
};
