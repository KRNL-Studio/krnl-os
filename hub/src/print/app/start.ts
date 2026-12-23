import { createLoop } from '../loop';
import { Press, type PressOptions } from './press';

/** The app's print, with a loop of its own. This file is what the app loads after its first paint. `step` is the resolution this
 *  device needed last time. */
export function start(host: HTMLElement, step: number, options: Omit<PressOptions, 'loop' | 'onDispose'>): Press {
  const loop = createLoop(window, step);
  return new Press(host, { ...options, loop, onDispose: () => loop.dispose() });
}
