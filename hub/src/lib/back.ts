import { useCallback, useEffect } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { composing, insideOverlay, modalOpen } from './keys';

/**
 * Back to where the person came from, for the screens outside the app's shell (Enter a room code, MCP
 * connections). The desktop app has no Back button or menu, so these screens offer their own. A screen
 * opened directly (a link from outside, a fresh window) has nowhere in the app to go back to, and goes to
 * `fallback`.
 */
export function useGoBack(fallback = '/') {
  const navigate = useNavigate();
  const { key } = useLocation();
  return useCallback(() => {
    if (key === 'default') void navigate(fallback, { replace: true });
    else void navigate(-1);
  }, [key, navigate, fallback]);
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
