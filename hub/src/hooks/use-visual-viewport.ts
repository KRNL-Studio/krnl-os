import { useEffect } from 'react';

/** The keyboard can shorten the visual viewport alone or both viewports. */
export function useVisualViewport() {
  useEffect(() => {
    const viewport = window.visualViewport;
    const root = document.documentElement;
    let width = window.innerWidth;
    let baseline = window.innerHeight;
    let frame = 0;
    const update = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        // Keep the layout height from before focus through the keyboard animation. Rotation changes the
        // layout width too. Start afresh then, and allow the baseline to grow as the keyboard closes.
        const field = document.activeElement?.matches('input, textarea, [contenteditable="true"]');
        if (!field || width !== window.innerWidth) baseline = window.innerHeight;
        else baseline = Math.max(baseline, window.innerHeight);
        width = window.innerWidth;
        const height = viewport?.height ?? window.innerHeight;
        const unzoomed = height * (viewport?.scale ?? 1);
        root.style.setProperty('--visual-h', `${height}px`);
        root.style.setProperty('--visual-top', `${viewport?.offsetTop ?? 0}px`);
        root.toggleAttribute('data-keyboard', unzoomed < baseline * 0.8);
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
