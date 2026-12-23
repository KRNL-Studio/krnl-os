import { useLayoutEffect, useRef, useState } from 'react';
import { Textarea } from '@/components/ui/textarea';
import { subscribeTheme } from '@/theme/resolver';
import { cn } from '@/lib/utils';
import { SIZED } from '@/lib/fieldSizing';
import { composing } from '@/lib/keys';

/** A big title that wraps onto more lines instead of scrolling sideways. It
 *  stays one paragraph: Enter never adds a line, and pasted lines are joined. */
export function TitleField({
  className,
  value,
  onChange,
  onKeyDown,
  ref,
  autoFocus,
  ...rest
}: React.TextareaHTMLAttributes<HTMLTextAreaElement> & { ref?: React.Ref<HTMLTextAreaElement> }) {
  const own = useRef<HTMLTextAreaElement | null>(null);

  const fit = useRef(() => {
    const el = own.current;
    if (!el) return;
    el.style.height = '0px';
    el.style.height = `${el.scrollHeight}px`;
  });

  // Set up once: rebuilding the observer and font listener on every keystroke was layout work for nothing.
  useLayoutEffect(() => {
    const el = own.current;
    if (!el || SIZED) return;
    const refit = () => fit.current();
    const ro = new ResizeObserver(refit);
    ro.observe(el);
    const unsubscribe = subscribeTheme(refit);
    // A web font arriving changes the wrapping without resizing the element.
    document.fonts?.addEventListener('loadingdone', refit);
    return () => {
      ro.disconnect();
      unsubscribe();
      document.fonts?.removeEventListener('loadingdone', refit);
    };
  }, []);

  // Opened with words in it, it is written on from their end. The browser puts the caret before them.
  const [opens] = useState(autoFocus);
  useLayoutEffect(() => {
    const el = own.current;
    if (el && opens) el.setSelectionRange(el.value.length, el.value.length);
  }, [opens]);

  // A new value can wrap onto more or fewer lines.
  useLayoutEffect(() => {
    if (!SIZED) fit.current();
  }, [value]);

  return (
    <Textarea
      variant="bare"
      {...rest}
      autoFocus={autoFocus}
      data-title=""
      ref={(el) => {
        own.current = el;
        if (typeof ref === 'function') ref(el);
        else if (ref) ref.current = el;
      }}
      rows={1}
      value={value}
      onChange={(e) => {
        if (e.target.value.includes('\n')) e.target.value = e.target.value.replace(/\s*\n+\s*/g, ' ');
        onChange?.(e);
      }}
      onKeyDown={(e) => {
        if (composing(e)) return;
        if (e.key === 'Enter') e.preventDefault();
        onKeyDown?.(e);
      }}
      className={cn('block field-sizing-content resize-none overflow-hidden rounded-md text-xl font-semibold', className)}
    />
  );
}
