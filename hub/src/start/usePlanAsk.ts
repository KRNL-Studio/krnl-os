import { useState } from 'react';
import { copyText } from '@/lib/clipboard';
import './plan-ask.css';

/** What to paste to an AI. KRNL OS cannot start one that signed in by itself, so the person asks it. */
export const planAsk = (project: string) =>
  `Plan my project "${project}" in KRNL OS. First ask me what you need to know. Then add its first issues, each with a clear title and what done looks like.`;

/** Asking an AI to plan a project: `ask` copies the words, and `asked` then says where they go. The words are on show either way. */
export function usePlanAsk(project: string, ai: string) {
  const words = planAsk(project);
  const [asked, setAsked] = useState<string>();
  const ask = async () =>
    setAsked(`${(await copyText(words)) ? 'Copied. Paste it' : 'Copy this and paste it'} to ${ai}.`);
  return { words, asked, ask };
}
