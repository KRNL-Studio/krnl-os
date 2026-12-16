/** An issue's key in a list's lead column, `chars` mono characters wide and 56 px at least (keyColumn.ts). */
export function IssueKey({ k, chars }: { k: string; chars: number }) {
  return (
    <span
      data-slot="issue-key"
      className="min-w-14 truncate font-mono text-xs text-subtle-foreground tabular-nums"
      style={{ width: `${chars}ch` }}
    >
      {k}
    </span>
  );
}
