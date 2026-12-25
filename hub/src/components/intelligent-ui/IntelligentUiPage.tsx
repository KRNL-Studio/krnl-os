import { useMemo } from 'react';
import { FileWarning } from 'lucide-react';
import { Card } from '@/components/ui/card';
import { Answered } from './Answered';
import { IntelligentUiContext } from './context';
import { useEnvironment, type IntelligentUiHostProps } from './environment';
import { BlockRenderer } from './IntelligentUiBlock';
import { DayPicked } from './day';
import { Look } from './Look';
import { checkUiPageSpec } from './schema';
import { UiErrorBoundary } from './UiErrorBoundary';

export type IntelligentUiPageProps = IntelligentUiHostProps & {
  /** A spec, typed or straight from storage: it is validated before anything renders. */
  spec: unknown;
  hideHeader?: boolean;
};

/**
 * A Knowledge App Page: a whole dashboard (burn tracker, sales CRM, health log) drawn from a spec.
 * The spec is validated here too, because it may come straight from an agent or from storage: an invalid
 * one shows what is wrong instead of rendering half a page, and anything that still goes wrong while
 * drawing ends in a calm card, not a crash.
 */
export function IntelligentUiPage(props: IntelligentUiPageProps) {
  return (
    <UiErrorBoundary resetKey={props.spec} what="page">
      <Page {...props} />
    </UiErrorBoundary>
  );
}

function Page({ spec, hideHeader = false, ...props }: IntelligentUiPageProps) {
  const checked = useMemo(() => checkUiPageSpec(spec), [spec]);
  const valid = checked.ok ? checked.value : undefined;
  const env = useEnvironment(valid, props);
  const blocks = useMemo(() => (valid ? [valid.root] : []), [valid]);
  if (!checked.ok)
    return (
      <Card data-ui-invalid className="flex flex-col gap-2 p-4">
        <div className="flex items-center gap-2">
          <FileWarning className="size-4 text-muted-foreground" aria-hidden />
          <h2 className="text-sm font-medium">This page could not be shown</h2>
        </div>
        <p className="text-sm text-muted-foreground">Its layout has problems. Ask the agent that made it to fix these:</p>
        <ul className="flex flex-col gap-1">
          {checked.errors.slice(0, 8).map((e, i) => (
            <li key={`${i}:${e.path}`} className="text-xs">
              <span className="font-mono text-muted-foreground">{e.path || 'spec'}</span> {e.message}
            </li>
          ))}
        </ul>
      </Card>
    );
  const page = checked.value;
  return (
    <IntelligentUiContext.Provider value={env}>
      <Look colour={page.cover?.colour}>
        <article data-ui-page={page.id} data-template={page.templateKey} className="ui-stack">
          {!hideHeader && (
            <header>
              <h1 className="type-title text-foreground">{page.title}</h1>
              {page.description && <p className="text-sm text-muted-foreground">{page.description}</p>}
            </header>
          )}
          <DayPicked blocks={blocks}>
            <Answered blocks={blocks}>
              <BlockRenderer block={page.root} />
            </Answered>
          </DayPicked>
        </article>
      </Look>
    </IntelligentUiContext.Provider>
  );
}
