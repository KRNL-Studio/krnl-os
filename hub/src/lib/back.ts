import { useCallback, useEffect } from 'react';
import { useNavigate } from 'react-router';
import { composing, insideOverlay, modalOpen } from './keys';

/**
 * Back to where the person came from, for the screens outside the app's shell (Enter a room code, MCP
 * connections). The desktop app has no Back button or menu, so these screens offer their own. A screen
 * opened directly (a link from outside, a fresh window) has nowhere in the app to go back to, and goes to
 * `fallback`.
 */
export function useGoBack(fallback = '/') {
  const navigate = useNavigate();
  return useCallback(() => {
    // BrowserRouter preserves the index on replace, even when it gives the entry a new key.
    const index = window.history.state?.idx;
    if (typeof index === 'number' && index > 0) void navigate(-1);
    else void navigate(fallback, { replace: true });
  }, [navigate, fallback]);
}

/** Escape goes back too, unless a dialog or menu has it, or an input method is composing. */
export function useEscapeGoesBack(back: () => void, active = true) {
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || composing(e) || insideOverlay(e.target) || modalOpen()) return;
      e.preventDefault();
      back();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [back, active]);
}
