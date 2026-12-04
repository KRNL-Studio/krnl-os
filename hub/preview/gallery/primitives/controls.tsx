import { useState } from 'react';
import { CircleDot, Columns3, List as ListIcon, User } from 'lucide-react';
import { SegmentedControl } from '@/components/ui/segmented';
import { FilterChip } from '@/components/ui/filter-chip';
import { DisplayButton, FilterButton, type FilterField } from '@/components/ui/toolbar';
import { Button } from '@/components/ui/button';
import type { GalleryEntry } from '../entry';
import { Specimen } from '../specimen';

const FIELDS: FilterField[] = [
  { id: 'status', label: 'Status', icon: CircleDot, values: () => [] },
  { id: 'assignee', label: 'Assignee', icon: User, values: () => [] },
];

function Segmented() {
  const [view, setView] = useState<'list' | 'board'>('list');
  const [tab, setTab] = useState<'open' | 'done'>('open');
  return (
    <>
      <Specimen label="icons">
        <SegmentedControl
          aria-label="View"
          iconOnly
          value={view}
          onValueChange={setView}
          items={[
            { value: 'list', label: 'List', icon: ListIcon },
            { value: 'board', label: 'Board', icon: Columns3 },
          ]}
        />
      </Specimen>
      <Specimen label="labels">
        <SegmentedControl
          aria-label="Show"
          value={tab}
          onValueChange={setTab}
          items={[
            { value: 'open', label: 'Open' },
            { value: 'done', label: 'Done' },
          ]}
        />
      </Specimen>
    </>
  );
}

export const segmented: GalleryEntry = {
  id: 'segmented',
  name: 'SegmentedControl',
  source: 'components/ui/segmented.tsx',
  owner: '2e',
  stub: true,
  render: () => <Segmented />,
};

export const filterChip: GalleryEntry = {
  id: 'filter-chip',
  name: 'FilterChip',
  source: 'components/ui/filter-chip.tsx',
  owner: '2e',
  stub: true,
  render: () => (
    <Specimen label="chips row" className="h-9">
      <FilterChip field="Status" op="is any of" values={['Todo', 'In progress']} onRemove={() => {}} />
      <FilterChip field="Label" op="is" values={['Bug', 'Phone', 'Design', 'Docs']} onRemove={() => {}} />
      <Button variant="ghost" size="xs">Clear</Button>
    </Specimen>
  ),
};

export const toolbar: GalleryEntry = {
  id: 'toolbar',
  name: 'FilterButton and DisplayButton',
  source: 'components/ui/toolbar.tsx',
  owner: '2e',
  stub: true,
  render: () => (
    <Specimen label="header right">
      <FilterButton fields={FIELDS} value={[]} onChange={() => {}} />
      <DisplayButton>
        <p className="type-label">Group by</p>
      </DisplayButton>
    </Specimen>
  ),
};
