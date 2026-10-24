/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** The backend's origin, when it is not this one (a local build against a deployed API). */
  readonly VITE_ATLAS_API_URL?: string;
  /** Supabase Realtime, for live updates: the project URL and its publishable key. */
  readonly VITE_SUPABASE_URL?: string;
  readonly VITE_SUPABASE_PUBLISHABLE_KEY?: string;
  /** The id of KRNL OS's own dev mode site (its own address, on the project that builds it). Unset, KRNL OS has no dev mode on itself. */
  readonly VITE_KRNL_DEVMODE_SITE?: string;
}
