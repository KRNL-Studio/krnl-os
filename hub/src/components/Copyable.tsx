import { Check, Copy } from 'lucide-react';
import { Hint } from '@/components/Hint';
import { Button } from '@/components/ui/button';
import { useCopy } from '@/lib/clipboard';

/**
 * A command or snippet to paste somewhere else, with a button that copies it. Lines wrap between words, and break a
 * word only when it is longer than the line (a key or a URL), so a command never splits mid-flag.
 */
export function Copyable({ text, label }: { text: string; label: string }) {
  const { copied, copy } = useCopy();
  return (
    <div className="relative">
      <pre
        className="overflow-x-auto rounded-lg bg-muted p-3 pr-12 font-mono text-xs leading-relaxed whitespace-pre-wrap wrap-break-word"
        aria-label={label}
      >
        {text}
      </pre>
      <Hint label={copied ? 'Copied' : `Copy ${label}`}>
        <Button
          variant="ghost"
          size="icon-sm"
          className="absolute top-1.5 right-1.5"
          aria-label={`Copy ${label}`}
          onClick={() => void copy(text)}
        >
          {copied ? <Check /> : <Copy />}
        </Button>
      </Hint>
    </div>
  );
}
