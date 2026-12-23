// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { CanvasRows } from './CanvasRows';
import { layoutRows, titleSplitter } from './rowLayout';
import { rowsInView } from './rowsInView';

vi.mock('./Cell', () => ({ Cell: () => null }));
vi.mock('./Subitems', () => ({ SubitemToggle: () => null, RowMenu: () => null }));
vi.mock('react-router', () => ({ useNavigate: () => vi.fn(), Link: () => null }));

afterEach(() => {
  Reflect.deleteProperty(document, 'fonts');
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// The panel is 200 px tall and the header row 32 (spec 7), so the rows get 168 px, less a totals row.
test.each([
  [null, '168px'],
  [44, '124px'],
])('the canvas reserves space for a totals row of %s', async (footer, height) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  Object.defineProperty(document, 'fonts', { value: new EventTarget(), configurable: true });
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private readonly resize: () => void) {}
      observe() {
        this.resize();
      }
      disconnect() {}
    },
  );
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    setTransform: vi.fn(),
    clearRect: vi.fn(),
    fillRect: vi.fn(),
  } as unknown as CanvasRenderingContext2D);
  const scroll = document.body.appendChild(document.createElement('div'));
  Object.defineProperties(scroll, { clientHeight: { value: 200 }, clientWidth: { value: 400 } });
  if (footer !== null) {
    const totals = scroll.appendChild(document.createElement('div'));
    totals.className = 'db-grid-totals';
    Object.defineProperty(totals, 'offsetHeight', { value: footer });
  }
  const root = createRoot(scroll.appendChild(document.createElement('div')));
  try {
    const scrollRef = { current: scroll };
    const rows = Array.from({ length: 6 }, (_, order) => ({
      _id: `row-${order}`,
      _creationTime: order,
      databaseId: 'database',
      workspaceId: 'workspace',
      values: {},
      searchText: 'Row',
      order,
      createdBy: 'person',
      editedBy: 'person',
      editedAt: order,
      archived: false,
      sequence: order,
    }));
    const layout = layoutRows(
      rows.map(() => ({ title: 'Row', indent: 24 })),
      400,
      titleSplitter((text) => text.length * 7),
    );
    await act(async () => {
      root.render(
        createElement(CanvasRows, {
          scroll: scrollRef,
          cellPrefix: 'test',
          rows,
          layout,
          properties: [],
          widths: [],
          frozen: 0,
          view: rowsInView(),
          visibleColumns: [],
          offset: 0,
          end: { row: 0, column: 0 },
          range: { top: 0, bottom: 0, left: 0, right: 0 },
          members: [],
          editable: false,
          engaged: false,
          tree: false,
          checked: new Set<string>(),
          collapsedItems: new Set<string>(),
          edit: vi.fn(),
          open: vi.fn(),
          select: vi.fn(),
          toggleItem: vi.fn(),
          toggleCheck: vi.fn(),
        }),
      );
    });
    const canvas = scroll.querySelector('canvas');
    expect(canvas?.style.height).toBe(height);
    if (footer !== null) {
      const totals = scroll.querySelector('.db-grid-totals')!;
      await act(async () => {
        totals.remove();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(canvas?.style.height).toBe('168px');
      await act(async () => {
        scroll.appendChild(totals);
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(canvas?.style.height).toBe(height);
    }
  } finally {
    await act(async () => {
      root.unmount();
    });
    scroll.remove();
  }
});

// The header row is as wide as the columns and the space after them. The rows were only as wide as the columns, so
// at the far right the sticky canvas stopped 40 px short and every column sat left of its header.
test('the rows are as wide as the header, space after the last column included', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  Object.defineProperty(document, 'fonts', { value: new EventTarget(), configurable: true });
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private readonly resize: () => void) {}
      observe() {
        this.resize();
      }
      disconnect() {}
    },
  );
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    setTransform: vi.fn(),
    clearRect: vi.fn(),
    fillRect: vi.fn(),
  } as unknown as CanvasRenderingContext2D);
  const scroll = document.body.appendChild(document.createElement('div'));
  Object.defineProperties(scroll, { clientHeight: { value: 200 }, clientWidth: { value: 400 } });
  const root = createRoot(scroll.appendChild(document.createElement('div')));
  try {
    await act(async () => {
      root.render(
        createElement(CanvasRows, {
          scroll: { current: scroll },
          cellPrefix: 'test',
          rows: [],
          layout: layoutRows(
            [],
            400,
            titleSplitter((text) => text.length * 7),
          ),
          properties: [],
          widths: [240, 160],
          trailing: 40,
          frozen: 0,
          view: rowsInView(),
          visibleColumns: [],
          offset: 0,
          end: { row: 0, column: 0 },
          range: { top: 0, bottom: 0, left: 0, right: 0 },
          members: [],
          editable: false,
          engaged: false,
          tree: false,
          checked: new Set<string>(),
          collapsedItems: new Set<string>(),
          edit: vi.fn(),
          open: vi.fn(),
          select: vi.fn(),
          toggleItem: vi.fn(),
          toggleCheck: vi.fn(),
        }),
      );
    });
    expect(scroll.querySelector('canvas')?.parentElement?.style.width).toBe('440px');
  } finally {
    await act(async () => {
      root.unmount();
    });
    scroll.remove();
  }
});

