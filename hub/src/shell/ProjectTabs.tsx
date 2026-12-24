import { useEffect } from 'react';
import { Link, useLocation, useNavigate } from 'react-router';
import { More } from '@/components/ui/more';
import type { MenuItemSpec } from '@/components/ui/context-menu';
import { useMediaQuery } from '@/hooks/use-mobile';
import { plainKey } from '@/lib/keys';
import { usePrintLevel } from '@/theme/useLook';
import type { Doc, Perms } from '../../shared/api';
import { navActive } from './navActive';
import { projectPages, type ProjectPage } from './projectPages';
import { widthOf } from './title';
import { useSidebarSections } from './useLayoutChoice';

/** The sections in the order of their number keys. A section keeps its number when the person cannot see the one before it. */
const ORDER = ['overview', 'issues', 'chat', 'docs', 'apps'];

/** Whether an address is this section, one of its pages, or for Docs one of its folders and databases. */
const isAt = (pathname: string, page: ProjectPage) => (page.place === 'home' ? pathname.replace(/\/$/, '') === page.to : navActive(pathname, page.to));

/** What stands in the row, and what is behind "⋯". The page that is open is always in the row. */
export function fitTabs<T>(tabs: T[], room: number, open: T | undefined): { row: T[]; rest: T[] } {
  if (tabs.length <= room) return { row: tabs, rest: [] };
  const row = tabs.slice(0, room);
  if (open && !row.includes(open)) row[room - 1] = open;
  return { row, rest: tabs.filter((tab) => !row.includes(tab)) };
}

type Tab = Pick<ProjectPage, 'key' | 'label' | 'to'>;

/** A project's sections as this person may see them, and the page that is open. Settings and the set-up tools are among them only while
    one of them is open. */
export function useSections(root: string, perms: Perms) {
  const { pathname } = useLocation();
  const pages = projectPages(root, perms).filter((page) => page.show);
  const sections = pages.filter((page) => page.place !== 'tool');
  const open: Tab | undefined =
    pages.find((page) => isAt(pathname, page)) ??
    (pathname.startsWith(`${root}/settings`) ? { key: 'settings', label: 'Settings', to: `${root}/settings` } : undefined);
  const tabs: Tab[] = open && !sections.some((page) => page.key === open.key) ? [...sections, open] : sections;
  return { pages, sections, open, tabs };
}

/** A project's sections, as tabs on its cover. The keys 1 to 5 open them. */
type Props = { project: Doc<'projects'>; perms: Perms; root: string; more: MenuItemSpec[]; tall: boolean };

export function ProjectTabs({ project, perms, root, more, tall }: Props) {
  const navigate = useNavigate();
  const plain = usePrintLevel() === 'off';
  const phone = useMediaQuery('(max-width: 480px)');
  const tablet = useMediaQuery('(max-width: 1079px)');
  const { pages, sections, open, tabs } = useSections(root, perms);
  const inSidebar = useSidebarSections();
  // On a phone's band the name has the room one more tab would take, unless it is a short one.
  const beside = !tall || plain;
  const { row, rest } = fitTabs(inSidebar ? [] : tabs, phone ? (beside && widthOf(project.name) > 3 ? 3 : 4) : tablet ? 4 : 7, open);

  const targets = sections.map((page) => `${ORDER.indexOf(page.key) + 1} ${page.to}`).join('\n');
  useEffect(() => {
    const byKey = new Map(targets.split('\n').map((line) => [line[0], line.slice(2)]));
    const onKey = (e: KeyboardEvent) => {
      if (e.shiftKey || e.repeat || !plainKey(e)) return;
      // A digit replaces the active value before the cell has mounted its input.
      if (e.target instanceof Element && e.target.matches('[data-type-to-edit]')) return;
      const to = byKey.get(e.key);
      if (!to) return;
      e.preventDefault();
      void navigate(to);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [targets, navigate]);

  const items: MenuItemSpec[] = [
    ...rest.map(({ key, label, to }) => ({ id: key, label, icon: pages.find((page) => page.key === key)?.icon, onSelect: () => void navigate(to) })),
    { separator: true },
    ...more.filter((item) => !('id' in item) || item.id !== open?.key),
  ];
  return (
    <nav className="cover-tabs" data-fold="tabs" aria-label={`${project.name} pages`}>
      {row.map(({ key, label, to }) => (
        <Link
          key={key}
          to={to}
          className="cover-tab"
          aria-current={open?.key === key ? 'page' : undefined}
          aria-keyshortcuts={ORDER.includes(key) ? String(ORDER.indexOf(key) + 1) : undefined}
        >
          {label}
        </Link>
      ))}
      <More items={items} label="More" className="cover-tab" />
    </nav>
  );
}
