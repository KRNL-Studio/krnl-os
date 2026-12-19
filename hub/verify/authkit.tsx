/* The loopback proxy exchanges these markers for the local core's launch token.
   Add ?out to see signed-out pages. A second person needs a test-identities build. */
import { useSyncExternalStore, type ReactNode } from 'react';

const params = new URLSearchParams(window.location.search);
const signedIn = !params.has('out');

/* `?as=bea` signs this tab in as a second person, Bea, for checks that need two (KOB-107, KOB-109). It is kept
   for the tab's life, so the app's own links keep it. */
function second(): string | null {
  try {
    const as = params.get('as');
    if (as && /^[a-z]{1,20}$/.test(as)) sessionStorage.setItem('atlas.verify.as', as);
    return sessionStorage.getItem('atlas.verify.as');
  } catch {
    return params.get('as');
  }
}
const as = second();

const user = as
  ? { id: `user_verify_${as}`, firstName: as[0].toUpperCase() + as.slice(1), lastName: '', email: `${as}@atlas.test`, profilePictureUrl: null }
  : { id: 'user_verify', firstName: 'Verify', lastName: 'Owner', email: 'verify@atlas.test', profilePictureUrl: null };

export const AuthProvider = ({ children }: { children: ReactNode }) => <>{children}</>;

// One object for the page's life, as AuthKit keeps its callbacks stable: a new getAccessToken
// each render would make the backend client re-authenticate in a loop.
const auth = {
  isLoading: false,
  user: signedIn ? user : null,
  getAccessToken: async () => (signedIn ? (as ? `dev:${as}` : 'dev') : null),
  signIn: () => {},
  accept: () => {},
  signOut: () => {},
  // The server refused the session even when fetched afresh: signed out, as src/auth's `expire` does.
  expire: () => {
    current = { ...auth, user: null, getAccessToken: async () => null };
    for (const l of listeners) l();
  },
};
let current = auth;
const listeners = new Set<() => void>();
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};

// eslint-disable-next-line react-refresh/only-export-components -- stands in for a library module
export const useAuth = () => useSyncExternalStore(subscribe, () => current);
