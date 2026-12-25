import { useMemo, type ReactNode } from 'react';
import { placesOf } from './adds';
import { IntelligentUiContext, PlacesContext, useIntelligentUi } from './context';
import { asksOf, type UiAsk } from './resolve';
import type { UiBlock } from './schema';

/**
 * A part of a page that is open at once: the page itself, a tab, or one embedded block. All its blocks' questions go
 * out together, and what is inside reads the answers. A tab nobody has opened asks nothing.
 */
export function Answered({ blocks, children }: { blocks: UiBlock[]; children: ReactNode }) {
  const env = useIntelligentUi();
  const { Answers, resolve, widgets } = env;
  const asks = useMemo(() => (Answers ? blocks.flatMap((block) => asksOf(block, resolve, widgets)) : []), [Answers, blocks, resolve, widgets]);
  const places = useMemo(() => placesOf(blocks), [blocks]);
  const inside = <PlacesContext.Provider value={places}>{children}</PlacesContext.Provider>;
  if (!Answers) return inside;
  return (
    <Answers asks={asks} today={resolve.today}>
      {(data) => <IntelligentUiContext.Provider value={{ ...env, data }}>{inside}</IntelligentUiContext.Provider>}
    </Answers>
  );
}

const NONE: UiAsk[] = [];
/**
 * What a viewer has asked for by moving a control: another day, a filter. The page's own answers are used where they
 * will do, so nothing is asked twice, and what was drawn stays until the new answers are in.
 */
export function AskedFor({ asks, children }: { asks: UiAsk[]; children: ReactNode }) {
  const env = useIntelligentUi();
  const { Answers, resolve, data: page } = env;
  if (!Answers) return children;
  const here = asks.every((ask) => !page.isPending?.(ask.databaseId) && page.answer(ask, resolve));
  return (
    <Answers asks={here ? NONE : asks} today={resolve.today} meanwhile={page}>
      {(data) => <IntelligentUiContext.Provider value={{ ...env, data: here ? page : data }}>{children}</IntelligentUiContext.Provider>}
    </Answers>
  );
}
