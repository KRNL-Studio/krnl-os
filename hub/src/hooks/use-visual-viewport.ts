import { useEffect } from 'react';

/** Safari resizes its visual viewport, rather than the layout viewport, for the keyboard. */
export function useVisualViewport() {
  useEffect(() => {
    const viewport = window.visualViewport;
    const root = document.documentElement;
    let frame = 0;
    const update = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        root.style.setProperty('--visual-h', `${viewport?.height ?? window.innerHeight}px`);
        root.style.setProperty('--visual-top', `${viewport?.offsetTop ?? 0}px`);
        root.toggleAttribute('data-keyboard', (viewport?.height ?? window.innerHeight) < window.innerHeight * 0.8);
      });
    };
    update();
    viewport?.addEventListener('resize', update);
    viewport?.addEventListener('scroll', update);
    window.addEventListener('resize', update);
    return () => {
      cancelAnimationFrame(frame);
      viewport?.removeEventListener('resize', update);
      viewport?.removeEventListener('scroll', update);
      window.removeEventListener('resize', update);
      root.style.removeProperty('--visual-h');
      root.style.removeProperty('--visual-top');
      root.removeAttribute('data-keyboard');
    };
  }, []);
}
