/* Stand-in for @/auth (src/auth) in the local verification build (vite.verify.config.ts).
   The app signs in with the token "dev", which only a local server started with ATLAS_DEV_AS
   accepts (server/auth.ts); Vercel never honours it. Add ?out to a URL to see the signed-out pages. */
import type { ReactNode } from 'react';

const signedIn = !new URLSearchParams(window.location.search).has('out');

const user = { id: 'user_verify', firstName: 'Verify', lastName: 'Owner', email: 'verify@atlas.test', profilePictureUrl: null };

export const AuthProvider = ({ children }: { children: ReactNode }) => <>{children}</>;

// One object for the page's life, as AuthKit keeps its callbacks stable: a new getAccessToken
// each render would make the backend client re-authenticate in a loop.
const auth = {
  isLoading: false,
  user: signedIn ? user : null,
  getAccessToken: async () => (signedIn ? 'dev' : null),
  signIn: () => {},
  accept: () => {},
  signOut: () => {},
};

// eslint-disable-next-line react-refresh/only-export-components -- stands in for a library module
export const useAuth = () => auth;
