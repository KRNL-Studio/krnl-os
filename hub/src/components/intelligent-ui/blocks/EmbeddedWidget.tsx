import { useCallback, useMemo, useState } from 'react';
import { PackageX } from 'lucide-react';
import { Card } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { describeAction } from '../actionText';
import { useIntelligentUi } from '../context';
import { resolveWidgetReads } from '../resolve';
import { SandboxedWidget } from '../SandboxedWidget';
import { findWidgetDefinition, type EmbeddedWidgetBlock, type UiAction } from '../schema';
import { widgetDefinitionKey } from '../widgetBridge';
import { BlockFrame } from './BlockFrame';
import { RepairBindingCard } from './RepairBindingCard';
import { SetValueRow } from './SetValueRow';

/** A Tier 2 widget placed on a page: finds its definition, computes its declared reads, mounts the sandbox. */
export function EmbeddedWidget({ block }: { block: EmbeddedWidgetBlock }) {
  const env = useIntelligentUi();
  // The same lookup the validator uses: an id and a slug that disagree name no widget at all.
  const definition = findWidgetDefinition(env.widgets, block);
  const key = useMemo(() => definition && widgetDefinitionKey(definition), [definition]);
  const now = useMemo(
    () => definition && resolveWidgetReads(block.id, definition.manifest, block.bindings, env.data, env.resolve),
    [block.id, block.bindings, definition, env.data, env.resolve],
  );
  // A widget keeps the data it has while a newer read is on its way: with none it would draw itself empty.
  const [held, setHeld] = useState(now);
  if (!now?.loading && held !== now) setHeld(now);
  const resolved = now?.loading ? held : now;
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
  const { onSetValue } = env;
  // Only explicit numeric bindings can be set or confirmed here.
  const unset = (definition?.manifest.reads ?? []).filter((read) => {
    if (read.kind !== 'value' || !Object.prototype.hasOwnProperty.call(block.bindings, read.key)) return false;
    const binding = block.bindings[read.key];
    return binding.kind === 'value' && binding.valueType === 'number' && (binding.value === null || binding.unconfirmed);
  });

  if (!definition || !resolved)
    return (
      <Card data-ui-block="embedded_widget" data-widget-missing className="flex items-start gap-2 p-4">
        <PackageX className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
        <p className="text-sm text-muted-foreground">
          The widget <span className="font-mono text-foreground">{block.widgetSlug ?? block.widgetId}</span> is not installed in this workspace.
        </p>
      </Card>
    );
  if (resolved.loading) return <Skeleton data-block-loading className="h-full min-h-24 w-full rounded-xl" />;
  if (resolved.broken.length) return <RepairBindingCard broken={resolved.broken} title={block.title ?? definition.manifest.name} onRepair={env.onRepairBinding} />;
  // No meta: the widget's slug and version are for the sandbox and the audit trail, not for the person reading it.
  return (
    <BlockFrame
      blockId={block.id}
      kind="embedded_widget"
      title={block.title ?? definition.manifest.name}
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
      {unset.map((read) => {
        const binding = block.bindings[read.key];
        const pending = binding.kind === 'value' && typeof binding.value === 'number' ? binding.value : undefined;
        if (!onSetValue && pending === undefined) return null;
        return (
          <SetValueRow
            key={read.key}
            readKey={read.key}
            label={read.description ?? read.key}
            widgetSlug={definition.manifest.slug}
            locale={env.resolve.locale}
            pending={pending}
            onSave={onSetValue && ((value) => onSetValue({ blockId: block.id, key: read.key, value }))}
          />
        );
      })}
    </BlockFrame>
  );
}
