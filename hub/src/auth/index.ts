/* Who is signed in. The core signs people in and keeps the session in a cookie no script sees; the page trades it for a
   short-lived access token (desktop/authkit.tsx). `npm run dev` and the verify server put verify/authkit.tsx in its place. */
import type { FunctionArgs } from 'convex/server';
import type { api } from '../../shared/api';
import * as client from '../../desktop/authkit';

export type User = {
  id: string;
  email: string;
  firstName: string | null;
  lastName: string | null;
  profilePictureUrl: string | null;
};

export type McpDecision =
  | { decision: 'deny' | 'discard' }
  | {
      decision: 'approve';
      selection: Pick<
        FunctionArgs<typeof api.mcpOAuth.consent>,
        'workspaceId' | 'scope' | 'as' | 'agentName' | 'agentPerms' | 'everywhere'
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

export type HostedBackups = { intervalSeconds: number; retain: number };
export type HostedDeletion = {
  signInAgain: (back: string) => void;
  workspace: boolean;
  account: boolean;
  deletesLogin: boolean;
  backups: HostedBackups | null;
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
  hostedDeletion?: HostedDeletion | null;
  mcpHandoff?: McpHandoff;
  /** Opens the core's sign-in page. */
  signIn: () => void;
  signOut: () => Promise<void>;
};

export const AuthProvider = client.AuthProvider;
export const useAuth: () => Auth = client.useAuth;
