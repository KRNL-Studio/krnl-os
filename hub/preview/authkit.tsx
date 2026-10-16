/* Stand-in for @/auth (src/auth). Add ?out to a preview URL to see the
   signed-out pages. */
import type { ReactNode } from 'react';

export const signedIn = !new URLSearchParams(window.location.search).has('out');

const user = { id: 'user_rohit', firstName: 'Rohit', lastName: 'Arora', email: 'rohit@krnl.studio', profilePictureUrl: null };

export const AuthProvider = ({ children }: { children: ReactNode }) => <>{children}</>;

export const useAuth = () => ({
  isLoading: false,
  user: signedIn ? user : null,
  getAccessToken: async () => null,
  signIn: () => {},
  accept: () => {},
  signOut: () => {},
});
