/* Stand-in for @/auth (src/auth) in the desktop build (vite.desktop.config.ts). The desktop app has
   one person and no sign-in: the Rust core it runs on (../krnl) makes a token when it starts and
   hands it only to its own windows, before any page script runs (window.__KRNL_LOCAL__). A browser
   pointed at a core started by hand gets the token in the address instead, as #krnl=<token>; it is
   moved out of the address at once. Nothing here reaches the hosted app, whose sign-in is unchanged. */
import type { ReactNode } from 'react';

type Local = { token: string; name?: string; email?: string };

function local(): Local | null {
  const given = (window as { __KRNL_LOCAL__?: Local }).__KRNL_LOCAL__;
  if (given?.token) return given;
  try {
    const hash = new URLSearchParams(window.location.hash.slice(1));
    const token = hash.get('krnl');
    if (token) {
      sessionStorage.setItem('krnl.local', token);
      hash.delete('krnl');
      const rest = hash.toString();
      history.replaceState(history.state, '', window.location.pathname + window.location.search + (rest ? `#${rest}` : ''));
    }
    const kept = sessionStorage.getItem('krnl.local');
    return kept ? { token: kept } : null;
  } catch {
    return null;
  }
}

const me = local();
const [firstName, ...rest] = (me?.name || 'You').split(' ');

// One object for the page's life, as AuthKit keeps its callbacks stable: a new getAccessToken each
// render would make the backend client authenticate again in a loop.
const auth = {
  isLoading: false,
  user: me ? { id: 'local', firstName, lastName: rest.join(' '), email: me.email ?? '', profilePictureUrl: null } : null,
  getAccessToken: async () => me?.token ?? null,
  signIn: () => {},
  accept: () => {},
  signOut: () => {},
};

export const AuthProvider = ({ children }: { children: ReactNode }) => <>{children}</>;

// eslint-disable-next-line react-refresh/only-export-components -- stands in for a library module
export const useAuth = () => auth;
