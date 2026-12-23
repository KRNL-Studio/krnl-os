import { useCallback } from 'react';
import { useMutation } from 'convex/react';
import { useNavigate } from 'react-router';
import { api } from '../../shared/api';
import type { Id } from '../../shared/api';
import type { UiAction, UiActionOrigin } from '@/components/intelligent-ui';

/**
 * Runs what a page's buttons and widgets ask for, as the reader: rows are written with their own access, so a
 * write the reader may not make is refused by the backend. Links inside the app stay in it. A row a page's own button
 * adds goes to `onAdded`, to open it; one a widget adds does not, for the widget shows it.
 */
export function useExecuteAction(onAdded?: (databaseId: string, rowId: string, batchId: string) => void) {
  const navigate = useNavigate();
  const addRows = useMutation(api.databases.rowsAdd);
  const updateRows = useMutation(api.databases.rowsUpdate);
  return useCallback(
    async (action: UiAction, origin?: UiActionOrigin) => {
      if (action.type === 'open_url') {
        if (action.url.startsWith('/')) navigate(action.url);
        else window.open(action.url, '_blank', 'noopener,noreferrer');
        return;
      }
      if (action.type === 'db_row_create') {
        const { ids, batchId } = await addRows({
          databaseId: action.databaseId as Id<'databases'>,
          rows: [action.values ?? {}],
        });
        if (origin?.source === 'block' && ids[0]) onAdded?.(action.databaseId, ids[0], batchId);
      } else
        await updateRows({
          databaseId: action.databaseId as Id<'databases'>,
          edits: [{ rowId: action.rowId as Id<'databaseRows'>, values: action.values }],
        });
    },
    [addRows, updateRows, navigate, onAdded],
  );
}
