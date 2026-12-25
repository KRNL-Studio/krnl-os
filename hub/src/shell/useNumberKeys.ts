import { useEffect } from 'react';
import { useNavigate } from 'react-router';
import { plainKey } from '@/lib/keys';

/** The number keys open the tabs of a cover. Each line of `targets` is a digit, a space and where it goes. */
export function useNumberKeys(targets: string, replace = false) {
  const navigate = useNavigate();
  useEffect(() => {
    const byKey = new Map(targets.split('\n').map((line) => [line[0], line.slice(2)]));
    const onKey = (e: KeyboardEvent) => {
      if (e.shiftKey || e.repeat || !plainKey(e)) return;
      // A digit replaces the active value before the cell has mounted its input.
      if (e.target instanceof Element && e.target.matches('[data-type-to-edit]')) return;
      const to = byKey.get(e.key);
      if (!to) return;
      e.preventDefault();
      void navigate(to, { replace });
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [targets, replace, navigate]);
}
