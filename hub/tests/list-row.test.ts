// @vitest-environment happy-dom
// ListRow, List, ListGroup, the row menu, the status glyphs and the selection bar (docs/design/kernel-ui-spec.md 3.1,
// 3.2, 3.10 and 3.15): the anatomy, the keys, the one menu per list, drag and drop, and Esc on the bar.
import { act, createElement as h, useState, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { DRAG_TYPE, List, ListGroup, ListRow } from '../src/components/ui/list-row';
import { ContextMenu, menuSize, tidyMenu, type MenuItemSpec } from '../src/components/ui/context-menu';
import { PriorityGlyph, StatusGlyph, statusName } from '../src/components/StatusGlyph';
import { overflow, SelectionBar } from '../src/components/SelectionBar';
import { TooltipProvider } from '../src/components/ui/tooltip';

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

function Where() {
  return h('output', { id: 'where' }, useLocation().pathname);
}

const render = (el: ReactElement) =>
  act(() =>
    root.render(
      h(
        MemoryRouter,
        { initialEntries: ['/'] },
        h(TooltipProvider, null, h(Routes, null, h(Route, { path: '*', element: h('div', null, el, h(Where)) }))),
      ),
    ),
  );

const rows = () => [...host.querySelectorAll<HTMLElement>('[data-slot=list-row]')];
const key = (el: Element, k: string, init: KeyboardEventInit = {}) =>
  act(() => {
    el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init }));
  });
const click = (el: Element, init: MouseEventInit = {}) =>
  act(() => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ...init }));
  });

