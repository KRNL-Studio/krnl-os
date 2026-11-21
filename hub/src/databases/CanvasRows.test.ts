// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { CanvasRows } from './CanvasRows';

vi.mock('./Cell', () => ({ Cell: () => null }));
vi.mock('./Subitems', () => ({ SubitemToggle: () => null, RowMenu: () => null }));
vi.mock('react-router', () => ({ useNavigate: () => vi.fn(), Link: () => null }));

afterEach(() => {
  Reflect.deleteProperty(document, 'fonts');
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test.each([[null, '166px'], [44, '122px']])('the canvas reserves space for a totals row of %s', async (footer, height) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  Object.defineProperty(document, 'fonts', { value: { ready: Promise.resolve() }, configurable: true });
  vi.stubGlobal('ResizeObserver', class {
    constructor(private readonly resize: () => void) {}
    observe() { this.resize(); }
    disconnect() {}
  });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    setTransform: vi.fn(), clearRect: vi.fn(), fillRect: vi.fn(),
  } as unknown as CanvasRenderingContext2D);
  const scroll = document.body.appendChild(document.createElement('div'));
  Object.defineProperties(scroll, { clientHeight: { value: 200 }, clientWidth: { value: 400 } });
  if (footer !== null) {
    const totals = scroll.appendChild(document.createElement('div'));
    totals.className = 'db-grid-totals';
    Object.defineProperty(totals, 'clientHeight', { value: footer });
  }
  const root = createRoot(scroll.appendChild(document.createElement('div')));
  try {
    const scrollRef = { current: scroll };
    const render = (hasTotals: boolean) => act(async () => {
      root.render(createElement(CanvasRows, {
        scroll: scrollRef, hasTotals, cellPrefix: 'test', rows: [],
        layout: { tops: [], heights: [], lines: [], total: 0 },
        properties: [], widths: [], frozen: 0, indexes: [], visibleColumns: [], offset: 0,
        end: { row: 0, column: 0 }, range: { top: 0, bottom: 0, left: 0, right: 0 }, members: [],
        editable: false, engaged: false, tree: false, checked: new Set<string>(), collapsedItems: new Set<string>(),
        edit: vi.fn(), open: vi.fn(), select: vi.fn(), toggleItem: vi.fn(), toggleCheck: vi.fn(),
      }));
    });
    await render(footer !== null);
    const canvas = scroll.querySelector('canvas');
    expect(canvas?.style.height).toBe(height);
    if (footer !== null) {
      const totals = scroll.querySelector('.db-grid-totals')!;
      totals.remove();
      await render(false);
      expect(canvas?.style.height).toBe('166px');
      scroll.appendChild(totals);
      await render(true);
      expect(canvas?.style.height).toBe(height);
    }
  } finally {
    await act(async () => { root.unmount(); });
    scroll.remove();
  }
});
