import { afterEach, describe, expect, test, vi } from 'vitest';
import { openUrl } from '../openUrl';

describe('opening an action button link', () => {
  const assign = vi.fn();
  const open = vi.fn();
  vi.stubGlobal('window', { location: { assign }, open });
  afterEach(() => {
    assign.mockReset();
    open.mockReset();
  });

  test('an in-app path opens in place and a web link in a new tab', () => {
    openUrl('/w/1/inbox');
    expect(assign).toHaveBeenCalledWith('/w/1/inbox');
    openUrl('https://example.com/a');
    expect(open).toHaveBeenCalledWith('https://example.com/a', '_blank', 'noopener,noreferrer');
  });

  test('a link that would leave the site in place, or run script, opens nothing', () => {
    for (const bad of ['//evil.example', '/\\evil.example', '/\t/evil.example', 'javascript:alert(1)', ' /w/1']) {
      openUrl(bad);
    }
    expect(assign).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });
});