describe('ListRow anatomy', () => {
  test('heights follow the density, and the trailing lane ends with the waiting dot', () => {
    render(
      h(
        List,
        { 'aria-label': 'Issues', 'density': 'two-line', 'columns': ['24px'], 'trailingColumns': ['20px', '64px'] },
        [
          h(ListRow, { key: 'a', title: 'Waits', waiting: true, lead: [h('i', { key: 1 })], trailing: ['x', '2h'] }),
          h(ListRow, { key: 'b', title: 'Rests', secondary: 'WR-1 · Website relaunch' }),
        ],
      ),
    );
    const [a, b] = rows();
    expect(a.className).toContain('min-h-(--ui-detail)');
    expect(a.dataset.density).toBe('two-line');
    expect(a.querySelector('[data-slot=row-trailing] > [data-slot=waiting-dot]:last-child')).not.toBeNull();
    expect(b.querySelector('[data-slot=waiting-dot]')).toBeNull();
    // The orange dot is the only brand colour in the row.
    expect(a.querySelectorAll('.bg-brand')).toHaveLength(1);
    // Lead and trailing cells sit on the list's column widths.
    expect(a.querySelector<HTMLElement>('[data-slot=row-lead]')!.style.width).toBe('24px');
    const trailing = [...a.querySelectorAll<HTMLElement>('[data-slot=row-trailing-cell]')];
    expect(trailing.map((c) => c.style.width)).toEqual(['20px', '64px']);
    expect(b.textContent).toContain('WR-1 · Website relaunch');
    expect(b.querySelector('[data-slot=row-title-text].font-medium')).not.toBeNull();
  });

  test('a waiting count follows the dot and uses the same type as a group count', () => {
    render(h(List, { 'aria-label': 'Requests' }, [
      h(ListGroup, { key: 'g', label: 'Waiting', count: 3 }),
      h(ListRow, { key: 'r', title: 'Book the venue', waiting: true, count: '03' }),
    ]));
    const dot = host.querySelector('[data-slot=waiting-dot]')!;
    expect(dot.nextElementSibling?.querySelector('[data-fact]')?.textContent).toBe('03');
    expect(host.querySelector('[data-slot=list-group-count][data-fact]')?.textContent).toBe('03');
  });

  test('a connected list joins only the chosen row and keeps read items available', () => {
    const open = vi.fn();
    render(h(List, { 'aria-label': 'Inbox', 'layout': 'connected', 'density': 'two-line' }, [
      h(ListRow, { key: 'a', title: 'First', lead: ['A'], read: true, onOpen: open }),
      h(ListRow, { key: 'b', title: 'Chosen', active: true }),
    ]));
    const [first, chosen] = rows();
    expect(first.closest('[data-slot=list]')?.getAttribute('data-surface')).toBe('frame');
    expect(first.hasAttribute('data-surface')).toBe(false);
    expect(first.hasAttribute('data-read')).toBe(true);
    expect(first.querySelector<HTMLElement>('[data-slot=row-lead]')!.style.width).toBe('var(--work-tile)');
    expect(chosen.dataset.surface).toBe('page');
    expect(chosen.getAttribute('aria-current')).toBe('page');
    click(first);
    expect(open).toHaveBeenCalledOnce();
  });

  test('a single line uses a fixed status lane and a separate trailing lane', () => {
    render(h(List, { 'aria-label': 'Work', 'layout': 'connected' },
      h(ListRow, { title: 'One', lead: ['A'], trailing: ['Today'], selected: true }),
    ));
    const [row] = rows();
    expect(row.dataset.surface).toBe('page');
    expect(row.querySelector<HTMLElement>('[data-slot=row-lead]')!.style.width).toBe('var(--work-status)');
    expect(row.querySelector('[data-slot=row-lanes]')!.classList.contains('gap-(--work-lane-gap)')).toBe(true);
    expect(row.querySelector('[data-slot=row-trailing-cell]')!.textContent).toBe('Today');
  });

  test('the list says that a row is ticked or waits, for as long as one does', () => {
    const list = () => host.querySelector('[data-slot=list]')!;
    const says = () => ['data-has-selected', 'data-has-waiting'].map((a) => list().hasAttribute(a));
    const draw = (all: { title: string; selected?: boolean; waiting?: boolean }[]) =>
      render(h(List, { 'aria-label': 'Work' }, all.map((r) => h(ListRow, { key: r.title, onSelectedChange: () => {}, ...r }))));
    draw([{ title: 'a', selected: true }, { title: 'b', waiting: true }]);
    expect(says()).toEqual([true, true]);
    draw([{ title: 'a', selected: true }, { title: 'b', selected: true }]);
    expect(says()).toEqual([true, false]);
    // One of the two leaves, then the other is ticked off.
    draw([{ title: 'b', selected: true }]);
    expect(says()).toEqual([true, false]);
    draw([{ title: 'b' }]);
    expect(says()).toEqual([false, false]);
  });

  test('a row says it to its list without the list being drawn again', () => {
    let tick = (_on: boolean) => {};
    const Own = () => {
      const [on, setOn] = useState(false);
      tick = setOn;
      return h(ListRow, { title: 'a', selected: on, onSelectedChange: setOn });
    };
    render(h(List, { 'aria-label': 'Work' }, h(Own)));
    const list = host.querySelector('[data-slot=list]')!;
    act(() => tick(true));
    expect(list.hasAttribute('data-has-selected')).toBe(true);
    act(() => tick(false));
    expect(list.hasAttribute('data-has-selected')).toBe(false);
  });

  test('inline meta truncates with an ellipsis: a block, not a flex box', () => {
    render(h(List, { 'aria-label': 'Docs' }, h(ListRow, { title: 'Spec', meta: 'Website relaunch' })));
    const meta = host.querySelector<HTMLElement>('[data-slot=row-meta]')!;
    expect(meta.textContent).toBe('Website relaunch');
    expect(meta.className).toContain('truncate');
    // text-overflow draws nothing on the anonymous text of a flex container.
    expect(meta.className.split(' ')).not.toContain('flex');
  });

  test('compact and default rows share the work minimum, and a column list bleeds 12 px', () => {
    render(
      h('div', null, [
        h(List, { 'key': 1, 'aria-label': 'One', 'density': 'compact' }, h(ListRow, { title: 'a' })),
        h(List, { 'key': 2, 'aria-label': 'Two' }, h(ListRow, { title: 'b' })),
        h(List, { 'key': 3, 'aria-label': 'Three', 'layout': 'full' }, h(ListRow, { title: 'c' })),
      ]),
    );
    const [a, b, c] = rows();
    expect(a.className).toContain('min-h-(--ui-row)');
    expect(b.className).toContain('min-h-(--ui-row)');
    const lists = host.querySelectorAll('[data-slot=list]');
    expect(lists[1].className).toContain('-mx-3');
    expect(lists[2].className).not.toContain('-mx-3');
    expect(c.className).toContain('pl-3');
    expect(c.className).toContain('rounded-none');
  });

  test('states are on the row as attributes the stylesheet fills from', () => {
    render(
      h(List, { 'aria-label': 'States' }, [
        h(ListRow, { key: 1, title: 'Current', current: true }),
        h(ListRow, { key: 2, title: 'Selected', selected: true, onSelectedChange: () => {} }),
        h(ListRow, { key: 3, title: 'Active', active: true }),
        h(ListRow, { key: 4, title: 'Off', disabled: true }),
      ]),
    );
    const [current, selected, active, off] = rows();
    expect(current.hasAttribute('data-current')).toBe(true);
    expect(selected.getAttribute('aria-selected')).toBe('true');
    expect(selected.querySelector('[data-slot=row-check]')).not.toBeNull();
    expect(active.getAttribute('aria-current')).toBe('page');
    expect(active.querySelector('[data-slot="row-title-text"].font-semibold')).not.toBeNull();
    expect(off.getAttribute('aria-disabled')).toBe('true');
    expect(off.className).toContain('text-subtle-foreground');
  });

  test('a link row stretches one link over the row and nests no control in it', () => {
    render(
      h(
        List,
        { 'aria-label': 'Docs' },
        h(ListRow, { title: 'Spec', href: '/docs/1', menu: [{ id: 'a', label: 'Archive' }] }),
      ),
    );
    const link = host.querySelector<HTMLAnchorElement>('[data-slot=row-link]')!;
    expect(link.getAttribute('href')).toBe('/docs/1');
    expect(link.tabIndex).toBe(-1);
    expect(host.querySelector('a button, button a')).toBeNull();
    key(rows()[0], 'Enter');
    expect(host.querySelector('#where')!.textContent).toBe('/docs/1');
  });
});

