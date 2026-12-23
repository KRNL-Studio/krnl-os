import { useContext, useLayoutEffect } from 'react';
import { useLocation } from 'react-router';
import { ListSkeleton, PageSkeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';
import { usePrintLevel } from '@/theme/useLook';
import { coverAt, spotOf } from '@/world/places';
import { holdFrame } from './firstFrame';
import { Logo } from './Logo';
import { listAt, titled } from './pageLists';
import { useSkeletonDelay } from './QueryState';
import { NotAnsweringBar } from './NotAnsweringBar';
import { PageHeading } from './PageBody';
import { ShellView } from './Regions';
import { routeTrail } from './routeTrail';
import { useIndexBesidePage } from './useIndexBesidePage';
import { WorkspaceContext } from './workspace';
import './front-door.css';

/** Before the app has anything to show, or the next page of the front door has its code: the ground, with the print already on its way.
 *  While a workspace opens, the sidebar as it last stood is there too, and the page's empty sheet. The mark comes once the wait is long
 *  enough to notice, which is sooner without art. A home that does not answer would hold it for ever, so the bar that says so shows
 *  above it. */
export function Loading() {
  const plain = usePrintLevel() === 'off';
  const { pathname } = useLocation();
  const inside = pathname.startsWith('/w/');
  useLayoutEffect(() => (inside ? holdFrame(pathname) : undefined), [inside]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div className="front" data-surface="frame" role="status">
      {/* The navigation that stands there keeps its place, on either side or along the top. */}
      <div
        className={cn(
          'fixed inset-x-0 top-0 z-50',
          inside && 'top-(--bar) left-(--rail) in-data-[side=right]:right-(--rail) in-data-[side=right]:left-0',
        )}
      >
        <NotAnsweringBar />
      </div>
      {(plain || inside) && <Logo className={cn('front-wait', !plain && '[--front-wait:1200ms]')} />}
      <span data-slot="page-loading" className="sr-only">Opening KRNL OS</span>
    </div>
  );
}

/** The header a path stands for, before its page has any data: the name of its section. */
export function RouteHeader() {
  const w = useContext(WorkspaceContext);
  const { pathname } = useLocation();
  return <PageHeading title={w ? routeTrail(pathname, w).pop()?.label : 'KRNL OS'} />;
}

/**
 * In the panel while a page's code loads (spec 3.13): the sidebar stays put, the header shows at once with the
 * trail known from the route, and a list skeleton follows only after 150 ms, so a quick load shows no flash. No
 * "Loading…" and no spinner. A page with a list beside its sheet has the list's column from the start, and one that
 * starts with its own large words, on the ground, on a cover or on its sheet, has neither.
 */
export function PageLoading() {
  const { pathname } = useLocation();
  const beside = useIndexBesidePage();
  const late = useSkeletonDelay(true);
  const list = listAt(pathname);
  const status = <span role="status" data-slot="page-loading" className="sr-only">Opening the page</span>;
  if (list && (beside || !(list.open || list.companion)))
    return (
      <>
        <ShellView title={list.title} localKeys onBack={() => {}} index={late && <ListSkeleton density="two-line" layout="connected" />}>
          {null}
        </ShellView>
        {status}
      </>
    );
  const bare = !spotOf(pathname).sheet || !!coverAt(pathname, false)?.tall || titled(pathname);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {!bare && <RouteHeader />}
      {late && !bare && <PageSkeleton kind="list" />}
      {status}
    </div>
  );
}
