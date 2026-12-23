import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useState } from 'react';
import { syncDesktopTheme } from './desktopTheme';
import { shipped } from '../theme/builtins';
import {
  applyTheme,
  builtin,
  cacheAccount,
  DEVICE,
  KEY,
  readAccount,
  readDevice,
  resolveTheme,
  saveDevice,
  wearing,
} from '../theme/resolver';
import { artOf, type AppearanceChoice, type Art, type ArtChoice, type Density, type Motion } from '../theme/contract';

export type AccountAppearance = {
  workspaceId: string;
  loading?: boolean;
  workspace?: AppearanceChoice;
  personal?: AppearanceChoice;
  save?: (value: AppearanceChoice | null) => void;
};
type ThemeState = {
  theme: string;
  resolvedTheme: 'light' | 'dark';
  setTheme: (t: string) => void;
  /** All of a choice as it was, such as a theme of someone's own that they tried another over. */
  wear: (choice: AppearanceChoice) => void;
  choice: AppearanceChoice;
  source: 'device' | 'personal' | 'workspace' | 'default';
  setDensity: (density: Density) => void;
  motion: Motion;
  setMotion: (motion: Motion) => void;
  /** The art on show: the theme's, with what this person turned up or down. */
  art: Art;
  setArt: (art: ArtChoice) => void;
  setDeviceOnly: (on: boolean) => void;
  account?: AccountAppearance;
  setAccount: (value?: AccountAppearance) => void;
};
const Ctx = createContext<ThemeState | null>(null);
const media = () => window.matchMedia('(prefers-color-scheme: dark)');

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  const [account, setAccount] = useState<AccountAppearance>();
  const [cached] = useState(readAccount);
  const [device, setDevice] = useState(() => readDevice());
  const [systemDark, setSystemDark] = useState(() => media().matches);
  useEffect(() => {
    const m = media();
    const on = () => setSystemDark(m.matches);
    m.addEventListener('change', on);
    return () => m.removeEventListener('change', on);
  }, []);
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.storageArea === localStorage && (event.key === KEY || event.key === DEVICE || event.key === null))
        setDevice(readDevice());
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  const inherited = useMemo(
    () =>
      account && !account.loading
        ? (account.personal ?? account.workspace ?? builtin(shipped.defaultChoice))
        : (cached ?? builtin(shipped.defaultChoice)),
    [account, cached],
  );
  const choice = device ?? inherited;
  const theme = choice.mode === 'system' ? 'system' : choice.themeId;
  const resolved = useMemo(() => resolveTheme({ personal: choice, systemDark }), [choice, systemDark]);
  const resolvedTheme = resolved.appearance;
  useLayoutEffect(() => {
    if (account && !account.loading) cacheAccount(account.workspaceId, inherited);
  }, [account, inherited]);
  useLayoutEffect(() => {
    applyTheme(resolved, theme === 'system', choice, !!device);
    // What its maker added is put on by code that comes for a theme that has any, or for the one after it.
    if (resolved.own || wearing.Backdrop) void import('../theme/made/wear').then((made) => made.wear());
  }, [resolved, theme, choice, device]);
  useEffect(() => {
    void syncDesktopTheme(theme === 'system' ? 'system' : resolvedTheme)?.catch((error) =>
      console.warn('Could not set the window theme', error),
    );
  }, [theme, resolvedTheme]);

  function override(value?: AppearanceChoice) {
    saveDevice(value);
    setDevice(value);
  }
  function change(next: AppearanceChoice) {
    if (device || !account?.save) override(next);
    else account.save(next);
  }
  /** Another theme, with this person's own density, motion and art. A theme made without art is chosen for that, so it stays without. */
  function pick(id: string) {
    const next = builtin(id, choice.density);
    const plain = artOf(resolveTheme({ personal: next, systemDark })).print === 'off';
    change({ ...next, ...(choice.motion && { motion: choice.motion }), ...(choice.art && !plain && { art: choice.art }) });
  }
  const source = device ? 'device' : account?.personal ? 'personal' : account?.workspace ? 'workspace' : 'default';
  return (
    <Ctx.Provider
      value={{
        theme,
        resolvedTheme,
        choice,
        source,
        account,
        setAccount,
        setTheme: pick,
        wear: change,
        setDensity: (density) => change({ ...choice, density }),
        motion: resolved.values.motion,
        setMotion: (motion) => change({ ...choice, motion }),
        art: artOf(resolved),
        setArt: (art) => change({ ...choice, art: { ...choice.art, ...art } }),
        setDeviceOnly: (on) => override(on ? choice : undefined),
      }}
    >
      {children}
    </Ctx.Provider>
  );
}

export function useTheme() {
  const c = useContext(Ctx);
  if (!c) throw new Error('useTheme outside ThemeProvider');
  return c;
}