describe('ListRow keys and pointer', () => {
  const three = (props: Record<string, unknown> = {}) =>
    h(
      List,
      { 'aria-label': 'Issues' },
      ['One', 'Two', 'Three'].map((t, i) =>
        h(ListRow, { key: t, title: t, ...(typeof props[i] === 'object' ? (props[i] as object) : {}) }),
      ),
    );

  test('the list is one tab stop and the arrows, J, K, Home and End move it', () => {
    render(three());
    const [a, b, c] = rows();
    expect(rows().map((r) => r.tabIndex)).toEqual([0, -1, -1]);
    act(() => a.focus());
    key(a, 'ArrowDown');
    expect(document.activeElement).toBe(b);
    expect(rows().map((r) => r.tabIndex)).toEqual([-1, 0, -1]);
    key(b, 'j');
    expect(document.activeElement).toBe(c);
    key(c, 'ArrowDown');
    expect(document.activeElement).toBe(c);
    key(c, 'k');
    expect(document.activeElement).toBe(b);
    key(b, 'Home');
    expect(document.activeElement).toBe(a);
    key(a, 'End');
    expect(document.activeElement).toBe(c);
  });

  test('the current row is the tab stop, and disabled rows are skipped', () => {
    render(three({ 1: { disabled: true }, 2: { current: true } }));
    const [a, , c] = rows();
    expect(c.tabIndex).toBe(0);
    act(() => a.focus());
    key(a, 'ArrowDown');
    expect(document.activeElement).toBe(c);
  });

  test('Enter opens, Space and X select, Shift selects a range', () => {
    const open = vi.fn();
    const pick = vi.fn();
    render(
      h(
        List,
        { 'aria-label': 'Issues' },
        h(ListRow, { title: 'One', onOpen: open, selected: false, onSelectedChange: pick }),
      ),
    );
    const [row] = rows();
    key(row, 'Enter');
    expect(open).toHaveBeenCalledTimes(1);
    key(row, ' ');
    key(row, 'x');
    key(row, ' ', { shiftKey: true });
    expect(pick.mock.calls).toEqual([
      [true, false],
      [true, false],
      [true, true],
    ]);
    // Enter while an input method composes is the input method's.
    key(row, 'Enter', { isComposing: true });
    expect(open).toHaveBeenCalledTimes(1);
  });

  test('a click opens, Shift-click selects a range, and a click on a control does neither', () => {
    const open = vi.fn();
    const pick = vi.fn();
    render(
      h(
        List,
        { 'aria-label': 'Issues' },
        h(ListRow, {
          title: 'One',
          onOpen: open,
          onSelectedChange: pick,
          persistentActions: h('button', { id: 'own', type: 'button' }, 'Role'),
        }),
      ),
    );
    const [row] = rows();
    click(row.querySelector('[data-slot=row-title]')!);
    expect(open).toHaveBeenCalledTimes(1);
    click(row, { shiftKey: true });
    expect(pick).toHaveBeenCalledWith(true, true);
    expect(open).toHaveBeenCalledTimes(1);
    click(host.querySelector('#own')!);
    expect(open).toHaveBeenCalledTimes(1);
  });

  test('a disabled row does not open', () => {
    const open = vi.fn();
    render(h(List, { 'aria-label': 'Issues' }, h(ListRow, { title: 'One', onOpen: open, disabled: true })));
    click(rows()[0]);
    key(rows()[0], 'Enter');
    expect(open).not.toHaveBeenCalled();
  });

  test('a virtual list leaves the arrows to its virtualiser', () => {
    render(
      h(List, { 'aria-label': 'Big', 'virtual': true }, [
        h(ListRow, { key: 1, title: 'a' }),
        h(ListRow, { key: 2, title: 'b' }),
      ]),
    );
    const [a] = rows();
    act(() => a.focus());
    key(a, 'ArrowDown');
    expect(document.activeElement).toBe(a);
  });
});

