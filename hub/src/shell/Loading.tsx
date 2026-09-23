export function Loading({ label = 'Loading' }: { label?: string }) {
  return (
    <div className="flex h-dvh items-center justify-center" role="status" aria-live="polite">
      <div className="flex items-center gap-3 text-sm text-muted-foreground">
        <span className="size-2 animate-pulse rounded-full bg-primary" aria-hidden />
        {label}…
      </div>
    </div>
  );
}
