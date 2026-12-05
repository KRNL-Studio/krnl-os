import { useCallback, useMemo, type ReactNode } from 'react';
import { useMutation } from 'convex/react';
import { toast } from 'sonner';
import type { Id } from '../../convex/_generated/dataModel';
import {
  IntelligentUiBlock,
  IntelligentUiPage,
  checkUiPageSpec,
  repairBinding,
  type BindingRepair,
  type UiDataSource,
  type UiWidgetDefinitionV1,
} from '@/components/intelligent-ui';
import { errorText } from '@/lib/errors';
import { databaseIdsOf, updateAppPage, type AppPage } from './core';
import { LiveDatabases } from './liveData';
import { AppPageSkeleton } from './AppPageSkeleton';
import { useSkeletonDelay } from '@/shell/QueryState';
import { useExecuteAction } from './useExecuteAction';

/** The rows a page reads per database, as its note says. */
const READ_ROWS = '5,000';

/**
 * Reads the databases a spec binds to, live, and draws what it gives: a note for each database read only in
 * part, what failed to read (instead of the page, so a passing failure never offers to rebind it), or the page.
 */
export function LiveSpec({
  workspaceId,
  spec,
  compact = false,
  children,
}: {
  workspaceId: Id<'workspaces'>;
  spec: unknown;
  /** A smaller skeleton, for a block or widget in a doc. */
  compact?: boolean;
  children: (source: UiDataSource) => ReactNode;
}) {
  const databaseIds = useMemo(() => databaseIdsOf(spec), [spec]);
  return (
    <LiveDatabases workspaceId={workspaceId} databaseIds={databaseIds}>
      {(data) =>
        data.loading ? (
          <LateSkeleton compact={compact} />
        ) : (
          <>
            {data.truncated.map((t) => (
              <p key={t.name} className="mb-3 text-xs text-subtle-foreground">
                {t.name} has {t.total.toLocaleString('en-IN')} rows. This page reads the first {READ_ROWS}, so its
                totals count those only.
              </p>
            ))}
            {/* A database that could not be read may still be there: its blocks would wrongly say it
                was deleted and offer to rebind them, so the page waits for it instead. */}
            {data.failures.length
              ? data.failures.map((message, i) => (
                  <p key={i} role="alert" className="text-sm text-danger-fg">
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

/** The skeleton in the page's own shape, after 150 ms (spec 3.13): nothing before, so a quick read never flickers. */
function LateSkeleton({ compact }: { compact: boolean }) {
  const late = useSkeletonDelay(true);
  return late ? <AppPageSkeleton compact={compact} /> : null;
}

/**
 * An App Page's content, live: on its own route, or inside a doc. Its buttons and the "Repair binding" card work
 * for those who can change the page. With `blockId`, only that block, which the page must let be embedded.
 */
export function AppPageBody({ page, blockId }: { page: AppPage; blockId?: string }) {
  const update = useMutation(updateAppPage);
  const execute = useExecuteAction();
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
      update({ pageId: page._id, expectedVersion: version, spec }).then(
        () => toast.success('Binding repaired'),
        (e) => toast.error(errorText(e)),
      );
    },
    [checked, update, page._id, version],
  );
  const host = {
    widgets,
    onExecuteAction: page.canEdit ? execute : undefined,
    onRepairBinding: page.canEdit ? repair : undefined,
  };
  return (
    <LiveSpec workspaceId={page.workspaceId} spec={page.spec} compact={!!blockId}>
      {(data) =>
        blockId ? (
          <IntelligentUiBlock spec={page.spec} blockId={blockId} data={data} {...host} />
        ) : (
          <IntelligentUiPage spec={page.spec} hideHeader data={data} {...host} />
        )
      }
    </LiveSpec>
  );
}
