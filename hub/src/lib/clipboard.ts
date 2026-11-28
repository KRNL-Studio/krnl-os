import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';

/** Copies `text`, and says so when the browser refuses (no permission, an embedded view, an
 *  insecure page): a copy button that shows a tick after a failed copy sends someone off to paste nothing. */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    toast.error('Could not copy. Select the text and copy it by hand.');
    return false;
  }
}

/** A copy button's state: `copied` names what was just copied, for a moment, and only if it was. */
export function useCopy<K extends string = 'text'>() {
  const [copied, setCopied] = useState<K | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = async (text: string, what = 'text' as K) => {
    if (!(await copyText(text))) return false;
    setCopied(what);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(null), 1500);
    return true;
  };
  return { copied, copy };
}
