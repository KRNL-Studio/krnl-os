import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { IndexSelection } from '@/components/ui/indexSelection';
import { useEscapeClears } from '@/lib/selection';
import { ChevronLeft, ListChecks, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { plainKey } from '@/lib/keys';
import { useIsMobile } from '@/hooks/use-mobile';
import { useLayoutChoice } from './useLayoutChoice';
import { MAIN_ID } from './skipTarget';
import { Regions, useIndexBesidePage } from './useIndexBesidePage';

/**
 * The window under the bars: the sidebar, and beside it the room. The room holds the cover of the project it is in, then a page's
 * own list (an index) beside the sheet with the page on it.
 */
export function ShellBody({
  navigation,
  cover,
  tall,
  children,
}: {
  navigation: ReactNode;
  cover?: ReactNode;
  /** The cover is a poster, and not a band. */
  tall?: boolean;
  children: ReactNode;
}) {
  const [column, setColumn] = useState<HTMLDivElement | null>(null);
  const layout = useLayoutChoice();
  const phone = useIsMobile();
  return (
    <Regions.Provider value={{ column, inline: phone || layout.index === 'in-page' }}>
      <div className="shell-body">
        {navigation}
        <div className="shell-room" data-cover={cover ? (tall ? 'tall' : 'band') : undefined}>
          {cover}
          <div className="shell-stage">
            <div className="sheet-paper shell-paper" data-surface="page" aria-hidden />
            <div className="shell-index-host" ref={setColumn} />
            {children}
          </div>
        </div>
      </div>
    </Regions.Provider>
  );
}

type ViewProps = {
  checkboxes?: { count: number; clear: () => void };
  title: string;
  scope?: ReactNode;
  actions?: ReactNode;
  index: ReactNode;
  children: ReactNode;
  selection?: string;
  defaultSelection?: string;
  focusOnOpen?: boolean;
  localKeys?: boolean;
  onBack: () => void;
};

export function ShellView({
  checkboxes,
  scope,
  title,
  actions,
  index,
  children,
  selection: chosen,
  defaultSelection,
  focusOnOpen,
  localKeys,
  onBack,
}: ViewProps) {
  const slots = useContext(Regions);
  const phone = useIsMobile();
  const list = useRef<HTMLElement>(null);
  const inline = slots?.inline ?? false;
  const selection = chosen ?? (inline ? undefined : defaultSelection);
  const last = useRef(focusOnOpen ? undefined : chosen);
  const showIndex = !inline || !selection;
  // Do not steal initial focus from the skip link on a direct visit.
  // A keyed channel change mounts a new view, so it can ask to focus on arrival.
  useLayoutEffect(() => {
    if (last.current === chosen) return;
    last.current = chosen;
    if (!chosen) {
      list.current?.querySelector<HTMLElement>('[data-slot=list-row][tabindex="0"]')?.focus();
      return;
    }
    const main = document.getElementById(MAIN_ID);
    if (!main) return;
    main.scrollTop = 0;
    const focus = () => {
      const heading = main.querySelector<HTMLElement>('h1');
      if (!heading) return false;
      heading.tabIndex = -1;
      heading.focus({ preventScroll: true });
      return true;
    };
    if (focus()) return;
    const observer = new MutationObserver(() => {
      if (focus()) observer.disconnect();
    });
    observer.observe(main, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [chosen]);
  useEffect(() => {
    if (localKeys) return;
    const key = (e: KeyboardEvent) => {
      if (!plainKey(e) || e.shiftKey) return;
      if (e.key === 'Escape' && selection) {
        // What is chosen has Escape first: its bar lets it go, and the next Escape steps back.
        if (document.querySelector('[data-slot=selection-bar]')) return;
        e.preventDefault();
        onBack();
        if (selection === defaultSelection) list.current?.querySelector<HTMLElement>('[data-active]')?.focus();
        return;
      }
      if (!showIndex || !['ArrowDown', 'ArrowUp'].includes(e.key) || list.current?.contains(e.target as Node)) return;
      const rows = list.current?.querySelectorAll<HTMLElement>('[data-slot=list-row]:not([aria-disabled=true])');
      if (!rows?.length) return;
      const active = Array.from(rows).findIndex((row) => row.hasAttribute('data-active'));
      e.preventDefault();
      rows[Math.max(0, Math.min(rows.length - 1, active + (e.key === 'ArrowDown' ? 1 : -1)))].focus();
    };
    window.addEventListener('keydown', key, true);
    return () => window.removeEventListener('keydown', key, true);
  }, [selection, showIndex, onBack, defaultSelection, localKeys]);
  const Heading = inline || !selection ? 'h1' : 'div';
  const [starting, setStarting] = useState(false);
  const selectable = phone && !!checkboxes && showIndex;
  const choosing = selectable && (starting || checkboxes.count > 0);
  if (starting && (!selectable || checkboxes.count)) setStarting(false);
  useEscapeClears(starting, () => setStarting(false));
  const panel = (
    <section className="shell-index" aria-label={title + ' index'} ref={list} data-surface="frame">
      <div className="index-head">
        <Heading className="index-title truncate">{title}</Heading>
        {scope}
        <div className="index-actions">
          {selectable && (
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={choosing ? 'Cancel selection' : 'Select'}
              aria-pressed={choosing}
              onClick={() => {
                if (choosing) checkboxes.clear();
                setStarting(!choosing);
              }}
            >
              {choosing ? <X /> : <ListChecks />}
            </Button>
          )}
          {actions}
        </div>
      </div>
      <div className="index-scroll">
        <IndexSelection.Provider value={selectable ? choosing : null}>{index}</IndexSelection.Provider>
      </div>
    </section>
  );
  return (
    <>
      {showIndex && (inline || !slots ? panel : slots.column && createPortal(panel, slots.column))}
      {(!inline || selection) && <PageBack.Provider value={inline ? { onBack, title } : null}>{children}</PageBack.Provider>}
    </>
  );
}

const PageBack = createContext<{ onBack: () => void; title: string } | null>(null);
export function IndexBack() {
  const back = useContext(PageBack);
  return back ? (
    <Button variant="ghost" size="sm" className="index-back" aria-label="Back to list" onClick={back.onBack}>
      <ChevronLeft />{back.title}
    </Button>
  ) : null;
}

/** Companion navigation for pages with their own shortcuts and phone navigation. */
export function FrameIndex({ title, children }: { title: string; children: ReactNode }) {
  if (!useIndexBesidePage()) return null;
  return (
    <ShellView title={title} index={children} defaultSelection="page" localKeys onBack={() => {}}>
      {null}
    </ShellView>
  );
}