describe('Tree mode', () => {
  test('tree roles, levels, indentation; Right expands, Left steps out and collapses', () => {
    const toggle = vi.fn();
    render(
      h(List, { 'aria-label': 'Docs', 'mode': 'tree' }, [
        h(ListRow, { key: 'f', title: 'Research', expanded: true, onExpandedChange: toggle }),
        h(ListRow, { key: 'd', title: 'Notes', depth: 1 }),
        h(ListRow, { key: 'g', title: 'Specs', expanded: false, onExpandedChange: toggle }),
      ]),
    );
    expect(host.querySelector('[role=tree]')).not.toBeNull();
    const [folder, doc, closed] = rows();
    expect(folder.getAttribute('role')).toBe('treeitem');
    expect(folder.getAttribute('aria-expanded')).toBe('true');
    expect(doc.getAttribute('aria-level')).toBe('2');
    expect(doc.getAttribute('aria-expanded')).toBeNull();
    expect(doc.querySelector<HTMLElement>('[style*="margin-left"]')!.style.marginLeft).toBe('20px');
    act(() => doc.focus());
    key(doc, 'ArrowLeft');
    expect(document.activeElement).toBe(folder);
    key(folder, 'ArrowRight');
    expect(document.activeElement).toBe(doc);
    key(closed, 'ArrowRight');
    expect(toggle).toHaveBeenLastCalledWith(true);
    key(folder, 'ArrowLeft');
    expect(toggle).toHaveBeenLastCalledWith(false);
  });
});

describe('ListGroup', () => {
  test('a 32 px header that collapses, with its count', () => {
    const collapse = vi.fn();
    render(
      h(
        List,
        { 'aria-label': 'Issues', 'layout': 'full' },
        h(ListGroup, {
          label: 'Todo',
          count: 3,
          collapsible: true,
          collapsed: false,
          onCollapsedChange: collapse,
        }),
      ),
    );
    const group = host.querySelector<HTMLElement>('[data-slot=list-group]')!;
    expect(group.className).toContain('h-(--space-control)');
    expect(group.className).toContain('bg-raised');
    expect(group.className).toContain('type-label');
    const toggle = group.querySelector('button[aria-expanded]')!;
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(toggle.textContent).toBe('Todo03');
    click(toggle);
    expect(collapse).toHaveBeenCalledWith(true);
    // The toggle keeps the one focus ring (spec 2.10): nothing on it turns the outline off.
    expect(toggle.className).not.toContain('outline-none');
  });

  test('in a grid every part of a row or header a reader reaches is a cell', () => {
    render(
      h(List, { 'aria-label': 'Issues', 'columns': ['14px'], 'trailingColumns': ['32px'] }, [
        h(ListGroup, { key: 'g', label: 'Todo' }),
        h(ListRow, {
          key: 'r',
          title: 'One',
          current: true,
          onSelectedChange: () => {},
          lead: ['P'],
          trailing: ['2h'],
          count: h('button', null, '3 more'),
          attention: h('button', null, 'Review'),
          persistentActions: h('button', null, 'Rename'),
          menu: [{ id: 'a', label: 'Archive' }],
        }),
      ]),
    );
    const cells = (el: Element) =>
      [...el.querySelectorAll('[role=gridcell], [role=columnheader]')].filter(
        (c) => !c.parentElement!.closest('[role=gridcell], [role=columnheader]'),
      );
    // Every button sits inside a cell, so a screen reader walking the grid finds it.
    for (const row of host.querySelectorAll('[role=row]')) {
      for (const button of row.querySelectorAll('button'))
        expect(button.closest('[role=gridcell], [role=columnheader]')).not.toBeNull();
    }
    const row = rows()[0];
    expect(cells(row).length).toBe(7);
    expect(row.querySelector('[data-slot=row-check]')!.closest('[role=gridcell]')).toBe(
      row.querySelector('[data-slot=row-lead]'),
    );
  });
});

