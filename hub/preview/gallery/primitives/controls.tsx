import { useMemo, useState } from 'react';
import {
  CheckCheck,
  CircleDot,
  Clock,
  Columns3,
  Folder,
  Layers,
  List as ListIcon,
  Pin,
  Plus,
  SignalHigh,
  Tag,
  User,
} from 'lucide-react';
import { SegmentedControl } from '@/components/ui/segmented';
import { FilterChip } from '@/components/ui/filter-chip';
import {
  DisplayRow,
  DisplaySection,
  DisplaySwitch,
  FilterChips,
  Toolbar,
  type ActiveFilter,
  type FilterField,
} from '@/components/ui/toolbar';
import { Button } from '@/components/ui/button';
import { SidebarProvider } from '@/components/ui/sidebar';
import { List, ListGroup, ListRow } from '@/components/ui/list-row';
import { PriorityGlyph, StatusGlyph, priorityName, statusName, type StatusKind } from '@/components/StatusGlyph';
import { OptionSelect } from '@/components/OptionSelect';
import { DateField } from '@/components/DateField';
import { PageHeader } from '@/shell/PageHeader';
import { Avatar } from '@/shell/Avatar';
import { useIsMobile } from '@/hooks/use-mobile';
import type { GalleryEntry } from '../entry';
import { Specimen } from '../specimen';

/* ---------- Sample issues ---------- */

type Issue = {
  key: string;
  title: string;
  s: StatusKind;
  p: number;
  who: string;
  label?: string;
  folder: string;
  when: string;
  pinned?: boolean;
};

const ISSUES: Issue[] = [
  {
    key: 'WR-1',
    title: 'Pricing page shows the wrong currency for EU visitors',
    s: 'in_progress',
    p: 1,
    who: 'Maya Chen',
    folder: 'Web',
    when: '2h',
    pinned: true,
  },
  {
    key: 'WR-11',
    title: 'Lighthouse score under 80 on the home page',
    s: 'in_progress',
    p: 2,
    who: 'Grace Hopper',
    label: 'Performance',
    folder: 'Web',
    when: '5m',
  },
  {
    key: 'WR-2',
    title: 'Hero image is blurry on retina screens',
    s: 'todo',
    p: 3,
    who: 'Grace Hopper',
    label: 'Design',
    folder: 'Web',
    when: '1d',
  },
  {
    key: 'WR-3',
    title: 'Add Plausible analytics to every page',
    s: 'todo',
    p: 4,
    who: 'Alan Turing',
    folder: 'Growth',
    when: '3d',
  },
  {
    key: 'WR-6',
    title: 'Cookie banner covers the sign-up button on phones',
    s: 'todo',
    p: 2,
    who: 'Maya Chen',
    label: 'Bug',
    folder: 'Web',
    when: '1w',
  },
  {
    key: 'WR-5',
    title: 'Footer links 404 on the blog',
    s: 'in_review',
    p: 2,
    who: 'Ada Lovelace',
    label: 'Bug',
    folder: 'Web',
    when: '2w',
  },
  {
    key: 'WR-4',
    title: 'Rewrite the About page copy',
    s: 'backlog',
    p: 4,
    who: 'Ada Lovelace',
    folder: 'Growth',
    when: '3w',
  },
];

const STATUSES: StatusKind[] = ['backlog', 'todo', 'in_progress', 'in_review', 'done', 'canceled'];
const PEOPLE = ['Maya Chen', 'Grace Hopper', 'Alan Turing', 'Ada Lovelace'];
const LABELS = ['Bug', 'Design', 'Performance', 'Docs'];

