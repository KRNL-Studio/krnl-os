import { useEffect, useMemo, type ReactNode } from 'react';
import { coverAsks, createStaticDataSource, resolveCover, type CoverWords, type ResolveContext, type UiCover, type UiDataSource } from '@/components/intelligent-ui';
import { useMinute } from '@/lib/useMinute';
import { useWorkspace } from '@/shell/workspace';
import { localDay } from '../../shared/databases';
import { AnswersWorkspace, LiveAnswers } from './LiveAnswers';

/* What an app has to say now, worked out from its own data: on its cover, on its card in the list, and at the top of its page in a
   theme without art. The questions go out like those of its blocks, and the client asks each only once. */

type Locale = ResolveContext['locale'];

/** The viewer's day and number style. A day that ends while the app is open makes way for the next. */
export function useAppContext(locale: Locale = 'en-IN'): ResolveContext {
  const today = localDay(new Date(useMinute()));
  return useMemo(() => ({ today, locale }), [today, locale]);
}

/** Until the answers are in there is nothing to say, and when they cannot be had an app goes by its name. */
const WAITING: UiDataSource = { getDatabase: () => undefined, isPending: () => true, answer: () => undefined };
const NOBODY = createStaticDataSource([]);

/** Undefined while it is being worked out, and null when there is nothing to say. */
export function CoverSays({ cover, locale, children }: { cover?: UiCover; locale?: Locale; children: (words: CoverWords | null | undefined) => ReactNode }) {
  const w = useWorkspace();
  const ctx = useAppContext(locale);
  const asks = useMemo(() => coverAsks(cover, ctx), [cover, ctx]);
  return (
    <AnswersWorkspace value={w.workspace._id}>
      <LiveAnswers asks={asks} today={ctx.today} meanwhile={asks.length ? WAITING : NOBODY} failed={NOBODY}>
        {(source) => children(resolveCover(cover, source, ctx))}
      </LiveAnswers>
    </AnswersWorkspace>
  );
}

export type Says = ReadonlyMap<string, string>;
type Covered = { id: string; cover?: UiCover; locale?: Locale };

/** The headlines of many apps, all in one question. It draws nothing itself: `onSay` is told whenever one of them changes. */
export function Headlines({ apps, onSay }: { apps: readonly Covered[]; onSay: (says: Says) => void }) {
  const w = useWorkspace();
  const here = useAppContext();
  const covered = useMemo(
    () => apps.flatMap(({ id, cover, locale }) => (cover ? [{ id, cover, ctx: locale ? { ...here, locale } : here }] : [])),
    [apps, here],
  );
  const asks = useMemo(() => covered.flatMap(({ cover, ctx }) => coverAsks(cover, ctx)), [covered]);
  return (
    <AnswersWorkspace value={w.workspace._id}>
      <LiveAnswers asks={asks} today={here.today} meanwhile={WAITING} failed={NOBODY}>
        {(source) => <Tell source={source} covered={covered} onSay={onSay} />}
      </LiveAnswers>
    </AnswersWorkspace>
  );
}

function Tell({ source, covered, onSay }: { source: UiDataSource; covered: { id: string; cover: UiCover; ctx: ResolveContext }[]; onSay: (says: Says) => void }) {
  // As text, so the list is told only when a headline is another one, and not whenever its rows are read again.
  const said = JSON.stringify(
    covered.flatMap(({ id, cover, ctx }) => {
      const words = resolveCover(cover, source, ctx);
      return words ? [[id, words.headline]] : [];
    }),
  );
  useEffect(() => onSay(new Map(JSON.parse(said) as [string, string][])), [said, onSay]);
  return null;
}