describe('The row menu', () => {
  const menu = (onSelect: () => void): MenuItemSpec[] => [
    { id: 'rename', label: 'Rename' },
    { separator: true },
    { id: 'delete', label: 'Delete', danger: true, onSelect },
  ];

  test('right click on a row opens its menu at the pointer, and an item acts', async () => {
    const del = vi.fn();
    render(
      h(List, { 'aria-label': 'Issues' }, [
        h(ListRow, { key: 1, title: 'One', menu: menu(del) }),
        h(ListRow, { key: 2, title: 'Two' }),
      ]),
    );
    const [one, two] = rows();
    const plain = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 });
    await act(async () => {
      two.dispatchEvent(plain);
    });
    // A row with no menu keeps the browser's own.
    expect(plain.defaultPrevented).toBe(false);
    expect(document.querySelector('[data-slot=context-menu-content]')).toBeNull();
    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 });
    await act(async () => {
      one.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(true);
    const popup = document.querySelector('[data-slot=context-menu-content]')!;
    expect(popup).not.toBeNull();
    expect([...popup.querySelectorAll('[role=menuitem]')].map((i) => i.textContent)).toEqual(['Rename', 'Delete']);
    expect(popup.querySelector('[role=separator]')).not.toBeNull();
    expect(one.hasAttribute('data-menu-open')).toBe(true);
    const item = [...popup.querySelectorAll('[role=menuitem]')].find((i) => i.textContent === 'Delete')!;
    expect(item.className).toContain('text-danger-fg');
    await act(async () => {
      (item as HTMLElement).click();
    });
    expect(del).toHaveBeenCalledTimes(1);
  });

  test('the hover "⋯" is there only with a menu, and opens the same items', async () => {
    render(
      h(List, { 'aria-label': 'Issues' }, [
        h(ListRow, { key: 1, title: 'One', menu: menu(() => {}) }),
        h(ListRow, { key: 2, title: 'Two', menu: [] }),
      ]),
    );
    const [one, two] = rows();
    expect(two.querySelector('[data-slot=row-menu]')).toBeNull();
    const button = one.querySelector<HTMLButtonElement>('[data-slot=row-menu] button')!;
    expect(button.getAttribute('aria-label')).toBe('More actions');
    // Its Hint says the same words, so a reader hears them once.
    expect(button.hasAttribute('aria-description')).toBe(false);
    await act(async () => {
      button.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
      button.click();
    });
    const popup = document.querySelector('[data-slot=dropdown-menu-content]');
    expect(popup).not.toBeNull();
    expect([...popup!.querySelectorAll('[role=menuitem]')].map((i) => i.textContent)).toEqual(['Rename', 'Delete']);
  });

  test('a list can reserve the "⋯" slot, so rows without them line up, unseen and unreachable', () => {
    render(
      h(List, { 'aria-label': 'Log', 'reserve': { menu: true } }, [
        h(ListRow, { key: 1, title: 'Open', lead: [h('span', { key: 'i' }, 'Icon')], onSelectedChange: () => {}, menu: menu(() => {}) }),
        h(ListRow, { key: 2, title: 'Released' }),
      ]),
    );
    const [open, released] = rows();
    expect(open.querySelector('[data-slot=row-check-space]')).toBeNull();
    expect(open.querySelector('[data-slot=row-menu][data-placeholder]')).toBeNull();
    expect(open.querySelector('[data-slot=row-lead] [data-slot=row-check]')).not.toBeNull();
    expect(released.querySelector('[data-slot=row-check-space], [data-slot=row-check]')).toBeNull();
    const slot = released.querySelector<HTMLElement>('[data-slot=row-menu][data-placeholder]')!;
    expect(slot.className).toContain('invisible');
    expect(slot.getAttribute('aria-hidden')).toBe('true');
    expect(slot.querySelector('[tabindex="0"]')).toBeNull();
    // The placeholder sits where the real slot does: last in the row, after the title.
    expect(released.querySelector('[data-slot=row-title]')!.compareDocumentPosition(slot) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Without `reserve`, a row has only the slots it uses.
    render(h(List, { 'aria-label': 'Plain' }, h(ListRow, { title: 'Alone' })));
    expect(rows()[0].querySelector('[data-slot=row-check-space], [data-slot=row-menu]')).toBeNull();
  });

  test('the tick box takes its own name where titles repeat', () => {
    render(
      h(List, { 'aria-label': 'Mentions' }, [
        h(ListRow, { key: 1, title: 'Launch plan', onSelectedChange: () => {}, checkLabel: 'Select mention by Bea' }),
        h(ListRow, { key: 2, title: 'Launch plan', onSelectedChange: () => {} }),
      ]),
    );
    const names = rows().map((r) => r.querySelector('[data-slot=row-check]')!.getAttribute('aria-label'));
    expect(names).toEqual(['Select mention by Bea', 'Select Launch plan']);
  });

  test('a submenu opens at the sm width, not squeezed to its longest label', async () => {
    const items: MenuItemSpec[] = [
      { id: 'status', label: 'Status', items: [{ id: 'todo', label: 'Todo', checked: true }] },
    ];
    render(h(List, { 'aria-label': 'Issues' }, h(ListRow, { title: 'One', menu: items })));
    await act(async () => {
      rows()[0].dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }),
      );
    });
    const trigger = document.querySelector<HTMLElement>('[data-slot=context-menu-content] [role=menuitem]')!;
    expect(trigger.textContent).toBe('Status');
    await act(async () => {
      trigger.click();
    });
    const sub = document.querySelector<HTMLElement>('[data-slot=dropdown-menu-sub-content]')!;
    expect(sub).not.toBeNull();
    // The sub popup carries w-auto of its own; the sm width (w-48, 192 px) has to win over it.
    expect(sub.className).toContain('w-48');
    expect(sub.className).not.toContain('w-auto');
  });

  test('the standalone ContextMenu leaves the browser menu alone when it has nothing', async () => {
    render(h(ContextMenu, { items: [] }, h('span', { id: 'child' }, 'card')));
    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    await act(async () => {
      host.querySelector('#child')!.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(false);
  });

  test('menus lose stray separators and labels, and count only real items', () => {
    const items: MenuItemSpec[] = [
      { separator: true },
      { group: 'Unused' },
      { group: 'Empty' },
      { id: 'a', label: 'A' },
      { separator: true },
      { separator: true },
      { group: 'More' },
      { id: 'b', label: 'B' },
      { separator: true },
    ];
    expect(tidyMenu(items)).toEqual([
      { group: 'Empty' },
      { id: 'a', label: 'A' },
      { group: 'More' },
      { id: 'b', label: 'B' },
    ]);
    expect(menuSize(items)).toBe(2);
  });
});

