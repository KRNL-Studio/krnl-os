// @vitest-environment happy-dom
// The texture field's pause rules and the setting (docs/design/kernel-ui-spec.md 5.4 and 5.5): None mounts nothing,
// Grain draws once with no loop, Dither waits for the next step and only while it can be seen.
import { act, createElement as h } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { TextureField } from '../src/components/texture/TextureField';
import { AgentGlyph } from '../src/components/texture/AgentGlyph';
import { ColdStart } from '../src/components/texture/ColdStart';
import { readTexture, TEXTURE_KEY, useTexture, writeTexture } from '../src/lib/texture';
import { STEP_MS } from '../src/components/texture/ridge';

let host: HTMLDivElement;
let root: Root;
let reduced = false;
let puts = 0;
let intersect: ((entries: Array<{ isIntersecting: boolean }>) => void) | null = null;

function fakeContext(canvas: HTMLCanvasElement) {
  return {
    canvas,
    createImageData: (w: number, hgt: number) => ({ data: new Uint8ClampedArray(Math.max(1, w) * Math.max(1, hgt) * 4), width: w, height: hgt }),
    putImageData: () => puts++,
    getImageData: () => ({ data: new Uint8ClampedArray(4) }),
    clearRect: () => {},
    fillRect: () => puts++,
    drawImage: () => {},
    createPattern: () => ({}),
    scale: () => {},
    translate: () => {},
    beginPath: () => {},
    rect: () => {},
    fill: () => {},
    stroke: () => {},
    arc: () => {},
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  puts = 0;
  reduced = false;
  intersect = null;
  localStorage.removeItem(TEXTURE_KEY);
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
    return fakeContext(this) as unknown as CanvasRenderingContext2D;
  } as never);
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ left: 0, top: 0, width: 960, height: 120, right: 960, bottom: 120, x: 0, y: 0, toJSON() {} } as DOMRect);
  window.matchMedia = ((q: string) => ({
    matches: q.includes('reduce') ? reduced : false,
    media: q,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(cb: (entries: Array<{ isIntersecting: boolean }>) => void) {
        intersect = cb;
      }
      observe() {}
      disconnect() {}
    },
  );
  vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const render = (node: ReturnType<typeof h>) => act(() => root.render(node));

describe('the setting', () => {
  test('None removes the field', () => {
    writeTexture('none');
    render(h(TextureField, { surface: 'band' }));
    expect(host.querySelector('[data-texture-field]')).toBeNull();
    expect(host.querySelector('canvas')).toBeNull();
  });

  test('follows a change made in another window', () => {
    function Probe() {
      const [t] = useTexture();
      return h('span', { id: 'probe' }, t);
    }
    render(h(Probe));
    expect(host.querySelector('#probe')!.textContent).toBe('dither');
    localStorage.setItem(TEXTURE_KEY, 'grain');
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: TEXTURE_KEY, newValue: 'grain' }));
    });
    expect(host.querySelector('#probe')!.textContent).toBe('grain');
    expect(document.documentElement.dataset.texture).toBe('grain');
  });

  test('a choice storage refuses still lasts for the page', () => {
    const set = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota');
    });
    writeTexture('none');
    expect(readTexture()).toBe('none');
    set.mockRestore();
    writeTexture('dither');
    expect(readTexture()).toBe('dither');
  });
});

describe('the field', () => {
  test('is out of reach and under the content', () => {
    render(h(TextureField, { surface: 'band' }));
    const field = host.querySelector<HTMLElement>('[data-texture-field="band"]')!;
    expect(field.getAttribute('role')).toBe('presentation');
    expect(field.getAttribute('aria-hidden')).toBe('true');
    expect(field.style.pointerEvents).toBe('none');
    expect(field.style.zIndex).toBe('0');
    expect(host.querySelector('canvas')!.style.imageRendering).toBe('pixelated');
  });

  test('Dither draws once, then once per step, and stops while off screen', () => {
    render(h(TextureField, { surface: 'band' }));
    expect(puts).toBe(1);
    act(() => vi.advanceTimersByTime(STEP_MS + 50));
    expect(puts).toBe(2);
    act(() => intersect?.([{ isIntersecting: false }]));
    act(() => vi.advanceTimersByTime(STEP_MS * 5));
    expect(puts).toBe(2);
    act(() => intersect?.([{ isIntersecting: true }]));
    act(() => vi.advanceTimersByTime(STEP_MS + 50));
    expect(puts).toBe(3);
  });

  test('stops while the window is blurred or the page hidden', () => {
    render(h(TextureField, { surface: 'band' }));
    act(() => {
      window.dispatchEvent(new Event('blur'));
    });
    act(() => vi.advanceTimersByTime(STEP_MS * 4));
    expect(puts).toBe(1);
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    act(() => vi.advanceTimersByTime(STEP_MS * 4));
    expect(puts).toBe(1);
    hidden.mockRestore();
  });

  test('reduced motion is one still frame', () => {
    reduced = true;
    render(h(TextureField, { surface: 'chrome' }));
    act(() => vi.advanceTimersByTime(STEP_MS * 4));
    expect(puts).toBe(1);
  });

  test('Grain draws once and runs no loop', () => {
    const timeout = vi.spyOn(window, 'setTimeout');
    render(h(TextureField, { surface: 'band', texture: 'grain' }));
    const drawn = puts;
    expect(drawn).toBeGreaterThan(0);
    expect(timeout.mock.calls.filter(([, ms]) => ms === undefined || (ms as number) > 100)).toHaveLength(0);
    act(() => vi.advanceTimersByTime(STEP_MS * 4));
    expect(puts).toBe(drawn);
  });
});

describe('the agent glyph', () => {
  test('only running steps, and never in orange', () => {
    render(h('div', null, h(AgentGlyph, { state: 'running' }), h(AgentGlyph, { state: 'done' })));
    const [running, done] = host.querySelectorAll('svg');
    expect(running.getAttribute('data-agent-glyph')).toBe('running');
    expect(done.getAttribute('data-agent-glyph')).toBe('done');
    expect(running.querySelectorAll('rect')).toHaveLength(16);
    expect(running.getAttribute('shape-rendering')).toBe('crispEdges');
    expect(running.outerHTML).not.toMatch(/brand|primary|orange|attention/);
  });

  test('a label makes it an image, otherwise it is hidden', () => {
    render(h('div', null, h(AgentGlyph, { state: 'running', label: 'Claude is working' }), h(AgentGlyph, { state: 'waiting' })));
    const [named, bare] = host.querySelectorAll('svg');
    expect(named.getAttribute('role')).toBe('img');
    expect(named.getAttribute('aria-label')).toBe('Claude is working');
    expect(bare.getAttribute('aria-hidden')).toBe('true');
  });
});

describe('the cold start', () => {
  test('is a status on the chrome with the texture behind the mark', () => {
    reduced = true;
    render(h(ColdStart, { label: 'Opening' }));
    const status = host.querySelector('[role="status"]')!;
    expect(status.className).toContain('bg-sidebar');
    expect(status.querySelector('[data-texture-field="cold"]')).not.toBeNull();
    expect(status.querySelector('[data-krnl-mark]')).not.toBeNull();
    expect(status.textContent).toContain('Opening');
  });
});
