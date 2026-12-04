import { useCallback, useSyncExternalStore } from 'react';

/**
 * The texture setting (docs/design/kernel-ui-spec.md 5.5): per device, `localStorage['atlas.texture']`, default
 * Dither. public/theme-init.js reads it before paint and sets `data-texture` on <html>; this hook reads, writes
 * and follows it across desktop windows through the `storage` event, as `atlas.theme` does.
 *
 * Contract from wave 2.0. Wave 2g owns this file and the field that draws the texture.
 */
export type Texture = 'none' | 'dither' | 'grain';

export const TEXTURE_KEY = 'atlas.texture';
export const TEXTURES: readonly Texture[] = ['none', 'dither', 'grain'];

const isTexture = (v: unknown): v is Texture => TEXTURES.includes(v as Texture);

export function readTexture(): Texture {
  try {
    const v = localStorage.getItem(TEXTURE_KEY);
    return isTexture(v) ? v : 'dither';
  } catch {
    return 'dither';
  }
}

const listeners = new Set<() => void>();

function apply(t: Texture) {
  if (typeof document !== 'undefined') document.documentElement.dataset.texture = t;
}

export function writeTexture(t: Texture) {
  try {
    localStorage.setItem(TEXTURE_KEY, t);
  } catch {
    /* storage refused (a private window): the choice lasts for this page */
  }
  apply(t);
  listeners.forEach((l) => l());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  const onStorage = (e: StorageEvent) => {
    if (e.key !== TEXTURE_KEY) return;
    apply(readTexture());
    listener();
  };
  window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', onStorage);
  };
}

export function useTexture(): [Texture, (t: Texture) => void] {
  const texture = useSyncExternalStore<Texture>(subscribe, readTexture, () => 'dither');
  const set = useCallback((t: Texture) => writeTexture(t), []);
  return [texture, set];
}
