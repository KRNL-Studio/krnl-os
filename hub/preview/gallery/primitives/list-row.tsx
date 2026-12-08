import { Fragment, useState } from 'react';
import {
  Archive,
  Copy,
  FileText,
  Folder,
  Link2,
  Pencil,
  Trash2,
  UserRound,
  CircleDot,
  SignalHigh,
  Bot,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { List, ListGroup, ListRow } from '@/components/ui/list-row';
import type { MenuItemSpec } from '@/components/ui/context-menu';
import { PriorityGlyph, StatusGlyph, statusName, type StatusKind } from '@/components/StatusGlyph';
import { Avatar } from '@/shell/Avatar';
import { AgentGlyph } from '@/components/texture/AgentGlyph';
import { useIsMobile } from '@/hooks/use-mobile';
import { Specimen } from '../specimen';
import type { GalleryEntry } from '../entry';

type Issue = {
  key: string;
  title: string;
  who: string;
  when: string;
  p: number;
  s: StatusKind;
  waiting?: boolean;
  running?: boolean;
  labels?: string[];
};

const GROUPS: { s: StatusKind; issues: Issue[] }[] = [
  {
    s: 'in_progress',
    issues: [
      {
        key: 'WR-1',
        title: 'Pricing page shows the wrong currency for EU visitors',
        who: 'Maya Chen',
        when: '2h',
        p: 1,
        s: 'in_progress',
        waiting: true,
      },
      {
        key: 'WR-11',
        title: 'Lighthouse score under 80 on the home page',
        who: 'Claude',
        when: '5m',
        p: 2,
        s: 'in_progress',
        running: true,
        labels: ['Performance'],
      },
    ],
  },
  {
    s: 'todo',
    issues: [
      {
        key: 'WR-2',
        title: 'Hero image is blurry on retina screens',
        who: 'Grace Hopper',
        when: '1d',
        p: 3,
        s: 'todo',
        labels: ['Design'],
      },
      { key: 'WR-3', title: 'Add Plausible analytics to every page', who: 'Alan Turing', when: '3d', p: 4, s: 'todo' },
      {
        key: 'WR-6',
        title: 'Cookie banner covers the sign-up button on phones',
        who: 'Maya Chen',
        when: '1w',
        p: 0,
        s: 'todo',
      },
    ],
  },
  {
    s: 'in_review',
    issues: [
      { key: 'WR-5', title: 'Footer links 404 on the blog', who: 'Ada Lovelace', when: '2w', p: 2, s: 'in_review' },
    ],
  },
];

const issueMenu = (key: string): MenuItemSpec[] => [
  {
    id: 'status',
    label: 'Status',
    icon: CircleDot,
    shortcut: 'issue.status',
    items: (['backlog', 'todo', 'in_progress', 'in_review', 'done'] as const).map((s) => ({
      id: s,
      label: statusName(s),
      checked: s === 'todo',
    })),
  },
  { id: 'priority', label: 'Priority', icon: SignalHigh, shortcut: 'issue.priority' },
  { id: 'assign', label: 'Assign to me', icon: UserRound, shortcut: 'issue.assignMe' },
  { id: 'agent', label: 'Assign agent', icon: Bot },
  { separator: true },
  { id: 'copy', label: `Copy ${key}`, icon: Copy },
  { id: 'link', label: 'Copy link', icon: Link2 },
  { separator: true },
  { id: 'delete', label: 'Delete', icon: Trash2, danger: true },
];

/** The project issues list: a `full` list with group bands, every lead cell and the menu. */
function IssueList({ initial = ['WR-2'] }: { initial?: string[] }) {
  const [picked, setPicked] = useState<Set<string>>(new Set(initial));
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [cursor, setCursor] = useState('WR-1');
  // A phone has room for the glyphs and the title, so the key goes (the screen decides, as here).
  const phone = useIsMobile();
  return (
    <div className="overflow-hidden rounded-lg border border-border">
      <List
        aria-label="Issues"
        layout="full"
        columns={phone ? ['14px', '14px'] : ['14px', '48px', '14px']}
        trailingColumns={['20px', '32px']}
      >
        {GROUPS.map((g) => (
          <Fragment key={g.s}>
            <ListGroup
              label={statusName(g.s)}
              icon={<StatusGlyph s={g.s} />}
              count={g.issues.length}
              collapsible
              collapsed={collapsed.has(g.s)}
              onCollapsedChange={(c) => setCollapsed((s) => new Set(c ? [...s, g.s] : [...s].filter((x) => x !== g.s)))}
              onAdd={() => {}}
              addLabel={`New issue in ${statusName(g.s)}`}
            />
            {!collapsed.has(g.s) &&
              g.issues.map((r) => (
                <ListRow
                  key={r.key}
                  current={r.key === cursor}
                  onOpen={() => setCursor(r.key)}
                  waiting={r.waiting}
                  selected={picked.has(r.key)}
                  onSelectedChange={(v) =>
                    setPicked((s) => new Set(v ? [...s, r.key] : [...s].filter((k) => k !== r.key)))
                  }
                  lead={[
                    <PriorityGlyph p={r.p} />,
                    ...(phone ? [] : [<span className="font-mono text-xs text-subtle-foreground">{r.key}</span>]),
                    <StatusGlyph s={r.s} />,
                  ]}
                  title={
                    <>
                      {r.running && <AgentGlyph state="running" className="mr-2 inline-block align-text-bottom" />}
                      {r.title}
                    </>
                  }
                  meta={r.labels?.join(', ')}
                  attention={
                    r.waiting ? (
                      <Button variant="attention" size="xs">
                        Review
                      </Button>
                    ) : undefined
                  }
                  trailing={[<Avatar name={r.who} agent={r.who === 'Claude'} size="sm" />, r.when]}
                  menu={issueMenu(r.key)}
                />
              ))}
          </Fragment>
        ))}
      </List>
    </div>
  );
}

const DOCS: {
  id: string;
  title: string;
  folder?: string;
  depth: number;
  kind: 'folder' | 'doc';
  when: string;
  children?: boolean;
}[] = [
  { id: 'research', title: 'Research', depth: 0, kind: 'folder', when: '', children: true },
  { id: 'interviews', title: 'Interview notes', depth: 1, kind: 'doc', when: '2h' },
  { id: 'competitors', title: 'Competitor teardown', depth: 1, kind: 'doc', when: '1d' },
  { id: 'specs', title: 'Specs', depth: 0, kind: 'folder', when: '', children: true },
  { id: 'pricing', title: 'Pricing page brief', depth: 0, kind: 'doc', when: '3d' },
];

/** Knowledge: a tree with folders that expand, docs that drag onto folders. */
function KnowledgeTree() {
  const [open, setOpen] = useState<Set<string>>(new Set(['research']));
  const [dropped, setDropped] = useState<string | null>(null);
  // A row shows when no folder above it is closed.
  const shown = DOCS.filter((d, i) => {
    let depth = d.depth;
    for (let j = i - 1; j >= 0 && depth > 0; j--) {
      if (DOCS[j].depth < depth) {
        if (!open.has(DOCS[j].id)) return false;
        depth = DOCS[j].depth;
      }
    }
    return true;
  });
  return (
    <>
      <List aria-label="Knowledge" mode="tree" trailingColumns={['40px']}>
        {shown.map((d) => {
          const Icon = d.kind === 'folder' ? Folder : FileText;
          return (
            <ListRow
              key={d.id}
              depth={d.depth}
              expanded={d.children ? open.has(d.id) : undefined}
              onExpandedChange={(v) => setOpen((s) => new Set(v ? [...s, d.id] : [...s].filter((x) => x !== d.id)))}
              lead={[<Icon className="size-4 text-faint-foreground" aria-hidden />]}
              title={d.title}
              meta={d.depth ? 'Research' : undefined}
              trailing={d.when ? [d.when] : []}
              onOpen={() => {}}
              dragData={d.kind === 'doc' ? `doc:${d.id}` : undefined}
              onDropRef={d.kind === 'folder' ? (ref) => setDropped(`${ref} into ${d.title}`) : undefined}
              menu={[
                { id: 'rename', label: 'Rename', icon: Pencil },
                { id: 'archive', label: 'Archive', icon: Archive },
              ]}
            />
          );
        })}
      </List>
      {dropped && <p className="mt-2 text-xs text-subtle-foreground">Dropped {dropped}</p>}
    </>
  );
}

function States() {
  return (
    <div className="flex flex-col">
      {(
        [
          ['Rest', {}],
          ['Current', { current: true }],
          ['Selected', { selected: true, onSelectedChange: () => {} }],
          ['Active route', { active: true }],
          ['Disabled', { disabled: true }],
          ['Waiting', { waiting: true }],
          [
            'Waiting, current',
            {
              waiting: true,
              current: true,
              attention: (
                <Button variant="attention" size="xs">
                  Answer
                </Button>
              ),
            },
          ],
        ] as const
      ).map(([label, props]) => (
        <Specimen key={label} label={label} className="block">
          <List aria-label={label} columns={['48px']} trailingColumns={['32px']}>
            <ListRow
              {...props}
              lead={[<span className="font-mono text-xs text-subtle-foreground">WR-4</span>]}
              title="Rewrite the About page copy"
              meta="Website relaunch"
              trailing={['2h']}
            />
          </List>
        </Specimen>
      ))}
    </div>
  );
}

export const listRow: GalleryEntry = {
  id: 'list-row',
  name: 'List, ListGroup, ListRow',
  source: 'components/ui/list-row.tsx',
  owner: '2b',
  render: () => (
    <div className="flex flex-col gap-8">
      <div>
        <p className="mb-2 type-label">Project issues (full, default 36, groups on a band)</p>
        <IssueList />
      </div>
      <div>
        <p className="mb-2 type-label">States</p>
        <States />
      </div>
      <div>
        <p className="mb-2 type-label">Inbox (two-line 52)</p>
        <List aria-label="Inbox" density="two-line" columns={['24px']} trailingColumns={['32px']}>
          <ListRow
            waiting
            current
            lead={[<Avatar name="Claude" agent size="md" />]}
            title="Claude asked you about WR-1"
            titleWeight={500}
            secondary="WR-1 · Website relaunch"
            attention={
              <Button variant="attention" size="xs">
                Answer
              </Button>
            }
            trailing={['4m']}
            onOpen={() => {}}
          />
          <ListRow
            waiting
            lead={[<Avatar name="Grace Hopper" size="md" />]}
            title="Grace asked for your review on WR-5"
            titleWeight={500}
            secondary="WR-5 · Website relaunch"
            attention={
              <Button variant="attention" size="xs">
                Review
              </Button>
            }
            trailing={['1h']}
            onOpen={() => {}}
          />
          <ListRow
            lead={[<Avatar name="Alan Turing" size="md" />]}
            title="Alan commented on WR-3"
            titleWeight={500}
            secondary="WR-3 · Website relaunch"
            trailing={['1d']}
            onOpen={() => {}}
          />
        </List>
      </div>
      <div>
        <p className="mb-2 type-label">Knowledge (tree, default 36; drag a doc onto a folder)</p>
        <KnowledgeTree />
      </div>
      <div>
        <p className="mb-2 type-label">Devices (compact 32, persistent actions)</p>
        <List aria-label="Devices" density="compact" trailingColumns={['72px']}>
          {[
            { name: "Maya's MacBook Pro", meta: 'Online', seen: 'Just now' },
            { name: 'Build server', seen: '3 days ago' },
          ].map((d) => (
            <ListRow
              key={d.name}
              title={d.name}
              meta={d.meta}
              trailing={[d.seen]}
              persistentActions={
                <Button variant="ghost" size="xs">
                  Rename
                </Button>
              }
              menu={[{ id: 'revoke', label: 'Revoke', icon: Trash2, danger: true }]}
            />
          ))}
        </List>
      </div>
    </div>
  ),
};

const STATUSES: StatusKind[] = ['triage', 'backlog', 'todo', 'in_progress', 'in_review', 'done', 'canceled'];

export const glyphs: GalleryEntry = {
  id: 'glyphs',
  name: 'StatusGlyph, PriorityGlyph',
  source: 'components/StatusGlyph.tsx',
  owner: '2b',
  render: () => (
    <div className="flex flex-col">
      <Specimen label="Status" className="gap-5">
        {STATUSES.map((s) => (
          <span key={s} className="inline-flex items-center gap-2 text-sm text-muted-foreground">
            <StatusGlyph s={s} /> {statusName(s)}
          </span>
        ))}
      </Specimen>
      <Specimen label="Priority" className="gap-5">
        {[1, 2, 3, 4, 0].map((p) => (
          <span key={p} className="inline-flex items-center gap-2 text-sm text-muted-foreground">
            <PriorityGlyph p={p} /> {['No priority', 'Urgent', 'High', 'Medium', 'Low'][p]}
          </span>
        ))}
      </Specimen>
    </div>
  ),
};
