import { useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { useNavigate } from 'react-router';
import { List, ListRow } from '@/components/ui/list-row';
import { ListSkeleton } from '@/components/ui/skeleton';
import { scrollerOf } from '@/lib/scrollerOf';
import { useMinute } from '@/lib/useMinute';
import { TodayGlyph } from '@/shell/glyphs';
import { useLeads, type Lead } from '@/memory/useLeads';
import { ShellView } from '@/shell/Regions';
import { useSkeletonDelay } from '@/shell/QueryState';
import { useIndexBesidePage } from '@/shell/useIndexBesidePage';
import { useWorkspace } from '@/shell/workspace';
import { DecidedGlyph, KindIcon } from './KindIcon';
import { NewMenu } from './NewMenu';
import { itemUrl, nameOf, saidOf } from './items';
import { useLibrary, useSort } from './useLibrary';
import { useItemMenu } from './useItemMenu';
import { useNew } from './useNew';
import './library-page.css';

/**
 * The workspace's library as a list on the ground, beside the thing that is open. A phone shows only the thing, with a way back.
 * A table, a canvas and an app have keys of their own, and their own way back on a phone: `page` is false for those. Beside an app
 * the list holds the `apps` alone.
 */
export function LibraryIndex({ selected, page, apps, children }: { selected: string; page: boolean; apps?: boolean; children: ReactNode }) {
  const w = useWorkspace();
  const navigate = useNavigate();
  const beside = useIndexBesidePage();
  if (!beside && !page) return children;
  return (
    <ShellView
      title={apps ? 'Apps' : 'Docs'}
      selection={selected}
      localKeys={!page}
      onBack={() => void navigate(`/w/${w.workspace._id}/${apps ? 'apps' : 'docs'}`)}
      actions={<NewIcon apps={apps} />}
      index={beside && <Rows selected={selected} apps={apps} />}
    >
      {children}
    </ShellView>
  );
}

const ROW = 60;
const LEAD: Record<Lead['id'], typeof TodayGlyph> = { about: TodayGlyph, decided: DecidedGlyph };
const everything = {};
const theApps = { kinds: ['app' as const] };
const all = () => true;

function NewIcon({ apps }: { apps?: boolean }) {
  const { starts, more, busy, element } = useNew({ apps });
  return (
    <>
      <NewMenu small starts={starts} more={more} busy={busy} />
      {element}
    </>
  );
}

function Rows({ selected, apps }: { selected: string; apps?: boolean }) {
  const w = useWorkspace();
  const now = useMinute();
  const [sort] = useSort();
  const { items, loading, count, onNeed } = useLibrary({ workspaceId: w.workspace._id, args: apps ? theApps : everything, sort, keep: all });
  const { menuFor, dialog } = useItemMenu();
  const projects = useMemo(() => new Map(w.projects.map((p) => [p.project._id as string, p.project.name])), [w.projects]);
  const leads = useLeads(undefined, !apps);
  const waiting = loading || !leads;
  const before = leads?.length ?? 0;
  const late = useSkeletonDelay(waiting);
  const [current, setCurrent] = useState<string>();
  const host = useRef<HTMLDivElement>(null);
  const virtual = useVirtualizer({
    count: waiting ? 0 : before + count,
    getScrollElement: () => host.current && scrollerOf(host.current),
    estimateSize: () => ROW,
    overscan: 6,
    onChange: (v) => {
      const drawn = v.getVirtualItems();
      if (drawn.length) onNeed(Math.max(0, drawn[drawn.length - 1].index - before));
    },
  });
  if (waiting) return late ? <ListSkeleton density="two-line" rows={8} columns={['24px']} /> : <div ref={host} />;

  const onKeyDown = (e: KeyboardEvent) => {
    const step = { ArrowDown: 1, j: 1, ArrowUp: -1, k: -1 }[e.key];
    if (!step || e.altKey || e.metaKey || e.ctrlKey || e.shiftKey) return;
    const rows: { id: string }[] = [...leads, ...items];
    const at = rows.findIndex((row) => row.id === (current ?? selected));
    const to = Math.max(0, Math.min(rows.length - 1, at + step));
    if (!rows[to]) return;
    e.preventDefault();
    virtual.scrollToIndex(to);
    setCurrent(rows[to].id);
  };
  return (
    <div ref={host} className="library-rows" onKeyDown={onKeyDown} style={{ '--papers-all': `${virtual.getTotalSize()}px` } as CSSProperties}>
      <List virtual aria-label={apps ? 'Apps' : 'Docs'} layout="connected" density="two-line" columns={['24px']}>
        {virtual.getVirtualItems().map((v) => {
          const style = { transform: `translateY(${v.start}px)` };
          const lead = leads[v.index];
          if (lead) {
            const Glyph = LEAD[lead.id];
            return (
              <ListRow
                key={lead.id}
                style={style}
                href={lead.to}
                active={lead.id === selected}
                current={lead.id === current}
                lead={[<Glyph key="i" className="kind-icon" />]}
                title={lead.title}
                secondary={lead.said}
              />
            );
          }
          const item = items[v.index - before];
          if (!item) return null;
          const project = item.projectId && projects.get(item.projectId);
          return (
            <ListRow
              key={item.id}
              style={style}
              href={itemUrl(w.workspace._id, item)}
              active={item.id === selected}
              current={item.id === current}
              lead={[<KindIcon key="i" kind={item.kind} icon={item.icon} picture={item.kind === 'file' && item.contentType.startsWith('image/')} />]}
              title={nameOf(item)}
              secondary={project ? `${project} · ${saidOf(item, w.me._id, now, sort)}` : saidOf(item, w.me._id, now, sort)}
              menu={menuFor(item, { open: item.id === selected })}
              menuLabel={`More actions for ${nameOf(item)}`}
            />
          );
        })}
      </List>
      {dialog}
    </div>
  );
}
