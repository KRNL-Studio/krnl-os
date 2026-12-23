type Theme = 'system' | 'light' | 'dark';
type ThemeBridge = {
  __TAURI_INTERNALS__?: {
    invoke: (command: string, args: { theme: 'light' | 'dark' | null }) => Promise<unknown>;
  };
};

/** The native window follows the explicit app setting. System clears the native override. */
export function syncDesktopTheme(theme: Theme) {
  if (!('__KRNL_LOCAL__' in window)) return;
  // On GTK, clearing Tauri's override forces light and changes WebKit's
  // prefers-color-scheme. Leave the window manager in charge of decorations.
  if ((window as Window & { __KRNL_LOCAL__?: { platform?: string } }).__KRNL_LOCAL__?.platform === 'linux') return;
  const tauri = (window as Window & ThemeBridge).__TAURI_INTERNALS__;
  return tauri?.invoke('plugin:app|set_app_theme', { theme: theme === 'system' ? null : theme });
}
