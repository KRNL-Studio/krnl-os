export function ProjectMark({ name, color }: { name: string; color?: string }) {
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      {color && <span className="size-2.5 shrink-0 rounded-sm" style={{ background: color }} aria-hidden />}
      <span className="truncate">{name}</span>
    </span>
  );
}
