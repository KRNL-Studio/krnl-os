import { startTransition } from 'react';
import { hydrateRoot } from 'react-dom/client';
import { Landing } from '@/pages/Landing';

/* The home page's own start (home.html). The first screen is already in the HTML, so this only brings it to life, a slice at a time.
   None of the app is behind it: following a link to the app loads index.html. */
const root = document.getElementById('root')!;
startTransition(() => {
  hydrateRoot(root, <Landing />);
});
