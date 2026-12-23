// @vitest-environment happy-dom
// A link to another space did nothing: the router refuses a move to another address, and had already stopped the click.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { ConvexReactClient } from 'convex/react';
import { BrowserRouter, Link, useNavigate } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { Button } from '@/components/ui/button';
import type { OtherSpace } from './context';
import { InSpace } from './InSpace';

const goTo = vi.hoisted(() => vi.fn());
vi.mock('./go', () => ({ goTo }));

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  goTo.mockClear();
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

function Open() {
  const navigate = useNavigate();
  return <Button onClick={() => void navigate('/w/w2/p/p1/issues')}>Open the issues</Button>;
}

test.each(['a', 'button'])('a %s in another space goes to that space', (tag) => {
  const space = {
    state: 'open',
    address: 'https://other.example',
    data: {},
    client: {} as ConvexReactClient,
  } as unknown as OtherSpace;
  const failed = vi.fn(() => null);
  const Failed = failed;
  act(() =>
    root.render(
      <BrowserRouter>
        <InSpace space={space} failed={<Failed />}>
          <Link to="/w/w2/p/p1/issues">All issues</Link>
          <Open />
        </InSpace>
      </BrowserRouter>,
    ),
  );
  act(() => host.querySelector<HTMLElement>(tag)!.click());
  expect(failed).not.toHaveBeenCalled();
  expect(goTo).toHaveBeenCalledExactlyOnceWith('https://other.example/w/w2/p/p1/issues', undefined);
});
