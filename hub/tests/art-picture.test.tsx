// @vitest-environment happy-dom
// The app in small at each level of art. First run shows it before there is a workspace, so it needs nothing around it.
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, test, vi } from 'vitest';

vi.mock('../src/world/stills', () => ({ useLevelPicture: (level: string) => (level === 'off' ? undefined : 'blob:print') }));
const { ArtPicture } = await import('../src/world/ArtPicture');

test('Full and Quiet carry the print, Plain draws none, and a screen reader passes over all three', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const root = createRoot(host);
  await act(() =>
    root.render(
      <>
        <ArtPicture level="full" />
        <ArtPicture level="quiet" />
        <ArtPicture level="off" />
      </>,
    ),
  );
  const pictures = [...host.children] as HTMLElement[];
  expect(pictures.map((p) => p.querySelector('i')?.style.backgroundImage)).toEqual(['url("blob:print")', 'url("blob:print")', undefined]);
  expect(pictures.every((p) => p.getAttribute('aria-hidden') === 'true' && !p.textContent)).toBe(true);
  await act(() => root.unmount());
  vi.unstubAllGlobals();
});
