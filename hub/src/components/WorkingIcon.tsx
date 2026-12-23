import { Hourglass, LoaderCircle } from 'lucide-react';
import { cn } from '@/lib/utils';

/** Beside the action or status, an hourglass stays recognisable without movement. */
export function WorkingIcon({ className, label }: { className?: string; label?: string }) {
  return (
    <>
      <LoaderCircle className={cn('animate-spin motion-reduce:hidden', className)} aria-hidden />
      <Hourglass className={cn('hidden motion-reduce:block', className)} aria-hidden />
      {label && <span className="sr-only">{label}</span>}
    </>
  );
}