/** The project issues filters: nine old buttons become fields of the one Filter control. */
const FIELDS: FilterField[] = [
  {
    id: 'status',
    label: 'Status',
    icon: CircleDot,
    values: () => STATUSES.map((s) => ({ id: s, label: statusName(s), glyph: <StatusGlyph s={s} /> })),
  },
  {
    id: 'assignee',
    label: 'Assignee',
    icon: User,
    // As a real page does: the people come from a query, a moment later.
    values: () =>
      new Promise((done) =>
        setTimeout(() => done(PEOPLE.map((p) => ({ id: p, label: p, glyph: <Avatar name={p} size="xs" /> }))), 250),
      ),
  },
  {
    id: 'priority',
    label: 'Priority',
    icon: SignalHigh,
    values: () =>
      [1, 2, 3, 4, 0].map((p) => ({ id: String(p), label: priorityName(p), glyph: <PriorityGlyph p={p} /> })),
  },
  { id: 'label', label: 'Label', icon: Tag, values: () => LABELS.map((l) => ({ id: l, label: l })) },
  {
    id: 'folder',
    label: 'Folder',
    icon: Folder,
    single: true,
    values: () => ['Web', 'Growth'].map((f) => ({ id: f, label: f, icon: Folder })),
  },
  {
    id: 'pinned',
    label: 'Pinned',
    icon: Pin,
    single: true,
    values: () => [
      { id: 'yes', label: 'Pinned' },
      { id: 'no', label: 'Not pinned' },
    ],
  },
  {
    id: 'stale',
    label: 'Stale',
    icon: Clock,
    single: true,
    values: () => [
      { id: '14', label: 'No change in 14 days' },
      { id: '30', label: 'No change in 30 days' },
    ],
  },
];

function keep(issue: Issue, f: ActiveFilter): boolean {
  const neg = f.op === 'is not' || f.op === 'is none of';
  const of: Record<string, string | undefined> = {
    status: issue.s,
    assignee: issue.who,
    priority: String(issue.p),
    label: issue.label,
    folder: issue.folder,
    pinned: issue.pinned ? 'yes' : 'no',
  };
  if (f.op === 'contains') return issue.title.toLowerCase().includes(f.values[0].toLowerCase());
  if (f.field === 'stale') return true;
  const hit = f.values.includes(of[f.field] ?? '');
  return neg ? !hit : hit;
}

/**
 * The header needs the sidebar's context for its phone trigger. On a phone the shell pins its wrapper to the window
 * (mobile.css, section 2a), so here the frame keeps it in the page's flow.
 */
function Frame({ children }: { children: React.ReactNode }) {
  return (
    <SidebarProvider className="min-h-0" style={{ position: 'static', height: 'auto' }}>
      <div className="w-full overflow-hidden rounded-lg border border-border bg-background">{children}</div>
    </SidebarProvider>
  );
}

/**
 * The project issues page as the spec draws it (3.5, section 7): Filter, Display, the List / Board / Queue switch and
 * "New issue" in the header; the chips row only while a filter is set; the list under it, filtered for real.
 */