describe('Drag and drop', () => {
  test('a dragged row carries its ref, and a target row takes it', () => {
    const dropped = vi.fn();
    render(
      h(List, { 'aria-label': 'Docs' }, [
        h(ListRow, { key: 1, title: 'Doc', dragData: 'doc:1' }),
        h(ListRow, { key: 2, title: 'Folder', onDropRef: dropped }),
      ]),
    );
    const [doc, folder] = rows();
    expect(doc.getAttribute('draggable')).toBe('true');
    expect(folder.getAttribute('draggable')).toBeNull();
    const store = new Map<string, string>();
    const dataTransfer = {
      get types() {
        return [...store.keys()];
      },
      setData: (t: string, v: string) => store.set(t, v),
      getData: (t: string) => store.get(t) ?? '',
      effectAllowed: 'none',
      dropEffect: 'none',
    };
    const fire = (el: Element, type: string) => {
      const e = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(e, 'dataTransfer', { value: dataTransfer });
      act(() => {
        el.dispatchEvent(e);
      });
      return e;
    };
    fire(doc, 'dragstart');
    expect(store.get(DRAG_TYPE)).toBe('doc:1');
    expect(fire(folder, 'dragover').defaultPrevented).toBe(true);
    expect(folder.hasAttribute('data-drop-over')).toBe(true);
    fire(folder, 'drop');
    expect(dropped).toHaveBeenCalledWith('doc:1');
    expect(folder.hasAttribute('data-drop-over')).toBe(false);
  });
});

