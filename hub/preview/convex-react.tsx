/* Stand-in for convex/react in the design preview: every query answers from
   fixtures.ts, every mutation resolves without doing anything. */
import type { ReactNode } from 'react';
import { getFunctionName } from 'convex/server';
import { answer } from './fixtures';
import { signedIn } from './authkit';

export class ConvexReactClient {
  constructor(_url?: string) {}
}

export function ConvexProviderWithAuth({ children }: { children: ReactNode; client?: unknown; useAuth?: unknown }) {
  return <>{children}</>;
}

export const useConvexAuth = () => ({ isLoading: false, isAuthenticated: signedIn });
export const Authenticated = ({ children }: { children: ReactNode }) => (signedIn ? <>{children}</> : null);
export const Unauthenticated = ({ children }: { children: ReactNode }) => (signedIn ? null : <>{children}</>);
export const AuthLoading = (_: { children: ReactNode }) => null;

 
type Any = any;

export function useQuery(ref: Any, args?: Any): Any {
  if (args === 'skip') return undefined;
  return answer(getFunctionName(ref), args ?? {});
}

export function usePaginatedQuery(ref: Any, args: Any): Any {
  const results = args === 'skip' ? [] : (answer(getFunctionName(ref), args))?.page ?? [];
  return { results, status: 'Exhausted', isLoading: false, loadMore: () => {} };
}

function noop(): Any {
  const fn = async () => null;
  (fn as Any).withOptimisticUpdate = () => fn;
  return fn;
}
export function useMutation(ref: Any) {
  const name = getFunctionName(ref);
  if (name === 'rooms:createCode') return async () => ({ display: 'KRNL-7Q4X' });
  if (name === 'keys:startPairing') return async () => ({ id: 'preview-pairing', code: 'PREVIEW-ONLY' });
  return noop();
}
export const useConvex = () => ({ query: async (ref: Any, args: Any) => answer(getFunctionName(ref), args) });
export const useAction = (_ref: Any) => noop();
