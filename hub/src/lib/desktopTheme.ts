type Theme = 'system' | 'light' | 'dark';
type ThemeBridge = {
  __TAURI_INTERNALS__?: {
    invoke: (command: string, args: { theme: 'light' | 'dark' | null }) => Promise<unknown>;
  };
};

/** The native window follows the explicit app setting. System clears the native override. */
export function syncDesktopTheme(theme: Theme) {
  if (!('__KRNL_LOCAL__' in window)) return;
  const tauri = (window as Window & ThemeBridge).__TAURI_INTERNALS__;
  return tauri?.invoke('plugin:app|set_app_theme', { theme: theme === 'system' ? null : theme });
}
