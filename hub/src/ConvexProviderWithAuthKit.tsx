import { ReactNode, useCallback, useMemo } from 'react';
import { ConvexProviderWithAuth, ConvexReactClient } from 'convex/react';

// Modified to match WorkOS's auth hook structure
type UseAuth = () => {
  isLoading: boolean;
  user: unknown;
  getAccessToken: (opts?: { forceRefreshToken?: boolean }) => Promise<string | null>;
  /** Forget a sign-in the server refused, so the page asks for a new one (src/auth). */
  expire?: () => void;
};

/**
 * A wrapper React component which provides a {@link ConvexReactClient}
 * authenticated with WorkOS AuthKit.
 *
 * It must be wrapped by `AuthProvider` from `@/auth`.
 *
 * @public
 */
export function ConvexProviderWithAuthKit({
  children,
  client,
  useAuth,
}: {
  children: ReactNode;
  client: ConvexReactClient;
  useAuth: UseAuth;
}) {
  const useAuthFromWorkOS = useUseAuthFromAuthKit(useAuth);
  return (
    <ConvexProviderWithAuth client={client} useAuth={useAuthFromWorkOS}>
      {children}
    </ConvexProviderWithAuth>
  );
}

function useUseAuthFromAuthKit(useAuth: UseAuth) {
  return useMemo(
    () =>
      function useAuthFromWorkOS() {
        const { isLoading, user, getAccessToken, expire } = useAuth();

        const fetchAccessToken = useCallback(
          async ({ forceRefreshToken = false }: { forceRefreshToken?: boolean } = {}) => {
            try {
              return await getAccessToken({ forceRefreshToken });
            } catch (error) {
              console.error('Error fetching WorkOS access token:', error);
              return null;
            }
          },
          [getAccessToken],
        );

        return useMemo(
          () => ({
            isLoading,
            isAuthenticated: !!user,
            fetchAccessToken,
            signedOut: expire,
          }),
          [isLoading, user, fetchAccessToken, expire],
        );
      },
    [useAuth],
  );
}
