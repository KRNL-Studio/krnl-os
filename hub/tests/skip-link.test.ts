import { describe, expect, it, vi } from 'vitest';
import { MAIN_ID, focusMain } from '../src/shell/skipTarget';

describe('the skip link', () => {
  it('moves focus to the main region, whose id the shell gives it', () => {
    const focus = vi.fn();
    const doc = { getElementById: vi.fn((id: string) => (id === MAIN_ID ? ({ focus } as unknown as HTMLElement) : null)) };
    expect(focusMain(doc)).toBe(true);
    expect(doc.getElementById).toHaveBeenCalledWith(MAIN_ID);
    expect(focus).toHaveBeenCalledTimes(1);
  });

  it('leaves the link to follow its href when the page has no main region yet', () => {
    expect(focusMain({ getElementById: () => null })).toBe(false);
  });
});
