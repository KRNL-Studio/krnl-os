export const templates = {
  note: { label: 'Note', markdown: '## Notes\n\n## Next steps\n' },
  brief: { label: 'Brief', markdown: '## Objective\n\n## Audience\n\n## Scope\n\n## Success criteria\n' },
  decision: { label: 'Decision', markdown: '## Decision\n\n## Context\n\n## Options considered\n\n## Consequences\n' },
  procedure: { label: 'Procedure', markdown: '## Purpose\n\n## Prerequisites\n\n## Steps\n\n1. \n\n## Verification\n' },
  reference: { label: 'Reference', markdown: '## Overview\n\n## Details\n\n## Sources\n' },
} as const;
export type DocType = keyof typeof templates;
export const statuses = ['draft', 'in_review', 'approved', 'superseded'] as const;
export function downloadFile(title: string, content: string, extension: 'md' | 'json' | 'csv') {
  const url = URL.createObjectURL(
    new Blob([content], { type: extension === 'md' ? 'text/markdown' : extension === 'csv' ? 'text/csv;charset=utf-8' : 'application/json' }),
  );
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `${title.replace(/[^\w\- ]+/g, '').trim() || 'document'}.${extension}`;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
