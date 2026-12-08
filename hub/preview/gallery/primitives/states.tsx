import { useEffect, useState, type ReactNode } from 'react';
import { Plus, RotateCcw } from 'lucide-react';
import { ListSkeleton, PageSkeleton, Skeleton, type PageSkeletonKind } from '@/components/ui/skeleton';
import { Empty } from '@/components/ui/empty';
import { Button } from '@/components/ui/button';
import { SidebarProvider } from '@/components/ui/sidebar';
import { List, ListRow } from '@/components/ui/list-row';
import { PriorityGlyph, StatusGlyph } from '@/components/StatusGlyph';
import { Avatar } from '@/shell/Avatar';
import { PageBody, PageHeader, PageSection, type PageWidth } from '@/shell/PageHeader';
import { QueryState } from '@/shell/QueryState';
import type { Crumb } from '@/components/ui/breadcrumb';
import type { GalleryEntry } from '../entry';
import { Specimen } from '../specimen';

const params = new URLSearchParams(window.location.search);
/** `?hold=1` keeps every simulated load loading, for a still picture of the skeletons. */
const hold = params.get('hold') === '1';

const PROJECT: Crumb = { label: 'Website relaunch', href: '/p/1', markColour: '#4f46e5' };

/** A panel as the shell draws it: the header at the top, the body below, and the texture's host. */
function Panel({ trail, actions, height = 'h-140', children }: { trail: Crumb[]; actions?: ReactNode; height?: string; children: ReactNode }) {
  return (
    // On a phone the shell's wrapper is pinned to the window (mobile.css, 2a); a gallery frame stays in the flow.
    <SidebarProvider className="min-h-0" style={{ position: 'relative', top: 'auto', height: 'auto', insetInline: 'auto' }}>
      <div data-texture-host className={`relative w-full overflow-hidden rounded-xl bg-background shadow-panel ${height}`}>
        <PageHeader trail={trail} actions={actions} />
        {children}
      </div>
    </SidebarProvider>
  );
}

function Labelled({ label, children }: { label: string; children: ReactNode }) {
  return (
    <figure className="flex flex-col gap-2">
      <figcaption className="text-xs text-subtle-foreground">{label}</figcaption>
      {children}
    </figure>
  );
}

const ISSUES = [
  { key: 'WR-12', title: 'Pricing page shows the wrong currency for EU visitors', p: 4, s: 'progress', who: 'Maya Chen', at: '2h' },
  { key: 'WR-9', title: 'Wire the import to the new endpoint', p: 2, s: 'todo', who: 'Claude', at: '5h' },
  { key: 'WR-7', title: 'Footer links', p: 1, s: 'todo', who: 'Grace Hopper', at: '1d' },
  { key: 'WR-4', title: 'Cache key ignores Accept-Language', p: 3, s: 'review', who: 'Maya Chen', at: '2d' },
] as const;

const COLUMNS = ['16px', '56px', '16px'];
const TRAILING = ['20px', '64px'];

function IssueRows({ rows = ISSUES }: { rows?: readonly (typeof ISSUES)[number][] }) {
  return (
    <List aria-label="Issues" columns={COLUMNS} trailingColumns={TRAILING}>
      {rows.map((i) => (
        <ListRow
          key={i.key}
          lead={[
            <PriorityGlyph p={i.p} />,
            <span className="font-mono text-xs text-subtle-foreground">{i.key}</span>,
            <StatusGlyph s={i.s} />,
          ]}
          title={i.title}
          trailing={[<Avatar name={i.who} size="sm" agent={i.who === 'Claude'} />, i.at]}
        />
      ))}
    </List>
  );
}

const PAGES: { kind: PageSkeletonKind; trail: Crumb[] }[] = [
  { kind: 'list', trail: [PROJECT, { label: 'Issues' }] },
  { kind: 'record', trail: [PROJECT, { label: 'Issues', href: '/p/1/issues' }, { label: 'WR-12' }] },
  { kind: 'doc', trail: [PROJECT, { label: 'Knowledge', href: '/p/1/docs' }, { label: 'Launch plan' }] },
  { kind: 'settings', trail: [{ label: 'Settings' }] },
];

