import { useCallback, useMemo } from 'react';
import { PackageX } from 'lucide-react';
import { Card } from '@/components/ui/card';
import { describeAction } from '../actionText';
import { useIntelligentUi } from '../context';
import { resolveWidgetReads } from '../resolve';
import { SandboxedWidget } from '../SandboxedWidget';
import { findWidgetDefinition, type EmbeddedWidgetBlock, type UiAction } from '../schema';
import { widgetDefinitionKey } from '../widgetBridge';
import { BlockFrame } from './BlockFrame';
import { RepairBindingCard } from './RepairBindingCard';

/** A Tier 2 widget placed on a page: finds its definition, computes its declared reads, mounts the sandbox. */
export function EmbeddedWidget({ block }: { block: EmbeddedWidgetBlock }) {
  const env = useIntelligentUi();
  // The same lookup the validator uses: an id and a slug that disagree name no widget at all.
  const definition = findWidgetDefinition(env.widgets, block);
  const key = useMemo(() => definition && widgetDefinitionKey(definition), [definition]);
  const resolved = useMemo(
    () => definition && resolveWidgetReads(block.id, definition.manifest, block.bindings, env.data, env.resolve),
    [block.id, block.bindings, definition, env.data, env.resolve],
  );
  const { onExecuteAction } = env;
  const execute = useCallback(
    (action: UiAction) =>
      onExecuteAction?.(action, {
        source: 'widget',
        blockId: block.id,
        widgetSlug: definition?.manifest.slug ?? '',
        widgetVersion: definition?.manifest.version ?? '',
      }),
    [onExecuteAction, block.id, definition],
  );
  const describe = useCallback((action: UiAction) => describeAction(action, env.data, env.resolve), [env.data, env.resolve]);

  if (!definition || !resolved)
    return (
      <Card data-ui-block="embedded_widget" data-widget-missing className="flex items-start gap-2 p-4">
        <PackageX className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
        <p className="text-sm text-muted-foreground">
          The widget <span className="font-mono text-foreground">{block.widgetSlug ?? block.widgetId}</span> is not installed in this workspace.
        </p>
      </Card>
    );
  if (resolved.broken.length) return <RepairBindingCard broken={resolved.broken} title={block.title ?? definition.manifest.name} onRepair={env.onRepairBinding} />;
  // No meta: the widget's slug and version are for the sandbox and the audit trail, not for the person reading it.
  return (
    <BlockFrame
      blockId={block.id}
      kind="embedded_widget"
      title={block.title ?? definition.manifest.name}
      className="gap-2 overflow-hidden"
    >
      <SandboxedWidget
        key={key}
        definition={definition}
        reads={resolved.reads}
        height={block.height}
        title={block.title ?? definition.manifest.name}
        onExecuteAction={onExecuteAction ? execute : undefined}
        describeAction={describe}
        sandboxSrc={env.widgetSandboxSrc}
      />
    </BlockFrame>
  );
}
