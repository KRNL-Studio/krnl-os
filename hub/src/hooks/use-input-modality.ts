import { useLayoutEffect } from 'react';

/** A sheet's initial focus inherits the way it was opened, including on Safari. */
export function useInputModality() {
  useLayoutEffect(() => {
    const root = document.documentElement;
    const pointer = () => { root.dataset.inputModality = 'pointer'; };
    const keyboard = () => { root.dataset.inputModality = 'keyboard'; };
    // A deep link can open a sheet before the first touch. Coarse pointers
    // start without a ring; Tab still enables the normal :focus-visible styles.
    root.dataset.inputModality = matchMedia('(pointer: coarse)').matches ? 'pointer' : 'keyboard';
    document.addEventListener('pointerdown', pointer, true);
    document.addEventListener('keydown', keyboard, true);
    return () => {
      document.removeEventListener('pointerdown', pointer, true);
      document.removeEventListener('keydown', keyboard, true);
      delete root.dataset.inputModality;
    };
  }, []);
}
