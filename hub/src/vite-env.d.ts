/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_WORKOS_CLIENT_ID: string;
  readonly VITE_WORKOS_REDIRECT_URI?: string;
  readonly VITE_WORKOS_API_HOSTNAME?: string;
  /** The backend's origin, when it is not this one (a local build against a deployed API). */
  readonly VITE_ATLAS_API_URL?: string;
  /** Supabase Realtime, for live updates: the project URL and its publishable key. */
  readonly VITE_SUPABASE_URL?: string;
  readonly VITE_SUPABASE_PUBLISHABLE_KEY?: string;
}
