'use client';

export function Row({ remove, more }: Props) {
  return (
    <>
      <Button size="icon-xs" variant="ghost" aria-label="Remove" onClick={remove}>
        <X />
      </Button>
      <Hint label="More">
        <Button size="icon-sm" variant="ghost" aria-label="More" onClick={more}>
          <Ellipsis />
        </Button>
      </Hint>
      <DropdownMenuTrigger render={<Button size="icon-sm" variant="ghost" aria-label="Row actions" />}>
        <Ellipsis />
      </DropdownMenuTrigger>
      <Button size="sm" aria-label="Save">Save</Button>
    </>
  );
}
