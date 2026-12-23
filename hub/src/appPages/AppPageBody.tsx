import { lazy, Suspense, useCallback, useMemo, useState, type ReactNode } from 'react';
import { useMutation } from 'convex/react';
import { toast } from 'sonner';
import type { Id } from '../../shared/api';
import {
  IntelligentUiBlock,
  IntelligentUiPage,
  checkUiPageSpec,
  repairBinding,
  setWidgetValue,
  type BindingRepair,
  type ValueSet,
  type UiDataSource,
  type UiWidgetDefinitionV1,
} from '@/components/intelligent-ui';
import { Skeleton } from '@/components/ui/skeleton';
import { errorText } from '@/lib/errors';
import type { OpenRow } from './AppRowPeek';
import { databaseIdsOf, updateAppPage, type AppPage } from './core';
import { LiveDatabases } from './liveData';
import { useExecuteAction } from './useExecuteAction';

/** The row panel, fetched when a row is first opened. */
const AppRowPeek = lazy(() => import('./AppRowPeek').then((m) => ({ default: m.AppRowPeek })));

/** The rows a page reads per database, as its note says. */
const READ_ROWS = '5,000';

/**
 * Reads the databases a spec binds to, live, and draws what it gives: a note for each database read only in
 * part, what failed to read (instead of the page, so a passing failure never offers to rebind it), or the page.
 */
export function LiveSpec({
  workspaceId,
  spec,
  children,
}: {
  workspaceId: Id<'workspaces'>;
  spec: unknown;
  children: (source: UiDataSource) => ReactNode;
}) {
  const databaseIds = useMemo(() => databaseIdsOf(spec), [spec]);
  return (
    <LiveDatabases workspaceId={workspaceId} databaseIds={databaseIds}>
      {(data) =>
        data.loading ? (
          <div role="status" aria-busy className="space-y-3">
            {/* A plain div's label is not read out: the words go in the status itself. */}
            <span className="sr-only">Reading this page's data</span>
            <Skeleton className="h-24 w-full" />
            <Skeleton className="h-48 w-full" />
          </div>
        ) : (
          <>
            {data.truncated.map((t) => (
              <p key={t.name} className="text-sm text-muted-foreground">
                {t.name} has {t.total.toLocaleString('en-IN')} rows. This page reads the first {READ_ROWS}, so its
                totals count those only.
              </p>
            ))}
            {/* A database that could not be read may still be there: its blocks would wrongly say it
                was deleted and offer to rebind them, so the page waits for it instead. */}
            {data.failures.length
              ? data.failures.map((message, i) => (
                  <p key={i} role="alert" className="text-sm text-destructive">
                    This page's data could not be read: {message}
                  </p>
                ))
              : children(data.source)}
          </>
        )
      }
    </LiveDatabases>
  );
}

/**
 * An App Page's content, live: on its own route, or inside a doc. A row opens at the side, as in its database. Its buttons, the "Repair binding" card and "Set"
 * for a widget's unset value work for those who can change the page. With `blockId`, only that block, which the
 * page must let be embedded.
 */
export function AppPageBody({ page, blockId }: { page: AppPage; blockId?: string }) {
  const update = useMutation(updateAppPage);
  const [row, setRow] = useState<OpenRow | null>(null);
  // Kept once a row has been opened, so the panel can slide away and the next row opens at once.
  const [peeked, setPeeked] = useState(false);
  const open = useCallback((databaseId: string, rowId: string, batchId?: string) => {
    setPeeked(true);
    setRow({ databaseId, rowId, fresh: !!batchId, batchId });
  }, []);
  const onOpenRow = useCallback((databaseId: string, rowId: string) => open(databaseId, rowId), [open]);
  const execute = useExecuteAction(open);
  const place = `/w/${page.workspaceId}${page.projectId ? `/p/${page.projectId}` : ''}`;
  const databaseHref = useCallback((databaseId: string) => `${place}/databases/${databaseId}`, [place]);
  const checked = useMemo(() => checkUiPageSpec(page.spec), [page.spec]);
  const widgets = useMemo(
    () => page.widgets.filter((d): d is UiWidgetDefinitionV1 => typeof d.htmlBundle === 'string'),
    [page.widgets],
  );
  // The page is read live, so a save names the version it was made against, even after a change elsewhere.
  const version = page.version;
  const repair = useCallback(
    (fix: BindingRepair) => {
      if (!checked.ok) return;
      const spec = repairBinding(checked.value, fix);
      if (!spec) return void toast.error('That property cannot go there.');
      return update({ pageId: page._id, expectedVersion: version, spec }).then(
        () => toast.success('Binding repaired'),
        (e) => toast.error(errorText(e)),
      );
    },
    [checked, update, page._id, version],
  );
  // A failed save throws on, so the field stays open with the number in it.
  const setValue = useCallback(
    (set: ValueSet) => {
      if (!checked.ok) return;
      const spec = setWidgetValue(checked.value, set);
      if (!spec) return void toast.error('That value cannot go there.');
      return update({ pageId: page._id, expectedVersion: version, spec }).then(
        () => toast.success(set.value === null ? 'Value cleared' : 'Value set'),
        (e) => {
          toast.error(errorText(e));
          throw e;
        },
      );
    },
    [checked, update, page._id, version],
  );
  const host = {
    widgets,
    onOpenRow,
    databaseHref,
    onExecuteAction: page.canEdit ? execute : undefined,
    onRepairBinding: page.canEdit ? repair : undefined,
    onSetValue: page.canEdit ? setValue : undefined,
  };
  return (
    <>
      <LiveSpec workspaceId={page.workspaceId} spec={page.spec}>
        {(data) =>
          blockId ? (
            <IntelligentUiBlock spec={page.spec} blockId={blockId} data={data} {...host} />
          ) : (
            <IntelligentUiPage spec={page.spec} hideHeader data={data} {...host} />
          )
        }
      </LiveSpec>
      {peeked && (
        <Suspense fallback={null}>
          <AppRowPeek row={row} onChange={setRow} />
        </Suspense>
      )}
    </>
  );
}
