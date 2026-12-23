import { useMutation, useQuery } from 'convex/react';
import type { OptimisticLocalStore } from 'convex/browser';
import { api, type AboutLine, type AboutMe } from '../../shared/api';

/** The person's own page, or undefined while it loads. */
export const useAboutMe = () => useQuery(api.aboutMe.get, {});

const change = (store: OptimisticLocalStore, to: (page: AboutMe) => AboutMe) => {
  const page = store.getQuery(api.aboutMe.get, {});
  if (page) store.setQuery(api.aboutMe.get, {}, to(page));
};

/** A line that has no id from the core yet. */
export const isNew = (id: string) => id.startsWith('new-');
let made = 0;

/** What the person does to a line shows at once, and the core's answer takes its place. */
export function useChangeLine() {
  return useMutation(api.aboutMe.change).withOptimisticUpdate((store, { change: kind, line, text = '' }) =>
    change(store, (page) => {
      const now = Date.now();
      const checked = { old: false, confirmedBy: '', confirmedAt: now };
      const words = { ...checked, text, writtenBy: '', writtenAt: now };
      const lines =
        kind === 'add'
          ? [...page.lines, { id: `new-${++made}`, ...words } satisfies AboutLine]
          : page.lines.flatMap((l) => (l.id !== line ? [l] : kind === 'remove' ? [] : [{ ...l, ...(kind === 'confirm' ? checked : words) }]));
      return { ...page, lines };
    }),
  );
}

export function useDecide() {
  return useMutation(api.aboutMe.decide).withOptimisticUpdate((store, { id }) =>
    change(store, (page) => ({ ...page, waiting: page.waiting.filter((ask) => ask.id !== id) })),
  );
}

export function useSetMode() {
  return useMutation(api.aboutMe.setMode).withOptimisticUpdate((store, { mode }) => change(store, (page) => ({ ...page, mode })));
}

/** Who can read the page is never said before it is so, so this one waits for the core. */
export const useShare = () => useMutation(api.aboutMe.share);
