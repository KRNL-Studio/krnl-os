import { useCallback } from 'react';
import { useMutation } from 'convex/react';
import type { OptimisticLocalStore } from 'convex/browser';
import type { FunctionArgs } from 'convex/server';
import { api } from '../../shared/api';
import { stableSerialize, type DatabaseRow, type ViewRequest } from '../../shared/databases';
import { useWorkspace } from '@/shell/workspace';

export function useAddRows(request: ViewRequest) {
  const { workspace, me } = useWorkspace();
  const key = stableSerialize(request);
  const insert = useCallback(
    (store: OptimisticLocalStore, args: FunctionArgs<typeof api.databases.rowsAdd>) => {
      if (args.keyProperty || !args.rows.length) return;
      const now = Date.now();
      for (const { args: query, value } of store.getAllQueries(api.databases.view)) {
        if (!value || query.databaseId !== args.databaseId) continue;
        const { cursor, limit: _limit, today: _today, timeZone: _zone, ...view } = query.request as ViewRequest;
        if (cursor || stableSerialize(view) !== key) continue;
        // The server supplies the final position, template values and ids.
        const rows: DatabaseRow[] = args.rows.map((values, i) => ({
          _id: 'pending:' + crypto.randomUUID(),
          _creationTime: now,
          databaseId: args.databaseId,
          workspaceId: workspace._id,
          createdBy: me._id,
          editedBy: me._id,
          editedAt: now,
          archived: false,
          searchText: '',
          values,
          sequence: value.total + i + 1,
          order: (value.rows[value.rows.length - 1]?.order ?? 0) + (i + 1) * 1024,
        }));
        store.setQuery(api.databases.view, query, {
          ...value,
          rows: [...value.rows, ...rows],
          total: value.total + rows.length,
        });
      }
    },
    [key, me._id, workspace._id],
  );
  return useMutation(api.databases.rowsAdd).withOptimisticUpdate(insert);
}

export function updateViews(store: OptimisticLocalStore, args: FunctionArgs<typeof api.databases.rowsUpdate>) {
  for (const query of store.getAllQueries(api.databases.view)) {
    if (query.args.databaseId !== args.databaseId || !query.value) continue;
    const page = query.value;
    store.setQuery(api.databases.view, query.args, {
      ...page,
      rows: page.rows.map((r) => {
        const edit = args.edits.find((e) => e.rowId === r._id);
        return edit
          ? {
              ...r,
              values: { ...r.values, ...edit.values },
              ...(edit.order !== undefined ? { order: edit.order } : {}),
            }
          : r;
      }),
    });
  }
}

export function updateRow(store: OptimisticLocalStore, args: FunctionArgs<typeof api.databases.rowsUpdate>) {
  const {
    databaseId,
    edits: [{ rowId }],
  } = args;
  const cached = store.getQuery(api.databases.row, { databaseId, rowId });
  if (cached)
    store.setQuery(
      api.databases.row,
      { databaseId, rowId },
      { ...cached, values: { ...cached.values, ...args.edits[0].values } },
    );
}
