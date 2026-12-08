'use client';
import { Hint } from '@/components/Hint';

export function Row({ remove, more }: Props) {
  return (
    <>
      <Hint label="Remove">
        <Button size="icon-xs" variant="ghost" aria-label="Remove" onClick={remove}>
          <X />
        </Button>
      </Hint>
      <Hint label="More">
        <Button size="icon-sm" variant="ghost" aria-label="More" onClick={more}>
          <Ellipsis />
        </Button>
      </Hint>
      <Hint label="Row actions">
        <DropdownMenuTrigger render={<Button size="icon-sm" variant="ghost" aria-label="Row actions" />}>
          <Ellipsis />
        </DropdownMenuTrigger>
      </Hint>
      <Button size="sm" aria-label="Save">Save</Button>
    </>
  );
}
