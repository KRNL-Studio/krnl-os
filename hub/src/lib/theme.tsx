import { createContext, useContext, useEffect, useState } from 'react';
import { syncDesktopTheme } from './desktopTheme';

type Theme = 'system' | 'light' | 'dark';
const KEY = 'atlas.theme';
const Ctx = createContext<{ theme: Theme; resolvedTheme: 'light' | 'dark'; setTheme: (t: string) => void } | null>(null);

function read(): Theme {
  try {
    const t = localStorage.getItem(KEY);
    return t === 'light' || t === 'dark' ? t : 'system';
  } catch {
    return 'system';
  }
}

const media = () => window.matchMedia('(prefers-color-scheme: dark)');

/**
 * Light, dark or follow the system; the system until someone picks, so a dark Mac opens on the dark look.
 * public/theme-init.js sets the class before first paint by the same rule.
 */
export function ThemeProvider({ children }: { children: React.ReactNode }) {
  const [theme, set] = useState<Theme>(read);
  const [systemDark, setSystemDark] = useState(() => media().matches);
  useEffect(() => {
    const m = media();
    const on = () => setSystemDark(m.matches);
    m.addEventListener('change', on);
    return () => m.removeEventListener('change', on);
  }, []);
  useEffect(() => {
    if (!('__KRNL_LOCAL__' in window)) return;
    const onStorage = (event: StorageEvent) => {
      if (event.storageArea === localStorage && (event.key === KEY || event.key === null)) set(read());
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);
  const resolvedTheme = theme === 'system' ? (systemDark ? 'dark' : 'light') : theme;
  useEffect(() => {
    document.documentElement.classList.toggle('dark', resolvedTheme === 'dark');
    document.documentElement.style.colorScheme = resolvedTheme;
  }, [resolvedTheme]);
  useEffect(() => {
    void syncDesktopTheme(theme)?.catch((error) => console.warn('Could not set the window theme', error));
  }, [theme]);
  const setTheme = (t: string) => {
    const next = t === 'light' || t === 'dark' ? t : 'system';
    set(next);
    try { localStorage.setItem(KEY, next); } catch { /* ignore */ }
  };
  return <Ctx.Provider value={{ theme, resolvedTheme, setTheme }}>{children}</Ctx.Provider>;
}

export function useTheme() {
  const c = useContext(Ctx);
  if (!c) throw new Error('useTheme outside ThemeProvider');
  return c;
}
