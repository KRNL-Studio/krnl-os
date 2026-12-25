import { lazy, Suspense, useCallback, useMemo, useState } from 'react';
import { useMutation } from 'convex/react';
import { toast } from 'sonner';
import {
  IntelligentUiBlock,
  IntelligentUiPage,
  checkUiPageSpec,
  repairBinding,
  setWidgetValue,
  type BindingRepair,
  type UiCoverTabs,
  type ValueSet,
  type UiWidgetDefinitionV1,
} from '@/components/intelligent-ui';
import { errorText } from '@/lib/errors';
import type { OpenRow } from './AppRowPeek';
import { updateAppPage, type AppPage } from './core';
import { AnswersWorkspace, LiveAnswers } from './LiveAnswers';
import { useAppContext } from './says';
import { useExecuteAction } from './useExecuteAction';

/** The row panel, fetched when a row is first opened. */
const AppRowPeek = lazy(() => import('./AppRowPeek').then((m) => ({ default: m.AppRowPeek })));

/**
 * An App Page's content, live: on its own route, or inside a doc. A row opens at the side, as in its database. Its buttons, the "Repair binding" card and "Set"
 * for a widget's unset value work for those who can change the page. With `blockId`, only that block, which the
 * page must let be embedded. `cover` is what its cover shows of it already.
 */
export function AppPageBody({ page, blockId, cover }: { page: AppPage; blockId?: string; cover?: UiCoverTabs }) {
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
  const context = useAppContext(checked.ok ? checked.value.locale : undefined);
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
    Answers: LiveAnswers,
    context,
    cover,
    widgets,
    onOpenRow,
    databaseHref,
    onExecuteAction: page.canEdit ? execute : undefined,
    onRepairBinding: page.canEdit ? repair : undefined,
    onSetValue: page.canEdit ? setValue : undefined,
  };
  return (
    <>
      <AnswersWorkspace value={page.workspaceId}>
        {blockId ? (
          <IntelligentUiBlock spec={page.spec} blockId={blockId} {...host} />
        ) : (
          <IntelligentUiPage spec={page.spec} hideHeader {...host} />
        )}
      </AnswersWorkspace>
      {peeked && (
        <Suspense fallback={null}>
          <AppRowPeek row={row} onChange={setRow} />
        </Suspense>
      )}
    </>
  );
}
