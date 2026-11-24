import { useContext, useMemo, useState, type ReactNode } from 'react';
import { Card } from '@/components/ui/card';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { cn } from '@/lib/utils';
import { ActionButton } from './blocks/ActionButton';
import { BoardView } from './blocks/BoardView';
import { CalendarView } from './blocks/CalendarView';
import { ChartBlock } from './blocks/ChartBlock';
import { DataTable } from './blocks/DataTable';
import { EmbeddedWidget } from './blocks/EmbeddedWidget';
import { KpiCard } from './blocks/KpiCard';
import { IntelligentUiContext } from './context';
import { useEnvironment, type IntelligentUiHostProps } from './environment';
import { checkUiPageSpec, findBlock, type TabsBlock, type UiBlock } from './schema';
import { UiErrorBoundary } from './UiErrorBoundary';

// Tailwind reads class names from source, so every column and span is written out in full.
const GRID: Record<number, string> = {
  1: 'grid-cols-1',
  2: 'grid-cols-1 sm:grid-cols-2',
  3: 'grid-cols-1 sm:grid-cols-2 lg:grid-cols-3',
  4: 'grid-cols-1 sm:grid-cols-2 lg:grid-cols-4',
};
const SPAN: Record<number, string> = {
  1: '',
  2: 'sm:col-span-2',
  3: 'sm:col-span-2 lg:col-span-3',
  4: 'sm:col-span-2 lg:col-span-4',
};
const GAP = { sm: 'gap-2', md: 'gap-3', lg: 'gap-5' } as const;

function Spanned({ block, columns, children }: { block: UiBlock; columns: number; children: ReactNode }) {
  const span = Math.min(block.span ?? 1, columns);
  return <div className={cn('min-w-0', SPAN[span])}>{children}</div>;
}

/**
 * Tabs whose open tab is held here, so a live spec update that removes it falls back to the first tab
 * that is left instead of showing nothing.
 */
function TabsView({ block }: { block: TabsBlock }) {
  const [chosen, setChosen] = useState<string | undefined>(block.tabs[0]?.id);
  const active = block.tabs.some((t) => t.id === chosen) ? chosen : block.tabs[0]?.id;
  return (
    <Tabs data-ui-block="tabs" data-block-id={block.id} value={active} onValueChange={(value) => setChosen(String(value))}>
      <TabsList variant="line" className="max-w-full overflow-x-auto">
        {block.tabs.map((tab) => (
          <TabsTrigger key={tab.id} value={tab.id}>
            {tab.label}
          </TabsTrigger>
        ))}
      </TabsList>
      {block.tabs.map((tab) => (
        <TabsContent key={tab.id} value={tab.id} className="flex flex-col gap-3">
          {tab.children.map((child) => (
            <BlockRenderer key={child.id} block={child} />
          ))}
        </TabsContent>
      ))}
    </Tabs>
  );
}

/** Draws one block and, for layouts, its children. Needs an IntelligentUiContext above it. */
export function BlockRenderer({ block }: { block: UiBlock }) {
  switch (block.type) {
    case 'grid':
      return (
        <div data-ui-block="grid" data-block-id={block.id} className={cn('grid gap-3', GRID[block.columns])}>
          {block.children.map((child) => (
            <Spanned key={child.id} block={child} columns={block.columns}>
              <BlockRenderer block={child} />
            </Spanned>
          ))}
        </div>
      );
    case 'stack':
      return (
        <div data-ui-block="stack" data-block-id={block.id} className={cn('flex flex-col', GAP[block.gap ?? 'md'])}>
          {block.children.map((child) => (
            <BlockRenderer key={child.id} block={child} />
          ))}
        </div>
      );
    case 'section':
      return (
        <section data-ui-block="section" data-block-id={block.id} aria-label={block.title} className="flex flex-col gap-3">
          <header className="flex flex-col gap-0.5">
            <h2 className="text-md font-semibold text-foreground">{block.title}</h2>
            {block.description && <p className="text-sm text-muted-foreground">{block.description}</p>}
          </header>
          {block.children.map((child) => (
            <BlockRenderer key={child.id} block={child} />
          ))}
        </section>
      );
    case 'tabs':
      return <TabsView block={block} />;
    case 'kpi_card':
      return <KpiCard block={block} />;
    case 'data_table':
      return <DataTable block={block} />;
    case 'board_view':
      return <BoardView block={block} />;
    case 'calendar_view':
      return <CalendarView block={block} />;
    case 'chart_block':
      return <ChartBlock block={block} />;
    case 'action_button':
      return <ActionButton block={block} />;
    case 'embedded_widget':
      return <EmbeddedWidget block={block} />;
  }
}

/** A block from a page: the spec is validated, and its `embeddable` rules decide whether it may be shown. */
type FromSpec = { spec: unknown; blockId: string; block?: never; trusted?: never };
/** A block the host built itself and vouches for. Never one taken from a stored or agent-written spec. */
type TrustedBlock = { block: UiBlock; trusted: true; spec?: never; blockId?: never };
export type IntelligentUiBlockProps = IntelligentUiHostProps & (FromSpec | TrustedBlock);

/**
 * One block on its own, to embed inside a regular doc or workspace view. Either a page `spec` and a
 * `blockId` (the spec is validated, must say `embeddable.allowed: true`, and must list the block in
 * `embeddable.blockIds` when it lists any), or a bare `block` the host marks `trusted`. Passing a spec
 * always goes through the spec's rules: a `block` beside it is ignored. Inside an IntelligentUiPage a
 * trusted block reuses the page's environment.
 */
export function IntelligentUiBlock(props: IntelligentUiBlockProps) {
  return (
    <UiErrorBoundary resetKey={props.spec !== undefined ? props.spec : props.block} what="block">
      <EmbeddedBlock {...props} />
    </UiErrorBoundary>
  );
}

function EmbeddedBlock(props: IntelligentUiBlockProps) {
  const outer = useContext(IntelligentUiContext);
  const fromSpec = props.spec !== undefined;
  const checked = useMemo(() => (props.spec !== undefined ? checkUiPageSpec(props.spec) : null), [props.spec]);
  const spec = checked?.ok ? checked.value : undefined;
  const env = useEnvironment(spec, props);
  let block: UiBlock | undefined;
  let refusal = 'There is no block to show here.';
  if (fromSpec) {
    const blockId = props.blockId;
    if (!checked?.ok) refusal = 'This block could not be shown: its page has problems.';
    else if (typeof blockId !== 'string') refusal = 'Name the block to embed.';
    else if (!spec?.embeddable?.allowed) refusal = 'This page does not allow its blocks to be embedded.';
    else if (spec.embeddable.blockIds && !spec.embeddable.blockIds.includes(blockId)) refusal = 'This block is not embeddable.';
    else {
      block = findBlock(spec, blockId);
      if (!block) refusal = 'This block was removed from its page.';
    }
  } else if (props.trusted === true && props.block) block = props.block;
  if (!block)
    return (
      <Card data-ui-embed-refused className="p-4">
        <p className="text-sm text-muted-foreground">{refusal}</p>
      </Card>
    );
  return (
    <IntelligentUiContext.Provider value={fromSpec || !outer ? env : outer}>
      <div data-ui-embed className="min-w-0">
        <BlockRenderer block={block} />
      </div>
    </IntelligentUiContext.Provider>
  );
}
