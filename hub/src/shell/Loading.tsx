import { useContext, useEffect, useState } from 'react';
import { useLocation } from 'react-router';
import { ColdStart } from '@/components/texture/ColdStart';
import { PageSkeleton } from '@/components/ui/skeleton';
import { SKELETON_DELAY_MS } from './QueryState';
import { NotAnsweringBar } from './NotAnsweringBar';
import { PageHeader } from './PageHeader';
import { routeTrail } from './routeTrail';
import { WorkspaceContext } from './workspace';

/** The full-window loading state is the cold-start screen (docs/design/kernel-ui-spec.md 5.7 b). It is the only one.
 *  A home that does not answer would hold it for ever, so the bar that says so shows above it (F16). */
export function Loading({ label = 'Loading' }: { label?: string }) {
  return (
    <>
      <div className="fixed inset-x-0 top-0 z-50">
        <NotAnsweringBar />
      </div>
      <ColdStart label={label} />
    </>
  );
}

/** The header a path stands for, before its page has any data: the real PageHeader with the trail from the route. */
export function RouteHeader() {
  const w = useContext(WorkspaceContext);
  const { pathname } = useLocation();
  return <PageHeader trail={w ? routeTrail(pathname, w) : [{ label: 'KRNL OS' }]} />;
}

/**
 * In the panel while a page's code loads (spec 3.13): the sidebar stays put, the header shows at once with the
 * trail known from the route, and a list skeleton follows only after 150 ms, so a quick load shows no flash. No
 * "Loading…" and no spinner.
 */
export function PageLoading() {
  const [late, setLate] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setLate(true), SKELETON_DELAY_MS);
    return () => clearTimeout(timer);
  }, []);
  return (
    <div data-slot="page-loading" className="flex min-h-0 flex-1 flex-col">
      <RouteHeader />
      <div role="status" aria-live="polite">
        {late && <PageSkeleton kind="list" />}
        <span className="sr-only">Opening the page</span>
      </div>
    </div>
  );
}