export const skeleton: GalleryEntry = {
  id: 'skeleton',
  name: 'Skeleton, ListSkeleton, PageSkeleton',
  source: 'components/ui/skeleton.tsx',
  owner: '2c',
  render: () => (
    <div className="flex flex-col gap-8">
      <div className="flex flex-col">
        <Specimen label="bars" className="flex-col items-start gap-3">
          <Skeleton className="h-2.5 w-40" />
          <Skeleton className="h-2.25 w-28" />
          <Skeleton className="size-3.5" />
        </Specimen>
        <Specimen label="compact" className="block">
          <ListSkeleton density="compact" rows={3} />
        </Specimen>
        <Specimen label="default" className="block">
          <ListSkeleton rows={3} columns={COLUMNS} trailingColumns={TRAILING} />
        </Specimen>
        <Specimen label="two-line" className="block">
          <ListSkeleton density="two-line" rows={3} trailingColumns={['32px']} />
        </Specimen>
      </div>
      <Labelled label="The skeleton and the rows it stands for, on the same columns">
        <div className="grid grid-cols-[minmax(0,1fr)] gap-6 rounded-xl bg-background p-6 shadow-panel max-md:px-4 md:grid-cols-2">
          <ListSkeleton rows={4} columns={COLUMNS} trailingColumns={TRAILING} />
          <IssueRows />
        </div>
      </Labelled>
      {PAGES.map(({ kind, trail }) => (
        <Labelled key={kind} label={`PageSkeleton kind="${kind}" under the real header`}>
          <Panel trail={trail} height="h-120">
            <PageSkeleton kind={kind} trailingColumns={kind === 'list' ? TRAILING : undefined} columns={kind === 'list' ? COLUMNS : undefined} />
          </Panel>
        </Labelled>
      ))}
    </div>
  ),
};

/* ------------------------------------------------------------------------------------------------ QueryState */

type Outcome = 'rows' | 'empty';

/** A query that answers after `ms`, again each time `run` changes. */
function useSlowQuery(ms: number, outcome: Outcome, run: number) {
  const [data, setData] = useState<(typeof ISSUES)[number][] | undefined>(undefined);
  useEffect(() => {
    setData(undefined);
    if (hold) return;
    const t = setTimeout(() => setData(outcome === 'rows' ? [...ISSUES] : []), ms);
    return () => clearTimeout(t);
  }, [ms, outcome, run]);
  return data;
}

function ThrottledPage({ ms, outcome, width = 'list' }: { ms: number; outcome: Outcome; width?: PageWidth }) {
  const [run, setRun] = useState(0);
  const data = useSlowQuery(ms, outcome, run);
  return (
    <Panel
      trail={[PROJECT, { label: 'Issues' }]}
      height="h-140"
      actions={
        <Button variant="ghost" size="sm" onClick={() => setRun((n) => n + 1)}>
          <RotateCcw aria-hidden /> Replay
        </Button>
      }
    >
      <QueryState
        data={data}
        skeleton={<PageSkeleton kind="list" rows={6} columns={COLUMNS} trailingColumns={TRAILING} />}
        empty={
          <PageBody width={width}>
            <Empty line="No issues in this project" hint="Press C to add one" action={{ label: 'New issue', icon: Plus }} />
          </PageBody>
        }
      >
        {(rows) => (
          <PageBody width={width} className="animate-rise">
            <IssueRows rows={rows} />
          </PageBody>
        )}
      </QueryState>
    </Panel>
  );
}

export const queryState: GalleryEntry = {
  id: 'query-state',
  name: 'QueryState',
  source: 'shell/QueryState.tsx',
  owner: '2c',
  render: () => (
    <div className="flex flex-col gap-8">
      <Labelled label="2 s load: nothing for 150 ms, then the skeleton, then the rows in the same place">
        <ThrottledPage ms={2000} outcome="rows" />
      </Labelled>
      <Labelled label="100 ms load: no skeleton at all, so nothing flashes">
        <ThrottledPage ms={100} outcome="rows" />
      </Labelled>
      <Labelled label="1 s load of an empty result: the skeleton, then Empty, never Empty while loading">
        <ThrottledPage ms={1000} outcome="empty" />
      </Labelled>
    </div>
  ),
};

/* ------------------------------------------------------------------------------------------------ Empty */

export const empty: GalleryEntry = {
  id: 'empty',
  name: 'Empty',
  source: 'components/ui/empty.tsx',
  owner: '2c',
  render: () => (
    <div className="flex flex-col gap-8">
      <Labelled label="Full panel, with the texture from your setting">
        <Panel
          trail={[PROJECT, { label: 'Knowledge' }]}
          actions={
            <Button variant="ghost" size="sm">
              <Plus aria-hidden /> New
            </Button>
          }
        >
          <PageBody width="list">
            <Empty line="No pages yet" hint="Press C to add one" action={{ label: 'New page', icon: Plus }} />
          </PageBody>
        </Panel>
      </Labelled>
      <Labelled label="Full panel, waiting on you: the one attention button">
        <Panel trail={[{ label: 'Agents' }]} height="h-120">
          <PageBody width="list">
            <Empty line="Claude is waiting on your answer" action={{ label: 'Answer', variant: 'attention' }} />
          </PageBody>
        </Panel>
      </Labelled>
      <Labelled label="Inside a section: no texture, 96 px down">
        <Panel trail={[PROJECT, { label: 'Overview' }]} height="h-110">
          <PageBody width="list">
            <PageSection title="Issues" count={0}>
              <Empty line="No issues yet" action={{ label: 'New issue', icon: Plus }} texture={false} />
            </PageSection>
          </PageBody>
        </Panel>
      </Labelled>
    </div>
  ),
};
