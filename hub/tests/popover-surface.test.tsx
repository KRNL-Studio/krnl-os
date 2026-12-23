// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../src/components/ui/dropdown-menu';
import { Popover, PopoverContent, PopoverTrigger } from '../src/components/ui/popover';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../src/components/ui/select';

beforeEach(() => vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true));
afterEach(() => vi.unstubAllGlobals());

const examples = [
  [
    'dropdown-menu',
    <DropdownMenu>
      <DropdownMenuTrigger>Open</DropdownMenuTrigger>
      <DropdownMenuContent>
        <DropdownMenuItem>Draft</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>,
  ],
  [
    'popover',
    <Popover>
      <PopoverTrigger>Open</PopoverTrigger>
      <PopoverContent>Draft</PopoverContent>
    </Popover>,
  ],
  [
    'select',
    <Select defaultValue="Draft">
      <SelectTrigger>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="Draft">Draft</SelectItem>
      </SelectContent>
    </Select>,
  ],
] as const;

for (const [name, example] of examples) {
  it.each(['frame', 'page'])(`${name} follows the nearest %s surface through its portal`, async (surface) => {
    const host = document.body.appendChild(document.createElement('div'));
    const root = createRoot(host);
    try {
      await act(() =>
        root.render(
          <div data-surface={surface === 'frame' ? 'page' : 'frame'}>
            <div data-surface={surface}>{example}</div>
          </div>,
        ),
      );
      await act(() => host.querySelector('button')!.click());
      const popup = document.querySelector<HTMLElement>(`[data-slot="${name}-content"]`)!;
      expect(popup.dataset.surface).toBe(surface);
      expect(popup.hasAttribute('data-popover-surface')).toBe(true);
      expect(host.contains(popup)).toBe(false);
      if (name === 'select') {
        expect(popup.classList.contains('min-w-(--anchor-width)')).toBe(true);
        expect(popup.dataset.alignTrigger).toBe('false');
      }
    } finally {
      await act(() => root.unmount());
      host.remove();
    }
  });
}
