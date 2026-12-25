import { Suspense, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { Button } from '@/components/ui/button';
import { nativeBridge, type NativeBridge } from '@/homes/native';
import { UpdateDialog } from '@/lib/lazyPages';
import { APP_NOTICE } from './appNotices';
import { UpdateGlyph } from './glyphs';

/* The desktop app looks for a new version by itself, puts it in place while it runs, and starts it with the next launch
   (krnl-desktop update.rs). Here a person sees which version runs and how that goes, can have the app look now, and can restart
   into the new one. The page asks the app as it opens, and again each time the app says that something has changed.
   A browser has no such app, and shows none of this. The app starts with this file, so its words and window are in UpdateStatus.tsx. */

/** How the app stands with updates: krnl-desktop update.rs `Status` and `Stage`. */
export type AppUpdate = { current: string; answered: number | null } & (
  | { is: 'off' | 'looking' | 'upToDate' | 'unreachable' }
  | { is: 'downloading'; version: string; percent: number | null }
  | { is: 'asking' | 'installing' | 'putOff' | 'refused' | 'notFetched' | 'failed' | 'ready'; version: string }
);

/** A Mac's app menu asks for the window with this (krnl-desktop menu.rs), and so do the menu under the name and Find. */
export const CHECK_FOR_UPDATES = 'krnl:check-for-updates';

let update: AppUpdate | null = null;
let asked = 0;
let shown = 0;
const listeners = new Set<() => void>();

async function ask() {
  const at = ++asked;
  const app = nativeBridge();
  const found = await app?.invoke<AppUpdate>('update_status').catch(() => waitingInOlderApp(app));
  // The answers can overtake one another, and only the newest counts.
  if (typeof found?.is !== 'string' || at < shown) return;
  shown = at;
  update = found;
  for (const l of listeners) l();
}

/**
 * 0.1.5 and 0.1.6 have no `update_status`. Once one of them has put this version in place it still runs, and a window it opens
 * or reloads already gets this page. It says which version waits, and nothing of itself.
 */
async function waitingInOlderApp(app: NativeBridge): Promise<AppUpdate | null> {
  const version = await app.invoke<string | null>('installed_update').catch(() => null);
  return version ? { current: '', answered: null, is: 'ready', version } : null;
}

function heard(event: Event) {
  if ((event as CustomEvent<{ kind?: unknown } | null>).detail?.kind === 'update') void ask();
}

function subscribe(listener: () => void) {
  if (listeners.size === 0) {
    window.addEventListener(APP_NOTICE, heard);
    void ask();
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) window.removeEventListener(APP_NOTICE, heard);
  };
}

/** How the desktop app stands with updates, or null: not said yet, or not the desktop app. */
export const useAppUpdate = () => useSyncExternalStore(subscribe, () => update, () => null);

const waiting = () => (update?.is === 'ready' ? update.version : null);
/** The version that a restart of the desktop app would start, or null. */
export const useUpdateWaiting = () => useSyncExternalStore(subscribe, waiting, () => null);

export const look = () => void nativeBridge()?.invoke('look_for_update');
export const restart = () => void nativeBridge()?.invoke('restart_to_update');

/** What a menu offers in the desktop app, wherever it is: the restart while a version waits for one, and otherwise a look. */
export function useUpdateItem(): null | { label: string; version: string; run: () => void } {
  const current = useSyncExternalStore(subscribe, () => update?.current ?? null, () => null);
  const ready = useUpdateWaiting();
  return useMemo(() => {
    if (ready) return { label: 'Update now', version: ready, run: restart };
    return current ? { label: 'Check for updates', version: current, run: () => void window.dispatchEvent(new Event(CHECK_FOR_UPDATES)) } : null;
  }, [current, ready]);
}

/** The window that a person who asks for a look gets, over any page. It stays until they close it, so it says how the look ends. */
export function UpdateWindow() {
  const update = useAppUpdate();
  const [open, setOpen] = useState<boolean | null>(null);
  useEffect(() => {
    const show = () => {
      setOpen(true);
      look();
    };
    window.addEventListener(CHECK_FOR_UPDATES, show);
    return () => window.removeEventListener(CHECK_FOR_UPDATES, show);
  }, []);
  // Its code comes after the start, and before anyone asks: an update that goes in place takes this version's files with it.
  const inApp = !!update;
  useEffect(() => {
    if (inApp) UpdateDialog.prefetch();
  }, [inApp]);
  if (!update || open === null) return null;
  return (
    <Suspense fallback={null}>
      <UpdateDialog update={update} open={open} onOpenChange={setOpen} />
    </Suspense>
  );
}

/** The sidebar's row while an installed version waits for the restart. */
export function RestartToUpdate({ version }: { version: string }) {
  return (
    <Button variant="ghost" className="rail-row" aria-label={`Update now. KRNL OS restarts into ${version}`} onClick={restart}>
      <UpdateGlyph />
      <span className="rail-word">Update now</span>
      <i className="rail-pip" aria-hidden />
    </Button>
  );
}
