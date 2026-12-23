import { useState } from 'react';

// Keep the draft on the page while an archive replaces the properties panel.
// The original tags and version still guard against another person's changes.
export function useTagEditor() {
  const [original, setOriginal] = useState<{ tags: string[]; version: number }>();
  const [selected, setSelected] = useState<string[]>([]);
  const [draft, setDraft] = useState('');
  return { original, setOriginal, selected, setSelected, draft, setDraft };
}

export type TagEditor = ReturnType<typeof useTagEditor>;
