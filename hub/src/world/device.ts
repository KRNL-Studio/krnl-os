import { useSyncExternalStore } from 'react';

/* How much of the print this device draws. The app finds that out by itself: fewer pixels first, then a print that holds still, and
   a picture where there is no graphics card at all. What it found is kept for the next visit, so nobody watches it find out twice.
   A person can overrule it in Make it yours. */

type Saved = {
  /** The person wants it to move, whatever the device can do. */
  chosen?: 'moving';
  /** When it turned out that this device cannot keep up. */
  slow?: number;
  /** The resolution it got to (print/governor.ts). */
  step?: number;
};

const STORE = 'atlas.print.device';
/** A device that was slow is tried again after this long: it may only have been busy. */
const AGAIN = 14 * 86400_000;

const listeners = new Set<() => void>();
let saved = read();
/** Whether there is a graphics card to draw with, once the print has tried. */
let card = true;

function read(): Saved {
  try {
    const found: unknown = JSON.parse(localStorage.getItem(STORE) ?? '{}');
    return found && typeof found === 'object' ? found : {};
  } catch {
    return {};
  }
}
function save(next: Saved) {
  saved = next;
  try {
    localStorage.setItem(STORE, JSON.stringify(saved));
  } catch {
    /* Without storage it finds out again on the next visit. */
  }
  listeners.forEach((fn) => fn());
}

export const deviceStep = () => saved.step ?? 0;
export const keepStep = (step: number) => void (step !== deviceStep() && save({ ...saved, step }));
export const foundSlow = () => save({ ...saved, slow: Date.now() });
export const insists = () => !!saved.chosen;
/** Leaving it to the app starts afresh. */
export const insist = (yes: boolean) => save(yes ? { chosen: 'moving' } : {});
export function foundCard(has: boolean) {
  if (card === has) return;
  card = has;
  listeners.forEach((fn) => fn());
}

/** What this device does now, and why. */
export type DeviceState = 'moving' | 'slow' | 'picture';
export function deviceState(): DeviceState {
  if (!card) return 'picture';
  return !insists() && saved.slow && Date.now() - saved.slow < AGAIN ? 'slow' : 'moving';
}

export function onDevice(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}
export const useDevice = () => ({ state: useSyncExternalStore(onDevice, deviceState), asked: useSyncExternalStore(onDevice, insists) });

type Battery = EventTarget & { charging: boolean; level: number };
/** Calls back with whether the battery is running out, where the browser says so. */
export function onLowBattery(change: (low: boolean) => void): () => void {
  let battery: Battery | undefined;
  let gone = false;
  const tell = () => battery && change(!battery.charging && battery.level <= 0.2);
  void (navigator as Navigator & { getBattery?: () => Promise<Battery> }).getBattery?.().then(
    (found) => {
      if (gone) return;
      battery = found;
      battery.addEventListener('levelchange', tell);
      battery.addEventListener('chargingchange', tell);
      tell();
    },
    () => {},
  );
  return () => {
    gone = true;
    battery?.removeEventListener('levelchange', tell);
    battery?.removeEventListener('chargingchange', tell);
  };
}
