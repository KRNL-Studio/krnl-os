import { useSyncExternalStore } from 'react';
import { Button } from '@/components/ui/button';
import { nativeBridge } from '@/homes/native';
import { APP_NOTICE } from './appNotices';
import { UpdateGlyph } from './glyphs';

/* The desktop app puts a new version in place while it runs, and the version starts with the next launch. Until then the foot of
   the sidebar offers the restart. The app itself says which version waits (krnl-desktop update.rs): the page asks as it opens, and
   again when the app says that one has just been installed. */

let version: string | null = null;
const listeners = new Set<() => void>();

async function ask() {
  try {
    const found = await nativeBridge()?.invoke('installed_update');
    if (typeof found !== 'string' || !found || found === version) return;
    version = found;
    for (const l of listeners) l();
  } catch {
    // An older app has no such command, and shows its own window instead.
  }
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

/** The version that a restart of the desktop app would start, or null. */
export const useInstalledUpdate = () => useSyncExternalStore(subscribe, () => version, () => null);

export function RestartToUpdate({ version }: { version: string }) {
  return (
    <Button
      variant="ghost"
      className="rail-row"
      aria-label={`Update now. KRNL OS restarts into ${version}`}
      onClick={() => void nativeBridge()?.invoke('restart_to_update')}
    >
      <UpdateGlyph />
      <span className="rail-word">Update now</span>
      <i className="rail-pip" aria-hidden />
    </Button>
  );
}
