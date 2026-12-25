import { useMemo, useRef } from 'react';
import { ChevronLeft, MessageSquareText } from 'lucide-react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { checkUiPageSpec, type CoverWords, type TabsBlock } from '@/components/intelligent-ui';
import { Button } from '@/components/ui/button';
import type { MenuItemSpec } from '@/components/ui/context-menu';
import { More } from '@/components/ui/more';
import { useIsMobile, useMediaQuery } from '@/hooks/use-mobile';
import { CoverName } from '@/shell/CoverName';
import { useTitleBar } from '@/shell/desktopWindow';
import { fitTabs } from '@/shell/ProjectTabs';
import { widthOf } from '@/shell/title';
import { useFold } from '@/shell/useFold';
import { useNumberKeys } from '@/shell/useNumberKeys';
import { panelUnder, useRise } from '@/shell/useRise';
import { useRoom } from '@/shell/useRoom';
import { useWorkspace } from '@/shell/workspace';
import { usePrintLevel } from '@/theme/useLook';
import { cover as poster } from '@/world/places';
import { useScene } from '@/world/useScene';
import { AppMark } from './AppPic';
import { appsUrl, getAppPage, type AppPage } from './core';
import { useLook } from './look';
import { CoverSays } from './says';
import { coverTabs, openTab, TAB } from './tabs';
import { useAppMenu } from './useAppMenu';
import { useAskAbout } from './useAsk';
import { useOptionalQuery } from './useOptionalQuery';
import './app-cover.css';

/** What stands over an app: its own drawing in its own colour, what it has to say now, and its tabs. The shell shows it from the address,
 *  so it is there before the app is. As the page scrolls it folds to a band with the app's name. */
export function AppCover({ pageId, projectId }: { pageId: string; projectId?: string }) {
  const result = useOptionalQuery(getAppPage, { pageId });
  const page = (result.status === 'ok' && result.value) || undefined;
  const spec = useMemo(() => {
    const checked = page && checkUiPageSpec(page.spec);
    return checked?.ok ? checked.value : undefined;
  }, [page]);
  return (
    <CoverSays cover={spec?.cover} locale={spec?.locale}>
      {(words) => (
        <Over
          page={page}
          gone={result.status !== 'loading' && !page}
          words={page && words}
          line={words ? words.line : words === null ? spec?.description : undefined}
          tabs={coverTabs(spec)}
          cover={spec?.cover}
          up={projectId ?? page?.projectId}
        />
      )}
    </CoverSays>
  );
}

const GONE = 'This app is not here';
/** A line that takes its room and says nothing yet. */
const BLANK = '\u2007';

function Over({
  page,
  gone,
  words,
  line,
  tabs,
  cover,
  up,
}: {
  page?: AppPage;
  gone: boolean;
  /** Undefined while they are being worked out. */
  words?: CoverWords | null;
  line?: string;
  tabs?: TabsBlock;
  cover?: Parameters<typeof useLook>[1];
  /** The project whose apps this one is listed with. */
  up?: string;
}) {
  const w = useWorkspace();
  const phone = useIsMobile();
  const plain = usePrintLevel() === 'off';
  const mac = useTitleBar().platform === 'macos';
  const header = useRef<HTMLElement>(null);
  const { raised, risen } = useRise(header, !plain, false);
  useFold(header, raised ? 'raised' : 'poster', risen);
  useRoom(header, !phone && !plain, true);
  const tall = !raised && !plain;

  const project = w.projects.find((p) => p.project._id === up)?.project;
  const title = page?.title ?? '';
  const look = useLook(title, cover, project?.color);
  const world = useMemo(() => (look.colour ? { name: title, colour: look.colour } : null), [title, look.colour]);
  // Until the app is here the print stays as its project has it.
  useScene({ ...(page && { project: world, shape: look.shape }), place: poster, art: true, still: raised || undefined });

  const { ask, window: asking } = useAskAbout(page);
  const { items, window: naming } = useAppMenu(page);
  const more: MenuItemSpec[] = [...(phone && ask ? [{ id: 'ask', label: 'Ask for a change', icon: MessageSquareText, onSelect: () => ask() }] : []), ...items];

  const name = gone ? GONE : title;
  const says = gone ? GONE : page && (words === undefined ? BLANK : (words?.headline ?? title));
  return (
    <header
      ref={header}
      className="cover app-cover"
      data-tall={tall ? '' : undefined}
      data-raised={raised ? '' : undefined}
      data-surface="frame"
      data-tauri-drag-region={mac ? 'deep' : undefined}
    >
      <nav className="app-up" data-fold="up" aria-label="Where this app is">
        <Button variant="ghost" className="cover-tab" aria-label="Apps" render={<Link to={appsUrl(w.workspace._id, up)} />} nativeButton={false}>
          <ChevronLeft aria-hidden />
          {tall && 'Apps'}
        </Button>
        {tall && title && <span>{title}</span>}
      </nav>
      {plain && !phone && page && <AppMark look={look} />}
      <CoverName name={(tall ? says : name) || BLANK} whole={!tall} label={tall && title && says !== title ? `${title}. ${says === BLANK ? '' : says}`.trim() : undefined} />
      {tall && !phone && line && <p className="cover-line">{line}</p>}
      <Tabs name={title} tabs={tabs} more={more} tall={tall} header={header} />
      {ask && !phone && (
        <div className="cover-share" data-fold="share">
          <Button variant="ghost" className="cover-tab" onClick={() => ask()}>
            Ask for a change
          </Button>
        </div>
      )}
      {asking}
      {naming}
    </header>
  );
}

