import { lazy, Suspense, useState } from 'react';
import type { Id } from '../../shared/api';
import { useConnectedAIs } from '@/agents/useConnectedAIs';
import { changePrompt, type AppPage } from './core';

/** Only when someone asks. */
const SummonDialog = lazy(() => import('@/agents/SummonDialog').then((m) => ({ default: m.SummonDialog })));

/**
 * An app is made and changed by asking for it. `about` is what the AI is told before the words themselves. `ask` is undefined for
 * someone who may not change it, or with no AI of theirs connected.
 */
export function useAsk(about: string | undefined, projectId?: Id<'projects'>, onClosed?: () => void) {
  const agents = useConnectedAIs(!!about, projectId);
  const [asked, setAsked] = useState<string>();
  return {
    ask: about && agents.length ? (words = '') => setAsked(words) : undefined,
    window: about && asked !== undefined && (
      <Suspense fallback={null}>
        <SummonDialog
          projectId={projectId}
          defaultPrompt={asked}
          onClose={() => {
            setAsked(undefined);
            onClosed?.();
          }}
          target={{ agents, context: about }}
        />
      </Suspense>
    ),
  };
}

/** What an AI may be asked about an app: nothing, by someone who cannot change it. */
export const useAskAbout = (page: AppPage | undefined) => useAsk(page?.canEdit ? changePrompt(page._id) : undefined, page?.projectId);
