import { createContext, useContext, type ReactNode } from 'react';
import { useAppPagesAvailable } from './useAppPages';

/** Whether this backend has App Pages, asked once for the workspace the shell shows. False outside the shell. */
const AppPagesAvailable = createContext(false);

/** Asks the backend once per workspace, so a page header can offer the Apps tab without a query of its own. */
export function AppPagesAvailableProvider({ workspaceId, children }: { workspaceId: string; children: ReactNode }) {
  return <AppPagesAvailable.Provider value={useAppPagesAvailable(workspaceId)}>{children}</AppPagesAvailable.Provider>;
}

/** True where the backend has App Pages (the core), false on the legacy hosted backend and while it is asked. */
export function useHasAppPages(): boolean {
  return useContext(AppPagesAvailable);
}
