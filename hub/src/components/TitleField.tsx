import { useLayoutEffect, useRef } from 'react';
import { cn } from '@/lib/utils';
import { composing } from '@/lib/keys';

/** A big title that wraps onto more lines instead of scrolling sideways. It
 *  stays one paragraph: Enter never adds a line, and pasted lines are joined. */
export function TitleField({
  className,
  value,
  onChange,
  onKeyDown,
  ref,
  ...rest
}: React.TextareaHTMLAttributes<HTMLTextAreaElement> & { ref?: React.Ref<HTMLTextAreaElement> }) {
  const own = useRef<HTMLTextAreaElement | null>(null);

  useLayoutEffect(() => {
    const el = own.current;
    if (!el) return;
    const fit = () => {
      el.style.height = '0px';
      el.style.height = `${el.scrollHeight}px`;
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    // A web font arriving changes the wrapping without resizing the element.
    document.fonts?.addEventListener('loadingdone', fit);
    return () => {
      ro.disconnect();
      document.fonts?.removeEventListener('loadingdone', fit);
    };
  }, [value]);

  return (
    <textarea
      {...rest}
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
      className={cn('block resize-none overflow-hidden rounded-md', className)}
    />
  );
}
