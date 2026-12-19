/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** The backend's origin, when it is not this one (a local build against a deployed API). */
  readonly VITE_ATLAS_API_URL?: string;
  /** The core implements the Realtime protocol on the same origin. */
  readonly VITE_SUPABASE_URL?: string;
  readonly VITE_SUPABASE_PUBLISHABLE_KEY?: string;
}
