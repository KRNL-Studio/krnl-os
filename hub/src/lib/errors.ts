import { ConvexError } from 'convex/values';
import { toast } from 'sonner';

/** The message a person should read for a failed call. */
export function errorText(e: unknown): string {
  if (e instanceof ConvexError) {
    const d = e.data as { message?: string } | string;
    return typeof d === 'string' ? d : d?.message || 'Something went wrong';
  }
  return 'Something went wrong. Try again.';
}

export function toastError(e: unknown) {
  toast.error(errorText(e));
}