// The rows reached as far as the header, but each row's hairline stopped at the last column, short of the space under
// the header's add-property cell. The last column's row now runs on to the end.
test('each row’s hairline runs to the end of the row, under the add-property cell', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  Object.defineProperty(document, 'fonts', { value: new EventTarget(), configurable: true });
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private readonly resize: () => void) {}
      observe() {
        this.resize();
      }
      disconnect() {}
    },
  );
  // Every drawing call is a no-op; the hairlines are the strokes from moveTo to lineTo, kept here.
  const lines: [number, number][] = [];
  let from = 0;
  const context = new Proxy(
    {},
    {
      get: (_, name) =>
        name === 'moveTo'
          ? (x: number) => (from = x)
          : name === 'lineTo'
            ? (x: number) => lines.push([from, x])
            : name === 'measureText'
              ? () => ({ width: 0 })
              : () => {},
      set: () => true,
    },
  );
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as unknown as CanvasRenderingContext2D);
  const scroll = document.body.appendChild(document.createElement('div'));
  Object.defineProperties(scroll, { clientHeight: { value: 200 }, clientWidth: { value: 600 } });
  const root = createRoot(scroll.appendChild(document.createElement('div')));
  const row = {
    _id: 'row',
    _creationTime: 0,
    databaseId: 'database',
    workspaceId: 'workspace',
    values: {},
    searchText: '',
    order: 0,
    createdBy: 'person',
    editedBy: 'person',
    editedAt: 0,
    archived: false,
    sequence: 0,
  };
  const view = rowsInView();
  view.set({ start: 0, end: 1 });
  try {
    await act(async () => {
      root.render(
        createElement(CanvasRows, {
          scroll: { current: scroll },
          cellPrefix: 'test',
          rows: [row],
          layout: layoutRows(
            [{ title: '', indent: 0 }],
            400,
            titleSplitter(() => 0),
          ),
          properties: [
            { id: 'notes', name: 'Notes', type: 'text' },
            { id: 'more', name: 'More', type: 'text' },
          ],
          widths: [240, 160],
          trailing: 40,
          frozen: 0,
          view,
          visibleColumns: [0, 1],
          offset: 0,
          end: { row: 0, column: 0 },
          range: { top: 0, bottom: 0, left: 0, right: 0 },
          members: [],
          editable: false,
          engaged: false,
          tree: false,
          checked: new Set<string>(),
          collapsedItems: new Set<string>(),
          edit: vi.fn(),
          open: vi.fn(),
          select: vi.fn(),
          toggleItem: vi.fn(),
          toggleCheck: vi.fn(),
        }),
      );
    });
    expect(lines).toContainEqual([0, 240]);
    expect(lines).toContainEqual([240, 440]);
  } finally {
    await act(async () => {
      root.unmount();
    });
    scroll.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    Reflect.deleteProperty(document, 'fonts');
  }
});
