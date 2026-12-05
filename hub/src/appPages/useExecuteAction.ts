import { useCallback } from 'react';
import { useMutation } from 'convex/react';
import { useNavigate } from 'react-router';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import type { UiAction } from '@/components/intelligent-ui';

/**
 * Runs what a page's buttons and widgets ask for, as the reader: rows are written with their own access, so a
 * write the reader may not make is refused by the backend. Links inside the app stay in it.
 */
export function useExecuteAction() {
  const navigate = useNavigate();
  const addRows = useMutation(api.databases.rowsAdd);
  const updateRows = useMutation(api.databases.rowsUpdate);
  return useCallback(
    async (action: UiAction) => {
      if (action.type === 'open_url') {
        if (action.url.startsWith('/')) navigate(action.url);
        else window.open(action.url, '_blank', 'noopener,noreferrer');
        return;
      }
      if (action.type === 'db_row_create')
        await addRows({ databaseId: action.databaseId as Id<'databases'>, rows: [action.values ?? {}] });
      else
        await updateRows({
          databaseId: action.databaseId as Id<'databases'>,
          edits: [{ rowId: action.rowId as Id<'databaseRows'>, values: action.values }],
        });
    },
    [addRows, updateRows, navigate],
  );
}
