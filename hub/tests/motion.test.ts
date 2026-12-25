import { afterEach, describe, expect, it, vi } from 'vitest';
import { animate } from '../src/lib/animate';
import { glideIntoView, glideTo, prefersReducedMotion, scrollBehavior } from '../src/lib/motion';

/** A window whose only feature is the reduced-motion setting, which is all the helper reads. */
function reader(reduce: boolean) {
  const matchMedia = vi.fn((query: string) => ({ matches: reduce && query === '(prefers-reduced-motion: reduce)' }));
  vi.stubGlobal('window', { matchMedia });
  return matchMedia;
}

afterEach(() => vi.unstubAllGlobals());

describe('prefers-reduced-motion for script-driven scrolling', () => {
  it('glides when the reader has not asked for less motion', () => {
    reader(false);
    expect(prefersReducedMotion()).toBe(false);
    expect(scrollBehavior()).toBe('smooth');
  });

  it('jumps when the reader has asked for less motion', () => {
    reader(true);
    expect(prefersReducedMotion()).toBe(true);
    expect(scrollBehavior()).toBe('auto');
  });

  it('asks the system for the reduced-motion setting itself, not a look-alike', () => {
    const matchMedia = reader(true);
    scrollBehavior();
    expect(matchMedia).toHaveBeenCalledWith('(prefers-reduced-motion: reduce)');
  });

  it('keeps the other scroll options and only chooses the behaviour', () => {
    const element = { scrollIntoView: vi.fn() };
    reader(false);
    glideIntoView(element as unknown as Element, { block: 'start' });
    expect(element.scrollIntoView).toHaveBeenLastCalledWith({ block: 'start', behavior: 'smooth' });
    reader(true);
    glideIntoView(element as unknown as Element, { block: 'start' });
    expect(element.scrollIntoView).toHaveBeenLastCalledWith({ block: 'start', behavior: 'auto' });
  });

  it('moves a scroll container the same way', () => {
    const box = { scrollTo: vi.fn() };
    reader(true);
    glideTo(box as unknown as Element, { left: 320 });
    expect(box.scrollTo).toHaveBeenLastCalledWith({ left: 320, behavior: 'auto' });
    reader(false);
    glideTo(box as unknown as Element, { left: 320 });
    expect(box.scrollTo).toHaveBeenLastCalledWith({ left: 320, behavior: 'smooth' });
  });

  it('does nothing for an element that is not there', () => {
    reader(false);
    expect(() => glideIntoView(null)).not.toThrow();
    expect(() => glideTo(undefined, { top: 0 })).not.toThrow();
  });

  it('glides where there is no window to ask (server rendering, tests)', () => {
    expect(prefersReducedMotion()).toBe(false);
  });
});

it('lets go of an animation once it is over', () => {
  for (const end of ['finish', 'cancel']) {
    const animation = Object.assign(new EventTarget(), { timeline: {} }) as unknown as Animation;
    const row = { animate: vi.fn(() => animation) } as unknown as Element;
    expect(animate(row, [{ opacity: 0 }, { opacity: 1 }], { duration: 100 })).toBe(animation);
    expect(animation.timeline).toBeTruthy();
    animation.dispatchEvent(new Event(end));
    expect(animation.timeline).toBeNull();
  }
});

it('an animation may end in a browser that lets nobody set its timeline', () => {
  const heard: (() => void)[] = [];
  const animation = { get timeline() { return {}; }, addEventListener: (_: string, fn: () => void) => heard.push(fn) };
  animate({ animate: () => animation } as unknown as Element, [], {});
  expect(heard).toHaveLength(2);
  for (const end of heard) expect(end).not.toThrow();
});