function IssuesPage({ initial }: { initial: ActiveFilter[] }) {
  const [filters, setFilters] = useState<ActiveFilter[]>(initial);
  const [view, setView] = useState<'list' | 'board' | 'queue'>('list');
  const [group, setGroup] = useState('status');
  const [sort, setSort] = useState('priority');
  const [showDone, setShowDone] = useState(false);
  const phone = useIsMobile();
  const shown = useMemo(() => ISSUES.filter((i) => filters.every((f) => keep(i, f))), [filters]);
  const groups = STATUSES.map((s) => ({ s, issues: shown.filter((i) => i.s === s) })).filter((g) => g.issues.length);
  return (
    <Frame>
      <PageHeader
        trail={[{ label: 'Website relaunch', href: '/p/1', markColour: '#4f46e5' }, { label: 'Issues' }]}
        actions={
          <Toolbar
            filter={{ fields: FIELDS, value: filters, onChange: setFilters, shortcut: false }}
            display={
              <>
                <DisplaySection>
                  <DisplayRow label="Group by">
                    <OptionSelect
                      size="sm"
                      aria-label="Group by"
                      className="w-32"
                      value={group}
                      onChange={setGroup}
                      options={[
                        { value: 'status', label: 'Status' },
                        { value: 'assignee', label: 'Assignee' },
                        { value: 'none', label: 'No grouping' },
                      ]}
                    />
                  </DisplayRow>
                  <DisplayRow label="Sort">
                    <OptionSelect
                      size="sm"
                      aria-label="Sort"
                      className="w-32"
                      value={sort}
                      onChange={setSort}
                      options={[
                        { value: 'priority', label: 'Priority' },
                        { value: 'updated', label: 'Updated' },
                        { value: 'created', label: 'Created' },
                      ]}
                    />
                  </DisplayRow>
                  <DisplaySwitch label="Show done and canceled" checked={showDone} onCheckedChange={setShowDone} />
                </DisplaySection>
                <DisplaySection label="Saved views">
                  <Button variant="ghost" size="sm" className="-mx-2 justify-start">
                    <Layers aria-hidden /> Bugs this week
                  </Button>
                  <Button variant="ghost" size="sm" className="-mx-2 justify-start">
                    <Plus aria-hidden /> Save this view
                  </Button>
                </DisplaySection>
              </>
            }
            view={{
              'aria-label': 'View',
              'iconOnly': true,
              'value': view,
              'onValueChange': setView,
              'items': [
                { value: 'list', label: 'List', icon: ListIcon },
                { value: 'board', label: 'Board', icon: Columns3 },
                { value: 'queue', label: 'Work queue', icon: CheckCheck },
              ],
            }}
            action={{ label: 'New issue', icon: Plus, shortcut: 'issue.new', onClick: () => {} }}
          />
        }
        chips={filters.length > 0 && <FilterChips fields={FIELDS} value={filters} onChange={setFilters} />}
      />
      <List
        aria-label="Issues"
        layout="full"
        columns={phone ? ['14px', '14px'] : ['14px', '48px', '14px']}
        trailingColumns={phone ? ['20px'] : ['20px', '32px']}
      >
        {groups.map((g) => [
          <ListGroup
            key={g.s}
            label={statusName(g.s)}
            icon={<StatusGlyph s={g.s} />}
            count={g.issues.length}
            onAdd={() => {}}
            addLabel={`New issue in ${statusName(g.s)}`}
          />,
          ...g.issues.map((r) => (
            <ListRow
              key={r.key}
              onOpen={() => {}}
              lead={[
                <PriorityGlyph p={r.p} />,
                ...(phone ? [] : [<span className="font-mono text-xs text-subtle-foreground">{r.key}</span>]),
                <StatusGlyph s={r.s} />,
              ]}
              title={r.title}
              meta={phone ? undefined : r.label}
              trailing={phone ? [<Avatar name={r.who} size="sm" />] : [<Avatar name={r.who} size="sm" />, r.when]}
            />
          )),
        ])}
      </List>
    </Frame>
  );
}

export const toolbar: GalleryEntry = {
  id: 'toolbar',
  name: 'Toolbar, Filter and Display',
  source: 'components/ui/toolbar.tsx',
  owner: '2e',
  render: () => (
    <div className="flex flex-col gap-6">
      <div data-specimen="issues-filtered">
        <IssuesPage
          initial={[
            { field: 'status', op: 'is any of', values: ['todo', 'in_progress'] },
            { field: 'assignee', op: 'is not', values: ['Alan Turing'] },
          ]}
        />
      </div>
      <div data-specimen="issues-plain">
        <IssuesPage initial={[]} />
      </div>
    </div>
  ),
};

/* ---------- FilterChip ---------- */

