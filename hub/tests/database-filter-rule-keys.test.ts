// @vitest-environment happy-dom
// Database filters: removing a rule leaves the rules after it as they are saved. Rules were keyed by place, so the
// rule below moved into the removed one's place and showed its unfinished edit (a condition waiting for a value)
// instead of its own saved rule.
import { act, createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';

vi.mock('../src/hooks/use-mobile', () => ({ useIsMobile: () => false }));

const { ViewControls } = await import('../src/databases/ViewControls');
const { TooltipProvider } = await import('../src/components/ui/tooltip');
type ViewConfig = import('../shared/databases').ViewConfig;

let root: ReturnType<typeof createRoot>;
beforeAll(() => vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true));
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = '';
});

const rule = { propertyId: 'p1', op: 'not_empty' as const };

function Harness() {
  const [config, setConfig] = useState<ViewConfig>({
    filters: { op: 'and', filters: [rule, { ...rule }] },
  } as ViewConfig);
  return createElement(ViewControls, {
    properties: [{ id: 'p1', name: 'Name', type: 'text' }] as never,
    members: [],
    config,
    change: setConfig,
    editable: true,
    search: '',
    setSearch: () => {},
  });
}

const all = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)];
const press = async (el: HTMLElement) => {
  await act(async () => {
    el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerType: 'mouse' }));
    el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
    el.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerType: 'mouse' }));
    el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0 }));
    el.click();
  });
};

test('removing a rule with an unfinished edit leaves the next rule as it is saved', async () => {
  root = createRoot(document.body.appendChild(document.createElement('div')));
  await act(async () => root.render(createElement(TooltipProvider, null, createElement(Harness))));
  await press(all('button').find((b) => b.getAttribute('aria-label')?.startsWith('Filter'))!);
  const conditions = () => all('[aria-label="Rule condition"]');
  expect(conditions()).toHaveLength(2);
  const saved = conditions()[1].textContent;
  // The first rule's condition becomes one that waits for a value, which is never filled in.
  await press(conditions()[0]);
  const waiting = all('[role=menuitem]').find(
    (i) => /contain/i.test(i.textContent ?? '') && !/not/i.test(i.textContent ?? ''),
  );
  await press(waiting!);
  expect(conditions()[0].textContent).not.toBe(saved);
  await press(all('[aria-label="Remove rule"]')[0]);
  expect(conditions()).toHaveLength(1);
  expect(conditions()[0].textContent).toBe(saved);
});
