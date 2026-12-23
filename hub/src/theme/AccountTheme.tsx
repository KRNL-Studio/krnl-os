import { useLayoutEffect, useCallback } from 'react';
import { useConvex } from 'convex/react';
import { toast } from 'sonner';
import { api, type Id } from '../../shared/api';
import { useOptionalQuery } from '@/appPages/useOptionalQuery';
import type { OptimisticLocalStore } from 'convex/browser';
import { errorText } from '@/lib/errors';
import { useTheme } from '@/lib/theme';
import type { AppearanceChoice, Own } from './contract';
import { readPreference, tell, wearing } from './resolver';

/** A choice with what the maker of its theme added, which comes beside it. */
function whole(choice?: AppearanceChoice | null, own?: Own | null) {
  const read = readPreference(choice);
  if (read?.custom && own) read.custom.own = own;
  return read;
}

// ThemeProvider also serves the cold start and signed-out pages. Only the open
// workspace has a signed-in client, which changes when a person switches homes.
export function AccountTheme({ workspaceId }: { workspaceId: Id<'workspaces'> }) {
  const { setAccount } = useTheme();
  const result = useOptionalQuery(api.appearance.get, { workspaceId });
  const data = result.status === 'ok' ? result.value : null;
  const loading = result.status === 'loading';
  const client = useConvex();
  useLayoutEffect(() => {
    wearing.client = client;
    tell();
  }, [client]);
  // A new client must not publish the same account to the provider again, so it is looked up when it is needed.
  const save = useCallback(
    (value: AppearanceChoice | null) => {
      const optimisticUpdate = (store: OptimisticLocalStore) => {
        const before = store.getQuery(api.appearance.get, { workspaceId });
        if (before) store.setQuery(api.appearance.get, { workspaceId }, { ...before, personal: value, own: { workspace: null, ...before.own, personal: null } });
      };
      void wearing.client?.mutation(api.appearance.setPersonal, { value }, { optimisticUpdate }).catch((e: unknown) => toast.error(errorText(e)));
    },
    [workspaceId],
  );
  useLayoutEffect(() => {
    // A quick change while the first query is pending still belongs to the account.
    if (!data && !loading) return;
    setAccount({
      workspaceId,
      loading,
      personal: whole(data?.personal, data?.own?.personal),
      workspace: whole(data?.workspace, data?.own?.workspace),
      save: loading || data?.canSave ? save : undefined,
    });
    return () => setAccount(undefined);
  }, [loading, data, setAccount, workspaceId, save]);
  return null;
}