export const filterChip: GalleryEntry = {
  id: 'filter-chip',
  name: 'FilterChip',
  source: 'components/ui/filter-chip.tsx',
  owner: '2e',
  render: () => (
    <>
      <Specimen label="one value">
        <FilterChip field="Status" op="is" values={['Todo']} onRemove={() => {}} onEdit={() => {}} />
      </Specimen>
      <Specimen label="two values">
        <FilterChip
          field="Status"
          op="is any of"
          values={['Todo', 'In progress']}
          onRemove={() => {}}
          onEdit={() => {}}
        />
      </Specimen>
      <Specimen label="past two">
        <FilterChip
          field="Label"
          op="is any of"
          values={['Bug', 'Phone', 'Design', 'Docs']}
          onRemove={() => {}}
          onEdit={() => {}}
        />
      </Specimen>
      <Specimen label="excludes">
        <FilterChip field="Assignee" op="is not" values={['Alan Turing']} onRemove={() => {}} onEdit={() => {}} />
      </Specimen>
      <Specimen label="text">
        <FilterChip field="Title" op="contains" values={['checkout']} onRemove={() => {}} onEdit={() => {}} />
      </Specimen>
      <Specimen label="long value">
        <FilterChip
          field="Folder"
          op="is"
          values={['Customer research and interview notes from the spring round']}
          onRemove={() => {}}
          onEdit={() => {}}
        />
      </Specimen>
    </>
  ),
};

/* ---------- SegmentedControl ---------- */

function Segmented() {
  const [view, setView] = useState<'list' | 'board' | 'queue'>('list');
  const [tab, setTab] = useState<'open' | 'done'>('open');
  const [scope, setScope] = useState<'all' | 'collections'>('collections');
  const [range, setRange] = useState('week');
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
            { value: 'queue', label: 'Work queue', icon: CheckCheck },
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
        <SegmentedControl
          aria-label="Knowledge"
          value={scope}
          onValueChange={setScope}
          items={[
            { value: 'all', label: 'All' },
            { value: 'collections', label: 'Collections' },
          ]}
        />
      </Specimen>
      <Specimen label="icon and label">
        <SegmentedControl
          aria-label="View"
          value={view}
          onValueChange={setView}
          items={[
            { value: 'list', label: 'List', icon: ListIcon },
            { value: 'board', label: 'Board', icon: Columns3 },
            { value: 'queue', label: 'Queue', icon: CheckCheck },
          ]}
        />
      </Specimen>
      <Specimen label="five, block">
        <div className="w-full max-w-90">
          <SegmentedControl
            aria-label="Range"
            block
            value={range}
            onValueChange={setRange}
            items={['day', 'week', 'month', 'quarter', 'year'].map((v) => ({
              value: v,
              label: v[0].toUpperCase() + v.slice(1),
            }))}
          />
        </div>
      </Specimen>
    </>
  );
}

export const segmented: GalleryEntry = {
  id: 'segmented',
  name: 'SegmentedControl',
  source: 'components/ui/segmented.tsx',
  owner: '2e',
  render: () => <Segmented />,
};

/* ---------- OptionSelect and DateField ---------- */

function Fields() {
  const [role, setRole] = useState('member');
  const [due, setDue] = useState('');
  const [when, setWhen] = useState('2026-12-09T09:30');
  return (
    <>
      <Specimen label="OptionSelect">
        <OptionSelect
          aria-label="Role"
          className="w-40"
          value={role}
          onChange={setRole}
          options={[
            { value: 'owner', label: 'Owner' },
            { value: 'admin', label: 'Admin' },
            { value: 'member', label: 'Member' },
            { value: 'guest', label: 'Guest', disabled: true },
          ]}
        />
        <OptionSelect
          size="sm"
          aria-label="Sort"
          className="w-32"
          value="updated"
          onChange={() => {}}
          options={[{ value: 'updated', label: 'Updated' }]}
        />
      </Specimen>
      <Specimen label="DateField">
        <div className="w-48">
          <DateField aria-label="Due date" placeholder="No due date" value={due} onChange={setDue} />
        </div>
        <div className="w-56">
          <DateField aria-label="Schedule" withTime value={when} onChange={setWhen} />
        </div>
      </Specimen>
      <Specimen label="DateField picker">
        <DateField look="picker" aria-label="Due date" placeholder="Due date" value={due} onChange={setDue} />
        <DateField look="picker" aria-label="Start" value="2026-12-01" onChange={() => {}} />
      </Specimen>
    </>
  );
}

export const fields: GalleryEntry = {
  id: 'fields',
  name: 'OptionSelect and DateField',
  source: 'components/OptionSelect.tsx, components/DateField.tsx',
  owner: '2e',
  render: () => <Fields />,
};