describe('Glyphs', () => {
  test('a status is a 14 px glyph in its hue with its name', () => {
    render(
      h(
        'div',
        null,
        (['backlog', 'in_progress', 'review', 'done'] as const).map((s) => h(StatusGlyph, { key: s, s })),
      ),
    );
    const glyphs = [...host.querySelectorAll('[data-slot=status-glyph]')];
    expect(glyphs.map((g) => g.getAttribute('aria-label'))).toEqual(['Backlog', 'In progress', 'In review', 'Done']);
    expect(glyphs.every((g) => g.getAttribute('width') === '14')).toBe(true);
    expect(glyphs[1].getAttribute('class')).toContain('text-status-progress-fg');
    expect(glyphs[2].getAttribute('class')).toContain('text-status-review-fg');
    expect(statusName('in_progress')).toBe(statusName('progress'));
  });

  test('priority fills bars by level; urgent is a red square; anything else is none', () => {
    render(
      h(
        'div',
        null,
        [2, 3, 4, 1, 0, 9].map((p, i) => h(PriorityGlyph, { key: i, p })),
      ),
    );
    const glyphs = [...host.querySelectorAll('[data-slot=priority-glyph]')];
    const filled = (g: Element) => g.querySelectorAll('rect.text-foreground').length;
    expect(glyphs.map(filled)).toEqual([3, 2, 1, 0, 0, 0]);
    expect(glyphs[3].getAttribute('aria-label')).toBe('Urgent');
    expect(glyphs[3].getAttribute('class')).toContain('text-danger-fg');
    expect(glyphs[4].getAttribute('aria-label')).toBe('No priority');
    expect(glyphs[5].getAttribute('aria-label')).toBe('No priority');
  });
});

describe('SelectionBar', () => {
  test('shows the count and actions; Esc clears, but not while typing', () => {
    const clear = vi.fn();
    const archive = vi.fn();
    render(
      h('div', null, [
        h('input', { key: 'i', id: 'field' }),
        h(SelectionBar, {
          key: 'b',
          count: 3,
          label: 'Selected issues',
          onClear: clear,
          actions: [{ id: 'archive', label: 'Archive', onSelect: archive }],
        }),
      ]),
    );
    const bar = host.querySelector('[role=toolbar]')!;
    expect(bar.getAttribute('aria-label')).toBe('Selected issues');
    expect(bar.textContent).toContain('3 selected');
    const button = [...bar.querySelectorAll('button')].find((b) => b.textContent === 'Archive')!;
    click(button);
    expect(archive).toHaveBeenCalled();
    key(host.querySelector('#field')!, 'Escape');
    expect(clear).not.toHaveBeenCalled();
    key(document.body, 'Escape');
    expect(clear).toHaveBeenCalledTimes(1);
    click(bar.querySelector('[aria-label="Clear selection"]')!);
    expect(clear).toHaveBeenCalledTimes(2);
  });

  test('on a phone, actions past three go into the overflow with their separators', () => {
    const a = (id: string) => ({ id, label: id });
    expect(overflow([a('1'), a('2'), { separator: true }, a('3'), a('4'), { separator: true }, a('5')], 3)).toEqual([
      a('4'),
      { separator: true },
      a('5'),
    ]);
  });
});
