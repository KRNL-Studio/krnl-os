import { useContext, useMemo, useState, type CSSProperties } from 'react';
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
import { checkUiPageSpec, findBlock, type GridBlock, type TabsBlock, type UiBlock } from './schema';
import { UiErrorBoundary } from './UiErrorBoundary';

const GAP = { sm: 'gap-2', md: 'gap-3', lg: 'gap-5' } as const;

/**
 * How many columns each child of a grid takes at this width. One whose neighbour starts a new row, or that ends the
 * grid, takes what is left of its own row unless the page gave it a span, so a row has no hole at its end.
 */
export function gridSpans(children: UiBlock[], columns: number): number[] {
  const spans = children.map((child) => Math.min(child.span ?? 1, columns));
  let used = 0;
  children.forEach((child, i) => {
    used = used + spans[i] > columns ? spans[i] : used + spans[i];
    const next = spans[i + 1];
    if (child.span === undefined && (next === undefined || used + next > columns)) {
      spans[i] += columns - used;
      used = columns;
    }
  });
  return spans;
}

function Grid({ block }: { block: GridBlock }) {
  const { columns, children } = block;
  if (children.every((c) => c.type === 'action_button')) return <Flow blocks={children} />;
  // Figures are short, so they keep two columns on a phone too.
  const figures = columns > 1 && children.length > 1 && children.every((c) => c.type === 'kpi_card');
  const two = gridSpans(children, Math.min(columns, 2));
  const all = gridSpans(children, columns);
  return (
    // One column on a phone, two on a tablet and its own number on a computer.
    <div
      data-ui-block="grid"
      data-block-id={block.id}
      className={cn('grid grid-cols-1 gap-3', columns > 1 && 'sm:grid-cols-2', columns > 2 && 'lg:grid-cols-(--columns)', figures && 'grid-cols-2')}
      style={{ '--columns': `repeat(${columns}, minmax(0, 1fr))` } as CSSProperties}
    >
      {children.map((child, i) => (
        <div
          key={child.id}
          className={cn('min-w-0', two[i] === 2 && (figures ? 'col-span-2' : 'sm:col-span-2'), columns > 2 && 'lg:col-span-(--span)')}
          style={{ '--span': all[i] } as CSSProperties}
        >
          <BlockRenderer block={child} />
        </div>
      ))}
    </div>
  );
}

/** Blocks one under the other. Buttons that follow each other share a line. */
function Flow({ blocks }: { blocks: UiBlock[] }) {
  const parts: UiBlock[][] = [];
  for (const block of blocks) {
    const before = parts[parts.length - 1];
    if (block.type === 'action_button' && before?.[0].type === 'action_button') before.push(block);
    else parts.push([block]);
  }
  return parts.map((part) =>
    part.length === 1 ? (
      <BlockRenderer key={part[0].id} block={part[0]} />
    ) : (
      <div key={part[0].id} data-actions className="flex flex-wrap gap-2">
        {part.map((button) => (
          <BlockRenderer key={button.id} block={button} />
        ))}
      </div>
    ),
  );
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
      <TabsList variant="line" className="max-w-full justify-start overflow-x-auto">
        {/* Each as wide as its label, to scroll on a phone, with its line inside the box that scrolls. */}
        {block.tabs.map((tab) => (
          <TabsTrigger key={tab.id} value={tab.id} className="flex-none group-data-horizontal/tabs:after:bottom-0">
            {tab.label}
          </TabsTrigger>
        ))}
      </TabsList>
      {block.tabs.map((tab) => (
        <TabsContent key={tab.id} value={tab.id} className="flex flex-col gap-3">
          <Flow blocks={tab.children} />
        </TabsContent>
      ))}
    </Tabs>
  );
}

/** Draws one block and, for layouts, its children. Needs an IntelligentUiContext above it. */
export function BlockRenderer({ block }: { block: UiBlock }) {
  switch (block.type) {
    case 'grid':
      return <Grid block={block} />;
    case 'stack':
      return (
        <div data-ui-block="stack" data-block-id={block.id} className={cn('flex flex-col', GAP[block.gap ?? 'md'])}>
          <Flow blocks={block.children} />
        </div>
      );
    case 'section':
      return (
        <section data-ui-block="section" data-block-id={block.id} aria-label={block.title} className="flex flex-col gap-3">
          <header className="flex flex-col gap-0.5">
            <h2 className="type-section text-foreground">{block.title}</h2>
            {block.description && <p className="text-sm text-muted-foreground">{block.description}</p>}
          </header>
          <Flow blocks={block.children} />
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