/** The width of a tab on a cover, near enough to say how many there is room for: its letters and the space beside them. */
const wide = (label: string, phone: boolean) => widthOf(label) * (phone ? 15 : 17) + (phone ? 22 : 32);

/** How many tabs from the first stand in so much room. There is always one. */
export function tabsIn(labels: string[], room: number, phone = false): number {
  let left = room;
  const n = labels.findIndex((label) => (left -= wide(label, phone)) < 0);
  return n < 0 ? labels.length : Math.max(1, n);
}

/** The app's own tabs. The address says which one is open, so it can be linked to, and Back leaves the app. The keys 1 to 9 open them. */
function Tabs({ name, tabs, more, tall, header }: { name: string; tabs?: TabsBlock; more: MenuItemSpec[]; tall: boolean; header: React.RefObject<HTMLElement | null> }) {
  const navigate = useNavigate();
  const [search] = useSearchParams();
  const phone = useMediaQuery('(max-width: 480px)');
  const tablet = useMediaQuery('(max-width: 1079px)');
  const all = tabs?.tabs ?? [];
  const open = openTab(tabs, search);
  // In a band the name has a part of the room.
  const room = phone ? (tall ? 310 : 180) : tablet ? (tall ? 560 : 360) : 760;
  const { row, rest } = fitTabs(all, tabsIn(all.map((t) => t.label), room, phone), all.find((t) => t.id === open));
  const to = (id: string) => {
    const next = new URLSearchParams(search);
    next.set(TAB, id);
    return `?${next}`;
  };
  useNumberKeys(all.slice(0, 9).map((t, i) => `${i + 1} ${to(t.id)}`).join('\n'), true);
  /** Another tab begins at its own top, with the sheet left where it is. */
  const begin = () => {
    const panel = panelUnder(header.current);
    const gap = panel?.querySelector<HTMLElement>(':scope > .cover-gap')?.offsetHeight ?? 0;
    if (panel && panel.scrollTop > gap) panel.scrollTop = gap;
  };
  const items: MenuItemSpec[] = [
    ...rest.map(({ id, label }) => ({ id: `tab:${id}`, label, onSelect: () => (begin(), void navigate(to(id), { replace: true })) })),
    ...(rest.length ? [{ separator: true } as const] : []),
    ...more,
  ];
  if (!row.length && !items.length) return null;
  return (
    <nav className="cover-tabs" data-fold="tabs" aria-label={`${name} tabs`}>
      {row.map(({ id, label }) => (
        <Link
          key={id}
          to={to(id)}
          replace
          className="cover-tab"
          aria-current={id === open ? 'page' : undefined}
          aria-keyshortcuts={all.length && all.findIndex((t) => t.id === id) < 9 ? String(all.findIndex((t) => t.id === id) + 1) : undefined}
          onClick={begin}
        >
          {label}
        </Link>
      ))}
      {items.length > 0 && <More items={items} label="More" className="cover-tab" />}
    </nav>
  );
}
