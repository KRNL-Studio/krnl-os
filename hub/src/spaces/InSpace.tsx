import { Component, useContext, useMemo, type ReactNode } from 'react';
import { ConvexProvider } from 'convex/react';
import { createPath, UNSAFE_NavigationContext as Navigation, type To } from 'react-router';
import { useHomesContext } from '@/homes/context';
import { reportClientError } from '@/lib/reportError';
import { WorkspaceContext } from '@/shell/workspace';
import { SpaceContext, type OtherSpace } from './context';
import { goTo } from './go';

/**
 * A part of the page that is about another of the person's spaces. Everything in it reads, writes and links there. What goes wrong
 * there stays there: `failed` takes its place.
 */
export function InSpace({
  space,
  failed = null,
  children,
}: {
  space: OtherSpace;
  failed?: ReactNode;
  children: ReactNode;
}) {
  if (!space.data) return null;
  return (
    <Contained key={space.state} failed={failed}>
      <ConvexProvider client={space.client}>
        <WorkspaceContext.Provider value={space.data}>
          <SpaceContext.Provider value={space}>
            {space.address ? <Elsewhere address={space.address}>{children}</Elsewhere> : children}
          </SpaceContext.Provider>
        </WorkspaceContext.Provider>
      </ConvexProvider>
    </Contained>
  );
}

/** Links and moves in it lead to another address. */
function Elsewhere({ address, children }: { address: string; children: ReactNode }) {
  const here = useContext(Navigation);
  const homes = useHomesContext()?.registry;
  const there = useMemo(() => {
    const at = (to: To) => address + (typeof to === 'string' ? to : createPath(to));
    const go = (to: To) => goTo(at(to), homes);
    // The router refuses a move off the address it is at, so in here that is the other one.
    const createURL = (to: To) => new URL(at(to));
    return { ...here, navigator: { ...here.navigator, createHref: at, createURL, push: go, replace: go } };
  }, [here, address, homes]);
  return <Navigation.Provider value={there}>{children}</Navigation.Provider>;
}

class Contained extends Component<{ failed: ReactNode; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch(error: unknown) {
    console.error('[other space]', error);
    void reportClientError(error);
  }
  render() {
    return this.state.failed ? this.props.failed : this.props.children;
  }
}
