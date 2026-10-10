import { useState } from 'react';

/** Tree: folders hold pages and databases. Collections: pages grouped by type, plus a review queue. */
export type KnowledgeView = 'tree' | 'collections';

const KEY = 'atlas.knowledge.view';

function readView(): KnowledgeView {
  try {
    return window.localStorage.getItem(KEY) === 'collections' ? 'collections' : 'tree';
  } catch {
    return 'tree';
  }
}

/** The view this viewer chose, remembered in this browser. Blocked storage just forgets it. */
export function useKnowledgeView() {
  const [view, setViewState] = useState<KnowledgeView>(readView);
  const setView = (next: KnowledgeView) => {
    setViewState(next);
    try {
      window.localStorage.setItem(KEY, next);
    } catch {
      /* Private window or blocked storage: the choice lasts this visit. */
    }
  };
  return [view, setView] as const;
}
