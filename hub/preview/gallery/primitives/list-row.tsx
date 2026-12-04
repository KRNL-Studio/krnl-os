import { useState } from 'react';
import { Circle, CircleDot, SignalHigh, SignalMedium } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { List, ListGroup, ListRow } from '@/components/ui/list-row';
import { Avatar } from '@/shell/Avatar';
import { AgentGlyph } from '@/components/texture/AgentGlyph';
import type { GalleryEntry } from '../entry';

const ROWS = [
  { key: 'LAU-12', title: 'Ship the pricing page', who: 'Ada Lovelace', when: '2h', waiting: true },
  { key: 'LAU-9', title: 'Wire the import to the new endpoint', who: 'Claude', when: '1d', running: true },
  { key: 'LAU-7', title: 'Fix the stale cursor in the board list', who: 'Grace Hopper', when: '3d' },
  { key: 'LAU-4', title: 'Write the release notes for 0.4', who: 'Alan Turing', when: '1w' },
];

function IssueList() {
  const [picked, setPicked] = useState<Set<string>>(new Set(['LAU-7']));
  const [collapsed, setCollapsed] = useState(false);
  return (
    <List aria-label="Issues" columns={['16px', '56px', '16px']} trailingColumns={['20px', '32px']} className="-mx-3">
      <ListGroup label="In progress" count={ROWS.length} collapsible collapsed={collapsed} onCollapsedChange={setCollapsed} onAdd={() => {}} />
      {!collapsed &&
        ROWS.map((r, i) => (
          <ListRow
            key={r.key}
            current={i === 0}
            waiting={r.waiting}
            selected={picked.has(r.key)}
            onSelectedChange={(v) => setPicked((s) => new Set(v ? [...s, r.key] : [...s].filter((k) => k !== r.key)))}
            lead={[
              i % 2 ? <SignalMedium className="size-4 text-subtle-foreground" /> : <SignalHigh className="size-4 text-foreground" />,
              <span className="font-mono text-xs text-subtle-foreground">{r.key}</span>,
              r.running ? <AgentGlyph state="running" /> : i === 3 ? <Circle className="size-3.5 text-faint-foreground" /> : <CircleDot className="size-3.5 text-warning-fg" />,
            ]}
            title={r.title}
            attention={r.waiting ? <Button variant="attention" size="xs">Answer</Button> : undefined}
            trailing={[<Avatar name={r.who} agent={r.who === 'Claude'} size="sm" />, r.when]}
          />
        ))}
    </List>
  );
}

export const listRow: GalleryEntry = {
  id: 'list-row',
  name: 'List, ListGroup, ListRow',
  source: 'components/ui/list-row.tsx',
  owner: '2b',
  stub: true,
  render: () => (
    <div className="flex flex-col gap-6">
      <IssueList />
      <List aria-label="Inbox" density="two-line" className="-mx-3">
        <ListRow waiting title="Claude asked you about LAU-12" secondary="Which plan should the page lead with?" trailing={['4m']} />
        <ListRow title="Grace commented on LAU-7" secondary="Pushed a fix, can you check it on the phone?" trailing={['1h']} />
      </List>
      <List aria-label="Settings" density="compact" className="-mx-3">
        <ListRow title="Disabled row" disabled />
        <ListRow title="Active route" active />
      </List>
    </div>
  ),
};
