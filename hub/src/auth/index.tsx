/* The signed-in person, from our own sign-in (server/session.ts). The refresh token stays in an
   HttpOnly cookie; this keeps the short-lived access token in memory and asks /api/auth/token for a
   new one before it runs out. The interface matches the AuthKit hook it replaced, so screens ask
   the same questions: isLoading, user, getAccessToken, signIn, signOut. */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { FunctionArgs } from 'convex/server';
import type { api } from '../../convex/_generated/api';
import { authPost, type User } from './api';
import { forgetExports } from '../export/staging';
import { forgetChatDrafts } from '../chat/drafts';
import { forgetIssueDrafts } from '../issues/newIssueDraft';

export type { User };

type Session = { user: User | null; accessToken?: string };
export type McpDecision =
  | { decision: 'deny' | 'discard' }
  | {
      decision: 'approve';
      selection: Pick<
        FunctionArgs<typeof api.mcpOAuth.consent>,
        'workspaceId' | 'scope' | 'as' | 'agentName' | 'agentPerms'
      >;
    };

export type McpHandoff = {
  inWindow: boolean;
  start: (search: string) => Promise<{ id: string } | { message: string }>;
  wait: (id: string, signal: AbortSignal) => Promise<string | { state: 'unavailable' } | null>;
  pending: (review: string, signal: AbortSignal) => Promise<{ search: string } | null>;
  answer: (review: string, decision: McpDecision) => Promise<'done' | 'gone' | { message: string }>;
  collected: (review: string, signal: AbortSignal) => Promise<boolean>;
};

type Auth = {
  isLoading: boolean;
  user: User | null;
  /** The access token, fetched again first when it is near its end or `forceRefreshToken` is set. */
  getAccessToken: (opts?: { forceRefreshToken?: boolean }) => Promise<string | null>;
  /** The server refused the sign-in even with a token fetched afresh: forget it here, so the page asks for a new
   *  one. Where it is missing, the calls refused fail with an error instead. */
  expire?: () => void;
  /** Native builds can request OS authentication for the current local profile. */
  reauthenticate?: (signal?: AbortSignal) => Promise<void>;
  /** A hosted core can ask for a new browser sign-in unless a dashboard handles it. */
  hostedDeletion?: { signInAgain: (back: string) => void; deletesLogin: boolean } | null;
  mcpHandoff?: McpHandoff;
  /** Opens the sign-in page, coming back here afterwards. */
  signIn: () => void;
  signOut: () => Promise<void>;
  /** Used by the sign-in page once a code is accepted. */
  accept: (session: Session) => void;
};

const Ctx = createContext<Auth | null>(null);
/** A token this close to its end is refreshed first. */
const MARGIN_MS = 60_000;

function expiry(token: string) {
  try {
    const { exp } = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))) as { exp?: number };
    return typeof exp === 'number' ? exp * 1000 : 0;
  } catch {
    return 0;
  }
}

/** The session the old AuthKit client kept in localStorage, if any. */
function legacyRefreshToken() {
  try {
    const key = Object.keys(localStorage).find((k) => k.startsWith('workos:refresh-token'));
    return key ? localStorage.getItem(key) : null;
  } catch {
    return null;
  }
}
function forgetLegacy() {
  try {
    for (const k of Object.keys(localStorage)) if (k.startsWith('workos:')) localStorage.removeItem(k);
  } catch {
    /* storage blocked */
  }
}

/** Two tabs refreshing at once would spend the same refresh token twice; take turns. */
function oneAtATime<T>(work: () => Promise<T>): Promise<T> {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  return locks ? locks.request('krnl-auth-refresh', work) : work();
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<{ isLoading: boolean; user: User | null }>({ isLoading: true, user: null });
  const token = useRef<{ value: string; until: number } | null>(null);
  const inFlight = useRef<Promise<string | null> | null>(null);

  const apply = useCallback((s: Session) => {
    token.current = s.user && s.accessToken ? { value: s.accessToken, until: expiry(s.accessToken) } : null;
    setState({ isLoading: false, user: s.user });
  }, []);

  const refresh = useCallback(() => {
    inFlight.current ??= oneAtATime(async () => {
      try {
        const s = await authPost('token');
        apply(s);
        return s.accessToken ?? null;
      } catch {
        // The server or the connection failed, not the session: keep the person signed in and let
        // the next call try again.
        setState((prev) => ({ ...prev, isLoading: false }));
        return null;
      }
    }).finally(() => (inFlight.current = null));
    return inFlight.current;
  }, [apply]);

  useEffect(() => {
    // Moved once into the cookie, so nobody signed in before the switch has to sign in again. Kept
    // if the move fails on the way, so a dropped connection loses nothing.
    const legacy = legacyRefreshToken();
    if (!legacy) return void refresh();
    authPost('adopt', { refreshToken: legacy }).then(
      (s) => {
        forgetLegacy();
        apply(s);
      },
      (e: { status?: number }) => {
        if (e.status && e.status < 500) forgetLegacy();
        void refresh();
      },
    );
  }, [apply, refresh]);

  const getAccessToken = useCallback(
    async (opts?: { forceRefreshToken?: boolean }) => {
      const t = token.current;
      // A token the server refused is fetched again even when it has time left: this computer's clock may be
      // ahead, or the session was ended elsewhere, and then the refresh says the person is signed out.
      if (!opts?.forceRefreshToken && t && t.until - Date.now() > MARGIN_MS) return t.value;
      return refresh();
    },
    [refresh],
  );

  const expire = useCallback(() => {
    token.current = null;
    setState({ isLoading: false, user: null });
  }, []);

  const signIn = useCallback(() => {
    const back = window.location.pathname + window.location.search;
    window.location.assign(`/signin?return=${encodeURIComponent(back)}`);
  }, []);

  const signOut = useCallback(async () => {
    const t = token.current?.value;
    try {
      await authPost('signout', {}, t);
    } finally {
      token.current = null;
      setState({ isLoading: false, user: null });
      // Signing out on purpose leaves no half-written chat message on the device. A session that runs out keeps them.
      forgetChatDrafts();
      // What was typed into New issue and kept on this device goes too, so the next person here cannot read it.
      forgetIssueDrafts();
      await forgetExports();
      window.location.assign('/');
    }
  }, []);

  const auth = useMemo<Auth>(
    () => ({ ...state, getAccessToken, expire, signIn, signOut, accept: apply }),
    [state, getAccessToken, expire, signIn, signOut, apply],
  );
  return <Ctx.Provider value={auth}>{children}</Ctx.Provider>;
}

// eslint-disable-next-line react-refresh/only-export-components -- the hook belongs with its provider
export function useAuth() {
  const auth = useContext(Ctx);
  if (!auth) throw new Error('useAuth outside AuthProvider');
  return auth;
}
