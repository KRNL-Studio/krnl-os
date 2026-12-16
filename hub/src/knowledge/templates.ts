import { toast } from 'sonner';
import { saveDownload, savedText } from '@/lib/saveDownload';

export const templates = {
  note: { label: 'Note', markdown: '## Notes\n\n## Next steps\n' },
  brief: { label: 'Brief', markdown: '## Objective\n\n## Audience\n\n## Scope\n\n## Success criteria\n' },
  decision: { label: 'Decision', markdown: '## Decision\n\n## Context\n\n## Options considered\n\n## Consequences\n' },
  procedure: { label: 'Procedure', markdown: '## Purpose\n\n## Prerequisites\n\n## Steps\n\n1. \n\n## Verification\n' },
  reference: { label: 'Reference', markdown: '## Overview\n\n## Details\n\n## Sources\n' },
} as const;
export type DocType = keyof typeof templates;
export const statuses = ['draft', 'in_review', 'approved', 'superseded'] as const;
/** Save a document or database export (src/lib/saveDownload.ts). A browser shows its own download; the desktop app
 *  says where the file went. Throws a `SaveFailed` that says why when the app could not save it. */
export async function downloadFile(title: string, content: string, extension: 'md' | 'json' | 'csv') {
  const blob = new Blob([content], {
    type: extension === 'md' ? 'text/markdown' : extension === 'csv' ? 'text/csv;charset=utf-8' : 'application/json',
  });
  const saved = await saveDownload(blob, `${title.replace(/[^\w\- ]+/g, '').trim() || 'document'}.${extension}`);
  if (saved.where === 'desktop') toast.success(savedText(saved));
}
