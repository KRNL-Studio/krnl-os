// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Governor, STEPS } from '../src/print/governor';
import { Surface } from '../src/print/surface';
import { strips, type Colours } from '../src/print/app/still';
import type { Field } from '../src/print/app/field';

const STORE = 'atlas.print.device';
const load = async () => {
  vi.resetModules();
  return import('../src/world/device');
};
beforeEach(() => {
  localStorage.clear();
  vi.useRealTimers();
});

describe('how much of the print a device draws', () => {
  it('moves until the device turns out to be slow, and remembers that for the next visit', async () => {
    const now = await load();
    expect(now.deviceState()).toBe('moving');
    now.keepStep(3);
    now.foundSlow();
    expect(now.deviceState()).toBe('slow');
    const later = await load();
    expect(later.deviceState()).toBe('slow');
    expect(later.deviceStep()).toBe(3);
  });
  it('tries a slow device again after two weeks', async () => {
    localStorage.setItem(STORE, JSON.stringify({ slow: Date.now() - 15 * 86400_000 }));
    expect((await load()).deviceState()).toBe('moving');
  });
  it('does what the person says, and starts afresh when they leave it to the app', async () => {
    const device = await load();
    device.foundSlow();
    device.insist(true);
    device.foundSlow();
    expect((await load()).deviceState()).toBe('moving');
    device.insist(false);
    expect([(await load()).insists(), device.deviceState()]).toEqual([false, 'moving']);
  });
  it('says so when there is no graphics card to draw with', async () => {
    const device = await load();
    const told = vi.fn();
    device.onDevice(told);
    device.foundCard(false);
    device.foundCard(false);
    expect(device.deviceState()).toBe('picture');
    expect(told).toHaveBeenCalledTimes(1);
  });
  it.each(['not json', 'null', '"text"'])('starts with nothing from a broken store: %s', async (text) => {
    localStorage.setItem(STORE, text);
    const device = await load();
    expect([device.deviceState(), device.deviceStep()]).toEqual(['moving', 0]);
  });
  it('hears when the battery runs out and when it is charged', async () => {
    const battery = Object.assign(new EventTarget(), { charging: true, level: 0.15 });
    vi.stubGlobal('navigator', { getBattery: () => Promise.resolve(battery) });
    const told: boolean[] = [];
    const stop = (await load()).onLowBattery((low) => told.push(low));
    await vi.waitFor(() => expect(told).toEqual([false]));
    battery.charging = false;
    battery.dispatchEvent(new Event('chargingchange'));
    stop();
    battery.dispatchEvent(new Event('levelchange'));
    expect(told).toEqual([false, true]);
    vi.unstubAllGlobals();
  });
});

describe('the governor', () => {
  it('begins where it was last time, inside the steps there are', () => {
    expect(new Governor(2).scale).toBe(STEPS[2]);
    expect(new Governor(99).at).toBe(STEPS.length - 1);
    expect(new Governor(-1).at).toBe(0);
  });
  it('knows a display that is held to 30 frames a second whatever is drawn', () => {
    const governor = new Governor();
    for (let i = 0; i < 400 && !governor.saving; i++) governor.frame(33.3);
    expect(governor.saving).toBe(true);
    expect(governor.scale).toBe(1);
    const busy = new Governor();
    for (let i = 0; i < 400; i++) busy.frame(16.7);
    expect(busy.saving).toBe(false);
  });
});

describe('a graphics card that is not there', () => {
  const page = (renderer: string, unmasked?: string) => {
    const gl = {
      RENDERER: 1,
      getExtension: (name: string) => (name === 'WEBGL_debug_renderer_info' && unmasked ? { UNMASKED_RENDERER_WEBGL: 2 } : null),
      getParameter: (what: number) => (what === 1 ? renderer : unmasked),
    };
    return { createElement: () => ({ setAttribute: () => {}, getContext: () => gl }) } as unknown as Document;
  };
  const plate = { fragment: '' };
  it.each([
    ['WebKit WebGL', 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)), SwiftShader driver)'],
    ['WebKit WebGL', 'ANGLE (Microsoft, Microsoft Basic Render Driver Direct3D11)'],
    ['llvmpipe (LLVM 19.1.7, 256 bits)', undefined],
  ])('%s, %s: a picture, unless someone insists', (name, unmasked) => {
    expect(Surface.create(page(name, unmasked), plate)).toBeNull();
    expect(Surface.create(page(name, unmasked), plate, true)).not.toBeNull();
  });
  it.each([
    ['WebKit WebGL', 'ANGLE (Intel, Mesa Intel(R) HD Graphics 630 (KBL GT2), OpenGL 4.6)'],
    ['WebKit WebGL', undefined],
    ['Apple GPU', undefined],
  ])('%s, %s: drawn', (name, unmasked) => expect(Surface.create(page(name, unmasked), plate)).not.toBeNull());
});

describe('the picture', () => {
  it('is the same whether it is painted at once or in strips', () => {
    const dots = (tall?: number) => {
      const seen: string[] = [];
      vi.stubGlobal(
        'Path2D',
        class {
          moveTo() {}
          arc(x: number, y: number, r: number) {
            seen.push([x, y, r].map((n) => n.toFixed(3)).join(' '));
          }
        },
      );
      const size = 16;
      const field: Field = { size, data: Float32Array.from({ length: size * size * 2 }, (_, i) => (i % 2 ? 1 : (i * 7) % 30)) };
      const look: Colours = { bg: '#000000', deep: '#222222', ink: '#888888', hot: '#ffffff', figure: '#ffffff' };
      const g = { fill: () => {} } as unknown as CanvasRenderingContext2D;
      const work = strips(g, look, field, { width: 300, height: 200, center: [150, 100], zoom: 1, spread: 200, cell: 7 }, tall);
      let count = 0;
      while (!work.next().done) count++;
      vi.unstubAllGlobals();
      return { seen: seen.sort(), count };
    };
    const whole = dots();
    const parts = dots(30);
    expect(parts.count).toBeGreaterThan(5);
    expect(whole.seen.length).toBeGreaterThan(200);
    expect(parts.seen).toEqual(whole.seen);
  });
});
