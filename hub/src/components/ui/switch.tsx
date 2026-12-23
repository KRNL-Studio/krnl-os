'use client';

import { Switch as SwitchPrimitive } from '@base-ui/react/switch';
import { Unavailable } from '@/components/Unavailable';
import { useServerReason } from '@/components/serverAction';
import { cn } from '@/lib/utils';

function Switch({
  className,
  size = 'default',
  why,
  requiresServer,
  ...props
}: SwitchPrimitive.Root.Props & {
  size?: 'sm' | 'default';
  why?: string;
  requiresServer?: boolean;
}) {
  const reason = useServerReason();
  const blocked = why ?? (requiresServer ? reason : undefined);
  const control = (
    <SwitchPrimitive.Root
      data-slot="switch"
      data-size={size}
      className={cn(
        'peer group/switch relative inline-flex shrink-0 items-center rounded-full p-(--work-segment-inset) transition-colors after:absolute after:-inset-x-3 after:-inset-y-2 aria-invalid:ring-1 aria-invalid:ring-danger-fg data-[size=default]:h-(--work-track) data-[size=default]:w-(--work-switch) data-[size=sm]:h-3.5 data-[size=sm]:w-6 data-checked:bg-foreground data-unchecked:bg-input data-unchecked:hover:bg-muted-foreground active:bg-subtle-foreground data-disabled:cursor-not-allowed data-disabled:opacity-(--work-disabled)',
        className,
      )}
      {...props}
      {...(blocked && { readOnly: true, 'aria-disabled': true, 'data-disabled': '', 'aria-description': blocked })}
    >
      <SwitchPrimitive.Thumb
        data-slot="switch-thumb"
        className="pointer-events-none block rounded-full transition-[translate] duration-(--dur-base) ease-out group-data-[size=default]/switch:size-(--work-thumb) group-data-[size=sm]/switch:size-2.5 data-checked:bg-background data-unchecked:bg-card group-data-[size=default]/switch:data-checked:translate-x-(--work-thumb) group-data-[size=sm]/switch:data-checked:translate-x-2.5 data-unchecked:translate-x-0"
      />
    </SwitchPrimitive.Root>
  );
  return blocked ? <Unavailable why={blocked} passing={!why}>{control}</Unavailable> : control;
}

export { Switch };
