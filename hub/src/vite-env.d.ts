/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** The backend's origin, when it is not this one (a local build against a deployed API). */
  readonly VITE_ATLAS_API_URL?: string;
  /** Supabase Realtime, for live updates: the project URL and its publishable key. */
  readonly VITE_SUPABASE_URL?: string;
  readonly VITE_SUPABASE_PUBLISHABLE_KEY?: string;
}
