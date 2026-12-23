/* The home page with every promise on, for landing.spec.ts: the finished one (home.html) has them off until the product keeps
   them. A test can also take the page away and put it back. */
import { createRoot, type Root } from 'react-dom/client';
import { Landing } from '../../../src/pages/Landing';

const live = { noCardTrial: true, aiPermissions: true, sharedMemory: true, projectSharing: true };
let root: Root | undefined;

const home = {
  mount() {
    root = createRoot(document.getElementById('root')!);
    root.render(<Landing live={live} />);
  },
  unmount() {
    root?.unmount();
    root = undefined;
  },
};
export type Home = typeof home;

Object.assign(window, { home });
home.mount();
